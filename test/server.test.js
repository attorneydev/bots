import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../server.js';
import { loadConfig } from '../lib/config.js';

test('second instance on a taken port exits without touching ctl sockets or starting the engine', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-srv-'));
  const holder = net.createServer();
  await new Promise(r => holder.listen(0, '127.0.0.1', r));
  const port = holder.address().port;
  const cfg = loadConfig({ BOTS_DATA: path.join(tmp, 'data'), BOTS_HOME: path.join(tmp, 'home'), PORT: String(port) });
  const sock = path.join(cfg.ctlDir, 'news', 'bots.sock');
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  fs.writeFileSync(sock, 'live'); // stands in for the first instance's socket
  const ino = fs.statSync(sock).ino;
  let started = 0;
  const fake = { names: () => ['news'], start: async () => { started++; }, close() {}, ctlContext: () => ({}) };
  await assert.rejects(startServer({ cfg, createEngine: () => fake, features: [] }), /EADDRINUSE/);
  assert.equal(started, 0);
  assert.equal(fs.statSync(sock).ino, ino);
  assert.equal(fs.readFileSync(sock, 'utf8'), 'live');
  assert.ok(!fs.existsSync(path.join(cfg.serverDir, 'server.pid')));
  holder.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('entrypoint guard works through a symlink (main runs, not a silent exit 0)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-link-'));
  const link = path.join(tmp, 'server.js');
  fs.symlinkSync(path.resolve('server.js'), link);
  const r = spawnSync('node', [link], { env: { PATH: process.env.PATH, PORT: 'bad' }, encoding: 'utf8' });
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /PORT must be/);
});

test('features: built after the engine, start/close called in order', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-feat-'));
  const cfg = loadConfig({ BOTS_DATA: path.join(tmp, 'data'), BOTS_HOME: path.join(tmp, 'home'), PORT: '0' });
  const log = [];
  const fake = { names: () => [], start: async () => { log.push('engine.start'); }, close() { log.push('engine.close'); }, ctlContext: () => ({}) };
  const feat = args => {
    assert.ok(args.engine === fake && args.cfg === cfg && typeof args.exec === 'function' && typeof args.now === 'function');
    return { name: 'x', ctl: { hi: () => ({ ok: true }) }, start: async () => { log.push('start'); }, close: () => { log.push('close'); } };
  };
  const s = await startServer({ cfg, createEngine: () => fake, features: [feat] });
  try { assert.deepEqual(log, ['engine.start', 'start']); } finally { await s.stop(); }
  assert.deepEqual(log, ['engine.start', 'start', 'engine.close', 'close']);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('features: route and ctl command reach the started server; a failing feature start is logged and does not stop the server; duplicate ctl name refused', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-feat2-'));
  const cfg = { ...loadConfig({ BOTS_DATA: path.join(tmp, 'data'), BOTS_HOME: path.join(tmp, 'home'), PORT: '0' }), hosts: ['127.0.0.1'] };
  const log = [];
  fs.mkdirSync(path.join(cfg.ctlDir, 'news'), { recursive: true });
  const fake = { names: () => ['news'], start: async () => {}, close() {}, ctlContext: () => ({}), health: () => ({ ok: true }) };
  const feat = () => ({ name: 'x', route: ctx => ctx.seg[0] === 'xx' && (ctx.send(200, { feature: 'x' }), true), ctl: { hi: (bot, args, data) => ({ ok: true, bot, args, data }) } });
  const s = await startServer({ cfg, createEngine: () => fake, features: [feat] });
  try {
    await s.ctl.ready();
    const port = s.srv.address().port;
    const r = await new Promise(res => http.get({ port, host: '127.0.0.1', path: '/api/xx', headers: { host: '127.0.0.1' } }, x => { let b = ''; x.on('data', d => { b += d; }); x.on('end', () => res([x.statusCode, b])); }));
    assert.deepEqual(r, [200, '{"feature":"x"}']);
    const c = await new Promise(res => {
      const k = net.connect(path.join(cfg.ctlDir, 'news', 'bots.sock'));
      let b = '';
      k.on('connect', () => k.write('{"cmd":"hi","args":["a"],"data":{"k":1}}\n'));
      k.on('data', d => { b += d; });
      k.on('end', () => res(JSON.parse(b)));
    });
    assert.deepEqual(c, { ok: true, bot: 'news', args: ['a'], data: { k: 1 } });
  } finally { await s.stop(); }

  const failing = () => ({ name: 'f', start: async () => { await new Promise(r => setTimeout(r, 50)); throw new Error('nope'); }, close: () => { log.push('closed'); } });
  const errs = [];
  const m = test.mock.method(console, 'error', (...a) => errs.push(a.join(' ')));
  let s2;
  try { s2 = await startServer({ cfg, createEngine: () => fake, features: [failing] }); } finally { m.mock.restore(); }
  assert.deepEqual(errs, ['f start failed: nope']); // a feature that cannot start must not stop the server
  await s2.stop();
  assert.deepEqual(log, ['closed']);

  const dup = n => () => ({ name: n, ctl: { same: () => ({ ok: true }) } });
  await assert.rejects(startServer({ cfg, createEngine: () => fake, features: [dup('a'), dup('b')] }), /registered twice/);
  const res = () => ({ name: 'r', ctl: { notify: () => ({ ok: true }) } });
  await assert.rejects(startServer({ cfg, createEngine: () => fake, features: [res] }), /reserved/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('default features boot against the real engine, /health merges feature fields, stop leaves nothing running', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-boot-'));
  const base = loadConfig({ BOTS_DATA: path.join(tmp, 'data'), BOTS_HOME: path.join(tmp, 'home'), BOTS_OPT: path.join(tmp, 'opt'), BOTS_SECRETS: path.join(tmp, 'vault'), BOTS_TZ: 'UTC', PORT: '0' });
  const cfg = { ...base, hosts: ['127.0.0.1'] }; // port 0: the Host header carries no port
  fs.mkdirSync(cfg.home, { recursive: true });
  const live = () => process.getActiveResourcesInfo().filter(r => /Timeout|ServerWrap|Immediate/.test(r)).length;
  const before = live();
  // unref-ed intervals are invisible to getActiveResourcesInfo: track them by hand
  const open = new Set();
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  globalThis.setInterval = (...a) => { const h = realSet(...a); open.add(h); return h; };
  globalThis.clearInterval = h => { open.delete(h); return realClear(h); };
  const s = await startServer({ cfg, exec: async () => ({ code: 0, stdout: '', stderr: '' }) });
  let body;
  try {
    const port = s.srv.address().port;
    body = await new Promise((res, rej) => http.get({ port, host: '127.0.0.1', path: '/health', headers: { host: '127.0.0.1' } }, x => {
      let b = '';
      x.on('data', d => { b += d; });
      x.on('end', () => res({ status: x.statusCode, json: JSON.parse(b) }));
    }).on('error', rej));
  } finally { await s.stop(); globalThis.setInterval = realSet; globalThis.clearInterval = realClear; }
  assert.equal(open.size, 0, 'an interval was left running after stop()');
  assert.ok(body.json && typeof body.json.ok === 'boolean', 'engine health keys present');
  assert.equal(body.json.pushOk, true, 'feature-only field (push) merged into /health');
  assert.ok(Object.keys(body.json).length > 6, `expected merged feature fields, got ${Object.keys(body.json).join(',')}`);
  await new Promise(r => setTimeout(r, 100));
  assert.ok(live() <= before, `timers or servers left after stop(): ${process.getActiveResourcesInfo().join(',')}`);
  fs.rmSync(tmp, { recursive: true, force: true });
});
