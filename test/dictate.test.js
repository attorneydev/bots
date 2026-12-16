import test from 'node:test';
import assert from 'node:assert/strict';
import { cutPoint, isSilent, joinPiece } from '../public/dictate.js';

const R = 16000;
const tone = (n, amp) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 5));

test('no cut before 4 s', () => {
  assert.equal(cutPoint(tone(3 * R, 0.3), 3 * R), 0);
});

test('the first piece cuts at a 300 ms pause after 1.5 s; later pieces keep the old rule', () => {
  const early = tone(1.4 * R, 0.03); early.fill(0, 1.4 * R - 0.3 * R);
  assert.equal(cutPoint(early, 1.4 * R, false, true), 0); // still before 1.5 s
  const b = tone(2 * R, 0.03); b.fill(0, 2 * R - 0.3 * R);
  assert.equal(cutPoint(b, 2 * R, false, true), 2 * R); // first piece, 300 ms pause
  assert.equal(cutPoint(b, 2 * R, false, false), 0); // later piece needs 4 s
  const short = tone(2 * R, 0.03); short.fill(0, 2 * R - 0.2 * R);
  assert.equal(cutPoint(short, 2 * R, false, true), 0); // 200 ms quiet is not enough for the first piece
  const forced = tone(12 * R, 0.03); const q = 11 * R; forced.fill(0, q, q + 320);
  assert.equal(cutPoint(forced, 12 * R, false, true), q + 320); // still always before 12 s
});

for (const amp of [0.3, 0.03]) {
  test(`cut at a pause once long enough (speech amplitude ${amp})`, () => {
    const b = tone(4 * R, amp); b.fill(0, 4 * R - 0.4 * R);
    assert.equal(cutPoint(b, 4 * R), 4 * R);
  });
}

test('no cut while speech goes on, until 12 s', () => {
  assert.equal(cutPoint(tone(11 * R, 0.03), 11 * R), 0);
});

test('at 12 s it cuts at the quietest moment of the last 2 s', () => {
  const b = tone(12 * R, 0.03); const q = 11 * R; b.fill(0, q, q + 320);
  assert.equal(cutPoint(b, 12 * R), q + 320);
});

test('silence is not sent, quiet speech is', () => {
  assert.equal(isSilent(new Float32Array(4 * R), 4 * R), true);
  assert.equal(isSilent(tone(4 * R, 0.03), 4 * R), false);
});

test('while a piece is in flight the next one waits for 6 s', () => {
  const b = tone(5 * R, 0.03); b.fill(0, 5 * R - 0.4 * R);
  assert.equal(cutPoint(b, 5 * R, true), 0);
  const c = tone(7 * R, 0.03); c.fill(0, 7 * R - 0.4 * R);
  assert.equal(cutPoint(c, 7 * R, true), 7 * R);
});

test('a piece that repeats the end of the text so far is dropped or trimmed', () => {
  assert.equal(joinPiece('', 'Merhaba dünya.'), 'Merhaba dünya.');
  assert.equal(joinPiece('Bugün hava çok güzel. Whisper çok iyi çalışıyor.', 'Whisper çok iyi çalışıyor.'), 'Bugün hava çok güzel. Whisper çok iyi çalışıyor.');
  assert.equal(joinPiece('Whisper çok iyi çalışıyor', 'çok iyi çalışıyor ama yavaş.'), 'Whisper çok iyi çalışıyor ama yavaş.');
  assert.equal(joinPiece('Tamam.', 'Tamam.'), 'Tamam. Tamam.'); // one word twice may be real
  assert.equal(joinPiece('Evet güzel.', 'Peki ya sen?'), 'Evet güzel. Peki ya sen?');
});
