import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { handleCtl, createCtlServer, createNotifyLimiter } from '../lib/ctl.js';

const NOW = new Date('2026-12-05T10:00:00Z');
function mkCtx(opts = {}) {
  const dyn = new Map();
  const sent = [];
  return {
    definition: () => opts.definition || [],
    editDefinition: opts.editDefinition || (() => ({ status: 404 })),
    dynamic: { get: b => dyn.get(b) || [], set: (b, l) => dyn.set(b, l) },
    notify: (b, t) => sent.push([b, t]),
    notifyLimiter: createNotifyLimiter({ now: () => NOW.getTime() }),
    now: () => NOW,
    tz: 'UTC',
    sent,
  };
}
const add = (ctx, bot, o = {}) =>
  handleCtl(bot, { cmd: 'schedule', args: ['add'], data: { freq: 'daily', time: '08:30', prompt: 'hi', ...o } }, ctx);

test('handleCtl round trip: add, list, update, remove', () => {
  const ctx = mkCtx({ definition: [{ freq: 'daily', hour: 7, minute: 0, day: null, prompt: 'def' }] });
  const r = add(ctx, 'a');
  assert.equal(r.ok, true);
  assert.match(r.id, /^[0-9a-f]{8}$/);
  let l = handleCtl('a', { cmd: 'schedule', args: ['list'], data: {} }, ctx);
  assert.equal(l.schedules.length, 2);
  assert.equal(l.schedules[0].source, 'definition');
  assert.equal(l.schedules[0].id, 'd0');
  assert.equal(l.schedules[1].source, 'bot');
  assert.equal(l.schedules[1].id, r.id);
  assert.equal(l.schedules[1].next, '2026-12-06T08:30:00.000Z');
  const u = handleCtl('a', { cmd: 'schedule', args: ['update', r.id], data: { time: '09:15' } }, ctx);
  assert.equal(u.ok, true);
  l = handleCtl('a', { cmd: 'schedule', args: ['list'], data: {} }, ctx);
  assert.equal(l.schedules[1].hour, 9);
  assert.equal(l.schedules[1].minute, 15);
  assert.equal(l.schedules[1].prompt, 'hi');
  assert.equal(handleCtl('a', { cmd: 'schedule', args: ['remove', r.id], data: {} }, ctx).ok, true);
  assert.equal(handleCtl('a', { cmd: 'schedule', args: ['list'], data: {} }, ctx).schedules.length, 1);
});

test('ctl rejects editing definition schedules and other bots\' ids', () => {
  const ctx = mkCtx({ definition: [{ freq: 'daily', hour: 7, minute: 0, day: null, prompt: 'def' }] });
  const idB = add(ctx, 'b').id;
  for (const cmd of ['remove', 'update']) {
    assert.deepEqual(handleCtl('a', { cmd: 'schedule', args: [cmd, idB], data: { time: '10:00' } }, ctx), { ok: false, error: 'not found' });
    assert.deepEqual(handleCtl('a', { cmd: 'schedule', args: [cmd, 'null'], data: {} }, ctx), { ok: false, error: 'not found' });
  }
  assert.equal(ctx.dynamic.get('b').length, 1);
});

