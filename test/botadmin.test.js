import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { createBotAdminFeature } from '../lib/botadmin.js';
import { createSteps, trashSteps, purgeSteps, purgeFindStep, purgeUserdelStep } from '../lib/admin.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'badm-'));

function setup({ failOn, failOnce, find } = {}) {
  const root = tmp();
  const cfg = { ...loadConfig({ BOTS_HOME: path.join(root, 'h'), BOTS_DATA: path.join(root, 'd'), BOTS_SECRETS: path.join(root, 's'), BOTS_OPT: '/o' }) };
  fs.mkdirSync(path.join(cfg.home, 'builder'), { recursive: true });
  fs.mkdirSync(cfg.ctlDir, { recursive: true });
  fs.mkdirSync(cfg.serverDir, { recursive: true });
  const userdb = path.join(root, 'passwd');
  fs.writeFileSync(userdb, 'bot-ghost:x:1:1::/x:/bin/false\n');
  const calls = [];
  let reloads = 0;
  const dropped = [];
  const notes = [];
  let gate = 0;
  const exec = async (cmd, argv) => {
    calls.push(argv);
    gate++;
    if (gate > 1 && concurrent.on) { concurrent.max = Math.max(concurrent.max, ++concurrent.cur); await new Promise(r => setTimeout(r, 5)); concurrent.cur--; }
    if (argv[0] === 'useradd') fs.appendFileSync(userdb, `bot-${argv.at(-1).slice(4)}:x:2:2::/x:/bin/false\n`);
    if (argv[0] === 'userdel') fs.writeFileSync(userdb, fs.readFileSync(userdb, 'utf8').split('\n').filter(l => !l.startsWith(`${argv[1]}:`)).join('\n'));
    if (failOnce && argv[0] === failOnce) { failOnce = null; return { code: 1, stdout: '', stderr: 'boom\nmore' }; }
    if (failOn && argv[0] === failOn) return { code: 1, stdout: '', stderr: 'boom\nmore' };
    if (argv[0] === 'env') return find ?? { code: 0, stdout: '', stderr: '' };
    if (argv[0] === 'pkill') return { code: 1, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const concurrent = { on: false, cur: 0, max: 0 };
  const engine = { names: () => fs.readdirSync(cfg.home).filter(n => !n.startsWith('_')), reload: () => { reloads++; }, dropWaiting: n => dropped.push(n), notify: (b, t) => notes.push([b, t]) };
  const t = new Date('2026-12-06T12:00:00Z');
  const f = createBotAdminFeature({ cfg, engine, exec, now: () => t, userdb });
  const call = async (method, seg, body = {}) => {
    let out = null;
    const ctx = { method, seg, body, send: (code, data) => { out = { code, data }; }, fail: (s, m) => { throw Object.assign(new Error(m), { status: s }); } };
    try { const h = await f.route(ctx); if (!h) return 'unhandled'; } catch (e) { return { code: e.status, data: { error: e.message } }; }
    return out;
  };
  return { cfg, f, calls, call, notes, reloads: () => reloads, dropped, userdb, concurrent };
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

test('create: preset may be omitted (ops) or legacy research (ops)', async () => {
  for (const [n, p] of [['a1', undefined], ['a2', 'research']]) {
    const s = setup();
    const b = body({ name: n }); if (p) b.preset = p; else delete b.preset;
    assert.equal((await s.call('POST', ['bots'], b)).code, 201);
    assert.ok(!('preset' in JSON.parse(fs.readFileSync(path.join(s.cfg.home, n, 'bot.json'), 'utf8'))) || p === 'research');
  }
});

test('create: rejects bad input without running anything', async () => {
  const s = setup();
  for (const b of [body({ priority: true }), body({ commands: [] }), body({ extra: 1 }), body({ preset: 'draft' }), body({ preset: 'sre' }), body({ maintainer: true }), body({ preset: 'sre', maintainer: true }), body({ name: 'A!' }),
    body({ name: '../x' }), body({ name: '_trash' }), body({ name: 'a/b' }), body({ description: 'x'.repeat(300) }), body({ instructions: 'x'.repeat(20001) }), body({ instructions: 5 }), body({ description: '' }), body({ timeoutMin: 999 })]) {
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
  assert.deepEqual(s.dropped, ['a1']); // waiting runs of the trashed bot are dropped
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
  assert.equal(await s.call('POST', ['bots', 'x', 'purge']), 'unhandled');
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

test('auto purge: only expired bots (by marker), failure notifies', async () => {
  const s = setup();
  const T = path.join(s.cfg.home, '_trash');
  for (const n of ['old', 'new']) fs.mkdirSync(path.join(T, n), { recursive: true });
  fs.writeFileSync(path.join(T, 'old', '.trashed-at'), '2026-11-20T00:00:00Z');
  fs.writeFileSync(path.join(T, 'new', '.trashed-at'), '2026-12-05T00:00:00Z');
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

test('hostile URL segments are 404 on trash, restore and purge and run nothing', async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 'a1'), { recursive: true });
  for (const seg of ['..', '_trash', 'a/b', '../a1', '.', '', 'A1', 'a1\n', '__proto__']) {
    for (const r of [['bots', seg, 'trash'], ['trash', seg, 'restore'], ['trash', seg, 'purge']]) {
      assert.equal((await s.call('POST', r, { confirm: seg })).code, 404, r.join('|'));
    }
  }
  assert.deepEqual(s.calls, []);
});

test('create: a step that fails midway is rolled back and the same create then succeeds', async () => {
  const s = setup({ failOnce: 'install' });
  const r = await s.call('POST', ['bots'], body());
  assert.deepEqual(r, { code: 500, data: { error: 'boom' } });
  assert.ok(s.calls.some(a => a[0] === 'rm' && a.includes(`${s.cfg.data}/a1`)));
  assert.ok(s.calls.some(a => a[0] === 'userdel' && a[1] === 'bot-a1'));
  assert.equal((await s.call('POST', ['bots'], body())).code, 201);
});

test('auto purge never touches a bot that is also active (both dirs present): zero exec', async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.cfg.home, 'x1'));
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 'x1'), { recursive: true });
  fs.writeFileSync(path.join(s.cfg.home, '_trash', 'x1', '.trashed-at'), '2026-11-01T00:00:00Z');
  await s.f.autoPurge(); await s.f.autoPurge();
  assert.deepEqual(s.calls, []);
  assert.ok(fs.existsSync(path.join(s.cfg.home, 'x1')));
  assert.equal(s.notes.length, 1); // once per bot
});

