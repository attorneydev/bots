import test from 'node:test';
import assert from 'node:assert/strict';
import { cutPoint, isSilent } from '../public/dictate.js';

const R = 16000;
const tone = (n, amp) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 5));

test('no cut before 2.5 s', () => {
  assert.equal(cutPoint(tone(2 * R, 0.3), 2 * R), 0);
});

for (const amp of [0.3, 0.03]) {
  test(`cut at a pause once long enough (speech amplitude ${amp})`, () => {
    const b = tone(4 * R, amp); b.fill(0, 4 * R - 0.4 * R);
    assert.equal(cutPoint(b, 4 * R), 4 * R);
  });
}

test('no cut while speech goes on, until 8 s', () => {
  assert.equal(cutPoint(tone(5 * R, 0.03), 5 * R), 0);
});

test('at 8 s it cuts at the quietest moment of the last 2 s', () => {
  const b = tone(8 * R, 0.03); const q = 7 * R; b.fill(0, q, q + 320);
  assert.equal(cutPoint(b, 8 * R), q + 320);
});

test('silence is not sent, quiet speech is', () => {
  assert.equal(isSilent(new Float32Array(4 * R), 4 * R), true);
  assert.equal(isSilent(tone(4 * R, 0.03), 4 * R), false);
});

test('while a piece is in flight the next one waits for 5 s', () => {
  const b = tone(4 * R, 0.03); b.fill(0, 4 * R - 0.4 * R);
  assert.equal(cutPoint(b, 4 * R, true), 0);
  const c = tone(6 * R, 0.03); c.fill(0, 6 * R - 0.4 * R);
  assert.equal(cutPoint(c, 6 * R, true), 6 * R);
});
