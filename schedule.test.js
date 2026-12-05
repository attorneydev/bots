import { test } from 'node:test';
import assert from 'node:assert';
process.env.BOTS_TZ = 'Europe/Amsterdam';
const { matches, nextRun } = await import('./server.js');

test('daily 09:00 Amsterdam = 08:00 UTC in winter, 07:00 UTC in summer', () => {
  const t = { freq: 'daily', hour: 9, minute: 0 };
  assert.ok(matches(t, new Date('2026-11-21T08:00:00Z')));
  assert.ok(matches(t, new Date('2026-07-01T07:00:00Z')));
  assert.equal(nextRun(t, new Date('2026-11-21T08:00:00Z')), '2026-11-22T08:00:00.000Z');
});
test('weekly monday 07:30, monthly day 1, hourly :15', () => {
  // 2026-11-21 is Saturday
  assert.equal(nextRun({ freq: 'weekly', day: 1, hour: 7, minute: 30 }, new Date('2026-11-21T10:00:00Z')), '2026-11-23T06:30:00.000Z');
  assert.equal(nextRun({ freq: 'monthly', day: 1, hour: 12, minute: 0 }, new Date('2026-11-21T10:00:00Z')), '2026-12-01T11:00:00.000Z');
  assert.equal(nextRun({ freq: 'hourly', minute: 15 }, new Date('2026-11-21T10:20:00Z')), '2026-11-21T11:15:00.000Z');
});
