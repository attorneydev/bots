import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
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
  await assert.rejects(startServer({ cfg, createEngine: () => fake }), /EADDRINUSE/);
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

test('features: built after the engine, ctl merged, start/close called, default features boot', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-feat-'));
  const cfg = loadConfig({ BOTS_DATA: path.join(tmp, 'data'), BOTS_HOME: path.join(tmp, 'home'), PORT: '0' });
  const log = [];
  const fake = { names: () => [], start: async () => { log.push('engine.start'); }, close() { log.push('engine.close'); }, ctlContext: () => ({}) };
  const feat = args => {
    assert.ok(args.engine === fake && args.cfg === cfg && typeof args.exec === 'function' && typeof args.now === 'function');
    return { name: 'x', ctl: { hi: () => ({ ok: true }) }, start: async () => { log.push('start'); }, close: () => { log.push('close'); } };
  };
  const s = await startServer({ cfg, createEngine: () => fake, features: [feat] });
  assert.deepEqual(log, ['engine.start', 'start']);
  await s.stop();
  assert.deepEqual(log, ['engine.start', 'start', 'engine.close', 'close']);
  const s2 = await startServer({ cfg, createEngine: () => fake }); // DEFAULT_FEATURES stubs
  await s2.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});
