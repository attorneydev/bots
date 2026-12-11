// Dictation like a voice note: record until stop, cut the audio at pauses into pieces, and have the server transcribe each
// piece (whisper.cpp, lib/dictation.js) while the owner keeps talking. Text shows up piece by piece, in order.
const RATE = 16000;
// Pieces of a phrase or two: cut at the first pause after 4 s, always before 12 s (a forced cut still returns text while the owner talks on).
// Shorter pieces (2.5 s) gave whisper too little context: it looped on them and invented words. While a piece is still being
// transcribed the next one waits for 6 s: whisper may be slower than speech (shared CPU), and queueing short pieces behind it only grows the backlog.
const MIN_PIECE = 4 * RATE, MIN_BUSY = 6 * RATE, MAX_PIECE = 12 * RATE;
const FRAME = 320; // 20 ms
const PAUSE = 4000; // 250 ms of quiet ends a phrase
// Levels are relative to the piece's own speech level (p90 of 20 ms RMS), so quiet or noise-suppressed phones work too.
const REL = 0.3, FLOOR = 0.003; // a pause: below 0.3x the speech level, but at least FLOOR
const SILENT = 0.005; // a piece whose speech level is below this has no speech (not sent: whisper invents text for silence)

const rms = (a, from, to) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };

function toBase64(f32) {
  const i16 = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) i16[i] = Math.max(-1, Math.min(1, f32[i])) * 0x7fff;
  const u8 = new Uint8Array(i16.buffer);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

// Speech level of buf[0..len): the 90th percentile of its 20 ms frame RMS values.
export function level(buf, len) {
  const v = [];
  for (let at = 0; at + FRAME <= len; at += FRAME) v.push(rms(buf, at, at + FRAME));
  return v.length ? v.sort((x, y) => x - y)[Math.floor(v.length * 0.9)] : 0;
}
export const isSilent = (buf, len) => level(buf, len) < SILENT;

// Where to cut: at a pause near the end once the piece is long enough; at the quietest 20 ms of the last 2 s when it is too long.
export function cutPoint(buf, len, busy = false) {
  if (len < (busy ? MIN_BUSY : MIN_PIECE)) return 0;
  const lvl = level(buf, len);
  if (lvl >= SILENT && rms(buf, len - PAUSE, len) < Math.max(FLOOR, REL * lvl)) return len;
  if (len < MAX_PIECE) return 0;
  let best = len, low = Infinity;
  for (let at = len - 2 * RATE; at + FRAME <= len; at += FRAME) { const v = rms(buf, at, at + FRAME); if (v < low) { low = v; best = at + FRAME; } }
  return best;
}

// Append a piece to the text so far, without repeating what whisper said again at the boundary: a piece (2+ words) that is only the end of the text
// so far is dropped, and a piece that starts with the last 3+ words of it loses that start.
const words = (t) => t.split(/\s+/).filter(Boolean), norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
export function joinPiece(all, piece) {
  const a = words(all).map(norm), b = words(piece);
  for (let n = Math.min(a.length, b.length); n >= 1; n--) {
    if (b.slice(0, n).map(norm).every((x, i) => x === a[a.length - n + i]) && (n >= 3 || (n === b.length && n >= 2))) { piece = b.slice(n).join(' '); break; }
  }
  return all && piece ? all + ' ' + piece : all || piece;
}

export function createDictation({ api, onText, onState, onError, onLevel = () => {} }) {
  let ctx = null, stream = null, node = null, buf = new Float32Array(MAX_PIECE + RATE), len = 0, carry = 0;
  let pieces = [], pending = 0, state = 'idle';
  const set = (s) => { state = s; onState(s); };
  const text = () => pieces.reduce((all, p) => joinPiece(all, p), '');
  const emit = () => onText(text(), pending > 0); // pending: a piece is on its way, so the field can show a marker

  function send(f32) {
    const lvl = level(f32, f32.length);
    if (lvl < SILENT) return;
    const g = Math.min(20, 0.08 / lvl); // quiet phone audio: bring speech to a level whisper handles well (it loops on faint input)
    for (let i = 0; i < f32.length; i++) f32[i] *= g;
    const i = pieces.push('') - 1;
    pending++; emit();
    api('/dictation', { pcm: toBase64(f32) })
      .then(r => { pieces[i] = r.text || ''; })
      .catch(e => onError(e.message))
      .finally(() => { pending--; emit(); if (!pending && state === 'busy') set('idle'); });
  }
  function cut(at) {
    send(buf.slice(0, at));
    buf.copyWithin(0, at, len); len -= at;
  }
  // average the input samples down to 16 kHz
  function push(input, inRate) {
    const step = inRate / RATE;
    for (let pos = carry; pos < input.length; pos += step) {
      const a = Math.floor(pos), b = Math.min(input.length, Math.floor(pos + step));
      let s = 0; for (let k = a; k < b; k++) s += input[k];
      if (len < buf.length) buf[len++] = b > a ? s / (b - a) : input[a];
      carry = pos + step - input.length;
    }
    onLevel(rms(input, 0, input.length));
    const at = cutPoint(buf, len, pending > 0);
    if (at) cut(at);
  }

  return {
    state: () => state,
    async start() {
      if (state !== 'idle') return;
      pieces = []; len = 0; carry = 0;
      set('rec');
      ctx = new AudioContext(); // created inside the tap: iOS only lets a gesture start audio
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      } catch (e) { ctx.close(); ctx = null; set('idle'); onError(e.name === 'NotAllowedError' ? 'microphone permission denied' : e.message); return; }
      if (state !== 'rec') { stream.getTracks().forEach(t => t.stop()); return; } // stopped while the permission prompt was up
      await ctx.resume();
      const src = ctx.createMediaStreamSource(stream);
      node = ctx.createScriptProcessor(4096, 1, 1); // shortcut: deprecated but works everywhere incl. iOS; AudioWorklet if it ever goes
      node.onaudioprocess = (e) => push(e.inputBuffer.getChannelData(0), ctx.sampleRate);
      src.connect(node); node.connect(ctx.destination); // must reach the destination to run; it outputs silence
    },
    stop() {
      if (state !== 'rec') return;
      if (node) node.onaudioprocess = null;
      stream?.getTracks().forEach(t => t.stop());
      ctx?.close(); ctx = stream = node = null;
      if (len) cut(len);
      onLevel(0);
      set(pending ? 'busy' : 'idle');
    },
  };
}