test('ctl rejects schedule spam, bad entries, unknown commands, notify spam', () => {
  const ctx = mkCtx();
  for (let i = 0; i < 10; i++) assert.equal(add(ctx, 'a').ok, true);
  assert.equal(add(ctx, 'a').ok, false);
  const bad = add(mkCtx(), 'a', { time: '99:99' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /time/);
  assert.deepEqual(handleCtl('a', { cmd: 'rm', args: [], data: {} }, ctx), { ok: false, error: 'unknown command' });
  assert.equal(handleCtl('a', { cmd: 'notify', args: [], data: { text: '' } }, ctx).ok, false);
  assert.equal(handleCtl('a', { cmd: 'notify', args: [], data: { text: 'x'.repeat(501) } }, ctx).ok, false);
  for (let i = 0; i < 10; i++) assert.equal(handleCtl('a', { cmd: 'notify', args: [], data: { text: 'hi' } }, ctx).ok, true);
  assert.deepEqual(handleCtl('a', { cmd: 'notify', args: [], data: { text: 'hi' } }, ctx), { ok: false, error: 'rate limited' });
  assert.equal(handleCtl('b', { cmd: 'notify', args: [], data: { text: 'hi' } }, ctx).ok, true);
  assert.equal(ctx.sent.length, 11);
});

function tmpCtl(names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctl-'));
  const cfg = { ctlDir: dir };
  for (const n of names) fs.mkdirSync(path.join(dir, n));
  return { dir, cfg, sock: n => path.join(dir, n, 'bots.sock') };
}
function ask(sock, payload, { end = true } = {}) {
  return new Promise(resolve => {
    let buf = '';
    const c = net.connect(sock);
    c.on('error', () => {});
    c.on('data', d => { buf += d; });
    c.on('close', () => resolve(buf.trim() ? JSON.parse(buf) : null));
    c.write(payload + (end ? '\n' : ''));
  });
}
const listening = async srv => { await srv.ready(); };

test('ctl rejects garbage and huge lines; server keeps answering', async () => {
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => ({ ok: true }) });
  await listening(srv);
  try {
    assert.deepEqual(await ask(t.sock('a'), 'not json'), { ok: false, error: 'bad request' });
    assert.deepEqual(await ask(t.sock('a'), 'x'.repeat(1 << 20), { end: false }), { ok: false, error: 'bad request' });
    assert.deepEqual(await ask(t.sock('a'), '{"cmd":"notify","args":[],"data":{}}'), { ok: true });
  } finally { await srv.close(); }
});

test('socket identity comes from the path', async () => {
  const t = tmpCtl(['a', 'b']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a', 'b'], handle: (bot) => ({ ok: true, bot }) });
  await listening(srv);
  try {
    const r = await ask(t.sock('a'), JSON.stringify({ cmd: 'x', args: [], data: { bot: 'b' }, bot: 'b' }));
    assert.equal(r.bot, 'a');
    assert.equal((await ask(t.sock('b'), '{"cmd":"x"}')).bot, 'b');
  } finally { await srv.close(); }
});

test('socket mode 0660, umask restored, missing dir skipped, sync adds/removes', async () => {
  const t = tmpCtl(['a', 'b']);
  const before = process.umask(0o022); process.umask(before);
  fs.writeFileSync(t.sock('a'), 'stale');
  const srv = createCtlServer({ cfg: t.cfg, names: ['a', 'nodir'], handle: () => ({ ok: true }) });
  const after = process.umask(0o022); process.umask(after);
  assert.equal(after, before);
  await listening(srv);
  try {
    assert.equal(fs.statSync(t.sock('a')).mode & 0o777, 0o660);
    assert.equal(fs.existsSync(path.join(t.dir, 'nodir')), false);
    srv.sync(['b']);
    await srv.ready();
    assert.equal(fs.existsSync(t.sock('b')), true);
    assert.equal(fs.existsSync(t.sock('a')), false);
  } finally { await srv.close(); }
});

test('bots CLI: schedule list over BOTS_SOCK', async () => {
  const t = tmpCtl(['a']);
  const ctx = mkCtx();
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: (bot, req) => handleCtl(bot, req, ctx) });
  await listening(srv);
  const run = args => new Promise(resolve => execFile('node', ['opt/bin/bots', ...args],
    { env: { ...process.env, BOTS_SOCK: t.sock('a') } }, (err, stdout) => resolve({ code: err ? err.code : 0, out: stdout })));
  try {
    let r = await run(['schedule', 'list']);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), { ok: true, schedules: [] });
    r = await run(['schedule', 'add', '--freq', 'weekly', '--day', '1', '--time', '08:00', '--prompt', 'go']);
    assert.equal(r.code, 0);
    assert.equal(ctx.dynamic.get('a')[0].day, 1);
    r = await run(['schedule', 'remove', 'deadbeef']);
    assert.equal(r.code, 1);
    r = await run(['notify', 'hello']);
    assert.equal(r.code, 0);
    assert.deepEqual(ctx.sent, [['a', 'hello']]);
  } finally { await srv.close(); }
});

const hold = sock => new Promise(resolve => {
  const c = net.connect(sock);
  c.on('error', () => {});
  const closed = new Promise(r => c.on('close', r));
  c.on('connect', () => resolve({ c, closed }));
});

test('held trickling connection is cut at the absolute deadline', async () => {
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => ({ ok: true }), timeoutMs: 300 });
  await srv.ready();
  try {
    const { c, closed } = await hold(t.sock('a'));
    const tick = setInterval(() => c.write('x'), 100);
    const t0 = Date.now();
    await closed;
    clearInterval(tick);
    assert.ok(Date.now() - t0 < 1500);
  } finally { await srv.close(); }
});

