import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { createNightFeature } from '../lib/night.js';
import { sandboxProps } from '../lib/unit.js';

const dirs = [];
afterEach(() => { test.mock.timers.reset(); while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });

function mk({ paused = new Set(), presets = { ops: 'ops', ops2: 'ops', res: 'research' }, iso = '2026-12-06T00:30:00Z', tz = 'UTC', spawn } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'night-'));
  dirs.push(d);
  const cfg = loadConfig({ BOTS_DATA: d, BOTS_HOME: `${d}/h`, BOTS_SECRETS: `${d}/s`, BOTS_TZ: tz });
  const calls = [];
  const notes = [];
  const t = { v: new Date(iso) };
  const waiters = [];
  const sys = { out: 'inactive' };
  const exec = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'systemctl') return Promise.resolve({ code: sys.out === 'active' ? 0 : 3, stdout: sys.out, stderr: '' });
    if (spawn) return spawn();
    return new Promise((res) => waiters.push(res));
  };
  const engine = { isPaused: (b) => paused.has(b), botDef: (b) => (presets[b] ? { preset: presets[b] } : null), notify: (b, x) => notes.push([b, x]) };
  const f = createNightFeature({ cfg, engine, exec, now: () => t.v });
  const add = (bot, command = 'echo hi') => f.ctl.night(bot, ['add'], { command });
  return { f, cfg, calls, notes, t, waiters, add, sys, presets, paused };
}
const spawns = (m) => m.calls.filter((c) => c[0] === m.cfg.sudo);
const flush = () => new Promise((r) => setImmediate(r));

// the minute timer is driven through mock timers
async function minute(m, iso) {
  if (iso) m.t.v = new Date(iso);
  test.mock.timers.tick(60_000);
  await flush(); await flush();
}

test('refuses research bots, validates input, caps pending at 5', () => {
  const m = mk();
  assert.deepEqual(m.add('res'), { ok: false, error: 'night is only for ops bots' });
  assert.equal(m.add('ops', '').ok, false);
  assert.equal(m.add('ops', 'x'.repeat(2001)).ok, false);
  assert.equal(m.f.ctl.night('ops', ['add'], []).ok, false);
  for (let i = 0; i < 5; i++) assert.match(m.add('ops').id, /^[0-9a-f]{8}$/);
  assert.equal(m.add('ops').ok, false);
  assert.equal(m.f.ctl.night('ops', ['list'], {}).jobs.length, 5);
  assert.equal(fs.statSync(path.join(m.cfg.serverDir, 'night', 'ops.json')).mode & 0o777, 0o600);
});

test('window 01:00 inclusive to 06:00 exclusive; exact argv; notification', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk();
  await m.f.start();
  const { id } = m.add('ops', 'echo hi');
  await minute(m, '2026-12-06T00:59:00Z');
  assert.equal(spawns(m).length, 0);
  await minute(m, '2026-12-06T06:00:00Z');
  assert.equal(spawns(m).length, 0);
  await minute(m, '2026-12-06T01:00:00Z');
  assert.equal(spawns(m).length, 1);
  const data = `${m.cfg.data}/ops`;
  const props = [...sandboxProps({ bot: { name: 'ops' }, cfg: m.cfg }), `WorkingDirectory=${data}`, 'Nice=15', 'CPUWeight=20', 'RuntimeMaxSec=14400'].flatMap((p) => ['-p', p]);
  const env = [`HOME=${data}`, `PATH=${m.cfg.claudeBinDir}:${m.cfg.binDir}:/usr/bin:/bin`, 'LANG=C.UTF-8', 'TZ=UTC'].flatMap((e) => ['--setenv', e]);
  assert.deepEqual(spawns(m)[0], [m.cfg.sudo, [
    'systemd-run', '--wait', '--collect', '--quiet', '--expand-environment=no', '--unit', `bots-night-ops-${id}`, '--slice=agents.slice', '--uid=bot-ops', '--gid=bot-ops',
    ...props, ...env, '--', '/bin/sh', '-c', 'mkdir -p night && exec >"night/$1.log" 2>&1 && eval "$2"', 'sh', id, 'echo hi']]);
  assert.equal(m.f.ctl.night('ops', ['list'], {}).jobs[0].status, 'running');
  m.waiters[0]({ code: 7, stdout: '', stderr: '' });
  await flush();
  assert.deepEqual(m.notes, [['ops', `Night job ${id} of ops finished (exit 7). Log: night/${id}.log`]]);
  assert.equal(m.f.ctl.night('ops', ['list'], {}).jobs.length, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(m.cfg.serverDir, 'night', 'ops.json'), 'utf8'));
  assert.equal(saved[0].status, 'done');
  assert.equal(saved[0].exit, 7);
  m.f.close();
});

