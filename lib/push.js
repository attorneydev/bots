// Web Push to the owner's phone PWA. State in <serverDir>/push/: vapid.json, subs.json, outbox.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { encrypt, vapidHeaders, generateVapidKeys } from './webpush.js';

const MAX_SUBS = 20;
const MAX_OUTBOX = 200;
const MAX_ENDPOINT = 2048;
const TIMEOUT_MS = 10_000;
const RETRY_MS = 60_000;
const DROP_MS = 24 * 3600_000;
const PUSH_HOSTS = ['push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com', 'notify.windows.com'];
const PRESENCE_MS = 45_000, MAX_VIEWERS = 50;
const B64U = /^[A-Za-z0-9_-]+$/;

export function validEndpoint(ep) {
  let u;
  if (typeof ep !== 'string' || ep.length > MAX_ENDPOINT) return false;
  try { u = new URL(ep); } catch { return false; }
  return u.protocol === 'https:' && !u.username && !u.password && !u.port
    && PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
}

const validKey = (s, len) => typeof s === 'string' && B64U.test(s) && Buffer.from(s, 'base64url').length === len;

export const payload = (title, text, n, bot) =>
  JSON.stringify({ title: String(title).slice(0, 100), body: String(text ?? '').slice(0, n), url: bot ? `/#bot=${bot}` : '/' });

