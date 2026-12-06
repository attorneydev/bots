// Web Push to the owner's phone PWA. State in <serverDir>/push/: vapid.json, subs.json, outbox.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { encrypt, vapidHeaders, generateVapidKeys } from './webpush.js';

const MAX_SUBS = 20;
const RETRY_MS = 60_000;
const DROP_MS = 24 * 3600_000;
const PUSH_HOSTS = ['push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com', 'notify.windows.com'];
const B64U = /^[A-Za-z0-9_-]+$/;

export function validEndpoint(ep) {
  let u;
  try { u = new URL(ep); } catch { return false; }
  return u.protocol === 'https:' && !u.username && !u.password && !u.port
    && PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
}

const validKey = (s, len) => typeof s === 'string' && B64U.test(s) && Buffer.from(s, 'base64url').length === len;

export const createPushFeature = ({ cfg, engine, now = () => new Date(), fetch: doFetch = globalThis.fetch } = {}) => {
  const dir = path.join(cfg.serverDir, 'push');
  const file = n => path.join(dir, n);
  const subject = cfg.tsUser ? `mailto:${cfg.tsUser}`
    : `https://${cfg.hosts.find(h => !/^(127\.0\.0\.1|localhost)(:|$)/.test(h)) ?? 'localhost'}`;
  let vapid = null, subs = null, outbox = null, timer = null, chain = Promise.resolve();
  const lastOk = new Map(); // endpoint -> did the latest attempt succeed

  const readJson = (n, def) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return def; } };
  const write = (n, s) => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(file(n), s, { mode: 0o600 }); };
  const saveSubs = () => write('subs.json', JSON.stringify(subs));
  const saveOutbox = () => write('outbox.jsonl', outbox.map(o => JSON.stringify(o) + '\n').join(''));

  // Idempotent; loads (and on first call generates) state. Called by start() and lazily by early events/routes.
  function init() {
    if (vapid) return;
    let v = readJson('vapid.json', null);
    if (!v?.priv || !v?.pub) { v = generateVapidKeys(); write('vapid.json', JSON.stringify(v)); }
    vapid = v;
    const s = readJson('subs.json', []);
    subs = Array.isArray(s) ? s.filter(x => validEndpoint(x?.endpoint)) : [];
    outbox = [];
    try {
      for (const l of fs.readFileSync(file('outbox.jsonl'), 'utf8').split('\n')) {
        if (!l) continue;
        try { const o = JSON.parse(l); if (typeof o.endpoint === 'string' && typeof o.body === 'string' && Number.isFinite(o.at)) outbox.push(o); } catch { /* skip bad line */ }
      }
    } catch { /* none yet */ }
  }

  async function deliver(sub, body) {
    const r = await doFetch(sub.endpoint, {
      method: 'POST',
      headers: { ...vapidHeaders(sub.endpoint, subject, vapid), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal' },
      body: encrypt(Buffer.from(body), sub.keys.p256dh, sub.keys.auth),
      signal: AbortSignal.timeout(15_000),
    });
    await r.arrayBuffer?.().catch(() => {});
    return r.status;
  }

  async function doFlush() {
    init();
    const keep = [];
    for (const o of outbox) {
      const sub = subs.find(s => s.endpoint === o.endpoint);
      if (!sub || now().getTime() - o.at > DROP_MS) continue;
      let status = 0;
      try { status = await deliver(sub, o.body); } catch { /* network error: retry */ }
      if (status >= 200 && status < 300) { lastOk.set(o.endpoint, true); continue; }
      if (status === 404 || status === 410) { subs = subs.filter(s => s.endpoint !== o.endpoint); lastOk.delete(o.endpoint); continue; }
      lastOk.set(o.endpoint, false);
      keep.push(o);
    }
    outbox = keep.filter(o => subs.some(s => s.endpoint === o.endpoint)); // a 410 mid-loop drops its later items too
    saveSubs(); saveOutbox();
  }
  const flush = () => (chain = chain.then(doFlush).catch(e => console.error(`push: flush failed: ${e.message}`)));

  function send(title, text, n, bot) {
    init();
    if (!subs.length) return flush();
    const body = JSON.stringify({ title: String(title).slice(0, 100), body: String(text ?? '').slice(0, n), url: bot ? `/#bot=${bot}` : '/' });
    const at = now().getTime();
    for (const s of subs) outbox.push({ endpoint: s.endpoint, body, at });
    return flush();
  }

  engine.on('notify', n => { send(n.bot, n.text, 500, n.bot).catch(() => {}); });
  engine.on('finish', r => {
    // interrupted runs already produce a notify
    if (r.status === 'error' || (r.status === 'done' && (r.trigger === 'schedule' || r.trigger === 'webhook'))) {
      send(r.bot, r.resultText ?? r.error ?? '', 300, r.bot).catch(() => {});
    }
  });

  return {
    name: 'push',
    flush,
    start() {
      try { init(); } catch (e) { console.error(`push: init failed: ${e.message}`); return; }
      timer = setInterval(flush, RETRY_MS);
      timer.unref();
    },
    stop() { clearInterval(timer); return chain; },
    health() { return { pushOk: !subs || !subs.length || subs.some(s => lastOk.get(s.endpoint) !== false) }; },
    route(ctx) {
      if (ctx.seg[0] !== 'push' || ctx.seg.length !== 2) return false;
      const post = ctx.method === 'POST', op = ctx.seg[1];
      if (!(op === 'key' && !post) && !(post && ['subscribe', 'unsubscribe', 'test'].includes(op))) return false;
      init();
      if (op === 'key') { ctx.send(200, { key: vapid.pub }); return true; }
      const { endpoint, keys } = ctx.body;
      if (op === 'test') {
        send('Bots', 'Test bildirimi', 500).catch(() => {});
        ctx.send(200, { ok: true, subscriptions: subs.length });
        return true;
      }
      if (typeof endpoint !== 'string' || !validEndpoint(endpoint)) ctx.fail(400, 'bad endpoint');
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
