import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHttpServer, checkRequest } from '../lib/http.js';
import { createParser } from '../lib/providers/claude.js';
import { createRunStore } from '../lib/runs.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-http-'));
const pub = path.join(tmp, 'public');
fs.mkdirSync(pub);
fs.writeFileSync(path.join(pub, 'index.html'), '<h1>hi</h1>');
fs.writeFileSync(path.join(pub, 'f.woff2'), 'x');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'nope');

const store = createRunStore(path.join(tmp, 'runs'));
const done = store.create({ bot: 'news', trigger: 'chat', prompt: 'hello' });
Object.assign(done, { status: 'done', unit: 'bots-run-x', resultText: 'ok' });
store.save(done);
fs.writeFileSync(store.paths('news', done.id).stream,
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }) + '\n');
const live = store.create({ bot: 'news', trigger: 'chat', prompt: 'live' });
Object.assign(live, { status: 'running' });
store.save(live);

let port, srv, cfg;
const subs = new Set();
let override = false; // the feature only shadows /api/notifications inside its own test
const features = [
  { name: 'f1', route: async ctx => {
    if (override && ctx.seg[0] === 'notifications') { ctx.send(200, { feature: true, method: ctx.method, body: ctx.body }); return true; }
    if (ctx.seg[0] === 'boom') ctx.fail(418, 'teapot');
  }, health: () => ({ f1: 1 }) },
  { name: 'f2', health: () => { throw new Error('nope'); } },
];
const calls = [];
let pausedFlag = false;
const engine = {
  names: () => ['news'],
  pausedAll: () => pausedFlag,
  bots: () => [{ name: 'news' }],
  errors: () => [],
  projects: () => [{ id: 'merge', name: 'Merge', hasIcon: true }],
  projectIcon: id => (id === 'merge' ? path.join(tmp, 'merge.png') : null),
  notices: () => [],
  markSeen: n => calls.push({ seen: n }),
  bot: n => (n === 'news' ? { bot: { name: 'news' }, schedules: [], runs: [] } : null),
  runView: (b, id) => { const r = store.get(b, id); if (!r) return null; const { unit, ...v } = r; return v; },
  events: () => [{ type: 'text', text: 'hi' }],
  streamParser: () => createParser(),
  providers: () => [{ id: 'claude', models: ['opus'], status: 'ready' }],
  continueRun(bot, id, options) {
    calls.push({ bot, id, ...options });
    return options.confirm ? { ok: true, run: { id: 'continued' } } : { ok: false, reason: 'confirmation_required' };
  },
  subscribe(b, id, fn) {
    const r = engine.runView(b, id);
    if (!r) return null;
    if (r.status !== 'running') { fn({ type: 'end', run: r }); return () => {}; }
    subs.add(fn);
    return () => subs.delete(fn);
  },
  mentionContext: (self, text) => (text === 'ask @other' ? 'CTX' : ''),
  submit(name, o) {
    calls.push(o);
    if (o.prompt === 'paused') return { ok: false, reason: 'paused' };
    if (o.prompt === 'badreply') return { ok: false, reason: 'bad_reply' };
    return { ok: true, run: { id: 'r1' } };
  },
  edit: (b, id, text, ctx) => (id === live.id ? { ok: false, reason: 'not_queued' } : { ok: true, run: { id, prompt: text, ctx } }),
  stop: (b, id) => (id === live.id ? { ok: true } : { ok: false, reason: 'unknown_run' }),
  pause: n => calls.push(['pause', n]), unpause: () => {}, pauseAll: () => calls.push(['pauseAll']), unpauseAll: () => {},
  notifications: ({ limit }) => [{ bot: 'news', text: 'n', at: String(limit) }],
};

before(async () => {
  cfg = { hosts: ['127.0.0.1:8787'], tsUser: null, tz: 'UTC', serverDir: tmp, ctlDir: path.join(tmp, 'ctl') };
  srv = createHttpServer({ engine, cfg, publicDir: pub, store, features });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  port = srv.address().port;
});
after(() => { srv.closeAllConnections?.(); srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const GOOD = { host: '127.0.0.1:8787' };
const POST = { ...GOOD, 'content-type': 'application/json', origin: 'http://127.0.0.1:8787' };
function req(method, p, headers = GOOD, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ port, host: '127.0.0.1', method, path: p, headers }, res => {
      let s = '';
      res.on('data', c => { s += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: s, json: () => JSON.parse(s) }));
    });
    r.on('error', reject);
    r.end(body);
  });
}
const post = (p, obj, headers = POST) => req('POST', p, headers, typeof obj === 'string' ? obj : JSON.stringify(obj));

