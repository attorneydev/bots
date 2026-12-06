import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { createBotAdminFeature } from '../lib/botadmin.js';
import { createSteps, trashSteps, purgeSteps, purgeFindStep, purgeUserdelStep } from '../lib/admin.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'badm-'));

function setup({ failOn, find } = {}) {
  const root = tmp();
  const cfg = { ...loadConfig({ BOTS_HOME: path.join(root, 'h'), BOTS_DATA: path.join(root, 'd'), BOTS_SECRETS: path.join(root, 's'), BOTS_OPT: '/o' }) };
  fs.mkdirSync(path.join(cfg.home, 'builder'), { recursive: true });
  fs.mkdirSync(cfg.ctlDir, { recursive: true });
  fs.mkdirSync(cfg.serverDir, { recursive: true });
  const userdb = path.join(root, 'passwd');
  fs.writeFileSync(userdb, 'bot-ghost:x:1:1::/x:/bin/false\n');
  const calls = [];
  let reloads = 0;
  const notes = [];
  let gate = 0;
  const exec = async (cmd, argv) => {
    calls.push(argv);
    gate++;
    if (gate > 1 && concurrent.on) { concurrent.max = Math.max(concurrent.max, ++concurrent.cur); await new Promise(r => setTimeout(r, 5)); concurrent.cur--; }
    if (failOn && argv[0] === failOn) return { code: 1, stdout: '', stderr: 'boom\nmore' };
    if (argv[0] === 'env') return find ?? { code: 0, stdout: '', stderr: '' };
    if (argv[0] === 'pkill') return { code: 1, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const concurrent = { on: false, cur: 0, max: 0 };
  const engine = { names: () => fs.readdirSync(cfg.home).filter(n => !n.startsWith('_')), reload: () => { reloads++; }, notify: (b, t) => notes.push([b, t]) };
  let t = new Date('2026-12-06T12:00:00Z');
  const f = createBotAdminFeature({ cfg, engine, exec, now: () => t, userdb });
  const call = async (method, seg, body = {}) => {
    let out = null;
    const ctx = { method, seg, body, send: (code, data) => { out = { code, data }; }, fail: (s, m) => { throw Object.assign(new Error(m), { status: s }); } };
    try { const h = await f.route(ctx); if (!h) return 'unhandled'; } catch (e) { return { code: e.status, data: { error: e.message } }; }
    return out;
  };
  return { cfg, f, calls, call, notes, reloads: () => reloads, userdb, concurrent, setNow: x => { t = x; } };
}
const body = (o = {}) => ({ name: 'a1', description: 'd', preset: 'ops', instructions: 'hi', ...o });

test('create: runs createSteps then writes bot.json + CLAUDE.md', async () => {
  const s = setup();
  const r = await s.call('POST', ['bots'], body({ model: 'opus' }));
  assert.deepEqual(r, { code: 201, data: { name: 'a1' } });
  assert.deepEqual(s.calls, createSteps(s.cfg, 'a1'));
  const dir = path.join(s.cfg.home, 'a1');
  assert.equal(fs.readFileSync(path.join(dir, 'bot.json'), 'utf8'), JSON.stringify({ description: 'd', preset: 'ops', model: 'opus' }, null, 2) + '\n');
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'hi');
  assert.equal(s.reloads(), 1);
});

test('create: rejects bad input without running anything', async () => {
  const s = setup();
  for (const b of [body({ priority: true }), body({ commands: [] }), body({ extra: 1 }), body({ preset: 'draft' }), body({ name: 'A!' }),
    body({ instructions: 'x'.repeat(20001) }), body({ instructions: 5 }), body({ description: '' }), body({ timeoutMin: 999 })]) {
    assert.equal((await s.call('POST', ['bots'], b)).code, 400, JSON.stringify(b).slice(0, 60));
  }
  assert.equal((await s.call('POST', ['bots'], body({ name: 'builder' }))).code, 409);
  assert.deepEqual(s.calls, []);
});

test('create: 409 for existing definition, trashed bot and linux user', async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.cfg.home, 'x1'));
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 't1'), { recursive: true });
  for (const n of ['x1', 't1', 'ghost']) assert.equal((await s.call('POST', ['bots'], body({ name: n }))).code, 409, n);
  assert.deepEqual(s.calls, []);
});

test('create: a failing step writes nothing and replies 500 with the first stderr line', async () => {
  const s = setup({ failOn: 'install' });
  const r = await s.call('POST', ['bots'], body());
  assert.deepEqual(r, { code: 500, data: { error: 'boom' } });
  assert.ok(!fs.existsSync(path.join(s.cfg.home, 'a1')));
  assert.equal(s.reloads(), 0);
});

