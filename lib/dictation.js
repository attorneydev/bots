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
// whisper always encodes a 30 s window (1500 frames); a short piece only needs its own length plus a margin, which is ~2x faster
export const audioCtx = (bytes) => Math.min(1500, Math.ceil(bytes / 2 / RATE * 50) + 64);
// drop whisper's non-speech tags ([BLANK_AUDIO], (music), ...) and its stutter on clipped audio ("I, I, I, I")
export const clean = (s) => s.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ')
  .replace(/(?<![\p{L}\p{N}])([\p{L}\p{N}']+)(?:[,.]?\s+\1(?![\p{L}\p{N}])){2,}[,.]?/giu, '$1').trim();

export function createDictationFeature({ cfg, run = promisify(execFile) }) {
  const bin = cfg.whisperBin, model = cfg.whisperModel;
  const ready = () => !!(bin && model && fs.existsSync(bin) && fs.existsSync(model));
  let chain = Promise.resolve(); // one transcription at a time: the CPU is shared with the bots

  async function transcribe(pcm, prompt) {
    const file = path.join(os.tmpdir(), `bots-dictation-${crypto.randomBytes(6).toString('hex')}.wav`);
    fs.writeFileSync(file, wav(pcm), { mode: 0o600 });
    try {
      const args = ['-n', '10', bin, '-m', model, '-f', file, '-t', '4', '-ac', String(audioCtx(pcm.length)), '-l', cfg.dictationLang, '-nt', '-np', '-nf']; // -nf: no temperature fallback; on looping pieces ('Ask not. Ask not...') it retried up to 4x (28 s -> 7 s measured), same text on normal ones
      if (prompt) args.push('--prompt', prompt); // the text so far: keeps names and punctuation consistent across pieces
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
      const { pcm, prompt } = ctx.body;
      if (typeof pcm !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm)) ctx.fail(400, 'bad audio');
      const buf = Buffer.from(pcm, 'base64');
      if (buf.length % 2 || buf.length > RATE * 2 * MAX_SEC) ctx.fail(400, 'bad audio length');
      const job = chain.then(() => transcribe(buf, typeof prompt === 'string' ? prompt.slice(-200) : ''));
      chain = job.catch(() => {});
      let text;
      try { text = await job; } catch (e) { console.error(`dictation: whisper failed: ${e.message.split('\n')[0]}`); ctx.fail(500, 'transcription failed'); }
      ctx.send(200, { text });
      return true;
    },
  };
}
