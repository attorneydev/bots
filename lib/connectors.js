import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns/promises';
import { createVault } from './vault.js';

const TOOL_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const REF_RE = /^(shared|bot):([a-z][a-z0-9-]{0,30}[a-z0-9])$/;
const CONNECTOR_ID_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const TIMEOUT_MS = 60_000;
const MAX_BODY = 4 * 1024 * 1024;
const STATE_TTL_MS = 10 * 60_000;
const EXPIRY_SKEW_MS = 60_000;
const NOT_AUTHORIZED = 'connector not authorized: owner must connect it in Settings';
const OAUTH_DIR = '_oauth';
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const isHttps = u => { try { return new URL(u).protocol === 'https:'; } catch { return false; } };
const oauthErr = message => Object.assign(new Error(message), { status: 502 });
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// The OAuth callback loads in the app's own window (Connect navigates the same tab, which an installed PWA shows in-app),
// so the page always leads back into the app: at once after success, after a few seconds (and by link) after a failure.
const callbackPage = (msg, ok) => {
  const back = `/#connectors=${ok ? 'connected' : 'failed'}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta http-equiv="refresh" content="${ok ? 0 : 5};url=${back}"><title>Bots connector</title></head>`
    + `<body><p>${esc(msg)}</p><p><a href="${back}">Back to Bots</a></p></body></html>`;
};

