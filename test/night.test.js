import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { createNightFeature } from '../lib/night.js';
import { sandboxProps } from '../lib/unit.js';

function mk({ presets = { ops: 'ops', ops2: 'ops', res: 'research' }, iso = '2026-12-06T00:30:00Z' } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'night-'));
  const cfg = loadConfig({ BOTS_DATA: d, BOTS_HOME: `${d}/h`, BOTS_SECRETS: `${d}/s`, BOTS_TZ: 'UTC' });
  const calls = [];
  const notes = [];
  const t = { v: new Date(iso) };
  const waiters = [];
  const exec = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'systemctl') return Promise.resolve({ code: 3, stdout: 'inactive', stderr: '' });
    return new Promise((res) => waiters.push(res));
  };
  const engine = { botDef: (b) => ({ preset: presets[b] }), notify: (b, x) => notes.push([b, x]) };
  const f = createNightFeature({ cfg, engine, exec, now: () => t.v });
  const add = (bot, command = 'echo hi') => f.ctl.night(bot, ['add'], { command });
  return { f, cfg, calls, notes, t, waiters, add };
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
    'systemd-run', '--wait', '--collect', '--quiet', '--unit', `bots-night-ops-${id}`, '--slice=agents.slice', '--uid=bot-ops', '--gid=bot-ops',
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
  test.mock.timers.reset();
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
  test.mock.timers.reset();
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
  test.mock.timers.reset();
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