test('remove then re-add a bot with a held connection keeps the new socket', async () => {
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => ({ ok: true, v: 1 }) });
  await srv.ready();
  try {
    const { closed } = await hold(t.sock('a'));
    srv.sync([]);
    srv.sync(['a']);
    await srv.ready();
    await closed; // old connection was destroyed
    assert.equal(fs.existsSync(t.sock('a')), true);
    assert.equal((await ask(t.sock('a'), '{"cmd":"x"}')).v, 1);
  } finally { await srv.close(); }
});

test('connection flood past maxConnections does not stop a fresh client', async () => {
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => ({ ok: true }), maxConnections: 2 });
  await srv.ready();
  try {
    const held = await Promise.all([hold(t.sock('a')), hold(t.sock('a')), hold(t.sock('a')), hold(t.sock('a'))].map(p => p.catch(() => null)));
    for (const h of held) h?.c.destroy();
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(await ask(t.sock('a'), '{"cmd":"x"}'), { ok: true });
  } finally { await srv.close(); }
});

test('close() resolves promptly with a held connection', async () => {
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => ({ ok: true }) });
  await srv.ready();
  await hold(t.sock('a'));
  const t0 = Date.now();
  await srv.close();
  assert.ok(Date.now() - t0 < 1000);
});

test('ctx.commands: called with (bot, args, data), may be async; rejection becomes internal error', async () => {
  const calls = [];
  const ctx = { ...mkCtx(), commands: {
    echo: async (bot, args, data) => { calls.push([bot, args, data]); return { ok: true, n: 1 }; },
    bad: async () => { throw new Error('boom detail'); },
  } };
  const r = handleCtl('a', { cmd: 'echo', args: ['x'], data: { k: 1 } }, ctx);
  assert.ok(r instanceof Promise);
  assert.deepEqual(await r, { ok: true, n: 1 });
  assert.deepEqual(calls, [['a', ['x'], { k: 1 }]]);
  assert.deepEqual(handleCtl('a', { cmd: 'constructor', args: [], data: {} }, ctx), { ok: false, error: 'unknown command' });
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: (bot, req) => handleCtl(bot, req, ctx) });
  await srv.ready();
  try {
    const out = await new Promise(resolve => {
      const c = net.connect(t.sock('a'));
      let b = '';
      c.on('connect', () => c.write(JSON.stringify({ cmd: 'bad' }) + '\n'));
      c.on('data', d => { b += d; });
      c.on('end', () => resolve(JSON.parse(b)));
    });
    assert.deepEqual(out, { ok: false, error: 'internal error' });
  } finally { await srv.close(); }
});

test('a slow handler is not cut by the request-line deadline', async () => {
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => new Promise(r => setTimeout(() => r({ ok: true, slow: true }), 600)), timeoutMs: 200 });
  await srv.ready();
  try {
    const out = await new Promise((resolve, reject) => {
      const c = net.connect(t.sock('a'));
      let b = '';
      c.on('connect', () => c.write('{"cmd":"x"}\n'));
      c.on('data', d => { b += d; });
      c.on('close', () => resolve(b));
      c.on('error', reject);
    });
    assert.deepEqual(JSON.parse(out), { ok: true, slow: true });
  } finally { await srv.close(); }
});

test('bytes after the request line do not re-run the handler', async () => {
  const t = tmpCtl(['a']);
  let calls = 0;
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => { calls++; return new Promise(r => setTimeout(() => r({ ok: true }), 400)); } });
  await srv.ready();
  try {
    await new Promise(resolve => {
      const c = net.connect(t.sock('a'));
      c.on('connect', async () => {
        c.write('{"cmd":"x"}\n');
        for (let i = 0; i < 3; i++) { await new Promise(r => setTimeout(r, 30)); c.write('more\n{"cmd":"y"}\n'); }
      });
      c.on('data', () => {});
      c.on('close', resolve);
    });
    assert.equal(calls, 1);
  } finally { await srv.close(); }
});

