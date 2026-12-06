import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import { createPushFeature, validEndpoint } from '../lib/push.js';

const b64u = b => Buffer.from(b).toString('base64url');
const mkSub = (ep = 'https://fcm.googleapis.com/fcm/send/abc') => {
  const e = createECDH('prime256v1'); e.generateKeys();
  return { endpoint: ep, keys: { p256dh: b64u(e.getPublicKey()), auth: b64u(randomBytes(16)) } };
};

function setup({ tsUser = 'o@example.com', statuses = [] } = {}) {
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-'));
  const handlers = { notify: [], finish: [] };
  const engine = { on: (ev, fn) => handlers[ev].push(fn) };
  const calls = [];
  let t = 1_000_000;
  const fetch = async (url, opts) => {
    calls.push({ url, opts });
    const s = statuses.length ? statuses.shift() : 201;
    if (s === 'throw') throw new Error('net');
    return { status: s, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const cfg = { serverDir, tsUser, hosts: ['127.0.0.1:1', 'bots.ts.net'] };
  const f = createPushFeature({ cfg, engine, now: () => new Date(t), fetch });
  const call = async (method, seg, body = {}) => {
    const out = {};
    const ctx = { method, seg, body, send: (c, d) => { out.code = c; out.data = d; }, fail: (s, m) => { throw Object.assign(new Error(m), { status: s }); } };
    out.handled = await f.route(ctx);
    return out;
  };
  const read = n => fs.readFileSync(path.join(serverDir, 'push', n), 'utf8');
  return { f, serverDir, calls, call, read, advance: ms => { t += ms; }, fire: (ev, v) => handlers[ev].forEach(h => h(v)) };
}

test('endpoint rule', () => {
  for (const ok of ['https://fcm.googleapis.com/x', 'https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/x', 'https://a.notify.windows.com/x']) assert.ok(validEndpoint(ok), ok);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://xpush.apple.com/x', 'https://u:p@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'nope']) assert.ok(!validEndpoint(bad), bad);
});

test('key route, state perms, subscribe/unsubscribe round trip, bad input', async () => {
  const s = setup();
  s.f.start(); s.f.stop();
  const k = await s.call('GET', ['push', 'key']);
  assert.equal(k.code, 200);
  assert.equal(Buffer.from(k.data.key, 'base64url').length, 65);
  const dir = path.join(s.serverDir, 'push');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'vapid.json')).mode & 0o777, 0o600);
  assert.equal((await s.call('POST', ['other', 'x'])).handled, false);
  const sub = mkSub();
  assert.equal((await s.call('POST', ['push', 'subscribe'], sub)).code, 200);
  assert.equal(JSON.parse(s.read('subs.json')).length, 1);
  await assert.rejects(s.call('POST', ['push', 'subscribe'], { ...sub, endpoint: 'https://evil.com/x' }), { status: 400 });
  await assert.rejects(s.call('POST', ['push', 'subscribe'], { endpoint: sub.endpoint, keys: { p256dh: 'AA', auth: 'AA' } }), { status: 400 });
  await s.call('POST', ['push', 'unsubscribe'], { endpoint: sub.endpoint });
  assert.deepEqual(JSON.parse(s.read('subs.json')), []);
});

test('at most 20 subscriptions', async () => {
  const s = setup();
  for (let i = 0; i < 20; i++) await s.call('POST', ['push', 'subscribe'], mkSub(`https://fcm.googleapis.com/${i}`));
  await assert.rejects(s.call('POST', ['push', 'subscribe'], mkSub('https://fcm.googleapis.com/x')), { status: 400 });
  await s.call('POST', ['push', 'subscribe'], mkSub('https://fcm.googleapis.com/3')); // replacing is fine
});

test('notify and finish cases push once per subscription; done chat does not', async () => {
  const s = setup();
  await s.call('POST', ['push', 'subscribe'], mkSub('https://fcm.googleapis.com/a'));
  await s.call('POST', ['push', 'subscribe'], mkSub('https://fcm.googleapis.com/b'));
  const n = () => s.calls.length;
  s.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await s.f.flush();
  assert.equal(n(), 2);
  assert.match(s.calls[0].opts.headers.Authorization, /^vapid t=/);
  s.fire('finish', { bot: 'x', status: 'error', trigger: 'chat', error: 'boom' }); await s.f.flush();
  assert.equal(n(), 4);
  s.fire('finish', { bot: 'x', status: 'done', trigger: 'schedule', resultText: 'ok' }); await s.f.flush();
  s.fire('finish', { bot: 'x', status: 'done', trigger: 'webhook', resultText: 'ok' }); await s.f.flush();
  assert.equal(n(), 8);
  s.fire('finish', { bot: 'x', status: 'done', trigger: 'chat', resultText: 'ok' });
  s.fire('finish', { bot: 'x', status: 'interrupted', trigger: 'schedule' }); await s.f.flush();
  assert.equal(n(), 8);
});

test('410 drops the subscription; failure retries and is dropped after 24 h; pushOk', async () => {
  const s = setup({ statuses: [410] });
  assert.equal(s.f.health().pushOk, true);
  await s.call('POST', ['push', 'subscribe'], mkSub());
  s.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await s.f.flush();
  assert.deepEqual(JSON.parse(s.read('subs.json')), []);
  assert.equal(s.f.health().pushOk, true);

  const r = setup({ statuses: [500, 'throw'] });
  await r.call('POST', ['push', 'subscribe'], mkSub());
  r.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await r.f.flush();
  assert.equal(r.f.health().pushOk, false);
  assert.equal(r.read('outbox.jsonl').trim().split('\n').length, 1);
  assert.equal(r.calls.length, 2); // the event's own flush (500) plus this one (network error)
  await r.f.flush(); // 201
  assert.equal(r.calls.length, 3);
  assert.equal(r.f.health().pushOk, true);
  assert.equal(r.read('outbox.jsonl'), '');

  const d = setup({ statuses: [500, 500] });
  await d.call('POST', ['push', 'subscribe'], mkSub());
  d.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await d.f.flush();
  assert.equal(d.calls.length, 2); // event flush + explicit flush, both 500
  d.advance(24 * 3600_000 + 1); await d.f.flush();
  assert.equal(d.calls.length, 2);
  assert.equal(d.read('outbox.jsonl'), '');
});

test('payload stays under 3.9 KB for 500-char text; subject falls back to host', async () => {
  const s = setup({ tsUser: null });
  await s.call('POST', ['push', 'subscribe'], mkSub());
  s.fire('notify', { bot: 'x', text: 'ü'.repeat(500), at: 'z' }); await s.f.flush();
  assert.ok(s.calls[0].opts.body.length < 3900);
  const jwt = /t=([^,]+)\./.exec(s.calls[0].opts.headers.Authorization)[1].split('.');
  assert.equal(JSON.parse(Buffer.from(jwt[1], 'base64url')).sub, 'https://bots.ts.net');
});

test('test route sends to every subscription', async () => {
  const s = setup();
  await s.call('POST', ['push', 'subscribe'], mkSub());
  assert.equal((await s.call('POST', ['push', 'test'])).code, 200);
  await s.f.flush();
  assert.equal(s.calls.length, 1);
});
