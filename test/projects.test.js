import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { EXCLUDES, loadProjects, checkSource, createMirror, iconFile } from '../lib/projects.js';
import { systemPromptFor } from '../lib/policy.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'projects-')));
const cfg = { ...loadConfig({ BOTS_HOME: `${tmp}/home`, BOTS_DATA: `${tmp}/data`, BOTS_SECRETS: `${tmp}/sec` }), serverHome: `${tmp}/u`, serverDir: tmp };
for (const d of ['home', 'data', 'sec', 'u/code/app', 'u/.ssh']) fs.mkdirSync(path.join(tmp, d), { recursive: true });

test('EXCLUDES covers secrets, credentials and build output', () => {
  for (const p of ['.env*', '*.env', 'secrets/', '.secrets/', '*.pem', '*.key', '*.p8', '*.p12', '*.mobileprovision', '*credentials*', 'service-account*.json',
    'GoogleService-Info.plist', 'google-services.json', 'id_rsa*', 'id_ed25519*', '.npmrc', '.netrc', '.git/', 'node_modules/', '*.tfstate*', '.claude/settings.local.json']) assert.ok(EXCLUDES.includes(p), p);
});

test('loadProjects: order, validation, missing file', () => {
  assert.equal(loadProjects(`${tmp}/home`).projects.size, 0);
  assert.equal(loadProjects(`${tmp}/home`).error, null);
  fs.writeFileSync(`${tmp}/home/_projects.json`, JSON.stringify({ first: { name: 'First', icon: 'first.png', paths: ['/x'] }, bad: { name: 'B', icon: '../x.png' }, Up: { name: 'U' }, second: { name: 'Second' } }));
  const r = loadProjects(`${tmp}/home`);
  assert.deepEqual([...r.projects.keys()], ['first', 'second']);
  assert.deepEqual(r.projects.get('second').paths, []);
  assert.match(r.error, /bad, Up/);
  assert.equal(iconFile(cfg, r.projects.get('first')), `${tmp}/home/_projects/first.png`);
  assert.equal(iconFile(cfg, r.projects.get('second')), null);
  fs.writeFileSync(`${tmp}/home/_projects.json`, '{nope');
  assert.equal(loadProjects(`${tmp}/home`).projects.size, 0);
  assert.ok(loadProjects(`${tmp}/home`).error);
});

test('checkSource refuses unsafe sources', () => {
  assert.equal(checkSource(cfg, `${tmp}/u/code/app`), `${tmp}/u/code/app`);
  for (const p of ['relative/dir', '/', '/home', cfg.serverHome, `${tmp}/nope`, `${tmp}/u/.ssh`, cfg.data, `${cfg.data}/x`, cfg.home, cfg.secrets, tmp]) {
    assert.throws(() => checkSource(cfg, p), p);
  }
  fs.symlinkSync(cfg.secrets, `${tmp}/u/link`);
  assert.throws(() => checkSource(cfg, `${tmp}/u/link`)); // resolved before the check
});

test('mirror syncs through sudo, shares a running sync, retries a failed one', async () => {
  const calls = [];
  let t = 1000, rsyncCode = 0;
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    await new Promise(r => setTimeout(r, 5));
    return { code: args[0] === 'rsync' ? rsyncCode : 0, stdout: '', stderr: 'boom' };
  };
  const logs = [];
  const m = createMirror({ cfg, exec, now: () => t, log: x => logs.push(x) });
  const p = { id: 'first', name: 'First', paths: [`${tmp}/u/code/app`, '/nope'] };
  fs.mkdirSync(`${cfg.data}/_mirror/first`, { recursive: true });
  const [a, b] = await Promise.all([m.ensure(p), m.ensure(p)]);
  assert.deepEqual([a, b], [true, true]);
  const rs = calls.filter(c => c[1] === 'rsync');
  assert.equal(rs.length, 1);
  assert.ok(rs[0].includes('--chown=root:botsp-first') && rs[0].includes('--chmod=D750,F640') && rs[0].includes('--delete-excluded') && rs[0].includes('--exclude=.env*'));
  assert.equal(rs[0].at(-2), `${tmp}/u/code/app/`);
  assert.equal(rs[0].at(-1), `${cfg.data}/_mirror/first/app/`);
  assert.ok(calls.some(c => c[1] === 'groupadd' && c.at(-1) === 'botsp-first'));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /\/nope: source is not a directory/); // one bad path does not stop the others
  const n = calls.length;
  t += 1000; await m.ensure(p);
  assert.ok(calls.length > n); // a failed sync is not "fresh"
  logs.length = 0; rsyncCode = 23;
  assert.equal(await m.ensure({ id: 'second', name: 'H', paths: [`${tmp}/u/code/app`] }), false); // failed, no old mirror
  assert.match(logs[0], /rsync: boom/);
});

test('mirror: a successful sync is not repeated within 10 minutes', async () => {
  let n = 0, t = 0;
  const m = createMirror({ cfg, exec: async (c, a) => { if (a[0] === 'rsync') n++; return { code: 0, stdout: '', stderr: '' }; }, now: () => t, log() {} });
  const p = { id: 'bob', name: 'Bob', paths: [`${tmp}/u/code/app`] };
  fs.mkdirSync(`${cfg.data}/_mirror/bob`, { recursive: true });
  await m.ensure(p); t += 599_000; await m.ensure(p); assert.equal(n, 1);
  t += 2_000; await m.ensure(p); assert.equal(n, 2);
});

test('system prompt names the project only when its mirror is mounted', () => {
  const bot = { name: 'x', preset: 'ops', instructions: 'I' };
  assert.ok(!systemPromptFor(bot, 'C').includes('Project'));
  assert.ok(!systemPromptFor(bot, 'C', { id: 'm', name: 'First', mirrored: false }).includes('Project'));
  assert.match(systemPromptFor(bot, 'C', { id: 'm', name: 'First', mirrored: true }), /Project First: a read-only copy of its source code is in \.\/project/);
});