test('GET with right Host works; wrong Host is 421', async () => {
  assert.equal((await req('GET', '/api/state')).status, 200);
  assert.equal((await req('GET', '/api/state', { host: 'evil.com' })).status, 421);
});

test('state: paused is a boolean', async () => {
  pausedFlag = true;
  const j = (await req('GET', '/api/state')).json();
  assert.equal(j.paused, true);
  assert.equal(j.tz, 'UTC');
  assert.match(j.build, /^[0-9a-z]+$/);
  pausedFlag = false;
  assert.equal((await req('GET', '/api/state')).json().paused, false);
});

test('provider catalog and continuation are gated; messages forward a selection', async () => {
  const selection = { providerId: 'claude', model: 'opus' };
  const continuation = `/api/runs/news/${done.id}/continue`;
  assert.equal((await req('GET', '/api/providers', { host: 'evil.com' })).status, 421);
  assert.deepEqual((await req('GET', '/api/providers')).json(), engine.providers());
  assert.equal((await post('/api/bots/news/messages', { text: 'hello', selection: 'opus' })).status, 400);
  assert.equal((await post('/api/bots/news/messages', { text: 'hello', selection })).status, 202);
  assert.deepEqual(calls.at(-1).selection, selection);
  assert.equal((await post(continuation, { selection, confirm: true }, { ...POST, origin: 'https://evil.com' })).status, 403);
  assert.equal((await post(continuation, { selection })).status, 409);
  assert.equal((await post(continuation, { selection, confirm: true })).status, 202);
  assert.deepEqual(calls.at(-1), { bot: 'news', id: done.id, selection, confirm: true });
});

test('project icon: served with cache header; unknown, missing and traversal ids are 404', async () => {
  fs.writeFileSync(path.join(tmp, 'merge.png'), 'PNG');
  const r = await req('GET', '/api/projects/merge/icon');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.equal(r.headers['cache-control'], 'max-age=3600');
  assert.equal(r.text, 'PNG');
  assert.deepEqual((await req('GET', '/api/state')).json().projects, [{ id: 'merge', name: 'Merge', hasIcon: true }]);
  for (const p of ['other', '..%2F..%2Fsecret.txt', '%2e%2e', 'Merge']) assert.equal((await req('GET', `/api/projects/${p}/icon`)).status, 404, p);
  fs.rmSync(path.join(tmp, 'merge.png'));
  assert.equal((await req('GET', '/api/projects/merge/icon')).status, 404);
});

