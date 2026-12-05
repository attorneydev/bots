import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScheduler } from '../lib/scheduler.js';
import { parseEntry } from '../lib/schedule.js';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

function setup(time, entry = { freq: 'daily', time: '08:30', prompt: 'go' }) {
  const dir = mkdtempSync(join(tmpdir(), 'sched-'));
  dirs.push(dir);
  const statePath = join(dir, 'scheduler.json');
  const clock = { t: new Date(time) };
  const calls = [];
  const mk = () => createScheduler({
    tz: 'Europe/Amsterdam',
    entries: () => [{ bot: 'b', entry: parseEntry(entry) }],
    submit: (bot, o) => calls.push([bot, o]),
    statePath,
    now: () => clock.t,
  });
  return { clock, calls, statePath, mk };
}

test('two ticks in the same minute submit once', () => {
  const s = setup('2026-12-05T07:30:05Z');
  const sc = s.mk();
  sc.tick();
  s.clock.t = new Date('2026-12-05T07:30:40Z');
  sc.tick();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.calls[0], ['b', { trigger: 'schedule', prompt: 'go' }]);
  assert.ok(JSON.parse(readFileSync(s.statePath, 'utf8')).lastTick.startsWith('2026-12-05T07:30'));
});

test('daily 08:30 fires at 07:30Z in December, not at 08:30Z', () => {
  const a = setup('2026-12-05T08:30:00Z');
  a.mk().tick();
  assert.equal(a.calls.length, 0);
  const b = setup('2026-12-05T07:30:00Z');
  b.mk().tick();
  assert.equal(b.calls.length, 1);
});

test('tick and catchUp survive a failing state write and entries()', () => {
  const s = setup('2026-12-05T07:30:00Z');
  const errs = [];
  const sc = createScheduler({
    tz: 'Europe/Amsterdam',
    entries: () => [{ bot: 'b', entry: parseEntry({ freq: 'daily', time: '08:30', prompt: 'go' }) }],
    submit: (bot) => s.calls.push(bot),
    statePath: join(s.statePath, 'missing', 'x.json'),
    now: () => s.clock.t,
    onError: (e) => errs.push(e),
  });
  assert.doesNotThrow(() => sc.tick());
  assert.doesNotThrow(() => sc.tick());
  assert.equal(s.calls.length, 1); // failed write must not re-fire the minute
  assert.equal(errs.length, 1);
  const bad = createScheduler({ tz: 'UTC', entries: () => { throw new Error('x'); }, submit() {}, statePath: s.statePath, now: () => s.clock.t, onError: (e) => errs.push(e) });
  assert.doesNotThrow(() => bad.tick());
  assert.doesNotThrow(() => bad.catchUp());
});

test('catchUp then tick in the same minute submits once', () => {
  const s = setup('2026-12-05T07:20:00Z');
  s.mk().tick(); // writes state
  s.clock.t = new Date('2026-12-05T07:30:10Z');
  const sc = s.mk();
  sc.catchUp();
  sc.tick();
  assert.equal(s.calls.length, 1);
});

test('catch-up after a 3-day gap submits once', () => {
  const s = setup('2026-12-01T12:00:00Z');
  s.mk().tick();
  s.clock.t = new Date('2026-12-04T12:00:00Z');
  const sc = s.mk();
  sc.catchUp();
  assert.equal(s.calls.length, 1);
  sc.tick();
  assert.equal(s.calls.length, 1);
});

test('no state file: no catch-up', () => {
  const s = setup('2026-12-05T12:00:00Z');
  s.mk().catchUp();
  assert.equal(s.calls.length, 0);
});

test('corrupt state file: no catch-up, no crash', () => {
  const s = setup('2026-12-05T12:00:00Z');
  writeFileSync(s.statePath, 'garbage');
  s.mk().catchUp();
  assert.equal(s.calls.length, 0);
});

test('a throwing submit does not stop other entries or the state write', () => {
  const s = setup('2026-12-05T07:30:00Z');
  const sc = createScheduler({
    tz: 'Europe/Amsterdam',
    entries: () => [{ bot: 'a', entry: parseEntry({ freq: 'hourly', time: '00:30', prompt: 'x' }) }, { bot: 'b', entry: parseEntry({ freq: 'hourly', time: '00:30', prompt: 'y' }) }],
    submit: (bot) => { s.calls.push(bot); if (bot === 'a') throw new Error('boom'); },
    statePath: s.statePath,
    now: () => s.clock.t,
  });
  sc.tick();
  assert.deepEqual(s.calls, ['a', 'b']);
  assert.ok(existsSync(s.statePath));
});