test('jobs of two bots run one after the other', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk();
  await m.f.start();
  m.add('ops'); m.t.v = new Date('2026-12-06T00:30:01Z'); m.add('ops2');
  await minute(m, '2026-12-06T01:00:00Z');
  await minute(m);
  assert.equal(spawns(m).length, 1);
  m.waiters[0]({ code: 0, stdout: '', stderr: '' });
  await flush();
  await minute(m);
  assert.equal(spawns(m).length, 2);
  assert.ok(spawns(m)[1][1].includes('--uid=bot-ops2'));
  m.f.close();
});

test('restart: running job with inactive unit becomes done with exit null', async () => {
  const m = mk();
  const { id } = m.add('ops');
  const file = path.join(m.cfg.serverDir, 'night', 'ops.json');
  const jobs = JSON.parse(fs.readFileSync(file, 'utf8'));
  jobs[0].status = 'running'; jobs[0].unit = `bots-night-ops-${id}`;
  fs.writeFileSync(file, JSON.stringify(jobs));
  test.mock.timers.enable({ apis: ['setInterval'] });
  await m.f.start();
  assert.deepEqual(m.calls[0], ['systemctl', ['is-active', `bots-night-ops-${id}.service`]]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved[0].status, 'done');
  assert.equal(saved[0].exit, null);
  assert.match(m.notes[0][1], /exit null/);
  m.f.close();
});

test('keeps only the 20 newest done jobs', () => {
  const m = mk();
  const file = path.join(m.cfg.serverDir, 'night', 'ops.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ id: `d${i}`, status: 'done', exit: 0 }))));
  m.add('ops');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.filter((j) => j.status === 'done').length, 20);
  assert.equal(saved.find((j) => j.status === 'done').id, 'd5');
});

test('a command with $HOME, ${X} and $$ reaches the argv unchanged', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk();
  await m.f.start();
  const cmd = 'X=1; echo $HOME ${X} $$ "${X%.mp4}"';
  m.add('ops', cmd);
  await minute(m, '2026-12-06T01:00:00Z');
  const a = spawns(m)[0][1];
  assert.equal(a[a.length - 1], cmd);
  assert.ok(a.indexOf('--expand-environment=no') < a.indexOf('--'));
  m.f.close();
});

test('window follows cfg.tz (Europe/Amsterdam)', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk({ tz: 'Europe/Amsterdam' });
  await m.f.start();
  m.add('ops');
  await minute(m, '2026-12-06T23:59:00Z');
  assert.equal(spawns(m).length, 0);
  await minute(m, '2026-12-07T05:00:00Z');
  assert.equal(spawns(m).length, 0);
  await minute(m, '2026-12-07T00:00:00Z');
  assert.equal(spawns(m).length, 1);
  m.f.close();
});

test('a pending job of a trashed or non-ops bot is closed without running', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk();
  await m.f.start();
  const { id } = m.add('ops');
  m.presets.ops = undefined;
  await minute(m, '2026-12-06T01:00:00Z');
  assert.equal(spawns(m).length, 0);
  assert.equal(m.f.ctl.night('ops', ['list'], {}).jobs.length, 0);
  assert.match(m.notes[0][1], new RegExp(`Night job ${id} of ops finished \\(exit null\\)`));
  m.f.close();
});