export const createPushFeature = ({ cfg, engine, now = () => new Date(), fetch: doFetch = globalThis.fetch } = {}) => {
  const dir = path.join(cfg.serverDir, 'push');
  const file = n => path.join(dir, n);
  const subject = cfg.tsUser ? `mailto:${cfg.tsUser}`
    : `https://${cfg.hosts.find(h => !/^(127\.0\.0\.1|localhost)(:|$)/.test(h)) ?? 'localhost'}`;
  let initFailed = false, vapid = null, subs = null, outbox = null, timer = null, closed = false, running = null, queued = false;
  const lastOk = new Map(); // endpoint -> did the latest attempt succeed
  const viewers = new Map(); // client id -> { bot, at }: screens showing a chat right now
  const written = new Map(); // file name -> last content on disk, to skip no-op rewrites

  const read = n => { try { return fs.readFileSync(file(n), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  // tmp + rename: a crash never leaves a truncated state file.
  function write(n, str) {
    if (written.get(n) === str) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = file(`${n}.tmp`);
    fs.writeFileSync(tmp, str, { mode: 0o600 });
    fs.renameSync(tmp, file(n));
    written.set(n, str);
  }
  const saveSubs = () => write('subs.json', JSON.stringify(subs));
  const saveOutbox = () => write('outbox.jsonl', outbox.map(o => JSON.stringify(o) + '\n').join(''));

  // Idempotent; loads (and on first call, when vapid.json is missing, generates) state.
  // Any other read/parse error throws: a regenerated VAPID key would orphan every subscription.
  function init() {
    if (vapid) return;
    const raw = read('vapid.json');
    let v;
    if (raw === null) { v = generateVapidKeys(); write('vapid.json', JSON.stringify(v)); } else { try { v = JSON.parse(raw); } catch { throw new Error('push: vapid.json is unreadable'); } } // fixed text: V8's parse error would quote file content
    if (!v?.priv || !v?.pub) throw new Error('push: vapid.json is invalid');
    const rs = read('subs.json');
    let s = [];
    try { s = JSON.parse(rs ?? '[]'); } catch { console.error('push: subs.json unreadable, starting empty'); }
    written.set('subs.json', rs ?? '[]');
    subs = Array.isArray(s) ? s.filter(x => validEndpoint(x?.endpoint)) : [];
    const ro = read('outbox.jsonl');
    written.set('outbox.jsonl', ro ?? '');
    outbox = [];
    for (const l of (ro ?? '').split('\n')) {
      if (!l) continue;
      try { const o = JSON.parse(l); if (validEndpoint(o.endpoint) && typeof o.body === 'string' && Number.isFinite(o.at)) outbox.push(o); } catch { /* skip bad line */ }
    }
    outbox = outbox.slice(-MAX_OUTBOX);
    vapid = v;
  }

  const hostOf = ep => { try { return new URL(ep).hostname; } catch { return '?'; } };
  function mark(ep, ok, why) {
    const prev = lastOk.get(ep);
    lastOk.set(ep, ok);
    if (!ok && prev !== false) console.error(`push: delivery to ${hostOf(ep)} failing (${why})`);
    else if (ok && prev === false) console.error(`push: delivery to ${hostOf(ep)} recovered`);
  }

  // Returns the HTTP status; throws {permanent:true} when the entry can never be sent.
  async function deliver(sub, o) {
    let body;
    try { body = encrypt(Buffer.from(o.body), sub.keys.p256dh, sub.keys.auth); } catch { throw Object.assign(new Error('encrypt'), { permanent: true }); }
    const ttl = Math.max(1, Math.floor((o.at + DROP_MS - now().getTime()) / 1000));
    const r = await doFetch(sub.endpoint, {
      method: 'POST',
      headers: { ...vapidHeaders(sub.endpoint, subject, vapid), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: 'normal' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await r.arrayBuffer?.().catch(() => {});
    return r.status;
  }

  async function doFlush() {
    init();
    const done = new Set(), failed = new Set();
    for (const o of outbox.slice()) {
      if (closed) break; // still persist what was delivered
      const sub = subs.find(s => s.endpoint === o.endpoint);
      if (!sub || now().getTime() - o.at > DROP_MS) { done.add(o); continue; }
      if (failed.has(o.endpoint)) continue; // one failing request per endpoint per flush
      let status = 0;
      try { status = await deliver(sub, o); } catch (e) { if (e.permanent) status = -1; }
      if (status >= 200 && status < 300) { mark(o.endpoint, true); done.add(o); }
      else if (status === 404 || status === 410) { subs = subs.filter(s => s.endpoint !== o.endpoint); lastOk.delete(o.endpoint); done.add(o); }
      else if (status === -1 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) { mark(o.endpoint, false, status === -1 ? 'bad subscription keys' : status); done.add(o); }
      else { mark(o.endpoint, false, status || 'network'); failed.add(o.endpoint); }
    }
    // filter the live arrays: an unsubscribe or a new event may have landed during the awaits
    outbox = outbox.filter(o => !done.has(o) && subs.some(s => s.endpoint === o.endpoint));
    saveSubs(); saveOutbox();
  }
  // At most one running and one queued flush; the promise resolves when the backlog pass is complete.
  const flush = () => {
    if (closed) return Promise.resolve();
    if (running) { queued = true; return running; }
    running = (async () => {
      try { do { queued = false; await doFlush(); } while (queued && !closed); }
      catch (e) { console.error(`push: flush failed: ${e.message}`); }
      finally { running = null; }
    })();
    return running;
  };

  function send(title, text, n, bot) {
    if (closed) return Promise.resolve();
    init();
    if (!subs.length) return Promise.resolve();
    const body = payload(title, text, n, bot);
    const at = now().getTime();
    for (const s of subs) outbox.push({ endpoint: s.endpoint, body, at });
    outbox = outbox.slice(-MAX_OUTBOX);
    saveOutbox(); // persisted before the first attempt
    return flush();
  }

  // owner's choice: one format, only "this bot has something for you"; the chat holds the text
  const viewed = bot => { const t = now().getTime(); return [...viewers.values()].some(v => v.bot === bot && t - v.at < PRESENCE_MS); };
  const ping = bot => viewed(bot) ? undefined : send(`New message from ${engine.botDef?.(bot)?.displayName ?? bot}`, '', 0, bot);
  engine.on('notify', n => { ping(n.bot); });
  // every finished reply pushes, whatever started it (interrupted runs already produce a notify)
  engine.on('finish', r => { if (r.status === 'error' || r.status === 'done') ping(r.bot); });

  return {
    name: 'push',
    flush,
    start() {
      try { init(); } catch (e) { initFailed = true; console.error(`push: init failed: ${e.message}`); return; }
      timer = setInterval(flush, RETRY_MS);
      timer.unref();
    },
    close() { closed = true; clearInterval(timer); }, // does not wait for the network
    health() { return { pushOk: !initFailed && (!subs || !subs.length || subs.some(s => lastOk.get(s.endpoint) !== false)) }; },
    route(ctx) {
      if (ctx.seg[0] !== 'push' || ctx.seg.length !== 2) return false;
      const post = ctx.method === 'POST', op = ctx.seg[1];
      if (!(op === 'key' && !post) && !(post && ['subscribe', 'unsubscribe', 'test', 'presence'].includes(op))) return false;
      init();
      if (op === 'key') { ctx.send(200, { key: vapid.pub }); return true; }
      const { endpoint, keys } = ctx.body;
      if (op === 'presence') {
        const { id, bot } = ctx.body;
        if (typeof id !== 'string' || !/^[a-z0-9]{8,40}$/.test(id) || (bot !== null && !(typeof bot === 'string' && NAME_RE.test(bot)))) ctx.fail(400, 'bad presence');
        const t = now().getTime();
        for (const [k, v] of viewers) if (t - v.at >= PRESENCE_MS) viewers.delete(k);
        if (bot === null) viewers.delete(id);
        else if (viewers.has(id) || viewers.size < MAX_VIEWERS) viewers.set(id, { bot, at: t });
        ctx.send(200, { ok: true });
        return true;
      }
      if (op === 'test') {
        send('Bots', 'Test notification', 500);
        ctx.send(200, { ok: true, subscriptions: subs.length });
        return true;
      }
      if (!validEndpoint(endpoint)) ctx.fail(400, 'bad endpoint');
      if (op === 'unsubscribe') {
        subs = subs.filter(s => s.endpoint !== endpoint); outbox = outbox.filter(o => o.endpoint !== endpoint); lastOk.delete(endpoint);
        saveSubs(); saveOutbox();
      } else {
        if (!keys || !validKey(keys.p256dh, 65) || !validKey(keys.auth, 16)) ctx.fail(400, 'bad keys');
        const rest = subs.filter(s => s.endpoint !== endpoint);
        if (rest.length >= MAX_SUBS) ctx.fail(400, 'too many subscriptions');
        subs = [...rest, { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }];
        saveSubs();
      }
      ctx.send(200, { ok: true });
      return true;
    },
  };
};
