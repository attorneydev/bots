import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'bots-admin');

// Stub sudo: logs argv; for `find` optionally prints a leftover path. Never touches the system.
function setup(findOut, findSh) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  const log = path.join(d, 'log');
  const stub = path.join(d, 'sudo');
  fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> ${log}\n${findOut ? '[ "$1" = find ] && echo leftover\n' : ''}${findSh ? `[ "$1" = find ] && { ${findSh}; }\n` : ''}exit 0\n`, { mode: 0o755 });
  const home = path.join(d, 'home'), data = path.join(d, 'data');
  fs.mkdirSync(path.join(home, '_trash', 'a1'), { recursive: true });
  const userdb = path.join(d, 'users');
  fs.writeFileSync(userdb, 'bot-a1:x:900:900::/x:/bin/false\n');
  const env = { ...process.env, BOTS_SUDO: stub, BOTS_HOME: home, BOTS_DATA: data, BOTS_SECRETS: path.join(d, 'secrets'), BOTS_OPT: path.join(d, 'opt'), BOTS_USERDB: userdb };
  return { log, home, env };
}
const run = (env, ...a) => spawnSync('node', [bin, ...a], { env, encoding: 'utf8' });
const logged = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');

test('find output blocks userdel', () => {
  const t = setup(true);
  const r = run(t.env, 'purge', 'a1', '--yes');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bots-admin purge a1 --yes/);
  assert.ok(!logged(t.log).includes('userdel'));
  assert.ok(!fs.existsSync(path.join(t.home, '_trash', 'a1')));
});

test('retry after the find gate runs only find then userdel', () => {
  const t = setup(false);
  fs.rmSync(path.join(t.home, '_trash'), { recursive: true });
  const r = run(t.env, 'purge', 'a1', '--yes');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(logged(t.log).trim().split('\n').map(l => l.split(' ')[0]).join(','), 'find,userdel');
});

const noTrash = (t) => fs.rmSync(path.join(t.home, '_trash'), { recursive: true });

test('find exit 1 with only Permission denied stderr and no stdout still runs userdel', () => {
  const t = setup(false, 'echo "find: /tmp/x/y: Permission denied" >&2; exit 1');
  noTrash(t);
  const r = run(t.env, 'purge', 'a1', '--yes');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Permission denied/); // tolerated lines are shown
  assert.ok(logged(t.log).includes('userdel'));
});

test('find stderr with trailing text after Permission denied is not tolerated', () => {
  const t = setup(false, 'echo "find: /tmp/x: Permission denied (weird)" >&2; exit 1');
  noTrash(t);
  assert.equal(run(t.env, 'purge', 'a1', '--yes').status, 1);
  assert.ok(!logged(t.log).includes('userdel'));
});

test('find runs with LC_ALL=C', () => {
  const t = setup(false, 'echo "LC=$LC_ALL" >> "$0.lc"');
  noTrash(t);
  run({ ...t.env, LC_ALL: 'tr_TR.UTF-8' }, 'purge', 'a1', '--yes');
  assert.match(fs.readFileSync(path.join(path.dirname(t.log), 'sudo.lc'), 'utf8'), /LC=C/);
});

test('find exit 1 with other stderr blocks userdel', () => {
  const t = setup(false, 'echo "find: /tmp/x: Permission denied" >&2; echo "find: /tmp/y: No such file or directory" >&2; exit 1');
  noTrash(t);
  const r = run(t.env, 'purge', 'a1', '--yes');
  assert.equal(r.status, 1);
  assert.ok(!logged(t.log).includes('userdel'));
});

test('find with stdout blocks userdel even when stderr is only Permission denied', () => {
  const t = setup(false, 'echo /tmp/mine; echo "find: /tmp/x: Permission denied" >&2; exit 1');
  noTrash(t);
  const r = run(t.env, 'purge', 'a1', '--yes');
  assert.equal(r.status, 1);
  assert.ok(!logged(t.log).includes('userdel'));
});

test('create with bad preset runs no privileged step', () => {
  const t = setup(false);
  const r = run(t.env, 'create', 'b1', '--description', 'x', '--preset', 'browser');
  assert.equal(r.status, 1);
  assert.equal(logged(t.log), '');
});

test('purge of a live bot is refused before any sudo step', () => {
  const t = setup(false);
  fs.mkdirSync(path.join(t.home, 'a1'));
  fs.rmSync(path.join(t.home, '_trash'), { recursive: true });
  const r = run(t.env, 'purge', 'a1', '--yes');
  assert.equal(r.status, 1);
  assert.equal(logged(t.log), '');
});

const addUser = (t) => fs.appendFileSync(t.env.BOTS_USERDB, 'bot-builder:x:901:901::/x:/bin/false\n');

test('init --dry-run: full creation without the user, only install -d steps with it', () => {
  const t = setup(false);
  const r = run(t.env, 'init', '--dry-run');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /useradd .*bot-builder/);
  addUser(t);
  const r2 = run(t.env, 'init', '--dry-run'); // user without definition: half-finished creation is completed
  assert.ok(!r2.stdout.includes('useradd'));
  assert.equal(r2.stdout.split('\n').filter(l => l.startsWith('+ sudo install -d') && l.includes('builder')).length, 4);
});

test('init restores a trashed builder instead of creating a second one (dry-run and real)', () => {
  const t = setup(false);
  addUser(t);
  const tr = path.join(t.home, '_trash', 'builder');
  fs.mkdirSync(tr);
  fs.writeFileSync(path.join(tr, '.trashed-at'), 'x');
  assert.match(run(t.env, 'init', '--dry-run').stdout, /restore .*_trash\/builder/);
  assert.ok(fs.existsSync(tr)); // dry-run changes nothing
  assert.equal(run(t.env, 'init').status, 0);
  assert.ok(!fs.existsSync(tr));
  assert.ok(!fs.existsSync(path.join(t.home, 'builder', '.trashed-at')));
  assert.ok(fs.existsSync(path.join(t.home, 'builder', 'CLAUDE.md')));
});

test('init writes the builder files from the templates, refreshes them, and creates the user once', () => {
  const t = setup(false);
  const tplDir = path.join(path.dirname(bin), '..', 'templates', 'builder');
  assert.equal(run(t.env, 'init').status, 0);
  const d = path.join(t.home, 'builder');
  for (const f of ['bot.json', 'CLAUDE.md']) assert.equal(fs.readFileSync(path.join(d, f), 'utf8'), fs.readFileSync(path.join(tplDir, f), 'utf8'));
  addUser(t); // the stub sudo does not really create the user
  fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'stale');
  assert.equal(run(t.env, 'init').status, 0);
  assert.equal(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), fs.readFileSync(path.join(tplDir, 'CLAUDE.md'), 'utf8'));
  assert.equal(logged(t.log).split('\n').filter(l => l.startsWith('useradd') && l.includes('bot-builder')).length, 1);
});