test('a connection that never closes after its reply is destroyed', async () => {
  const t = tmpCtl(['a']);
  const srv = createCtlServer({ cfg: t.cfg, names: ['a'], handle: () => ({ ok: true }), timeoutMs: 200, maxConnections: 1 });
  await srv.ready();
  try {
    const c = net.connect({ path: t.sock('a'), allowHalfOpen: true }); // we never close our side
    c.on('error', () => {});
    c.on('connect', () => c.write('{"cmd":"x"}\n'));
    c.on('data', () => {});
    let replied = 0;
    c.on('end', () => { replied = Date.now(); });
    await new Promise(r => setTimeout(r, 700));
    assert.ok(replied > 0);
    // the server destroyed its side after timeoutMs, so its single slot is free again
    const fresh = await new Promise(resolve => {
      const d = net.connect(t.sock('a'));
      d.on('error', () => resolve(false));
      d.on('connect', () => d.write('{"cmd":"x"}\n'));
      d.on('data', () => { resolve(true); d.destroy(); });
    });
    c.destroy();
    assert.equal(fresh, true);
  } finally { await srv.close(); }
});

test('a failing command is logged once per call on one line: sync throw', async () => {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    const ctx = { ...mkCtx(), commands: {
      sync: () => { throw new Error('disk\nFAKE LINE'); },
    } };
    assert.deepEqual(handleCtl('a', { cmd: 'sync', args: [], data: {} }, ctx), { ok: false, error: 'internal error' });
  } finally { console.error = orig; }
  assert.deepEqual(lines, ['ctl: a sync failed: disk FAKE LINE']);
});

test('schedule add, update and remove are refused for operator-managed bots; list still works', () => {
  const ctx = { ...mkCtx(), managed: b => b === 'oncall' };
  for (const [args, data] of [[['add'], { freq: 'daily', time: '08:30', prompt: 'x' }], [['update', 'abc'], {}], [['remove', 'abc'], {}]]) {
    assert.deepEqual(handleCtl('oncall', { cmd: 'schedule', args, data }, ctx), { ok: false, error: 'schedules of this bot are managed by the operator' });
  }
  assert.equal(handleCtl('oncall', { cmd: 'schedule', args: ['list'], data: {} }, ctx).ok, true);
  assert.equal(add(ctx, 'other').ok, true);
});

test('ctl: every N days is stored with an anchor; update re-anchors, every 1 and another freq drop it', () => {
  const ctx = mkCtx();
  const id = add(ctx, 'a', { every: 3 }).id;
  let e = ctx.dynamic.get('a')[0];
  assert.equal(e.every, 3); assert.equal(e.from, '2026-12-05');
  assert.equal(add(mkCtx(), 'a', { every: 1 }).ok, false);
  assert.equal(add(mkCtx(), 'a', { freq: 'weekly', day: 1, every: 3 }).ok, false);
  handleCtl('a', { cmd: 'schedule', args: ['update', id], data: { time: '09:00' } }, ctx);
  assert.equal(ctx.dynamic.get('a')[0].every, 3);
  handleCtl('a', { cmd: 'schedule', args: ['update', id], data: { every: 1 } }, ctx);
  assert.equal(ctx.dynamic.get('a')[0].every, undefined);
  handleCtl('a', { cmd: 'schedule', args: ['update', id], data: { every: 2 } }, ctx);
  handleCtl('a', { cmd: 'schedule', args: ['update', id], data: { freq: 'hourly' } }, ctx);
  assert.equal(ctx.dynamic.get('a')[0].every, undefined);
});

test('ctl: definition entries are listed as d<i> and edited through editDefinition; managed bots refused', () => {
  const calls = [];
  const def = [{ freq: 'daily', hour: 8, minute: 30, day: null, prompt: 'def' }];
  const ctx = { ...mkCtx({ definition: def, editDefinition: (b, i, fn) => { calls.push(fn([{ freq: 'daily', time: '08:30', prompt: 'def' }])); return { status: 200 }; } }), managed: b => b === 'm' };
  assert.equal(handleCtl('a', { cmd: 'schedule', args: ['update', 'd0'], data: { every: 3 } }, ctx).ok, true);
  assert.deepEqual(calls[0], [{ freq: 'daily', time: '08:30', prompt: 'def', every: 3, from: '2026-12-05' }]);
  assert.equal(handleCtl('a', { cmd: 'schedule', args: ['remove', 'd0'], data: {} }, ctx).ok, true);
  assert.deepEqual(calls[1], []);
  assert.equal(handleCtl('a', { cmd: 'schedule', args: ['remove', 'd5'], data: {} }, ctx).ok, false);
  assert.equal(handleCtl('m', { cmd: 'schedule', args: ['remove', 'd0'], data: {} }, ctx).ok, false);
});
