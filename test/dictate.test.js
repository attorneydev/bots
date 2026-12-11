import test from 'node:test';
import assert from 'node:assert/strict';
import { cutPoint } from '../public/dictate.js';

const R = 16000;
const tone = (n, amp) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 5));

test('no cut before 6 s', () => {
  assert.equal(cutPoint(tone(5 * R, 0), 5 * R), 0);
});

test('cut at a pause once the piece is long enough', () => {
  const b = tone(8 * R, 0.3); b.fill(0, 8 * R - 0.4 * R);
  assert.equal(cutPoint(b, 8 * R), 8 * R);
});

test('no cut while speech goes on, until 20 s', () => {
  assert.equal(cutPoint(tone(12 * R, 0.3), 12 * R), 0);
});

test('at 20 s it cuts at the quietest moment of the last 3 s', () => {
  const b = tone(20 * R, 0.3); const q = 18.5 * R; b.fill(0, q, q + 320);
  assert.equal(cutPoint(b, 20 * R), q + 320);
});
