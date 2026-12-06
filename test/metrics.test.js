import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('metrics: up, auth and running from /health', async () => {
  let status = 200, body = { ok: true, authOk: false, running: 2 };
  const srv = http.createServer((q, r) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-'));
  const out = path.join(dir, 'bots.prom');
  const env = { ...process.env, BOTS_HEALTH_URL: `http://127.0.0.1:${srv.address().port}/health`, BOTS_METRICS_OUT: out };
  const go = async () => { await run('bash', ['deploy/bots-metrics.sh'], { env }); return fs.readFileSync(out, 'utf8').split('\n'); };

  let l = await go();
  for (const x of ['bots_up 1', 'bots_auth_ok 0', 'bots_running 2']) assert.ok(l.includes(x), x);
  assert.equal(fs.statSync(out).mode & 0o777, 0o644);

  status = 503; body = { ok: false, authOk: true, running: 0 };
  l = await go();
  assert.ok(l.includes('bots_up 0')); assert.ok(l.includes('bots_auth_ok 1'));

  await new Promise((r) => srv.close(r));
  l = await go();
  for (const x of ['bots_up 0', 'bots_auth_ok 1', 'bots_running 0']) assert.ok(l.includes(x), x);
});

test('bots-alerts.json has the two rules', () => {
  const rules = JSON.parse(fs.readFileSync('deploy/monitoring/bots-alerts.json', 'utf8'));
  assert.deepEqual(rules.map((r) => r.uid), ['box-bots-down', 'box-bot-auth']);
});