test('trashed bot without a valid marker: 7 days count from now, marker is written', async () => {
  const s = setup();
  const T = path.join(s.cfg.home, '_trash');
  for (const n of ['nomark', 'bad']) fs.mkdirSync(path.join(T, n), { recursive: true });
  fs.writeFileSync(path.join(T, 'bad', '.trashed-at'), '1');
  const old = new Date('2026-09-01T00:00:00Z');
  fs.utimesSync(path.join(T, 'nomark'), old, old);
  await s.f.autoPurge();
  assert.deepEqual(s.calls, []);
  const l = (await s.call('GET', ['trash'])).data;
  for (const b of l) assert.equal(b.trashedAt, '2026-12-06T12:00:00.000Z');
  assert.equal(fs.readFileSync(path.join(T, 'bad', '.trashed-at'), 'utf8'), '2026-12-06T12:00:00.000Z');
});

test('trash: a marker write failure moves nothing, reloads, and the reply has no server path', async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.cfg.home, 'a1'));
  fs.mkdirSync(path.join(s.cfg.home, 'a1', '.trashed-at')); // a directory: the marker write fails
  const r = await s.call('POST', ['bots', 'a1', 'trash']);
  assert.equal(r.code, undefined); // no status: http.js logs it and replies a generic 500
  assert.ok(fs.existsSync(path.join(s.cfg.home, 'a1')));
  assert.equal(s.reloads(), 1);
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 'a1'), { recursive: true });
  const c = await s.call('POST', ['bots', 'a1', 'trash']);
  assert.deepEqual(c, { code: 409, data: { error: 'a1 is already in the trash' } });
  fs.rmSync(path.join(s.cfg.home, '_trash', 'a1'), { recursive: true });
  fs.rmSync(path.join(s.cfg.home, 'a1', '.trashed-at'), { recursive: true });
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 'a1'), { recursive: true });
  assert.equal((await s.call('POST', ['trash', 'a1', 'restore'])).data.error, 'a1 already exists');
});

