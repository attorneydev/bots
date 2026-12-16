// Dictation: while the owner talks, the app sends 16 kHz mono PCM pieces (cut at pauses); each is transcribed locally with
// whisper.cpp (BOTS_WHISPER_BIN + BOTS_WHISPER_MODEL). Without both set, GET /api/dictation says unavailable and the mic stays hidden.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const RATE = 16000;
export const MAX_SEC = 30; // whisper's window; the app cuts well before it

export function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
// whisper encodes a 30 s window (1500 frames); a shorter -ac is ~2x+ faster but below ~8 s of context it makes whisper loop on short pieces
// ("Ask not. Ask not. ..." up to the token limit, measured on a 2.6 s piece), so pieces get at least 8 s (400) of context
export const audioCtx = (bytes) => Math.min(1500, Math.max(400, Math.ceil(bytes / 2 / RATE * 50) + 64));
const key = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
// A single word 3+ times in a row is a stutter/loop ("I, I, I"; two is real speech: "çok çok güzel"); a phrase (2+ words) twice or more in a
// row is a loop ("Whisper çok iyi çalışıyor. Whisper çok iyi çalışıyor."). Each collapses to its last copy.
export function dedupe(s) {
  const w = s.split(' '), k = w.map(key), out = [];
  for (let i = 0; i < w.length;) {
    let step = 1;
    for (let n = 1; n <= 24 && i + 2 * n <= w.length; n++) {
      let reps = 1;
      while (i + (reps + 1) * n <= w.length && k.slice(i, i + n).every((x, j) => x && x === k[i + reps * n + j])) reps++;
      if (reps >= (n === 1 ? 3 : 2)) { step = n * (reps - 1); break; } // drop all but the last copy: it is the one the text goes on from
    }
    if (step === 1) out.push(w[i]);
    i += step;
  }
  return out.join(' ').replace(/[,;]+$/, '');
}
// Standalone hesitation fillers (Turkish ıı/eee/hım/hmm/mm, English um/uh/erm), with any punctuation attached.
// Real words are kept: "e", "şey", "ah", "eh", "I", "him". Only the first dotless ı is Turkish; uppercase I needs a pair too.
const FILLER_RE = /^(?:[ıI]{2,}|[eE]{2,}|[hH][ıI]+[mM]+|[hH][mM]{2,}|[mM]{2,}|[uU][mM]+|[uU][hH]+|[eE][rR][mM])$/u;
const coreWord = (t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
function stripFillers(s) {
  const out = s.split(' ').filter(t => { const c = coreWord(t); return !(c && FILLER_RE.test(c)); }).join(' ')
    .replace(/^\s*,\s*/, '').replace(/\s+/g, ' ').trim();
  return out;
}
// drop whisper's non-speech tags ([BLANK_AUDIO], (music), ...), hesitation fillers, then its loops
export const clean = (s) => dedupe(stripFillers(s.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim()));

export function createDictationFeature({ cfg, run = promisify(execFile) }) {
  const bin = cfg.whisperBin, model = cfg.whisperModel, vad = cfg.whisperVad;
  const ready = () => !!(bin && model && fs.existsSync(bin) && fs.existsSync(model));
  let chain = Promise.resolve(); // one transcription at a time: the CPU is shared with the bots

  async function transcribe(pcm) {
    const file = path.join(os.tmpdir(), `bots-dictation-${crypto.randomBytes(6).toString('hex')}.wav`);
    fs.writeFileSync(file, wav(pcm), { mode: 0o600 });
    try {
      const args = ['-n', '10', bin, '-m', model, '-f', file, '-t', '4', '-ac', String(audioCtx(pcm.length)), '-l', cfg.dictationLang, '-nt', '-np', '-nf']; // -nf: no temperature fallback; on looping pieces ('Ask not. Ask not...') it retried up to 4x (28 s -> 7 s measured), same text on normal ones
      // no --prompt: whisper echoes it and continues it (whole phrases came out 2-3x); each piece is transcribed on its own
      if (vad && fs.existsSync(vad)) args.push('--vad', '-vm', vad, '-vsd', '300', '-vp', '200'); // Silero VAD skips silence/non-speech; an empty result stays ""
      const { stdout } = await run('nice', args, { timeout: 120_000, maxBuffer: 1 << 20 });
      return clean(stdout);
    } finally { fs.rmSync(file, { force: true }); }
  }

  return {
    name: 'dictation',
    async route(ctx) {
      if (ctx.seg[0] !== 'dictation' || ctx.seg.length !== 1) return false;
      if (ctx.method === 'GET') { ctx.send(200, { available: ready() }); return true; }
      if (!ready()) ctx.fail(404, 'dictation is not set up');
      const { pcm } = ctx.body;
      if (typeof pcm !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm)) ctx.fail(400, 'bad audio');
      const buf = Buffer.from(pcm, 'base64');
      if (buf.length % 2 || buf.length > RATE * 2 * MAX_SEC) ctx.fail(400, 'bad audio length');
      const job = chain.then(() => transcribe(buf));
      chain = job.catch(() => {});
      let text;
      try { text = await job; } catch (e) { console.error(`dictation: whisper failed: ${e.message.split('\n')[0]}`); ctx.fail(500, 'transcription failed'); }
      ctx.send(200, { text });
      return true;
    },
  };
}