test('POST CSRF checks', async () => {
  assert.equal((await req('POST', '/api/pause', GOOD, '{}')).status, 415);
  assert.equal((await post('/api/pause', '{}', { ...POST, 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await post('/api/pause', '{}', { ...POST, origin: 'http://evil.com' })).status, 403);
  const { origin, ...noOrigin } = POST;
  assert.equal((await post('/api/pause', '{}', noOrigin)).status, 403);
  assert.equal((await post('/api/pause', '{}', { ...POST, 'content-type': 'application/json; charset=utf-8' })).status, 200);
});

test('tsUser header required when configured', () => {
  const c = { hosts: ['h'], tsUser: 'me@x' };
  assert.equal(checkRequest({ method: 'GET', headers: { host: 'h' } }, c).status, 403);
  assert.equal(checkRequest({ method: 'GET', headers: { host: 'h', 'tailscale-user-login': 'me@x' } }, c), null);
});

test('body limits and shape', async () => {
  assert.equal((await post('/api/bots/news/messages', 'x'.repeat(70000))).status, 413);
  assert.equal((await post('/api/bots/news/messages', '[1]')).status, 400);
  assert.equal((await post('/api/bots/news/messages', '{bad')).status, 400);
});

test('messages', async () => {
  const ok = await post('/api/bots/news/messages', { text: 'hi', replyTo: 'x', newSession: true });
  assert.equal(ok.status, 202);
  assert.equal(ok.json().run.id, 'r1');
  assert.equal(calls.at(-1).trigger, 'chat');
  await post('/api/bots/news/messages', { text: 'ask @other' });
  assert.equal(calls.at(-1).context, 'CTX');
  const p = await post('/api/bots/news/messages', { text: 'paused' });
  assert.equal(p.status, 409);
  assert.equal(p.json().error, 'paused');
  assert.equal((await post('/api/bots/news/messages', { text: 'badreply' })).status, 400);
  assert.equal((await post('/api/bots/news/messages', { text: 'x'.repeat(20001) })).status, 400);
  assert.equal((await post('/api/bots/news/messages', { text: '  ' })).status, 400);
  assert.equal((await post('/api/bots/news/messages', { text: 'hi', newSession: 'yes' })).status, 400);
  assert.equal((await post('/api/bots/nope/messages', { text: 'hi' })).status, 404);
});

test('pause, bots, runs list, notifications, stop', async () => {
  assert.equal((await post('/api/bots/news/pause', {})).status, 200);
  assert.equal((await post('/api/bots/nope/pause', {})).status, 404);
  assert.equal((await req('GET', '/api/bots/nope')).status, 404);
  assert.equal((await req('GET', '/api/bots/news')).status, 200);
  const list = (await req('GET', '/api/bots/news/runs?limit=5')).json();
  assert.equal(list.length, 2);
  assert.ok(list.every(r => !('unit' in r)));
  assert.equal((await req('GET', '/api/bots/news/runs?limit=0')).status, 400);
  assert.equal((await req('GET', '/api/bots/news/runs?before=zzz')).status, 400);
  assert.equal((await req('GET', '/api/notifications?limit=3')).json()[0].at, '3');
  assert.equal((await post(`/api/runs/news/${live.id}/stop`, {})).status, 200);
  assert.equal((await post(`/api/runs/news/${done.id}/stop`, {})).status, 404);
});

test('edit queued run: validation, 409 when not queued, ctx passed', async () => {
  assert.equal((await post(`/api/runs/news/${done.id}/edit`, { text: '  ' })).status, 400);
  assert.equal((await post(`/api/runs/news/${done.id}/edit`, {})).status, 400);
  assert.equal((await post(`/api/runs/news/${live.id}/edit`, { text: 'x' })).status, 409);
  const r = await post(`/api/runs/news/${done.id}/edit`, { text: 'ask @other' });
  assert.equal(r.status, 200); assert.equal(r.json().run.ctx, 'CTX');
  assert.equal((await post('/api/runs/news/..%2Fx/edit', { text: 'x' })).status, 404);
});

test('run detail; id traversal is 404', async () => {
  const d = (await req('GET', `/api/runs/news/${done.id}`)).json();
  assert.equal(d.run.id, done.id);
  assert.ok(!('unit' in d.run));
  assert.equal(d.events.length, 1);
  assert.deepEqual(d.subagents, []);
  assert.equal((await req('GET', '/api/runs/news/..%2F..%2Fx')).status, 404);
  assert.equal((await req('GET', '/api/runs/..%2Fnews/x')).status, 404);
});

test('SSE replays events and ends for a finished run', async () => {
  const r = await req('GET', `/api/runs/news/${done.id}/events`);
  assert.equal(r.status, 200);
  assert.match(r.text, /^data: {"type":"text","text":"hi"}\n\nevent: end\ndata: {.*"status":"done"/);
  assert.ok(!r.text.includes('bots-run-x'));
});

test('SSE live: replays existing, then new lines, no duplicates', async () => {
  const f = store.paths('news', live.id).stream;
  const line = t => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } }) + '\n';
  fs.writeFileSync(f, line('one'));
  const p = req('GET', `/api/runs/news/${live.id}/events`);
  await new Promise(r => setTimeout(r, 100));
  fs.appendFileSync(f, line('two'));
  for (const fn of subs) fn({ type: 'text', text: 'two' });
  fs.appendFileSync(f, line('three'));
  for (const fn of subs) fn({ type: 'end', run: { id: live.id, status: 'done' } });
  const r = await p;
  const texts = [...r.text.matchAll(/"text":"(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(texts, ['one', 'two', 'three']);
  assert.match(r.text, /event: end\ndata: {"id"/);
});

test('static files and traversal guard', async () => {
  assert.equal((await req('GET', '/')).status, 200);
  assert.equal((await req('GET', '/..%2Fsecret.txt')).status, 404);
  assert.equal((await req('GET', '/../secret.txt')).status, 404);
  assert.equal((await req('GET', '/%zz')).status, 404);
});

test('woff2 is served immutable, everything else no-store', async () => {
  const f = await req('GET', '/f.woff2');
  assert.equal(f.headers['content-type'], 'font/woff2');
  assert.equal(f.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal((await req('GET', '/')).headers['cache-control'], 'no-store');
});

test('SSE route rejects extra path segments', async () => {
  assert.equal((await req('GET', `/api/runs/news/${done.id}/events/x`)).status, 404);
  assert.equal((await req('GET', `/api/runs/news/${done.id}/events/`)).status, 404);
});

test('http layer alone rejects bad run ids (engine does not validate)', async () => {
  const seen = [];
  const lax = { ...engine, runView: (b, id) => { seen.push(id); return { id, bot: b, status: 'done' }; }, events: () => [], stop: () => ({ ok: true }) };
  const s2 = createHttpServer({ engine: lax, cfg, publicDir: pub, store });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const p2 = s2.address().port;
  const get = (m, p, h = GOOD, b) => new Promise(res => {
    const r = http.request({ port: p2, host: '127.0.0.1', method: m, path: p, headers: h }, x => { x.resume(); x.on('end', () => res(x.statusCode)); });
    r.end(b);
  });
  assert.equal(await get('GET', '/api/runs/news/..%2F..%2Fx'), 404);
  assert.equal(await get('GET', '/api/runs/news/..%2F..%2Fx/events'), 404);
  assert.equal(await get('POST', '/api/runs/news/..%2Fx/stop', POST, '{}'), 404);
  assert.equal(await get('GET', '/api/runs/news/20260101-000000-abcd'), 200);
  assert.deepEqual(seen, ['20260101-000000-abcd']);
  s2.closeAllConnections(); s2.close();
});

test('tsUser enforced over http', async () => {
  const s2 = createHttpServer({ engine, cfg: { ...cfg, tsUser: 'me@x' }, publicDir: pub, store });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const get = h => new Promise(res => {
    const r = http.request({ port: s2.address().port, host: '127.0.0.1', path: '/api/state', headers: h }, x => { x.resume(); x.on('end', () => res(x.statusCode)); });
    r.end();
  });
  assert.equal(await get(GOOD), 403);
  assert.equal(await get({ ...GOOD, 'tailscale-user-login': 'other@x' }), 403);
  assert.equal(await get({ ...GOOD, 'tailscale-user-login': 'me@x' }), 200);
  s2.closeAllConnections(); s2.close();
});

test('SSE client disconnect unsubscribes', async () => {
  subs.clear();
  const r = http.request({ port, host: '127.0.0.1', path: `/api/runs/news/${live.id}/events`, headers: GOOD });
  r.on('error', () => {});
  await new Promise(res => { r.on('response', x => { x.resume(); res(); }); r.end(); });
  assert.equal(subs.size, 1);
  r.destroy();
  for (let i = 0; i < 50 && subs.size; i++) await new Promise(x => setTimeout(x, 20));
  assert.equal(subs.size, 0);
});

test('malformed request line gets 400 and does not kill the server', async () => {
  const net = await import('node:net');
  const raw = await new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:8787\r\n\r\n'));
    let d = '';
    s.on('data', c => { d += c; });
    s.on('close', () => resolve(d));
    s.on('error', reject);
    setTimeout(() => s.destroy(), 500);
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.equal((await req('GET', '/')).status, 200);
});

test('GET /health: host only, 503 when not ok, no api gates', async () => {
  const hv = { ok: true, running: 0, queued: 0, lastTick: 't', authOk: true };
  engine.health = () => hv;
  const get = (m, h, p = '/health') => new Promise(res => {
    const r = http.request({ port, host: '127.0.0.1', method: m, path: p, headers: h }, x => {
      let s = ''; x.on('data', c => { s += c; }); x.on('end', () => res([x.statusCode, s]));
    });
    r.end();
  });
  const [c, body] = await get('GET', GOOD);
  assert.equal(c, 200);
  const j = JSON.parse(body);
  for (const k of ['ok', 'running', 'queued', 'lastTick', 'authOk', 'uptimeSec']) assert.ok(k in j, k);
  hv.ok = false;
  assert.equal((await get('GET', GOOD))[0], 503);
  assert.equal((await get('GET', { host: 'evil.test' }))[0], 421);
  assert.equal((await get('POST', POST))[0], 405);
  const s2 = createHttpServer({ engine, cfg: { ...cfg, tsUser: 'me@x' }, publicDir: pub, store });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const g2 = p => new Promise(res => { http.request({ port: s2.address().port, host: '127.0.0.1', path: p, headers: GOOD }, x => { x.resume(); res(x.statusCode); }).end(); });
  hv.ok = true;
  assert.equal(await g2('/health'), 200);
  engine.health = () => { throw new Error('boom'); };
  const origErr = console.error; console.error = () => {};
  try { assert.equal((await get('GET', GOOD))[0], 500); } finally { console.error = origErr; }
  assert.equal(await g2('/api/state'), 403);
  s2.closeAllConnections(); s2.close();
});

test('feature route wins over built-ins, falsy falls through, fail() maps to status', async () => {
  override = true;
  assert.equal((await req('GET', '/api/notifications')).json().feature, true);
  const st = (await req('GET', '/api/state')).json(); // f1 returned undefined: built-in answers
  assert.deepEqual(st.notices, []);
  const p = await post('/api/notifications', { a: 1 });
  assert.deepEqual(p.json(), { feature: true, method: 'POST', body: { a: 1 } });
  override = false;
  const r = await req('GET', '/api/boom');
  assert.equal(r.status, 418);
  assert.equal(r.json().error, 'teapot');
});

test('gate still runs before features', async () => {
  override = true;
  assert.equal((await req('GET', '/api/notifications', { host: 'evil.com' })).status, 421);
  assert.equal((await req('POST', '/api/notifications', GOOD, '{}')).status, 415);
  assert.equal((await post('/api/notifications', '{}', { ...POST, origin: 'http://evil.com' })).status, 403);
  // tsUser identity is checked before a feature sees the request
  const s2 = createHttpServer({ engine, cfg: { ...cfg, tsUser: 'me@x' }, publicDir: pub, store, features });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const code = await new Promise(res => http.get({ port: s2.address().port, host: '127.0.0.1', path: '/api/notifications', headers: GOOD }, x => { x.resume(); res(x.statusCode); }));
  s2.closeAllConnections?.(); s2.close();
  assert.equal(code, 403);
  override = false;
});

test('/health merges feature health and skips a throwing one', async () => {
  engine.health = () => ({ ok: true });
  features.push({ name: 'f3', health: () => ({ ok: false }) }); // engine keys win
  const r = await req('GET', '/health');
  features.pop();
  assert.equal(r.status, 200);
  assert.equal(r.json().ok, true);
  assert.equal(r.json().f1, 1);
  assert.equal(r.json().f2, undefined);
});

test('.css is served as text/css', async () => {
  fs.writeFileSync(path.join(pub, 'a.css'), 'x{}');
  const r = await new Promise(res => http.get({ port, host: '127.0.0.1', path: '/a.css', headers: GOOD }, x => { x.resume(); res(x); }));
  assert.equal(r.headers['content-type'], 'text/css; charset=utf-8');
});

test('files: a chat attachment lands in the bot ctl dir, 0640, old ones are swept', async () => {
  const r = await post('/api/bots/news/files', { name: '../Foto ş 1.jpg', data: Buffer.from('img').toString('base64') });
  assert.equal(r.status, 200);
  const p = r.json().path;
  assert.equal(path.dirname(p), path.join(tmp, 'ctl', 'news', 'uploads'));
  assert.match(path.basename(p), /^[0-9a-z]+-[0-9a-f]{6}-Foto_ş_1\.jpg$/);
  assert.equal(fs.readFileSync(p, 'utf8'), 'img');
  assert.equal(fs.statSync(p).mode & 0o777, 0o640);
  const old = path.join(path.dirname(p), 'old');
  fs.writeFileSync(old, 'x'); fs.utimesSync(old, new Date(0), new Date(0));
  assert.equal((await post('/api/bots/news/files', { name: 'a.pdf', data: 'eA==' })).status, 200);
  assert.equal(fs.existsSync(old), false);
  assert.equal((await post('/api/bots/nope/files', { name: 'a', data: 'eA==' })).status, 404);
  assert.equal((await post('/api/bots/news/files', { name: 'a', data: 'not base64!' })).status, 400);
  assert.equal((await post('/api/bots/news/files', { name: 'a', data: '' })).status, 400);
  assert.equal((await post('/api/bots/news/messages', { text: 'x'.repeat(70000) })).status, 413); // the big limit is for files only
});

test('DELETE reaches features only; built-ins stay GET/POST', async () => {
  assert.equal((await req('DELETE', '/api/boom', POST)).status, 418);
  assert.equal((await req('DELETE', '/api/state', POST)).status, 404);
  assert.equal((await req('DELETE', '/api/state', GOOD)).status, 415); // same gate as POST
  assert.equal((await req('PUT', '/api/state', POST)).status, 405);
});