test('purge 409: capped paths with count, find failure says so, auto purge notifies once with the command', async () => {
  const many = Array.from({ length: 120 }, (_, i) => `/tmp/f${i}`).join('\n');
  const s = setup({ find: { code: 0, stdout: many, stderr: '' } });
  fs.mkdirSync(path.join(s.cfg.home, '_trash', 'a1'), { recursive: true });
  const r = await s.call('POST', ['trash', 'a1', 'purge'], { confirm: 'a1' });
  assert.equal(r.data.paths.length, 50); assert.equal(r.data.count, 120);
  const f = setup({ find: { code: 1, stdout: '', stderr: 'find: gone: No such file or directory\n' } });
  fs.mkdirSync(path.join(f.cfg.home, '_trash', 'a1'), { recursive: true });
  const r2 = await f.call('POST', ['trash', 'a1', 'purge'], { confirm: 'a1' });
  assert.equal(r2.code, 409);
  assert.match(r2.data.error, /find failed \(find: gone: No such file or directory\)/);
  assert.match(r2.data.error, /bots-admin purge a1 --yes/);
  const g = setup({ find: { code: 0, stdout: '/tmp/x\n', stderr: '' } });
  fs.mkdirSync(path.join(g.cfg.home, '_trash', 'a1'), { recursive: true });
  fs.writeFileSync(path.join(g.cfg.home, '_trash', 'a1', '.trashed-at'), '2026-11-20T00:00:00Z');
  await g.f.autoPurge();
  assert.equal(g.notes.length, 1);
  assert.match(g.notes[0][1], /files still owned.*bots-admin purge a1 --yes/);
});

test('create: a failing local write is rolled back like a failing step', async () => {
  const s = setup();
  const real = fs.writeFileSync;
  const m = test.mock.method(fs, 'writeFileSync', (p, ...a) => { if (String(p).endsWith('CLAUDE.md')) throw new Error('disk full'); return real(p, ...a); });
  let r;
  try { r = await s.call('POST', ['bots'], body()); } finally { m.mock.restore(); }
  assert.equal(r.code, undefined); // not an HTTP error with a status: the caller's 500 path
  assert.ok(!fs.existsSync(path.join(s.cfg.home, 'a1')));
  assert.ok(s.calls.some(a => a[0] === 'userdel' && a[1] === 'bot-a1'));
  assert.equal((await s.call('POST', ['bots'], body())).code, 201);
});

test('sre bots: API cannot create them or trash, restore or purge them', async () => {
  const s = setup();
  assert.equal((await s.call('POST', ['bots'], body({ preset: 'sre' }))).code, 400);
  for (const [dir, n] of [[s.cfg.home, 'oncall'], [path.join(s.cfg.home, '_trash'), 'oncall2']]) {
    fs.mkdirSync(path.join(dir, n), { recursive: true });
    fs.writeFileSync(path.join(dir, n, 'bot.json'), JSON.stringify({ description: 'd', preset: 'sre' }));
  }
  const deny = { code: 403, data: { error: 'operator-managed bot' } };
  assert.deepEqual(await s.call('POST', ['bots', 'oncall', 'trash']), deny);
  assert.deepEqual(await s.call('POST', ['trash', 'oncall2', 'restore']), deny);
  assert.deepEqual(await s.call('POST', ['trash', 'oncall2', 'purge'], { confirm: 'oncall2' }), deny);
  assert.deepEqual(s.calls, []);
  assert.ok(fs.existsSync(path.join(s.cfg.home, 'oncall')));
});

test('operator-managed: unreadable bot.json without a bot user is refused, with a bot user it is not; auto purge skips sre', async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.cfg.home, 'broken'));
  fs.writeFileSync(path.join(s.cfg.home, 'broken', 'bot.json'), '{ not json');
  assert.deepEqual(await s.call('POST', ['bots', 'broken', 'trash']), { code: 403, data: { error: 'operator-managed bot' } });
  assert.deepEqual(s.calls, []);
  fs.mkdirSync(path.join(s.cfg.home, 'ghost'));
  fs.writeFileSync(path.join(s.cfg.home, 'ghost', 'bot.json'), '{ not json'); // bot-ghost exists in the test userdb
  assert.equal((await s.call('POST', ['bots', 'ghost', 'trash'])).code, 200);
  const t = path.join(s.cfg.home, '_trash', 'oncall');
  fs.mkdirSync(t, { recursive: true });
  fs.writeFileSync(path.join(t, 'bot.json'), JSON.stringify({ description: 'd', preset: 'sre' }));
  fs.writeFileSync(path.join(t, '.trashed-at'), '2020-01-01T00:00:00.000Z');
  s.calls.length = 0;
  await s.f.autoPurge();
  assert.ok(!s.calls.some(c => c.join(' ').includes('oncall')));
  assert.ok(fs.existsSync(t));
});