test('trash / list / restore round trip', async () => {
  const s = setup();
  await s.call('POST', ['bots'], body());
  assert.equal((await s.call('POST', ['bots', 'builder', 'trash'])).code, 409);
  s.calls.length = 0;
  assert.deepEqual(await s.call('POST', ['bots', 'a1', 'trash']), { code: 200, data: { ok: true } });
  assert.deepEqual(s.calls, trashSteps(s.cfg, 'a1'));
  assert.ok(!fs.existsSync(path.join(s.cfg.home, 'a1')));
  const l = (await s.call('GET', ['trash'])).data;
  assert.equal(l.length, 1);
  assert.equal(l[0].name, 'a1'); assert.equal(l[0].description, 'd');
  assert.equal(Date.parse(l[0].purgeAt) - Date.parse(l[0].trashedAt), 7 * 86_400_000);
  assert.equal((await s.call('POST', ['trash', 'a1', 'restore'])).code, 200);
  assert.ok(fs.existsSync(path.join(s.cfg.home, 'a1', 'bot.json')));
  assert.ok(!fs.existsSync(path.join(s.cfg.home, 'a1', '.trashed-at')));
  assert.equal((await s.call('POST', ['trash', 'a1', 'restore'])).code, 404);
});

test('trash list: unreadable bot.json gives empty description', async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 'z1'), { recursive: true });
  assert.equal((await s.call('GET', ['trash'])).data[0].description, '');
});

test('purge: confirm required, full sequence in order, then userdel', async () => {
  const s = setup();
  await s.call('POST', ['bots'], body());
  await s.call('POST', ['bots', 'a1', 'trash']);
  s.calls.length = 0;
  assert.equal((await s.call('POST', ['trash', 'a1', 'purge'], { confirm: 'nope' })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'x', 'purge'])).data, undefined);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(await s.call('POST', ['trash', 'a1', 'purge'], { confirm: 'a1' }), { code: 200, data: { ok: true } });
  assert.deepEqual(s.calls, [...purgeSteps(s.cfg, 'a1'), ['env', 'LC_ALL=C', ...purgeFindStep(s.cfg, 'a1')], purgeUserdelStep('a1')]);
  assert.ok(!fs.existsSync(path.join(s.cfg.home, '_trash', 'a1')));
});

test('purge: find gate not clear keeps the user and lists paths', async () => {
  const s = setup({ find: { code: 0, stdout: '/tmp/x\n/tmp/y\n', stderr: '' } });
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 'a1'), { recursive: true });
  const r = await s.call('POST', ['trash', 'a1', 'purge'], { confirm: 'a1' });
  assert.equal(r.code, 409);
  assert.deepEqual(r.data.paths, ['/tmp/x', '/tmp/y']);
  assert.ok(!s.calls.some(a => a[0] === 'userdel'));
});

test('purge: a bot that is neither trashed nor a leftover user is 404; leftover user finishes', async () => {
  const s = setup();
  assert.equal((await s.call('POST', ['trash', 'nobody', 'purge'], { confirm: 'nobody' })).code, 404);
  assert.equal((await s.call('POST', ['trash', 'ghost', 'purge'], { confirm: 'ghost' })).code, 200);
  assert.deepEqual(s.calls, [['env', 'LC_ALL=C', ...purgeFindStep(s.cfg, 'ghost')], purgeUserdelStep('ghost')]);
});

test('auto purge: only expired bots (marker or mtime fallback), failure notifies', async () => {
  const s = setup();
  const T = path.join(s.cfg.home, '_trash');
  for (const n of ['old', 'new', 'nomark']) fs.mkdirSync(path.join(T, n), { recursive: true });
  fs.writeFileSync(path.join(T, 'old', '.trashed-at'), '2026-11-20T00:00:00Z');
  fs.writeFileSync(path.join(T, 'new', '.trashed-at'), '2026-12-05T00:00:00Z');
  const old = new Date('2026-11-01T00:00:00Z');
  fs.utimesSync(path.join(T, 'nomark'), old, old);
  await s.f.autoPurge();
  assert.deepEqual(fs.readdirSync(T), ['new']);
  assert.ok(s.calls.some(a => a[0] === 'userdel' && a[1] === 'bot-old'));
  assert.ok(!s.calls.some(a => a.includes('bot-new')));
  const f = setup({ failOn: 'rm' });
  fs.mkdirSync(path.join(f.cfg.home, '_trash', 'old'), { recursive: true });
  fs.writeFileSync(path.join(f.cfg.home, '_trash', 'old', '.trashed-at'), '2026-11-20T00:00:00Z');
  await f.f.autoPurge();
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0][1], /failed/);
});

test('admin operations run one at a time', async () => {
  const s = setup();
  s.concurrent.on = true;
  const rs = await Promise.all(['a1', 'a2', 'a3'].map(n => s.call('POST', ['bots'], body({ name: n }))));
  assert.deepEqual(rs.map(r => r.code), [201, 201, 201]);
  assert.equal(s.concurrent.max, 1);
});

test('start/close manage an unref-ed timer; other routes fall through', async () => {
  const s = setup();
  s.f.start(); s.f.close();
  assert.equal(await s.call('GET', ['state']), 'unhandled');
  assert.equal(await s.call('POST', ['bots', 'a1', 'pause']), 'unhandled');
});
