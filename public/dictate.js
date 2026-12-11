// Dictation like a voice note: record until stop, cut the audio at pauses into pieces, and have the server transcribe each
// piece (whisper.cpp, lib/dictation.js) while the owner keeps talking. Text shows up piece by piece, in order.
const RATE = 16000;
const MIN_PIECE = 6 * RATE, MAX_PIECE = 20 * RATE; // cut after 6 s at the first pause, always before 20 s
const FRAME = 320; // 20 ms
const QUIET = 0.012, SILENT = 0.006; // RMS: a pause / a piece with no speech at all (not sent: whisper invents text for silence)

const rms = (a, from, to) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };

function toBase64(f32) {
  const i16 = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) i16[i] = Math.max(-1, Math.min(1, f32[i])) * 0x7fff;
  const u8 = new Uint8Array(i16.buffer);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

// Where to cut: at a pause near the end once the piece is long enough; at the quietest 20 ms of the last 3 s when it is too long.
export function cutPoint(buf, len) {
  if (len < MIN_PIECE) return 0;
  if (len - 15 * FRAME >= 0 && rms(buf, len - 15 * FRAME, len) < QUIET) return len; // 300 ms of quiet just now
  if (len < MAX_PIECE) return 0;
  let best = len, low = Infinity;
  for (let at = len - 3 * RATE; at + FRAME <= len; at += FRAME) { const v = rms(buf, at, at + FRAME); if (v < low) { low = v; best = at + FRAME; } }
  return best;
}

export function createDictation({ api, onText, onState, onError }) {
  let ctx = null, stream = null, node = null, buf = new Float32Array(MAX_PIECE + RATE), len = 0, carry = 0;
  let pieces = [], pending = 0, state = 'idle';
  const set = (s) => { state = s; onState(s); };
  const text = () => pieces.filter(Boolean).join(' ');

  function send(f32) {
    if (rms(f32, 0, f32.length) < SILENT) return;
    const i = pieces.push('') - 1;
    pending++;
    api('/dictation', { pcm: toBase64(f32), prompt: text().slice(-200) })
      .then(r => { pieces[i] = r.text || ''; onText(text()); })
      .catch(e => onError(e.message))
      .finally(() => { if (!--pending && state === 'busy') set('idle'); });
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
    const at = cutPoint(buf, len);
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
      set(pending ? 'busy' : 'idle');
    },
  };
}
