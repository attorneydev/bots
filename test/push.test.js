import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import { createPushFeature, validEndpoint, payload } from '../lib/push.js';

const b64u = b => Buffer.from(b).toString('base64url');
const mkSub = (ep = 'https://fcm.googleapis.com/fcm/send/abc') => {
  const e = createECDH('prime256v1'); e.generateKeys();
  return { endpoint: ep, keys: { p256dh: b64u(e.getPublicKey()), auth: b64u(randomBytes(16)) } };
};

function setup({ tsUser = 'o@example.com', statuses = [], serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-')), hook, runs = {}, defs = {} } = {}) {
  const handlers = { notify: [], finish: [] };
  const engine = { on: (ev, fn) => handlers[ev].push(fn), runView: (b, id) => runs[id], botDef: b => defs[b] };
  const calls = [];
  let t = 1_000_000;
  const fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (hook) await hook(url);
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
  s.f.start(); s.f.close();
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

test('notify and every finished reply push once per subscription; interrupted does not', async () => {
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
  s.fire('finish', { bot: 'x', status: 'done', trigger: 'chat', resultText: 'ok' }); await s.f.flush();
  assert.equal(n(), 10);
  s.fire('finish', { bot: 'x', status: 'interrupted', trigger: 'schedule' }); await s.f.flush();
  assert.equal(n(), 10);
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

test('ping is one line: New message from <displayName or name>, empty body, click-through url', async () => {
  const s = setup({ defs: { named: { displayName: 'Nice Bot' } } });
  await s.call('POST', ['push', 'subscribe'], mkSub());
  for (const [bot, name] of [['named', 'Nice Bot'], ['plain', 'plain']]) {
    s.fire('notify', { bot, text: 'secret text', at: 'z' });
    const o = JSON.parse(s.read('outbox.jsonl').trim().split('\n').pop());
    assert.deepEqual(JSON.parse(o.body), { title: `New message from ${name}`, body: '', url: `/#bot=${bot}` });
  }
});

test('payload content, 300-char cut and worst-case size', () => {
  const p = JSON.parse(payload('bot', 'x'.repeat(900), 300, 'bot'));
  assert.deepEqual(p, { title: 'bot', body: 'x'.repeat(300), url: '/#bot=bot' });
  assert.ok(Buffer.byteLength(payload('b'.repeat(24), '\u0001'.repeat(500), 500, 'b'.repeat(24))) < 3900 - 200);
});

test('404 drops; pushOk with one working subscription; redirect is manual and 3xx fails', async () => {
  const s = setup({ statuses: [404] });
  await s.call('POST', ['push', 'subscribe'], mkSub('https://fcm.googleapis.com/a'));
  s.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await s.f.flush();
  assert.deepEqual(JSON.parse(s.read('subs.json')), []);

  const t = setup({ statuses: [302, 201] });
  await t.call('POST', ['push', 'subscribe'], mkSub('https://fcm.googleapis.com/a'));
  await t.call('POST', ['push', 'subscribe'], mkSub('https://fcm.googleapis.com/b'));
  t.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await t.f.flush();
  assert.equal(t.calls[0].opts.redirect, 'manual');
  assert.equal(t.f.health().pushOk, true); // b works
  assert.equal(t.read('outbox.jsonl').trim().split('\n').length, 1); // a's entry kept
});

test('50 events against a failing endpoint make a bounded number of requests; outbox capped', async () => {
  const s = setup({ statuses: Array(1000).fill(500) });
  await s.call('POST', ['push', 'subscribe'], mkSub());
  for (let i = 0; i < 250; i++) s.fire('notify', { bot: 'x', text: String(i), at: 'z' });
  await s.f.flush();
  assert.ok(s.calls.length <= 4, `calls ${s.calls.length}`);
  assert.equal(s.read('outbox.jsonl').trim().split('\n').length, 200);
});

test('permanent 4xx and bad keys drop the entry without retry', async () => {
  const s = setup({ statuses: [403] });
  await s.call('POST', ['push', 'subscribe'], mkSub());
  s.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await s.f.flush();
  assert.equal(s.read('outbox.jsonl'), '');
  assert.equal(s.calls.length, 1);
  assert.equal(s.f.health().pushOk, false);
  const bad = setup();
  const sub = mkSub(); sub.keys.p256dh = b64u(randomBytes(65)); // right length, off curve
  await bad.call('POST', ['push', 'subscribe'], sub);
  bad.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await bad.f.flush();
  assert.equal(bad.calls.length, 0);
  assert.equal(bad.read('outbox.jsonl'), '');
});

test('an unsubscribe during a flush does not lose another device\'s next notification', async () => {
  let release; const gate = new Promise(r => { release = r; });
  let first = true;
  const s = setup({ hook: async () => { if (first) { first = false; await gate; } } });
  const a = mkSub('https://fcm.googleapis.com/a'), b = mkSub('https://fcm.googleapis.com/b');
  await s.call('POST', ['push', 'subscribe'], a);
  await s.call('POST', ['push', 'subscribe'], b);
  s.fire('notify', { bot: 'x', text: '1', at: 'z' });
  await s.call('POST', ['push', 'unsubscribe'], { endpoint: a.endpoint });
  s.fire('notify', { bot: 'x', text: '2', at: 'z' });
  release(); await s.f.flush();
  assert.equal(s.calls.filter(c => c.url === b.endpoint).length, 2);
});

test('outbox survives a restart; corrupt vapid.json is not regenerated; close stops sending', async () => {
  const s = setup({ statuses: [500, 500] });
  await s.call('POST', ['push', 'subscribe'], mkSub());
  s.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await s.f.flush();
  const s2 = setup({ serverDir: s.serverDir });
  s2.f.start(); await s2.f.flush();
  assert.equal(s2.calls.length, 1);
  assert.equal(s2.read('outbox.jsonl'), '');
  s2.f.close();
  s2.fire('notify', { bot: 'x', text: 'again', at: 'z' }); await s2.f.flush();
  assert.equal(s2.calls.length, 1);

  const v = path.join(s.serverDir, 'push', 'vapid.json');
  fs.writeFileSync(v, '{broken');
  const s3 = setup({ serverDir: s.serverDir });
  s3.f.start();
  assert.equal(fs.readFileSync(v, 'utf8'), '{broken');
});

test('persisted before the first attempt; idle flush writes nothing', async () => {
  let seen;
  const s = setup({ hook: async () => { seen = fs.readFileSync(path.join(s.serverDir, 'push', 'outbox.jsonl'), 'utf8'); } });
  await s.call('POST', ['push', 'subscribe'], mkSub());
  s.fire('notify', { bot: 'x', text: 'hi', at: 'z' }); await s.f.flush();
  assert.match(seen, /"endpoint"/);
  const before = fs.statSync(path.join(s.serverDir, 'push', 'subs.json')).mtimeMs;
  await s.f.flush();
  assert.equal(fs.statSync(path.join(s.serverDir, 'push', 'subs.json')).mtimeMs, before);
  assert.deepEqual(fs.readdirSync(path.join(s.serverDir, 'push')).filter(f => f.endsWith('.tmp')), []);
});

test('corrupt vapid.json: fixed log text without parse detail, and pushOk is false', () => {
  const s = setup();
  fs.mkdirSync(path.join(s.serverDir, 'push'), { recursive: true });
  fs.writeFileSync(path.join(s.serverDir, 'push', 'vapid.json'), '{"priv":"SECRETVALUE"');
  const logged = [];
  const m = test.mock.method(console, 'error', (...a) => logged.push(a.join(' ')));
  try { s.f.start(); } finally { m.mock.restore(); }
  assert.deepEqual(logged, ['push: init failed: push: vapid.json is unreadable']);
  assert.equal(s.f.health().pushOk, false);
});

test('close during a flush still persists the entries already delivered', async () => {
  let s;
  s = setup({ hook: async () => { s.f.close(); } });
  await s.call('POST', ['push', 'subscribe'], mkSub());
  s.fire('notify', { bot: 'x', text: 'one', at: 'z' });
  s.fire('notify', { bot: 'x', text: 'two', at: 'z' });
  await s.f.flush();
  assert.equal(s.calls.length, 1);
  assert.equal(s.read('outbox.jsonl').trim().split('\n').length, 1); // the delivered one is gone from disk
});

test('presence: a viewed bot does not push, others do; expires; null clears; bad input rejected; test always sends', async () => {
  const s = setup();
  const sub = mkSub(); await s.call('POST', ['push', 'subscribe'], sub);
  const pres = (id, bot) => s.call('POST', ['push', 'presence'], { id, bot });
  const n = async bot => { const before = s.calls.length; s.fire('notify', { bot, text: 'bot-x', at: 'z' }); await s.f.flush(); return s.calls.length - before; };
  assert.equal((await pres('client001', 'bot-x')).code, 200);
  assert.equal(await n('bot-x'), 0);
  assert.equal(await n('bot-y'), 1);
  await pres('client002', 'bot-x'); await pres('client001', null); // another device still views x
  assert.equal(await n('bot-x'), 0);
  await pres('client002', null);
  assert.equal(await n('bot-x'), 1);
  await pres('client001', 'bot-x'); s.advance(44_000); assert.equal(await n('bot-x'), 0);
  s.advance(2_000); assert.equal(await n('bot-x'), 1); // no heartbeat for 45 s
  await pres('client001', 'bot-x');
  const before = s.calls.length; await s.call('POST', ['push', 'test']); await s.f.flush(); assert.equal(s.calls.length - before, 1);
  for (const b of [{ id: 'client001', bot: 'Bad Name' }, { id: 'client001' }, { id: 'client001', bot: 5 }, { id: '', bot: 'bot-x' }, { id: 'a b', bot: 'bot-x' }, { bot: 'bot-x' }])
    await assert.rejects(s.call('POST', ['push', 'presence'], b), { status: 400 });
});
