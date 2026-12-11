import { test } from 'node:test';
import assert from 'node:assert';
import { matches, nextRun, lastDue, parseEntry } from '../lib/schedule.js';

const AMS = 'Europe/Amsterdam';

test('daily 09:00 Amsterdam = 08:00 UTC in winter, 07:00 UTC in summer', () => {
  const t = { freq: 'daily', hour: 9, minute: 0 };
  assert.ok(matches(t, new Date('2026-11-21T08:00:00Z'), AMS));
  assert.ok(matches(t, new Date('2026-07-01T07:00:00Z'), AMS));
  assert.equal(nextRun(t, new Date('2026-11-21T08:00:00Z'), AMS), '2026-11-22T08:00:00.000Z');
});
test('weekly monday 07:30, monthly day 1, hourly :15', () => {
  // 2026-11-21 is Saturday
  assert.equal(nextRun({ freq: 'weekly', day: 1, hour: 7, minute: 30 }, new Date('2026-11-21T10:00:00Z'), AMS), '2026-11-23T06:30:00.000Z');
  assert.equal(nextRun({ freq: 'monthly', day: 1, hour: 12, minute: 0 }, new Date('2026-11-21T10:00:00Z'), AMS), '2026-12-01T11:00:00.000Z');
  assert.equal(nextRun({ freq: 'hourly', minute: 15 }, new Date('2026-11-21T10:20:00Z'), AMS), '2026-11-21T11:15:00.000Z');
});
test('nextRun works for half-hour offsets', () => {
  assert.equal(nextRun({ freq: 'daily', hour: 9, minute: 0 }, new Date('2026-12-05T00:00:00Z'), 'Asia/Kolkata'), '2026-12-05T03:30:00.000Z');
});
test('lastDue finds the latest missed run', () => {
  const t = { freq: 'daily', hour: 8, minute: 30 };
  const now = new Date('2026-12-05T10:00:00Z');
  assert.equal(lastDue(t, new Date('2026-12-03T00:00:00Z'), now, AMS).toISOString(), '2026-12-05T07:30:00.000Z');
  assert.equal(lastDue(t, new Date('2026-12-05T08:00:00Z'), now, AMS), null);
});
test('lastDue looks back at most 7 days', () => {
  const now = new Date('2026-12-05T10:00:00Z');
  const d = lastDue({ freq: 'weekly', day: 3, hour: 9, minute: 0 }, new Date('2026-11-01T00:00:00Z'), now, AMS);
  assert.equal(d.toISOString(), '2026-12-02T08:00:00.000Z');
  // Nov 25 is outside the 7-day window, Dec 25 is in the future
  assert.equal(lastDue({ freq: 'monthly', day: 25, hour: 9, minute: 0 }, new Date('2026-11-01T00:00:00Z'), now, AMS), null);
});
test('autumn DST: a repeated wall-clock time fires once', () => {
  const t = { freq: 'daily', hour: 2, minute: 30 };
  const first = nextRun(t, new Date('2026-10-24T12:00:00Z'), AMS);
  assert.equal(first, '2026-10-25T00:30:00.000Z');
  assert.equal(nextRun(t, new Date(first), AMS), '2026-10-26T01:30:00.000Z');
  assert.equal(lastDue(t, new Date(first), new Date('2026-10-25T10:00:00Z'), AMS), null);
});
test('parseEntry rejects bad input', () => {
  const ok = { freq: 'daily', time: '09:00', prompt: 'hi' };
  assert.deepEqual(parseEntry(ok), { freq: 'daily', hour: 9, minute: 0, day: null, prompt: 'hi' });
  const field = e => { try { parseEntry(e); } catch (x) { return x.field; } };
  assert.equal(field({ ...ok, time: '25:00' }), 'time');
  assert.equal(field({ ...ok, freq: 'monthly', day: 29 }), 'day');
  assert.equal(field({ ...ok, freq: 'weekly', day: 7 }), 'day');
  assert.equal(field({ ...ok, prompt: '' }), 'prompt');
  assert.equal(field({ ...ok, freq: 'yearly' }), 'freq');
});

test('every N days: calendar days from the anchor, DST-safe; parseEntry validates', () => {
  const t = parseEntry({ freq: 'daily', time: '08:30', every: 3, from: '2026-10-24', prompt: 'p' });
  assert.deepEqual([t.every, t.from], [3, '2026-10-24']);
  // Amsterdam leaves DST on 2026-10-25: 08:30 local is 06:30 UTC before, 07:30 UTC after
  assert.equal(nextRun(t, new Date('2026-10-24T10:00:00Z'), AMS), '2026-10-27T07:30:00.000Z');
  assert.ok(matches(t, new Date('2026-10-24T06:30:00Z'), AMS));
  assert.ok(!matches(t, new Date('2026-10-25T07:30:00Z'), AMS));
  assert.ok(matches(t, new Date('2026-10-30T07:30:00Z'), AMS));
  assert.equal(parseEntry({ freq: 'daily', time: '08:30', every: 4, prompt: 'p' }, '2026-12-05').from, '2026-12-05');
  for (const bad of [{ every: 1 }, { every: 32 }, { every: 2.5 }, { every: 2 }, { every: 2, from: '2026-13-40' }, { freq: 'weekly', day: 1, every: 2, from: '2026-12-05' }])
    assert.throws(() => parseEntry({ freq: 'daily', time: '08:30', prompt: 'p', ...bad }), e => !!e.field);
});
