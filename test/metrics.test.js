import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('metrics: up, auth and running from /health', async (t) => {
  let status = 200, body = { ok: true, authOk: false, running: 2 };
  const srv = http.createServer((q, r) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-'));
  t.after(() => { srv.closeAllConnections?.(); srv.close(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  const out = path.join(dir, 'bots.prom');
  const bk = path.join(dir, 'bk');
  const env = { ...process.env, BOTS_HEALTH_URL: `http://127.0.0.1:${srv.address().port}/health`, BOTS_METRICS_OUT: out, BOTS_BACKUP_DIR: bk };
  const go = async () => { await run('bash', ['deploy/bots-metrics.sh'], { env }); return fs.readFileSync(out, 'utf8').split('\n'); };

  let l = await go();
  for (const x of ['bots_up 1', 'bots_auth_ok 0', 'bots_running 2', 'bots_backup_last_success_timestamp_seconds 0',
    'bots_offsite_last_success_timestamp_seconds 0', 'bots_verify_last_success_timestamp_seconds 0',
    'bots_offsite_verify_last_success_timestamp_seconds 0', 'bots_push_ok 1']) assert.ok(l.includes(x), x);
  assert.equal(fs.statSync(out).mode & 0o777, 0o644);

  const arc = path.join(bk, 'daily/a.tar.gz');
  fs.mkdirSync(path.dirname(arc), { recursive: true });
  fs.writeFileSync(arc, 'x');
  fs.utimesSync(arc, 1700000000, 1700000000);
  l = await go();
  assert.ok(l.includes('bots_backup_last_success_timestamp_seconds 1700000000'));

  for (const [f, ts] of [['offsite.ok', 1700000100], ['verify.ok', 1700000200], ['offsite-verify.ok', 1700000300]]) { fs.writeFileSync(path.join(bk, f), ''); fs.utimesSync(path.join(bk, f), ts, ts); }
  l = await go();
  assert.ok(l.includes('bots_offsite_last_success_timestamp_seconds 1700000100'));
  assert.ok(l.includes('bots_verify_last_success_timestamp_seconds 1700000200'));
  assert.ok(l.includes('bots_offsite_verify_last_success_timestamp_seconds 1700000300'));

  body = { ok: true, authOk: false, running: 2, pushOk: false };
  assert.ok((await go()).includes('bots_push_ok 0'));
  body = { ok: true, authOk: false, running: 2, pushOk: true };
  assert.ok((await go()).includes('bots_push_ok 1'));
  body = [1]; // valid JSON but not an object: still writes all metrics
  l = await go();
  assert.ok(l.includes('bots_up 1') && l.includes('bots_running 0') && l.includes('bots_push_ok 1'));

  status = 503; body = { ok: false, authOk: true, running: 0 };
  l = await go();
  assert.ok(l.includes('bots_up 0')); assert.ok(l.includes('bots_auth_ok 1'));

  srv.closeAllConnections?.();
  await new Promise((r) => srv.close(r));
  l = await go();
  for (const x of ['bots_up 0', 'bots_auth_ok 1', 'bots_running 0', 'bots_push_ok 1']) assert.ok(l.includes(x), x);
});

test('bots-alerts.json has the seven rules', () => {
  const rules = JSON.parse(fs.readFileSync('deploy/monitoring/bots-alerts.json', 'utf8'));
  assert.deepEqual(rules.map((r) => r.uid), ['box-bots-down', 'box-bot-auth', 'box-bots-backup', 'box-bots-offsite', 'box-bots-verify', 'box-bots-offsite-verify', 'box-bots-push']);
  assert.match(rules[1].summary, /run any bot once/);
  assert.match(rules[4].expr, /bots_verify_last_success_timestamp_seconds/);
  assert.match(rules[5].expr, /bots_offsite_verify_last_success_timestamp_seconds/);
  assert.equal(rules[5].threshold, 950400);
  assert.equal(rules[6].expr, 'bots_push_ok{job="node",instance="my-server"}');
  assert.equal(rules[6].for, '30m');
  assert.match(rules[5].expr, /> 0\)$/); // inert until the first success
  assert.equal(rules[5].noData, 'OK'); assert.equal(rules[6].noData, 'OK');
  assert.equal(rules[6].op, 'lt'); assert.equal(rules[6].threshold, 1);
});