// ---- outbound destination policy (SSRF): HTTPS only, globally routable addresses only, checked after DNS resolution
const WIDTH = { 4: 32, 6: 128 };
function parseNet(s) {
  if (typeof s !== 'string' || s.length > 80 || s.includes('%')) return null;
  const [ip, p, ...more] = s.split('/');
  const v = net.isIP(ip);
  if (!v || more.length || (v === 6 && ip.includes('.')) || (p !== undefined && !/^\d{1,3}$/.test(p))) return null;
  const bits = p === undefined ? WIDTH[v] : Number(p);
  if (bits > WIDTH[v]) return null;
  let a;
  if (v === 4) a = ip.split('.').reduce((n, o) => n * 256n + BigInt(o), 0n);
  else {
    const [l, r] = ip.split('::');
    const L = l ? l.split(':') : [], R = r ? r.split(':') : [];
    const g = ip.includes('::') ? [...L, ...Array(8 - L.length - R.length).fill('0'), ...R] : ip.split(':');
    a = g.reduce((n, x) => n * 65536n + BigInt('0x' + x), 0n);
  }
  const drop = BigInt(WIDTH[v] - bits);
  return { v, bits, a: (a >> drop) << drop };
}
const inNet = (netw, ip) => ip.v === netw.v && ip.bits >= netw.bits && (ip.a >> BigInt(WIDTH[ip.v] - netw.bits)) === (netw.a >> BigInt(WIDTH[netw.v] - netw.bits));
const BLOCKED_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
].map(parseNet);
const BLOCKED_V6 = [
  '::/96', '::/128', '::1/128', '64:ff9b:1::/48', '100::/64',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
].map(parseNet);
const MAPPED_V4 = parseNet('::ffff:0:0/96');
const NAT64_V6 = parseNet('64:ff9b::/96');
const BLOCKED = [...BLOCKED_V4, ...BLOCKED_V6];
function parseIp(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return null;
  const v = net.isIP(ip);
  if (!v) return null;
  if (v === 4) return parseNet(ip);
  let s = ip.toLowerCase();
  const idx = s.lastIndexOf(':');
  const tail = s.slice(idx + 1);
  if (tail.includes('.')) {
    const p = tail.split('.').map(Number);
    if (p.length !== 4 || p.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    s = `${s.slice(0, idx + 1)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  return parseNet(s);
}
function blockedIp(ip) {
  const p = parseIp(ip);
  if (!p) return true;
  if (p.v === 6) {
    for (const pref of [MAPPED_V4, NAT64_V6]) {
      if (pref && inNet(pref, p)) {
        const embedded = { v: 4, bits: 32, a: p.a & 0xffffffffn };
        return BLOCKED_V4.some(n => n && inNet(n, embedded));
      }
    }
  }
  return BLOCKED.some(n => n && inNet(n, p));
}

function hostAllowed(u, cfg) {
  const hn = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  // Loopback exception is limited to these exact hostnames.
  if (hn === 'localhost' || hn === '127.0.0.1' || hn === '::1') return true;
  const port = u.port || '443';
  for (const h of cfg.hosts ?? []) {
    const s = String(h).trim().toLowerCase();
    if (!s) continue;
    try {
      const x = new URL('https://' + s);
      if (x.hostname.replace(/^\[|\]$/g, '').toLowerCase() === hn && (x.port || '443') === port) return true;
    } catch { /* not a host */ }
  }
  return false;
}

function canonicalUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' || x.username || x.password) return null;
    x.hash = '';
    return x.toString();
  } catch { return null; }
}
function issuerOk(u) {
  if (typeof u !== 'string') return false;
  try { const x = new URL(u); return x.protocol === 'https:' && !x.username && !x.password && !x.search && !x.hash; } catch { return false; }
}

function stageError() { return Object.assign(new Error('blocked destination'), { code: 'EBLOCKED' }); }

// Resolve once and return only globally routable addresses. The default transport pins a connection to these addresses.
async function resolveDestination(url, lookup, allowLookupFailure) {
  let u;
  try { u = new URL(url); } catch { throw stageError(); }
  if (u.protocol !== 'https:' || u.username || u.password) throw stageError();
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const literal = net.isIP(host);
  if (literal) {
    if (blockedIp(host)) throw stageError();
    return [{ address: host, family: literal }];
  }
  let res;
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('lookup timeout'), { code: 'ETIMEOUT' })), allowLookupFailure ? 1500 : TIMEOUT_MS).unref?.());
    res = await Promise.race([lookup(host, { all: true, verbatim: true }), timeout]);
  } catch (e) {
    if (allowLookupFailure) return null;
    throw stageError();
  }
  const list = (Array.isArray(res) ? res : [res]).filter(r => r && typeof r.address === 'string');
  if (!list.length) {
    if (allowLookupFailure) return null;
    throw stageError();
  }
  for (const r of list) if (blockedIp(r.address)) throw stageError();
  return list.map(r => ({ address: r.address, family: net.isIP(r.address) }));
}

function pinnedLookup(addresses) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    const list = addresses.map(a => ({ address: a.address, family: a.family }));
    if (options?.all) return cb(null, list);
    const fam = options?.family;
    const pick = (fam === 4 || fam === 6) ? list.find(a => a.family === fam) : list[0];
    if (!pick) return cb(Object.assign(new Error('no address'), { code: 'ENOTFOUND' }));
    cb(null, pick.address, pick.family);
  };
}

class FetchResponse {
  constructor(status, headers, text) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this._headers = headers || {};
    this._text = text;
    this.headers = { get: name => { const v = this._headers[String(name).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v ?? null); } };
  }
  async text() { return this._text; }
}

// Minimal HTTPS transport with a connection-time pinned lookup and no redirects.
function httpsFetch(url, init = {}, addresses) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const headers = { ...(init.headers || {}) };
    const body = init.body;
    if (body !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) headers['Content-Length'] = Buffer.byteLength(body);
    const opts = {
      protocol: 'https:',
      hostname: host,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: init.method || 'GET',
      headers,
      signal: init.signal,
      servername: net.isIP(host) ? undefined : host,
    };
    if (!net.isIP(host) && addresses) opts.lookup = pinnedLookup(addresses);
    const req = https.request(opts, res => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) { res.resume(); reject(new Error('redirect blocked')); return; }
      const chunks = []; let n = 0;
      res.on('data', c => {
        n += c.length;
        if (n > MAX_BODY * 2) { req.destroy(); reject(new Error('response too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(new FetchResponse(status, res.headers, Buffer.concat(chunks).toString('utf8'))));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function identityHash(r) {
  return crypto.createHash('sha256').update(JSON.stringify([
    r.id ?? null, r.url ?? null, r.issuer ?? null, r.resource ?? null, r.client_id ?? null,
    r.authorization_endpoint ?? null, r.token_endpoint ?? null, r.registration_endpoint ?? null,
  ])).digest('hex');
}

// Normalized entry or null (an invalid entry disables only itself).
export function parseConnector(e) {
  if (!plain(e) || !plain(e.auth) || typeof e.url !== 'string' || !Array.isArray(e.allowTools)) return null;
  try { if (new URL(e.url).protocol !== 'https:') return null; } catch { return null; }
  if (!e.allowTools.every(t => typeof t === 'string' && TOOL_RE.test(t))) return null;
  const a = e.auth;
  if (a.type === 'oauth') return { url: e.url, auth: { type: 'oauth' }, allowTools: e.allowTools };
  if (a.type !== undefined && a.type !== 'basic') return null;
  const { scheme, user, secret } = a;
  if (typeof scheme !== 'string' || !/^[A-Za-z][A-Za-z ]{0,30}$/.test(scheme) || !REF_RE.test(user) || !REF_RE.test(secret)) return null;
  return { url: e.url, auth: { scheme, user, secret }, allowTools: e.allowTools };
}

function readConnectorsFile(home) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, '_connectors.json'), 'utf8'));
    return plain(raw) ? raw : {};
  } catch { return {}; }
}

// Read on each call so edits to _connectors.json apply without a restart. Missing/broken file: no connectors.
export function loadConnector(home, id) {
  const raw = readConnectorsFile(home);
  return Object.hasOwn(raw, id) ? parseConnector(raw[id]) : null;
}

const rpcError = (id, message) => ({ jsonrpc: '2.0', id, error: { code: -32000, message } });

function parseSse(text) {
  const out = [];
  for (const ev of text.split(/\r?\n\r?\n/)) {
    const data = ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    if (data) try { out.push(JSON.parse(data)); } catch { /* skip a malformed event */ }
  }
  return out;
}

function parseAuthHeader(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const m of header.matchAll(/([A-Za-z_][A-Za-z0-9_-]*)=(?:"([^"]*)"|([^\s,]+))/g)) out[m[1].toLowerCase()] = m[2] ?? m[3];
  return out;
}

function readJsonFile(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return plain(v) ? v : null;
  } catch { return null; }
}
const hasAccess = t => !!t && typeof t.access_token === 'string' && t.access_token.length > 0;

function metadataUrls(issuer) {
  const u = new URL(issuer);
  const origin = u.origin;
  const p = u.pathname.replace(/\/+$/, '');
  const urls = [
    `${origin}/.well-known/oauth-authorization-server${p}`,
    `${origin}/.well-known/openid-configuration${p}`,
  ];
  if (p) urls.push(
    `${origin}${p}/.well-known/oauth-authorization-server`,
    `${origin}${p}/.well-known/openid-configuration`,
  );
  return [...new Set(urls)];
}

export function createConnectorsFeature({ cfg, engine, fetchFn, lookup = dns.lookup, now = () => Date.now() }) {
  const vault = createVault(cfg);
  const customFetch = typeof fetchFn === 'function' ? fetchFn : null;
  const hidden = new Set(); // tool names already logged as hidden
  const refreshInFlight = new Map(); // connector id -> shared refresh promise
  const recordLocks = new Map(); // connector id -> mutation queue
  const lastGeneration = new Map(); // connector id -> highest generation handed out in this process
  const states = new Map(); // oauth state -> pending authorization
  const nowMs = () => {
    const v = now();
    const n = v instanceof Date ? v.getTime() : Number(v);
    return Number.isFinite(n) ? n : Date.now();
  };
  const read = (bot, ref) => {
    const [, scope, name] = REF_RE.exec(ref);
    return fs.readFileSync(vault.path(scope === 'shared' ? '_shared' : bot, name), 'utf8').replace(/\n+$/, '');
  };

  async function outboundFetch(url, init = {}) {
    if (!isHttps(url)) throw stageError();
    const addrs = await resolveDestination(url, lookup, !!customFetch);
    if (customFetch) return customFetch(url, { ...init, redirect: 'error' });
    return httpsFetch(url, init, addrs);
  }

  // ---- OAuth credential records: one server-only JSON file per connector id under <vault>/_oauth/
  // This namespace is outside shared:/bot: secret scopes and cannot be named by vault refs, secret-run or bot tools.
  function recordKey(id) { return `oauth:${id}`; }
  function recordPath(id) { return path.join(cfg.secrets, OAUTH_DIR, `${id}.json`); }
  function readRecord(id) {
    if (!CONNECTOR_ID_RE.test(id)) return null;
    const r = readJsonFile(recordPath(id));
    if (!r) return null;
    if (r.id !== undefined && r.id !== id) return null;
    if (r.connector_id !== undefined && r.connector_id !== id) return null;
    return r;
  }
  function writeRecord(id, rec) {
    const dir = path.join(cfg.secrets, OAUTH_DIR);
    const file = recordPath(id);
    const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        const buf = Buffer.from(JSON.stringify(rec));
        if (fs.writeSync(fd, buf) !== buf.length) throw Object.assign(new Error('short write'), { code: 'ESHORT' });
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch (e) {
      console.error(`connectors: credential write failed for ${id}: ${e.code || 'error'}`);
      try { fs.unlinkSync(tmp); } catch { /* not created */ }
      throw Object.assign(new Error('could not store token'), { status: 500 });
    }
  }
  function nextGeneration(id, existing) {
    const cur = Number.isInteger(existing?.generation) ? existing.generation : 0;
    const g = Math.max(cur, lastGeneration.get(id) ?? 0) + 1;
    lastGeneration.set(id, g);
    return g;
  }
  function withLock(id, fn) {
    const key = recordKey(id);
    const prev = recordLocks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise(r => { release = r; });
    const tail = prev.catch(() => {}).then(() => gate);
    recordLocks.set(key, tail);
    return (async () => {
      await prev.catch(() => {});
      try { return await fn(); } finally {
        release();
        tail.then(() => { if (recordLocks.get(key) === tail) recordLocks.delete(key); }, () => {});
      }
    })();
  }
  function recordIdentityOk(rec, conn, id) {
    if (!plain(rec)) return false;
    const url = canonicalUrl(conn.url);
    if (!url) return false;
    if (rec.id !== undefined && rec.id !== id) return false;
    if (rec.connector_id !== undefined && rec.connector_id !== id) return false;
    if (rec.id === undefined && rec.connector_id === undefined) return false;
    if (rec.url !== url) return false;
    if (rec.resource !== undefined && rec.resource !== url) return false;
    if (!issuerOk(rec.issuer)) return false;
    if (!isHttps(rec.authorization_endpoint) || !isHttps(rec.token_endpoint)) return false;
    if (rec.registration_endpoint !== undefined && rec.registration_endpoint !== null && !isHttps(rec.registration_endpoint)) return false;
    if (typeof rec.client_id !== 'string' || !rec.client_id) return false;
    if (rec.identity_hash !== undefined && rec.identity_hash !== identityHash(rec)) return false;
    return true;
  }
  const expiredRecord = rec => typeof rec.expires_at === 'number' && Number.isFinite(rec.expires_at) && rec.expires_at <= nowMs();
  const expiringRecord = rec => typeof rec.expires_at === 'number' && Number.isFinite(rec.expires_at) && rec.expires_at - nowMs() <= EXPIRY_SKEW_MS;

  function expiresAtFrom(expiresIn) {
    const n = typeof expiresIn === 'number' ? expiresIn : (typeof expiresIn === 'string' && expiresIn.trim() ? Number(expiresIn) : NaN);
    return Number.isFinite(n) && n >= 0 ? nowMs() + n * 1000 : null;
  }

  async function fetchJson(url, init = {}) {
    if (!isHttps(url)) return null;
    try {
      const res = await outboundFetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      if (text.length > MAX_BODY) return { ok: res.ok, status: res.status, headers: res.headers, json: null };
      let json = null;
      try { if (text.trim()) json = JSON.parse(text); } catch { /* not json */ }
      return { ok: res.ok, status: res.status, headers: res.headers, json };
    } catch { return null; }
  }

  async function probeUnauthorized(url) {
    if (!isHttps(url)) return null;
    try {
      const res = await outboundFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bots homeserver', version: '0.1.0' } } }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const wwwAuth = res.headers.get('www-authenticate');
      try { await res.text(); } catch { /* ignore body */ }
      return { status: res.status, wwwAuth };
    } catch { return null; }
  }

  async function discover(conn) {
    const url = canonicalUrl(conn.url);
    if (!url) throw oauthErr('oauth discovery failed');
    const probe = await probeUnauthorized(url);
    let metaUrl = null, challengeScope = null;
    if (probe && probe.status === 401) {
      const h = parseAuthHeader(probe.wwwAuth);
      if (typeof h.scope === 'string' && h.scope.trim()) challengeScope = h.scope.trim();
      if (h.resource_metadata) {
        try { metaUrl = canonicalUrl(new URL(h.resource_metadata, url).toString()); } catch { throw oauthErr('oauth discovery failed'); }
        if (!metaUrl) throw oauthErr('oauth discovery failed');
      }
    }
    let resourceMeta = null;
    if (metaUrl) {
      const r = await fetchJson(metaUrl, { headers: { Accept: 'application/json' } });
      if (!r || !r.ok || !plain(r.json)) throw oauthErr('oauth discovery failed');
      resourceMeta = r.json;
    } else {
      const u = new URL(url);
      const p = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
      const candidates = [
        `${u.origin}/.well-known/oauth-protected-resource${p}`,
        `${u.origin}/.well-known/oauth-protected-resource`,
      ];
      for (const c of new Set(candidates)) {
        const r = await fetchJson(c, { headers: { Accept: 'application/json' } });
        if (r && r.ok && plain(r.json)) { resourceMeta = r.json; break; }
      }
    }
    if (!resourceMeta) throw oauthErr('oauth discovery failed');
    if (typeof resourceMeta.resource !== 'string' || canonicalUrl(resourceMeta.resource) !== url) throw oauthErr('oauth discovery failed');
    let authServers;
    if (resourceMeta.authorization_servers !== undefined) {
      if (!Array.isArray(resourceMeta.authorization_servers) || !resourceMeta.authorization_servers.length || !resourceMeta.authorization_servers.every(s => issuerOk(s))) throw oauthErr('oauth discovery failed');
      authServers = resourceMeta.authorization_servers;
    } else authServers = [new URL(url).origin];
    const scopes = Array.isArray(resourceMeta.scopes_supported) ? resourceMeta.scopes_supported.filter(s => typeof s === 'string' && s) : [];
    let chosen = null;
    for (const issuer of authServers) {
      for (const candidate of metadataUrls(issuer)) {
        if (!isHttps(candidate)) continue;
        const r = await fetchJson(candidate, { headers: { Accept: 'application/json' } });
        if (!r || !r.ok || !plain(r.json)) continue;
        const m = r.json;
        if (m.issuer !== issuer) continue; // exact issuer match (RFC 8414)
        if (!isHttps(m.authorization_endpoint) || !isHttps(m.token_endpoint)) continue;
        if (m.registration_endpoint !== undefined && !isHttps(m.registration_endpoint)) continue;
        if (!Array.isArray(m.code_challenge_methods_supported) || !m.code_challenge_methods_supported.includes('S256')) continue;
        chosen = {
          url,
          resource: url,
          issuer,
          authorization_endpoint: m.authorization_endpoint,
          token_endpoint: m.token_endpoint,
          registration_endpoint: typeof m.registration_endpoint === 'string' ? m.registration_endpoint : null,
          issRequired: m.authorization_response_iss_parameter_supported === true,
          scope: challengeScope || scopes.join(' '),
        };
        break;
      }
      if (chosen) break;
    }
    if (!chosen) throw oauthErr('oauth discovery failed');
    return chosen;
  }

  function publicOrigin() {
    const raw = cfg.publicUrl;
    if (typeof raw !== 'string' || !raw.trim()) return { error: 'set BOTS_PUBLIC_URL' };
    let u;
    try { u = new URL(raw.trim()); } catch { return { error: 'invalid BOTS_PUBLIC_URL' }; }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return { error: 'invalid BOTS_PUBLIC_URL' };
    if (!hostAllowed(u, cfg)) return { error: 'BOTS_PUBLIC_URL host is not allowed' };
    return { origin: u.origin };
  }

  // ---- refresh with generation check and one in-flight promise per connector
  async function performRefresh(id, conn, startGen) {
    const start = readRecord(id);
    if (!recordIdentityOk(start, conn, id)) return null;
    if (Number.isInteger(start.generation) && start.generation !== startGen) {
      if (start.generation > startGen && hasAccess(start)) return start;
      return null;
    }
    if (!start.refresh_token || !isHttps(start.token_endpoint)) return null;
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: start.refresh_token,
      client_id: start.client_id,
      resource: start.resource || start.url,
    });
    const r = await fetchJson(start.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    });
    if (!r || !r.ok || !plain(r.json) || typeof r.json.access_token !== 'string' || !r.json.access_token) return null;
    const j = r.json;
    if (typeof j.issuer === 'string' && j.issuer !== start.issuer) return null;
    const updated = {
      id, connector_id: id,
      url: start.url, issuer: start.issuer, resource: start.resource ?? start.url,
      client_id: start.client_id,
      authorization_endpoint: start.authorization_endpoint,
      token_endpoint: start.token_endpoint,
      registration_endpoint: start.registration_endpoint ?? null,
      scope: typeof j.scope === 'string' ? j.scope : (start.scope ?? ''),
      access_token: j.access_token,
      refresh_token: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : start.refresh_token,
      expires_at: expiresAtFrom(j.expires_in),
    };
    return withLock(id, () => {
      const cur = readRecord(id);
      if (!recordIdentityOk(cur, conn, id)) return null;
      if (cur.generation !== startGen) {
        return cur.generation > startGen && hasAccess(cur) ? cur : null;
      }
      if (cur.url !== start.url || cur.issuer !== start.issuer || cur.client_id !== start.client_id || cur.token_endpoint !== start.token_endpoint) return null;
      const next = { ...updated, generation: nextGeneration(id, cur) };
      next.identity_hash = identityHash(next);
      writeRecord(id, next);
      return next;
    });
  }

  function refreshToken(id, conn, expectedGen) {
    const fresh = readRecord(id);
    if (recordIdentityOk(fresh, conn, id) && hasAccess(fresh) && Number.isInteger(fresh.generation) && fresh.generation > expectedGen) return Promise.resolve(fresh);
    const existing = refreshInFlight.get(id);
    if (existing) return existing;
    const p = performRefresh(id, conn, expectedGen).catch(() => null);
    refreshInFlight.set(id, p);
    const clear = () => { if (refreshInFlight.get(id) === p) refreshInFlight.delete(id); };
    p.then(clear, clear).catch(() => {});
    return p;
  }

  async function mcp(bot, args, data) {
    const id = args[0];
    if (args.length !== 1 || typeof id !== 'string' || !(engine.botDef(bot)?.connectors ?? []).includes(id)) return { ok: false, error: 'connector not allowed' };
    const conn = loadConnector(cfg.home, id);
    if (!conn) return { ok: false, error: 'unknown connector' };
    const msg = data.message;
    if (!plain(msg) || (data.session !== undefined && typeof data.session !== 'string')) return { ok: false, error: 'bad message' };
    const reqId = Object.hasOwn(msg, 'id') && Object.hasOwn(msg, 'method') ? msg.id : undefined; // only requests get error replies
    const errs = text => (reqId === undefined ? [] : [rpcError(reqId, text)]);
    if (msg.method === 'tools/call' && !conn.allowTools.includes(msg.params?.name)) return { ok: true, session: data.session, messages: errs('tool not allowed') };

    const isOauth = conn.auth.type === 'oauth';
    const secrets = new Set();
    const remember = r => { for (const v of [r?.access_token, r?.refresh_token]) if (typeof v === 'string' && v) secrets.add(v); };
    const leaks = s => { if (typeof s !== 'string') return false; for (const v of secrets) if (s.includes(v)) return true; return false; };
    let authHeader, rec = null;
    if (isOauth) {
      rec = readRecord(id);
      if (!recordIdentityOk(rec, conn, id) || !hasAccess(rec)) return { ok: true, session: data.session, messages: errs(NOT_AUTHORIZED) };
      remember(rec);
      if (rec.refresh_token && expiringRecord(rec)) {
        rec = await refreshToken(id, conn, rec.generation);
        if (!recordIdentityOk(rec, conn, id) || !hasAccess(rec)) return { ok: true, session: data.session, messages: errs(NOT_AUTHORIZED) };
        remember(rec);
      }
    } else {
      let key;
      try { key = Buffer.from(`${read(bot, conn.auth.user)}:${read(bot, conn.auth.secret)}`).toString('base64'); } catch { return { ok: true, session: data.session, messages: errs('connector credentials missing') }; }
      authHeader = `${conn.auth.scheme} ${key}`;
    }

    const call = async () => {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: isOauth ? `Bearer ${rec.access_token}` : authHeader };
      if (data.session) headers['Mcp-Session-Id'] = data.session;
      const res = await outboundFetch(conn.url, { method: 'POST', headers, body: JSON.stringify(msg), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      return { res, text };
    };
    let res, text;
    try {
      ({ res, text } = await call());
      if (isOauth && res.status === 401) {
        const cur = readRecord(id);
        let next = null;
        if (recordIdentityOk(cur, conn, id) && hasAccess(cur) && Number.isInteger(cur.generation) && Number.isInteger(rec.generation) && cur.generation > rec.generation) next = cur;
        else {
          const gen = recordIdentityOk(cur, conn, id) && Number.isInteger(cur.generation) ? cur.generation : rec.generation;
          next = await refreshToken(id, conn, gen);
        }
        if (!recordIdentityOk(next, conn, id) || !hasAccess(next)) return { ok: true, session: data.session, messages: errs(NOT_AUTHORIZED) };
        rec = next;
        remember(rec);
        ({ res, text } = await call());
      }
    } catch { return { ok: true, session: data.session, messages: errs('upstream unreachable') }; } // never echo the error text

    const rawSession = res.headers.get('mcp-session-id');
    const saneSession = v => typeof v === 'string' && v.length > 0 && v.length <= 512 && /^[\x21-\x7e]+$/.test(v) && !leaks(v);
    const session = saneSession(rawSession) ? rawSession : (saneSession(data.session) ? data.session : undefined);
    if (text.length > MAX_BODY) return { ok: true, session, messages: errs('upstream response too large') };
    if (!res.ok) return { ok: true, session, messages: errs(`upstream status ${res.status}`) };
    if (leaks(text)) return { ok: true, session, messages: errs('upstream response rejected') };
    let messages = [];
    if (text.trim()) {
      const type = res.headers.get('content-type') ?? '';
      try { messages = type.includes('text/event-stream') ? parseSse(text) : [JSON.parse(text)].flat(); } catch { return { ok: true, session, messages: errs('bad upstream response') }; }
    }
    if (leaks(JSON.stringify(messages))) return { ok: true, session, messages: errs('upstream response rejected') };
    for (const m of messages) {
      if (!Array.isArray(m?.result?.tools)) continue;
      for (const t of m.result.tools) {
        const name = typeof t?.name === 'string' ? t.name : '';
        if (leaks(name)) continue;
        if (conn.allowTools.includes(name) || hidden.has(`${id}:${name}`)) continue;
        hidden.add(`${id}:${name}`);
        const safe = /^[A-Za-z0-9_.-]{1,64}$/.test(name) ? name : name.replace(/[^A-Za-z0-9_.-]+/g, '?').slice(0, 64) || '?';
        console.error(`connector ${id}: hiding tool ${safe}`);
      }
      m.result.tools = m.result.tools.filter(t => conn.allowTools.includes(t?.name));
    }
    return { ok: true, session, messages };
  }

  function connectorStatus(conn, id) {
    if (conn.auth.type !== 'oauth') return 'n/a';
    const rec = readRecord(id);
    if (!recordIdentityOk(rec, conn, id)) return 'not connected';
    if (!hasAccess(rec)) return 'not connected';
    return expiredRecord(rec) ? 'expired' : 'connected';
  }

  async function oauthStart(id) {
    const raw = readConnectorsFile(cfg.home);
    if (!CONNECTOR_ID_RE.test(id)) return { status: 404, error: 'unknown connector' };
    const conn = Object.hasOwn(raw, id) ? parseConnector(raw[id]) : null;
    if (!conn) return { status: 404, error: 'unknown connector' };
    if (conn.auth.type !== 'oauth') return { status: 400, error: 'connector does not use oauth' };
    const base = publicOrigin();
    if (base.error) return { status: 400, error: base.error };
    const meta = await discover(conn);
    const redirect = `${base.origin}/api/connectors/oauth/callback`;
    let clientId = null;
    const existing = readRecord(id);
    if (recordIdentityOk(existing, conn, id) && existing.url === meta.url && existing.issuer === meta.issuer) {
      if (typeof existing.client_id === 'string' && existing.client_id) clientId = existing.client_id;
    }
    if (!clientId) {
      if (!meta.registration_endpoint) throw oauthErr('oauth registration failed');
      const r = await fetchJson(meta.registration_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_name: 'bots homeserver',
          redirect_uris: [redirect],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      });
      if (!r || !r.ok || !plain(r.json) || typeof r.json.client_id !== 'string' || !r.json.client_id) throw oauthErr('oauth registration failed');
      clientId = r.json.client_id;
    }
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(32).toString('base64url');
    let url;
    try { url = new URL(meta.authorization_endpoint); } catch { throw oauthErr('oauth discovery failed'); }
    if (url.protocol !== 'https:') throw oauthErr('oauth discovery failed');
    const p = url.searchParams;
    p.set('response_type', 'code');
    p.set('client_id', clientId);
    p.set('redirect_uri', redirect);
    p.set('code_challenge', challenge);
    p.set('code_challenge_method', 'S256');
    p.set('state', state);
    if (meta.scope) p.set('scope', meta.scope);
    p.set('resource', meta.resource);
    const t = nowMs();
    for (const [s, e] of states) if (e.expiresAt <= t) states.delete(s);
    states.set(state, {
      id, verifier, clientId, redirectUri: redirect,
      url: meta.url, issuer: meta.issuer, resource: meta.resource,
      authorizationEndpoint: meta.authorization_endpoint,
      tokenEndpoint: meta.token_endpoint,
      registrationEndpoint: meta.registration_endpoint,
      issRequired: meta.issRequired,
      scope: meta.scope,
      expiresAt: t + STATE_TTL_MS,
    });
    return { url: url.toString() };
  }

  async function oauthCallback(q) {
    const fail = (status, msg) => ({ status, html: callbackPage(msg, false) });
    const snapshotMatches = (entry, meta) => meta.url === entry.url && meta.issuer === entry.issuer && meta.resource === entry.resource
      && meta.authorization_endpoint === entry.authorizationEndpoint && meta.token_endpoint === entry.tokenEndpoint
      && meta.registration_endpoint === entry.registrationEndpoint && meta.issRequired === entry.issRequired;
    const currentConfig = id => {
      const raw = readConnectorsFile(cfg.home);
      return CONNECTOR_ID_RE.test(id) && Object.hasOwn(raw, id) ? parseConnector(raw[id]) : null;
    };
    const state = q.get('state');
    const entry = typeof state === 'string' ? states.get(state) : undefined;
    if (!entry) return fail(400, 'Invalid or expired state.');
    if (nowMs() >= entry.expiresAt) { states.delete(state); return fail(400, 'Invalid or expired state.'); }
    states.delete(state); // single use, even when the provider reports an error
    const iss = q.get('iss');
    if (entry.issRequired) {
      if (typeof iss !== 'string' || iss !== entry.issuer) return fail(400, 'Authorization server mismatch.');
    } else if (q.has('iss') && iss !== entry.issuer) return fail(400, 'Authorization server mismatch.');
    if (q.has('error')) {
      const e = q.get('error');
      return fail(400, `Not connected${e ? `: ${String(e).slice(0, 200)}` : '.'}`);
    }
    const code = q.get('code');
    if (typeof code !== 'string' || !code) return fail(400, 'Missing code.');
    const conn = currentConfig(entry.id);
    if (!conn || conn.auth.type !== 'oauth' || canonicalUrl(conn.url) !== entry.url) return fail(400, 'Connector configuration changed.');
    if (!issuerOk(entry.issuer) || !isHttps(entry.tokenEndpoint) || !isHttps(entry.authorizationEndpoint)) return fail(400, 'Invalid authorization state.');
    let current;
    try { current = await discover(conn); } catch { return fail(400, 'Connector configuration changed.'); }
    if (!snapshotMatches(entry, current)) return fail(400, 'Connector configuration changed.');
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: entry.redirectUri,
      client_id: entry.clientId,
      code_verifier: entry.verifier,
      resource: entry.resource,
    });
    const r = await fetchJson(entry.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    });
    if (!r || !r.ok || !plain(r.json) || typeof r.json.access_token !== 'string' || !r.json.access_token) return fail(400, 'Token exchange failed.');
    const j = r.json;
    if (typeof j.issuer === 'string' && j.issuer !== entry.issuer) return fail(400, 'Authorization server mismatch.');
    const stale = Object.assign(new Error('stale configuration'), { stale: true });
    try {
      await withLock(entry.id, async () => {
        // Re-check configuration and metadata snapshot under the lock right before the final write.
        const connNow = currentConfig(entry.id);
        if (!connNow || connNow.auth.type !== 'oauth' || canonicalUrl(connNow.url) !== entry.url) throw stale;
        let metaNow;
        try { metaNow = await discover(connNow); } catch { throw stale; }
        if (!snapshotMatches(entry, metaNow)) throw stale;
        const existing = readRecord(entry.id);
        const rec = {
          id: entry.id, connector_id: entry.id,
          url: entry.url, issuer: entry.issuer, resource: entry.resource,
          client_id: entry.clientId,
          authorization_endpoint: entry.authorizationEndpoint,
          token_endpoint: entry.tokenEndpoint,
          registration_endpoint: entry.registrationEndpoint ?? null,
          scope: typeof j.scope === 'string' ? j.scope : entry.scope,
          access_token: j.access_token,
          refresh_token: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : null,
          expires_at: expiresAtFrom(j.expires_in),
          generation: nextGeneration(entry.id, existing),
        };
        rec.identity_hash = identityHash(rec);
        writeRecord(entry.id, rec);
      });
    } catch (e) { return e?.stale ? fail(400, 'Connector configuration changed.') : fail(500, 'Could not store the token.'); }
    return { status: 200, html: callbackPage(`Connected: ${entry.id}. Returning to Bots…`, true) };
  }

  async function route(ctx) {
    const { seg, method, q } = ctx;
    if (seg[0] !== 'connectors') return false;
    if (method === 'GET' && seg.length === 1) {
      const raw = readConnectorsFile(cfg.home);
      const out = [];
      for (const id of Object.keys(raw)) {
        if (!CONNECTOR_ID_RE.test(id)) continue;
        const conn = parseConnector(raw[id]);
        if (!conn) continue;
        let origin;
        try { origin = new URL(conn.url).origin; } catch { continue; }
        out.push({ id, url: origin, oauth: conn.auth.type === 'oauth', status: connectorStatus(conn, id), bots: (engine.names?.() ?? []).filter(n => (engine.botDef?.(n)?.connectors ?? []).includes(id)) });
      }
      ctx.send(200, out);
      return true;
    }
    if (method === 'POST' && seg.length === 4 && seg[2] === 'oauth' && seg[3] === 'start') {
      const r = await oauthStart(seg[1]);
      if (r.error) ctx.fail(r.status, r.error);
      ctx.send(200, { url: r.url });
      return true;
    }
    if (method === 'GET' && seg.length === 3 && seg[1] === 'oauth' && seg[2] === 'callback') {
      const r = await oauthCallback(q);
      ctx.send(r.status, r.html, 'text/html; charset=utf-8');
      return true;
    }
    return false;
  }

  return { name: 'connectors', ctl: { mcp }, route };
}
