import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { RUN_ID_RE, NAME_RE } from './config.js';
import { createRunStore } from './runs.js';
import { subagents, lite } from './stream.js';

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 20000;
const MAX_FILE = 10 * 1024 * 1024; // one chat attachment, decoded
const FILE_BODY = Math.ceil(MAX_FILE / 3) * 4 + 4096; // base64 + the JSON around it
const FILE_KEEP_MS = 7 * 86_400_000;
const HEARTBEAT_MS = 15_000;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};

// Gate for every /api/* request: DNS-rebinding (Host), tailnet identity, CSRF (JSON type + Origin).
export function checkRequest(req, cfg) {
  const h = req.headers;
  if (!cfg.hosts.includes(h.host)) return { status: 421, error: 'bad host' };
  if (cfg.tsUser && h['tailscale-user-login'] !== cfg.tsUser) return { status: 403, error: 'forbidden' };
  if (req.method !== 'GET') {
    if (String(h['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') return { status: 415, error: 'content-type must be application/json' };
    let host = null;
    try { host = new URL(h.origin).host; } catch { /* missing or malformed */ }
    if (!host || !cfg.hosts.includes(host)) return { status: 403, error: 'bad origin' };
  }
  return null;
}

const httpErr = (status, error) => Object.assign(new Error(error), { status });

async function readBody(req, max = MAX_BODY) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw httpErr(413, 'body too large');
    chunks.push(c);
  }
  let v;
  try { v = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { throw httpErr(400, 'invalid json'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw httpErr(400, 'body must be a json object');
  return v;
}

const intParam = (v, def, min, max, name) => {
  if (v === null) return def;
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < min || n > max) throw httpErr(400, `bad ${name}`);
  return n;
};
const stripUnit = ({ unit, ...rest }) => rest;

export function createHttpServer({ engine, cfg, publicDir, store = createRunStore(path.join(cfg.serverDir, 'runs')), features = [] }) {
  const build = Date.now().toString(36); // changes on every deploy (restart): the app reloads itself when it sees a new one
  const send = (res, code, data, type = 'application/json', cache = 'no-store') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': cache });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  const knownBot = name => NAME_RE.test(name) && engine.names().includes(name);

  // Subscribe first, then tail the stream file with our own byte offset: no gap, no duplicate.
  // Live notifications only wake us up; the data always comes from the file.
  function sse(req, res, bot, id) {
    const parser = engine.streamParser(bot, id);
    if (!parser) { res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: 'run stream unavailable' })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    const file = store.paths(bot, id).stream;
    const dec = new StringDecoder('utf8');
    let off = 0, closed = false, unsub = null, hb = null;
    const seen = []; let subs = '[]'; // the sub-agent cards are derived from all events so far and sent when they change
    const emit = evs => {
      // the long copies (inputFull, resultFull, task summary) are for the run detail and the sub-agent list only
      for (const { inputFull, resultFull, ...e } of evs) res.write(`data: ${JSON.stringify(e.type === 'task' ? { ...e, summary: undefined } : e)}\n\n`);
      seen.push(...evs);
      const now = JSON.stringify(lite(subagents(seen), true));
      if (now !== subs) { subs = now; res.write(`data: ${JSON.stringify({ type: 'subagents', list: JSON.parse(now) })}\n\n`); }
    };
    const pump = () => {
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        const size = fs.fstatSync(fd).size;
        if (size <= off) return;
        const buf = Buffer.alloc(size - off);
        const n = fs.readSync(fd, buf, 0, buf.length, off);
        off += n;
        emit(parser.push(dec.write(buf.subarray(0, n))));
      } catch { /* no stream file yet */ } finally { if (fd !== undefined) fs.closeSync(fd); }
    };
    const finish = () => { closed = true; clearInterval(hb); unsub?.(); res.end(); };
    unsub = engine.subscribe(bot, id, ev => {
      if (closed) return;
      if (ev.type !== 'end') return pump();
      pump();
      emit(parser.push(dec.end()));
      emit(parser.end());
      res.write(`event: end\ndata: ${JSON.stringify(ev.run)}\n\n`);
      finish();
    });
    if (closed) return;
    if (!unsub) { finish(); return; }
    pump();
    hb = setInterval(() => res.write(': hb\n\n'), HEARTBEAT_MS);
    req.on('close', () => { if (!closed) { closed = true; clearInterval(hb); unsub?.(); } });
  }

  async function api(req, res, url) {
    for (const f of features) {
      if (f.loopback && await f.loopback({ req, url, send: (code, data, type) => send(res, code, data, type) })) return;
    }
    const gate = checkRequest(req, cfg);
    if (gate) return send(res, gate.status, { error: gate.error });
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') return send(res, 405, { error: 'method' });
    const post = req.method === 'POST';
    let seg;
    try { seg = url.pathname.split('/').slice(2).map(decodeURIComponent); } catch { return send(res, 404, { error: 'not found' }); }
    const [a, b, c, d] = seg;
    const q = url.searchParams;
    const body = post ? await readBody(req, (a === 'bots' && c === 'files') || a === 'dictation' ? FILE_BODY : MAX_BODY) : null; // before any route: size/shape errors win over 404s
    const notFound = () => send(res, 404, { error: 'not found' });

    // Features run after the gate and body read, before the built-ins; a falsy return falls through.
    const ctx = { req, res, method: req.method, seg, q, body, send: (code, data, type, cache) => send(res, code, data, type, cache), fail: (status, message) => { throw httpErr(status, message); } };
    for (const f of features) if (f.route && await f.route(ctx)) return;

    if (!post && req.method !== 'GET') return notFound(); // DELETE belongs to features only

    if (!post) {
      if (a === 'providers' && !b) return send(res, 200, engine.providers());
      if (a === 'state' && !b) return send(res, 200, { build, tz: cfg.tz, paused: engine.pausedAll(), bots: engine.bots(), errors: engine.errors(), projects: engine.projects(), notices: engine.notices() });
      if (a === 'projects' && b && c === 'icon' && !d) {
        const f = NAME_RE.test(b) ? engine.projectIcon(b) : null; // the file name was validated when the projects were loaded
        let buf = null;
        try { if (f) buf = fs.readFileSync(f); } catch { /* no icon */ }
        return buf ? send(res, 200, buf, MIME[path.extname(f).toLowerCase()], 'max-age=3600') : notFound();
      }
      if (a === 'notifications' && !b) return send(res, 200, engine.notifications({ limit: intParam(q.get('limit'), 50, 1, 200, 'limit') }));
      if (a === 'bots' && b && !c) {
        const v = NAME_RE.test(b) ? engine.bot(b) : null;
        return v ? send(res, 200, v) : notFound();
      }
      if (a === 'bots' && b && c === 'runs' && !d) {
        if (!knownBot(b)) return notFound();
        const before = q.get('before');
        if (before !== null && !RUN_ID_RE.test(before)) throw httpErr(400, 'bad before');
        const limit = intParam(q.get('limit'), 20, 1, 100, 'limit');
        return send(res, 200, store.list(b, { limit, before }).map(stripUnit));
      }
      if (a === 'runs' && b && c && (!d || d === 'events') && seg.length <= (d ? 4 : 3)) {
        const run = RUN_ID_RE.test(c) ? engine.runView(b, c) : null;
        if (!run) return notFound();
        if (d === 'events') return sse(req, res, b, c);
        const events = engine.events(b, c);
        return send(res, 200, { run, events, subagents: subagents(events) });
      }
      return notFound();
    }

    if (a === 'pause' && !b) { engine.pauseAll(); return send(res, 200, { ok: true }); }
    if (a === 'unpause' && !b) { engine.unpauseAll(); return send(res, 200, { ok: true }); }
    if (a === 'bots' && b && c === 'seen' && !d) {
      if (!knownBot(b)) return notFound();
      engine.markSeen(b);
      return send(res, 200, { ok: true });
    }
    if (a === 'bots' && b && (c === 'pause' || c === 'unpause') && !d) {
      if (!knownBot(b)) return notFound();
      engine[c](b);
      return send(res, 200, { ok: true });
    }
    if (a === 'bots' && b && c === 'routines' && !d) {
      if (!knownBot(b)) return notFound();
      const { key, action } = body;
      const r = engine.routine(b, String(key ?? ''), action);
      return send(res, r.status, r.status === 200 ? { ok: true } : { error: r.error });
    }
    if (a === 'bots' && b && c === 'messages' && !d) {
      if (!knownBot(b)) return notFound();
      const { text, replyTo, newSession, selection } = body;
      if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw httpErr(400, 'bad text');
      if (replyTo !== undefined && typeof replyTo !== 'string') throw httpErr(400, 'bad replyTo');
      if (newSession !== undefined && typeof newSession !== 'boolean') throw httpErr(400, 'bad newSession');
      if (selection !== undefined && (!selection || typeof selection !== 'object' || Array.isArray(selection))) throw httpErr(400, 'bad selection');
      const r = engine.submit(b, { trigger: 'chat', manualChat: true, prompt: text, replyTo, newSession, context: engine.mentionContext(b, text), ...(selection === undefined ? {} : { selection }) });
      if (r.ok) return send(res, 202, { run: r.run });
      if (r.reason === 'unknown_bot') return notFound();
      return send(res, ['bad_reply', 'invalid_selection'].includes(r.reason) ? 400 : 409, { error: r.reason });
    }
    if (a === 'bots' && b && c === 'files' && !d) {
      if (!knownBot(b)) return notFound();
      const { name, data } = body;
      if (typeof name !== 'string' || typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw httpErr(400, 'bad file');
      const buf = Buffer.from(data, 'base64');
      if (buf.length > MAX_FILE) throw httpErr(413, 'file too large');
      // The bot sees its own ctl dir read-only; it is setgid bot-<name>, so 0640 files are readable by the bot alone.
      const dir = path.join(cfg.ctlDir, b, 'uploads');
      fs.mkdirSync(dir, { recursive: true, mode: 0o710 }); // no chmod: it would drop the inherited setgid
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        try { if (Date.now() - fs.statSync(p).mtimeMs > FILE_KEEP_MS) fs.rmSync(p, { force: true }); } catch { /* raced */ }
      }
      const safe = name.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^[._]+/, '').slice(-80) || 'file';
      const file = path.join(dir, `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}-${safe}`);
      fs.writeFileSync(file, buf, { mode: 0o640, flag: 'wx' });
      fs.chmodSync(file, 0o640);
      return send(res, 200, { path: file });
    }
    if (a === 'runs' && b && c && d === 'continue' && seg.length === 4) {
      if (!NAME_RE.test(b) || !RUN_ID_RE.test(c)) return notFound();
      const { selection, confirm } = body;
      if (!selection || typeof selection !== 'object' || Array.isArray(selection) || (confirm !== undefined && typeof confirm !== 'boolean')) throw httpErr(400, 'bad continuation');
      const r = engine.continueRun(b, c, { selection, confirm });
      if (r.ok) return send(res, 202, { run: r.run });
      return send(res, r.reason === 'unknown_run' ? 404 : r.reason === 'invalid_selection' ? 400 : 409, { error: r.reason });
    }
    if (a === 'runs' && b && c && d === 'stop' && seg.length === 4) {
      if (!NAME_RE.test(b) || !RUN_ID_RE.test(c)) return notFound();
      const r = engine.stop(b, c);
      if (r.ok) return send(res, 200, { ok: true });
      return send(res, r.reason === 'unknown_run' ? 404 : 409, { error: r.reason });
    }
    if (a === 'runs' && b && c && d === 'edit' && seg.length === 4) {
      if (!NAME_RE.test(b) || !RUN_ID_RE.test(c)) return notFound();
      const { text } = body;
      if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw httpErr(400, 'bad text');
      const r = engine.edit(b, c, text, engine.mentionContext(b, text));
      if (r.ok) return send(res, 200, { run: r.run });
      return send(res, 409, { error: r.reason });
    }
    return notFound();
  }

  function files(res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 404, 'not found', 'text/plain'); }
    const root = path.resolve(publicDir);
    const f = path.resolve(root, '.' + (rel === '/' ? '/index.html' : rel));
    if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return send(res, 404, 'not found', 'text/plain');
    const ext = path.extname(f); // fonts are immutable for a year: a replaced font needs a new file name
    send(res, 200, fs.readFileSync(f), MIME[ext] || 'application/octet-stream', ext === '.woff2' ? 'public, max-age=31536000, immutable' : 'no-store');
  }

  // Read-only liveness for the local metric script and `tailscale serve`: Host check only.
  function health(req, res) {
    if (!cfg.hosts.includes(req.headers.host)) return send(res, 421, { error: 'bad host' });
    if (req.method !== 'GET') return send(res, 405, { error: 'method' });
    let h;
    try { h = engine.health(); } catch (e) { console.error(`http: health failed: ${e.stack || e}`); return send(res, 500, { ok: false }); }
    const extra = {};
    for (const f of features) {
      try { Object.assign(extra, f.health?.()); } catch (e) { console.error(`http: ${f.name} health failed: ${e.stack || e}`); }
    }
    send(res, h.ok ? 200 : 503, { ...extra, ...h, uptimeSec: Math.round(process.uptime()) });
  }

  return http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); res.end(); return; }
    if (url.pathname === '/health') return health(req, res);
    const run = url.pathname === '/api' || url.pathname.startsWith('/api/') ? api(req, res, url) : Promise.resolve(files(res, url));
    run.catch(e => {
      if (!e.status) console.error(`http: ${req.method} ${url.pathname}: ${e.stack || e}`);
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
      else res.end();
    });
  });
}