test('instructions: read, write atomically, sre is read-only, unknown bot 404', async () => {
  const s = setup();
  await s.call('POST', ['bots'], body());
  assert.deepEqual(await s.call('GET', ['bots', 'a1', 'instructions']), { code: 200, data: { text: 'hi', editable: true } });
  assert.deepEqual(await s.call('POST', ['bots', 'a1', 'instructions'], { text: 'new goal' }), { code: 200, data: { ok: true } });
  assert.equal(fs.readFileSync(path.join(s.cfg.home, 'a1', 'CLAUDE.md'), 'utf8'), 'new goal');
  assert.equal(s.reloads(), 2);
  assert.equal((await s.call('POST', ['bots', 'a1', 'instructions'], { text: 'x'.repeat(20001) })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'instructions'], {})).code, 400);
  assert.equal((await s.call('GET', ['bots', 'nope', 'instructions'])).code, 404);
  assert.equal((await s.call('GET', ['bots', '..', 'instructions'])).code, 404);
  fs.mkdirSync(path.join(s.cfg.home, 'sre'));
  fs.writeFileSync(path.join(s.cfg.home, 'sre', 'bot.json'), '{"preset":"sre"}');
  fs.writeFileSync(path.join(s.cfg.home, 'sre', 'CLAUDE.md'), 'ops');
  assert.deepEqual(await s.call('GET', ['bots', 'sre', 'instructions']), { code: 200, data: { text: 'ops', editable: false } });
  assert.equal((await s.call('POST', ['bots', 'sre', 'instructions'], { text: 'x' })).code, 403);
  assert.equal(fs.readFileSync(path.join(s.cfg.home, 'sre', 'CLAUDE.md'), 'utf8'), 'ops');
});

test('settings: name, model, effort; empty removes, keeps other keys, sre 403, unknown 404', async () => {
  const s = setup();
  await s.call('POST', ['bots'], body());
  const file = path.join(s.cfg.home, 'a1', 'bot.json');
  assert.deepEqual(await s.call('POST', ['bots', 'a1', 'settings'], { displayName: 'Mail Asistanı' }), { code: 200, data: { ok: true } });
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(j.displayName, 'Mail Asistanı'); assert.equal(j.description, 'd'); assert.equal(j.preset, 'ops');
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { displayName: 'x'.repeat(41) })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { displayName: ' ' })).code, 200);
  const k = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal('displayName' in k, false); assert.equal(k.description, 'd');
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { model: 'sonnet', effort: 'high' })).code, 200);
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(m.model, 'sonnet'); assert.equal(m.effort, 'high');
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { model: 'opes' })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { effort: 'huge' })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { preset: 'sre' })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], {})).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { model: '' })).code, 200);
  assert.equal('model' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
  assert.equal((await s.call('POST', ['bots', 'nope', 'settings'], { displayName: 'a' })).code, 404);
  fs.mkdirSync(path.join(s.cfg.home, 'sre'));
  fs.writeFileSync(path.join(s.cfg.home, 'sre', 'bot.json'), '{"preset":"sre"}');
  assert.equal((await s.call('POST', ['bots', 'sre', 'settings'], { displayName: 'a' })).code, 403);
});

test('settings: primary/fallback selections validate, sync Claude fields, and reject disabled providers', async () => {
  const s = setup();
  await s.call('POST', ['bots'], body());
  const file = path.join(s.cfg.home, 'a1', 'bot.json');
  const primary = { providerId: 'claude', model: 'claude-sonnet-4-5', options: { effort: 'high', fallbackModel: 'haiku' } };
  assert.deepEqual(await s.call('POST', ['bots', 'a1', 'settings'], { primary }), { code: 200, data: { ok: true } });
  let j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(j.primary, primary);
  assert.equal(j.model, 'claude-sonnet-4-5'); // legacy Claude launch fields stay in step
  assert.equal(j.effort, 'high');
  assert.equal(j.fallbackModel, 'haiku');

  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { model: 'opus', effort: 'low' })).code, 200);
  j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(j.primary.model, 'opus');
  assert.equal(j.primary.options.effort, 'low');

  fs.writeFileSync(s.cfg.providersFile, JSON.stringify({
    codex: { vendor: 'openai', driver: 'codex', quotaPoolId: 'openai-codex', enabled: true, models: ['gpt-5-codex'] },
  }));
  const disabled = { providerId: 'codex', model: 'gpt-5-codex' };
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { primary: disabled })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { fallback: disabled })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { fallback: { providerId: 'claude', model: 'not-a-model' } })).code, 400);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { fallback: { providerId: 'claude', model: 'haiku' } })).code, 200);
  j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(j.fallback, { providerId: 'claude', model: 'haiku' });
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { fallback: null })).code, 200);
  assert.equal('fallback' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
  assert.equal((await s.call('POST', ['bots', 'a1', 'settings'], { primary: null })).code, 200);
  assert.equal('primary' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
});
