import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDictationFeature, wav, audioCtx, clean, MAX_SEC } from '../lib/dictation.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dict-'));
const bin = path.join(tmp, 'whisper-cli'), model = path.join(tmp, 'model.bin');
fs.writeFileSync(bin, ''); fs.writeFileSync(model, '');
const cfg = { whisperBin: bin, whisperModel: model, dictationLang: 'auto' };

function call(f, method, body) {
  const out = {};
  const ctx = { method, seg: ['dictation'], body, send: (code, data) => Object.assign(out, { code, data }),
    fail: (status, error) => { throw Object.assign(new Error(error), { status }); } };
  return f.route(ctx).then(() => out, (e) => ({ code: e.status, data: { error: e.message } }));
}

test('wav header describes 16 kHz mono 16-bit PCM', () => {
  const w = wav(Buffer.alloc(320));
  assert.equal(w.length, 364);
  assert.equal(w.toString('ascii', 0, 4), 'RIFF');
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.readUInt32LE(40), 320);
});

test('audio context follows the piece length and caps at the 30 s window', () => {
  assert.equal(audioCtx(16000 * 2 * 8), 464); // 8 s
  assert.equal(audioCtx(16000 * 2 * 40), 1500);
});

test('clean drops whisper tags and extra spaces', () => {
  assert.equal(clean(' [BLANK_AUDIO]\n merhaba  (music) dünya \n'), 'merhaba dünya');
  assert.equal(clean('for your country. I, I, I, I, I,'), 'for your country. I');
  assert.equal(clean('çok çok güzel, bu bu bu iş'), 'çok çok güzel, bu iş'); // a double is real speech, three or more is a stutter
});

test('GET reports availability; unavailable without a model', async () => {
  assert.deepEqual((await call(createDictationFeature({ cfg }), 'GET')).data, { available: true });
  const off = createDictationFeature({ cfg: { ...cfg, whisperModel: null } });
  assert.deepEqual((await call(off, 'GET')).data, { available: false });
  assert.equal((await call(off, 'POST', { pcm: 'AAAA' })).code, 404);
});

test('POST runs whisper on a wav with the piece-sized context, language and prompt, and returns clean text', async () => {
  let seen;
  const run = async (cmd, args) => {
    const file = args[args.indexOf('-f') + 1];
    seen = { cmd, args, wavLen: fs.statSync(file).size, file };
    return { stdout: ' Merhaba, bu bir test. [BLANK_AUDIO]\n' };
  };
  const f = createDictationFeature({ cfg: { ...cfg, dictationLang: 'tr' }, run });
  const pcm = Buffer.alloc(16000 * 2 * 2).toString('base64'); // 2 s
  const r = await call(f, 'POST', { pcm, prompt: 'önceki metin' });
  assert.deepEqual(r, { code: 200, data: { text: 'Merhaba, bu bir test.' } });
  assert.equal(seen.cmd, 'nice');
  assert.equal(seen.args[2], bin);
  assert.equal(seen.args[seen.args.indexOf('-ac') + 1], String(audioCtx(64000)));
  assert.equal(seen.args[seen.args.indexOf('-l') + 1], 'tr');
  assert.equal(seen.args[seen.args.indexOf('--prompt') + 1], 'önceki metin');
  assert.equal(seen.wavLen, 64044);
  assert.equal(fs.existsSync(seen.file), false, 'temp wav removed');
});

test('POST rejects bad or oversized audio and reports a failed run', async () => {
  const f = createDictationFeature({ cfg, run: async () => { throw new Error('boom'); } });
  assert.equal((await call(f, 'POST', { pcm: 'not base64!' })).code, 400);
  assert.equal((await call(f, 'POST', { pcm: Buffer.alloc(3).toString('base64') })).code, 400);
  assert.equal((await call(f, 'POST', { pcm: Buffer.alloc(16000 * 2 * MAX_SEC + 2).toString('base64') })).code, 400);
  assert.equal((await call(f, 'POST', { pcm: Buffer.alloc(320).toString('base64') })).code, 500);
});

test('pieces are transcribed one at a time, in order', async () => {
  const order = [];
  let active = 0, maxActive = 0;
  const run = async (_cmd, args) => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise(r => setTimeout(r, 20));
    order.push(args[args.indexOf('--prompt') + 1]);
    active--;
    return { stdout: 'x' };
  };
  const f = createDictationFeature({ cfg, run });
  const pcm = Buffer.alloc(320).toString('base64');
  await Promise.all(['a', 'b', 'c'].map(p => call(f, 'POST', { pcm, prompt: p })));
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ['a', 'b', 'c']);
});
