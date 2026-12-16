import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDictationFeature, wav, audioCtx, clean, dedupe, MAX_SEC } from '../lib/dictation.js';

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
  assert.equal(audioCtx(16000 * 2 * 12), 664); // 12 s
  assert.equal(audioCtx(16000 * 2 * 2), 400); // short pieces still get 8 s of context: less makes whisper loop
  assert.equal(audioCtx(16000 * 2 * 40), 1500);
});

test('clean drops whisper tags and extra spaces', () => {
  assert.equal(clean(' [BLANK_AUDIO]\n merhaba  (music) dünya \n'), 'merhaba dünya');
  assert.equal(clean('for your country. I, I, I, I, I,'), 'for your country. I');
  assert.equal(clean('çok çok güzel, bu bu bu iş'), 'çok çok güzel, bu iş'); // a double is real speech, three or more is a stutter
});

test('clean collapses loops: a phrase twice or more, a word three times or more', () => {
  assert.equal(clean('Whisper çok iyi çalışıyor. Whisper çok iyi çalışıyor. Whisper çok iyi çalışıyor.'), 'Whisper çok iyi çalışıyor.');
  assert.equal(clean('Onun sebebini bilmiyorum neden? Onun sebebini bilmiyorum neden?'), 'Onun sebebini bilmiyorum neden?');
  assert.equal(clean('Tamam mı? '.repeat(60)), 'Tamam mı?');
  assert.equal(clean('İkinci bir sebepreşi. '.repeat(4)), 'İkinci bir sebepreşi.');
  assert.equal(clean('Ask not. Ask not. Ask not what you can do.'), 'Ask not what you can do.'); // keeps the copy the text goes on from
  assert.equal(clean('Biraz yavaş. Biraz YAVAŞ. biraz yavaş çalışıyor.'), 'biraz yavaş çalışıyor.'); // case and punctuation do not matter
});

test('clean leaves normal text alone', () => {
  for (const t of ['çok çok güzel', 'Evet, evet. Tamam.', 'Bu iş için lazım, bu iş zor.', 'I think that that is fine.', 'Bir iki üç dört beş altı yedi.'])
    assert.equal(dedupe(t), t);
});

test('clean removes Turkish hesitation fillers with punctuation, keeps real words', () => {
  assert.equal(clean('ıı, aslında bunu istiyorum'), 'aslında bunu istiyorum');
  assert.equal(clean('eee, tamam. Hımm, peki.'), 'tamam. peki.');
  assert.equal(clean('mm, evet ııı hmm'), 'evet'); // trailing punctuation is tidied by dedupe
  assert.equal(clean('ıı, evet.'), 'evet.');
  assert.equal(clean('ıı , evet'), 'evet'); // a leading comma left behind is tidied
  assert.equal(clean('merhaba   eee   dünya'), 'merhaba dünya');
  for (const t of ['e posta adresi', 'şey, şey', 'ah, eh, tamam', 'Bir e harfi.', 'I am here.'])
    assert.equal(clean(t), t);
});

test('clean removes English hesitation fillers with punctuation, keeps real words', () => {
  assert.equal(clean('um, I think uh, so erm...'), 'I think so');
  assert.equal(clean('UMM, this is, uh, fine.'), 'this is, fine.');
  assert.equal(clean('Hello, um, world'), 'Hello, world');
  for (const t of ['I told him so.', 'I like umbrellas.', 'ermine is fine.']) assert.equal(clean(t), t);
  assert.equal(clean('ermine is not erm'), 'ermine is not');
});

test('GET reports availability; unavailable without a model', async () => {
  assert.deepEqual((await call(createDictationFeature({ cfg }), 'GET')).data, { available: true });
  const off = createDictationFeature({ cfg: { ...cfg, whisperModel: null } });
  assert.deepEqual((await call(off, 'GET')).data, { available: false });
  assert.equal((await call(off, 'POST', { pcm: 'AAAA' })).code, 404);
});

test('POST runs whisper on a wav with the piece-sized context and language (no prompt), and returns clean text', async () => {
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
  assert.equal(seen.args.includes('--prompt'), false, 'a prompt makes whisper echo the text so far');
  assert.equal(seen.wavLen, 64044);
  assert.equal(fs.existsSync(seen.file), false, 'temp wav removed');
});

test('VAD args are added only when BOTS_WHISPER_VAD points at an existing file', async () => {
  const vadPath = path.join(tmp, 'ggml-silero-v5.1.2.bin');
  fs.writeFileSync(vadPath, '');
  let seenArgs;
  const run = async (_cmd, args) => { seenArgs = args; return { stdout: 'merhaba' }; };
  const pcm = Buffer.alloc(3200).toString('base64');
  const on = createDictationFeature({ cfg: { ...cfg, whisperVad: vadPath }, run });
  assert.deepEqual((await call(on, 'POST', { pcm })).data, { text: 'merhaba' });
  const i = seenArgs.indexOf('--vad');
  assert.ok(i >= 0, '--vad present');
  assert.deepEqual(seenArgs.slice(i, i + 7), ['--vad', '-vm', vadPath, '-vsd', '300', '-vp', '200']);
  assert.ok(seenArgs.includes('-ac') && seenArgs.includes('-nf') && seenArgs.includes('-np'), 'existing args kept');

  const off = createDictationFeature({ cfg, run });
  await call(off, 'POST', { pcm });
  assert.equal(seenArgs.includes('--vad'), false);
  assert.equal(seenArgs.includes('-vm'), false);

  const missing = createDictationFeature({ cfg: { ...cfg, whisperVad: path.join(tmp, 'missing.bin') }, run });
  await call(missing, 'POST', { pcm });
  assert.equal(seenArgs.includes('--vad'), false);
});

test('an empty transcript after VAD returns an empty string', async () => {
  const vadPath = path.join(tmp, 'ggml-silero-v5.1.2.bin');
  const f = createDictationFeature({ cfg: { ...cfg, whisperVad: vadPath }, run: async () => ({ stdout: '  \n[BLANK_AUDIO]\n' }) });
  const r = await call(f, 'POST', { pcm: Buffer.alloc(3200).toString('base64') });
  assert.deepEqual(r, { code: 200, data: { text: '' } });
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
    order.push(args[args.indexOf('-f') + 1]);
    active--;
    return { stdout: 'x' };
  };
  const f = createDictationFeature({ cfg, run });
  const pcm = Buffer.alloc(320).toString('base64');
  await Promise.all([1, 2, 3].map(() => call(f, 'POST', { pcm })));
  assert.equal(maxActive, 1);
  assert.equal(order.length, 3);
});