test('NUL in the command is refused; a spawn that throws closes the job with exit -1', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk({ spawn: () => { throw new Error('boom echo secret'); } });
  assert.equal(m.add('ops', 'echo a\0b').ok, false);
  await m.f.start();
  const { id } = m.add('ops');
  await minute(m, '2026-12-06T01:00:00Z');
  assert.equal(m.f.ctl.night('ops', ['list'], {}).jobs.length, 0);
  assert.deepEqual(m.notes, [['ops', `Night job ${id} of ops finished (exit -1). Log: night/${id}.log`]]);
  m.f.close();
});

test('restart with the unit still alive: queue waits, then job ends with exit null and the next starts', async () => {
  const m = mk();
  const a = m.add('ops');
  m.t.v = new Date('2026-12-06T00:30:01Z');
  m.add('ops2');
  const file = path.join(m.cfg.serverDir, 'night', 'ops.json');
  const jobs = JSON.parse(fs.readFileSync(file, 'utf8'));
  jobs[0].status = 'running'; jobs[0].unit = `bots-night-ops-${a.id}`; jobs[0].startedAt = '2026-12-06T00:30:00.000Z';
  fs.writeFileSync(file, JSON.stringify(jobs));
  m.sys.out = 'active';
  test.mock.timers.enable({ apis: ['setInterval'] });
  await m.f.start();
  await minute(m, '2026-12-06T01:00:00Z');
  await minute(m, '2026-12-06T01:01:00Z');
  assert.equal(spawns(m).length, 0);
  assert.equal(m.notes.length, 0);
  m.sys.out = 'inactive';
  await minute(m, '2026-12-06T01:02:00Z');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].exit, null);
  assert.equal(m.notes.length, 1);
  await minute(m, '2026-12-06T01:03:00Z');
  assert.equal(spawns(m).length, 1);
  assert.ok(spawns(m)[0][1].includes('--uid=bot-ops2'));
  m.f.close();
});

test('close() stops a tick that is waiting on systemctl', async () => {
  const m = mk({ iso: '2026-12-06T01:30:00Z' }); // inside the window: without the closed check the pending job would start
  const { id } = m.add('ops');
  const file = path.join(m.cfg.serverDir, 'night', 'ops.json');
  const jobs = JSON.parse(fs.readFileSync(file, 'utf8'));
  jobs[0].status = 'running'; jobs[0].unit = `bots-night-ops-${id}`; jobs[0].startedAt = '2026-12-06T00:30:00.000Z';
  fs.writeFileSync(file, JSON.stringify(jobs));
  m.sys.out = 'active';
  test.mock.timers.enable({ apis: ['setInterval'] });
  await m.f.start();
  m.add('ops2');
  m.sys.out = 'inactive';
  test.mock.timers.tick(60_000);
  m.f.close();
  await flush(); await flush();
  assert.equal(spawns(m).length, 0);
});

test('a paused bot (or all paused) keeps its job pending; it runs after unpause', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk();
  await m.f.start();
  m.add('ops');
  m.paused.add('ops');
  await minute(m, '2026-12-06T01:00:00Z');
  assert.equal(spawns(m).length, 0);
  assert.equal(m.f.ctl.night('ops', ['list'], {}).jobs[0].status, 'pending');
  m.paused.delete('ops');
  await minute(m, '2026-12-06T01:01:00Z');
  assert.equal(spawns(m).length, 1);
  m.f.close();
});

test('a paused bot does not block another bot\'s job', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk();
  await m.f.start();
  m.add('ops');
  m.t.v = new Date('2026-12-06T00:30:01Z');
  m.add('ops2');
  m.paused.add('ops');
  await minute(m, '2026-12-06T01:00:00Z');
  assert.equal(spawns(m).length, 1);
  assert.ok(spawns(m)[0][1].includes('--uid=bot-ops2'));
  m.f.close();
});

test('close() while a job runs: the job is not recorded as finished', async () => {
  test.mock.timers.enable({ apis: ['setInterval'] });
  const m = mk();
  await m.f.start();
  m.add('ops');
  await minute(m, '2026-12-06T01:00:00Z');
  m.f.close();
  m.waiters[0]({ code: -1, stdout: '', stderr: '' });
  await flush();
  assert.equal(m.notes.length, 0);
  assert.equal(m.f.ctl.night('ops', ['list'], {}).jobs[0].status, 'running');
});
