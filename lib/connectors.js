import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createVault } from './vault.js';

const TOOL_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const REF_RE = /^(shared|bot):([a-z][a-z0-9-]{0,30}[a-z0-9])$/;
const TIMEOUT_MS = 60_000;
const MAX_BODY = 4 * 1024 * 1024;
const STATE_TTL_MS = 10 * 60_000;
const EXPIRY_SKEW_MS = 60_000;
const NOT_AUTHORIZED = 'connector not authorized: owner must connect it in Settings';
const DEFAULT_PUBLIC_URL = 'https://homeserver.tailde836b.ts.net';
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const isHttps = u => { try { return new URL(u).protocol === 'https:'; } catch { return false; } };
const oauthErr = message => Object.assign(new Error(message), { status: 502 });
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const htmlPage = msg => `<!doctype html><html><head><meta charset="utf-8"><title>Bots connector</title></head><body><p>${esc(msg)}</p></body></html>`;

// Normalized entry or null (an invalid entry disables only itself).
export function parseConnector(e) {
  if (!plain(e) || !plain(e.auth) || typeof e.url !== 'string' || !Array.isArray(e.allowTools)) return null;
  try { if (new URL(e.url).protocol !== 'https:') return null; } catch { return null; }
  if (!e.allowTools.every(t => typeof t === 'string' && TOOL_RE.test(t))) return null;
  const a = e.auth;
  if (a.type !== undefined) {
    if (a.type !== 'oauth' || typeof a.token !== 'string' || !REF_RE.test(a.token)) return null;
    return { url: e.url, auth: { type: 'oauth', token: a.token }, allowTools: e.allowTools };
  }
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

export function createConnectorsFeature({ cfg, engine, fetchFn = (...a) => globalThis.fetch(...a), now = () => Date.now() }) {
  const vault = createVault(cfg);
  const hidden = new Set(); // tool names already logged as hidden
  const refreshInFlight = new Map(); // token file -> shared refresh promise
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

  function writeTokenFile(file, obj) {
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        const buf = Buffer.from(JSON.stringify(obj));
        if (fs.writeSync(fd, buf) !== buf.length) throw Object.assign(new Error('short write'), { code: 'ESHORT' });
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch (e) {
      console.error(`connectors: token write failed: ${e.code || 'error'}`);
      try { fs.unlinkSync(tmp); } catch { /* not created */ }
      throw Object.assign(new Error('could not store token'), { status: 500 });
    }
  }

  const botsFor = id => (engine.names?.() ?? []).filter(n => (engine.botDef?.(n)?.connectors ?? []).includes(id));
  function targetsFor(conn, id, bot = null) {
    const [, kind, name] = REF_RE.exec(conn.auth.token);
    if (kind === 'shared') return [{ scope: '_shared', name, file: vault.path('_shared', name) }];
    const scopes = bot ? [bot] : botsFor(id);
    return scopes.map(scope => ({ scope, name, file: vault.path(scope, name) }));
  }

  function expiresAtFrom(expiresIn) {
    const n = typeof expiresIn === 'number' ? expiresIn : (typeof expiresIn === 'string' && expiresIn.trim() ? Number(expiresIn) : NaN);
    return Number.isFinite(n) && n >= 0 ? nowMs() + n * 1000 : null;
  }
  const isExpired = tok => typeof tok.expires_at === 'number' && Number.isFinite(tok.expires_at) && tok.expires_at <= nowMs();
  const isExpiring = tok => typeof tok.expires_at === 'number' && Number.isFinite(tok.expires_at) && tok.expires_at - nowMs() <= EXPIRY_SKEW_MS;

  async function fetchJson(url, init = {}) {
    if (!isHttps(url)) return null;
    try {
      const res = await fetchFn(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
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
      const res = await fetchFn(url, {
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
    const probe = await probeUnauthorized(conn.url);
    let metaUrl = null, headerScope = null;
    if (probe && probe.status === 401) {
      const h = parseAuthHeader(probe.wwwAuth);
      if (h.scope) headerScope = h.scope;
      if (h.resource_metadata) {
        try { metaUrl = new URL(h.resource_metadata, conn.url).toString(); } catch { throw oauthErr('oauth discovery failed'); }
        if (!isHttps(metaUrl)) throw oauthErr('oauth discovery failed');
      }
    }
    let resourceMeta = null;
    if (metaUrl) {
      const r = await fetchJson(metaUrl, { headers: { Accept: 'application/json' } });
      if (!r || !r.ok || !plain(r.json)) throw oauthErr('oauth discovery failed');
      resourceMeta = r.json;
    } else {
      const u = new URL(conn.url);
      const pathPart = u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '';
      const candidates = [
        `${u.origin}/.well-known/oauth-protected-resource${pathPart}`,
        `${u.origin}/.well-known/oauth-protected-resource`,
      ];
      for (const c of new Set(candidates)) {
        const r = await fetchJson(c, { headers: { Accept: 'application/json' } });
        if (r && r.ok && plain(r.json)) { resourceMeta = r.json; break; }
      }
    }
    if (!resourceMeta) resourceMeta = { resource: conn.url, authorization_servers: [new URL(conn.url).origin], scopes_supported: [] };
    const resource = typeof resourceMeta.resource === 'string' ? resourceMeta.resource : conn.url;
    if (!isHttps(resource)) throw oauthErr('oauth discovery failed');
    let authServers = Array.isArray(resourceMeta.authorization_servers) ? resourceMeta.authorization_servers.filter(s => typeof s === 'string' && s) : [];
    if (!authServers.length) authServers = [new URL(conn.url).origin];
    for (const a of authServers) if (!isHttps(a)) throw oauthErr('oauth discovery failed');
    const scopes = Array.isArray(resourceMeta.scopes_supported) ? resourceMeta.scopes_supported.filter(s => typeof s === 'string') : [];

    const origin = new URL(conn.url).origin;
    const candidates = [`${origin}/.well-known/oauth-authorization-server`];
    for (const as of authServers) {
      const base = as.replace(/\/+$/, '');
      candidates.push(`${base}/.well-known/oauth-authorization-server`, `${base}/.well-known/openid-configuration`);
    }
    candidates.push(`${origin}/.well-known/openid-configuration`);
    let authMeta = null;
    for (const c of new Set(candidates)) {
      if (!isHttps(c)) continue;
      const r = await fetchJson(c, { headers: { Accept: 'application/json' } });
      if (r && r.ok && plain(r.json) && typeof r.json.authorization_endpoint === 'string' && typeof r.json.token_endpoint === 'string') { authMeta = r.json; break; }
    }
    if (!authMeta) throw oauthErr('oauth discovery failed');
    const { authorization_endpoint, token_endpoint, registration_endpoint = null } = authMeta;
    if (!isHttps(authorization_endpoint) || !isHttps(token_endpoint)) throw oauthErr('oauth discovery failed');
    if (registration_endpoint !== null && !isHttps(registration_endpoint)) throw oauthErr('oauth discovery failed');
    if (Array.isArray(authMeta.code_challenge_methods_supported) && !authMeta.code_challenge_methods_supported.includes('S256')) throw oauthErr('oauth discovery failed');
    return {
      resource,
      authorization_endpoint,
      token_endpoint,
      registration_endpoint: typeof registration_endpoint === 'string' ? registration_endpoint : null,
      scope: scopes.join(' ') || headerScope || '',
    };
  }

  // One in-flight refresh per token file (shared across bots for shared tokens); failures resolve to null.
  function refreshToken(file) {
    const existing = refreshInFlight.get(file);
    if (existing) return existing;
    const p = (async () => {
      try {
        const tok = readJsonFile(file);
        if (!tok || typeof tok.refresh_token !== 'string' || !tok.refresh_token || !isHttps(tok.token_endpoint)) return null;
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok.refresh_token,
          client_id: typeof tok.client_id === 'string' ? tok.client_id : '',
          resource: typeof tok.resource === 'string' ? tok.resource : '',
        });
        const r = await fetchJson(tok.token_endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
        });
        if (!r || !r.ok || !plain(r.json) || typeof r.json.access_token !== 'string' || !r.json.access_token) return null;
        const j = r.json;
        const next = {
          access_token: j.access_token,
          refresh_token: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : tok.refresh_token,
          expires_at: expiresAtFrom(j.expires_in),
          client_id: tok.client_id ?? null,
          token_endpoint: tok.token_endpoint,
          resource: tok.resource ?? null,
          scope: typeof j.scope === 'string' ? j.scope : (tok.scope ?? null),
        };
        writeTokenFile(file, next);
        return next;
      } catch { return null; }
    })();
    refreshInFlight.set(file, p);
    p.finally(() => { if (refreshInFlight.get(file) === p) refreshInFlight.delete(file); });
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
    let authHeader, tokenFile = null, token = null;
    if (isOauth) {
      const target = targetsFor(conn, id, bot)[0];
      if (!target) return { ok: true, session: data.session, messages: errs(NOT_AUTHORIZED) };
      tokenFile = target.file;
      token = readJsonFile(tokenFile);
      if (!hasAccess(token)) return { ok: true, session: data.session, messages: errs(NOT_AUTHORIZED) };
      if (token.refresh_token && isExpiring(token)) {
        token = await refreshToken(tokenFile);
        if (!hasAccess(token)) return { ok: true, session: data.session, messages: errs(NOT_AUTHORIZED) };
      }
    } else {
      let key;
      try { key = Buffer.from(`${read(bot, conn.auth.user)}:${read(bot, conn.auth.secret)}`).toString('base64'); } catch { return { ok: true, session: data.session, messages: errs('connector credentials missing') }; }
      authHeader = `${conn.auth.scheme} ${key}`;
    }

    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: isOauth ? `Bearer ${token.access_token}` : authHeader };
    if (data.session) headers['Mcp-Session-Id'] = data.session;
    const call = async () => {
      const h = { ...headers, Authorization: isOauth ? `Bearer ${token.access_token}` : authHeader };
      const res = await fetchFn(conn.url, { method: 'POST', headers: h, body: JSON.stringify(msg), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      return { res, text };
    };
    let res, text;
    try {
      ({ res, text } = await call());
      if (isOauth && res.status === 401) {
        const refreshed = await refreshToken(tokenFile);
        if (!hasAccess(refreshed)) return { ok: true, session: data.session, messages: errs(NOT_AUTHORIZED) };
        token = refreshed;
        ({ res, text } = await call());
      }
    } catch { return { ok: true, session: data.session, messages: errs('upstream unreachable') }; } // never echo the error text
    const session = res.headers.get('mcp-session-id') ?? data.session;
    if (text.length > MAX_BODY) return { ok: true, session, messages: errs('upstream response too large') };
    if (!res.ok) return { ok: true, session, messages: errs(`upstream status ${res.status}`) };
    let messages = [];
    if (text.trim()) {
      const type = res.headers.get('content-type') ?? '';
      try { messages = type.includes('text/event-stream') ? parseSse(text) : [JSON.parse(text)].flat(); } catch { return { ok: true, session, messages: errs('bad upstream response') }; }
    }
    for (const m of messages) {
      if (!Array.isArray(m?.result?.tools)) continue;
      for (const t of m.result.tools) {
        if (conn.allowTools.includes(t?.name) || hidden.has(`${id}:${t?.name}`)) continue;
        hidden.add(`${id}:${t?.name}`);
        console.error(`connector ${id}: hiding tool ${String(t?.name).slice(0, 64)}`);
      }
      m.result.tools = m.result.tools.filter(t => conn.allowTools.includes(t?.name));
    }
    return { ok: true, session, messages };
  }

  const redirectUri = () => `${String(cfg.publicUrl || DEFAULT_PUBLIC_URL).replace(/\/+$/, '')}/api/connectors/oauth/callback`;

  function connectorStatus(conn, id) {
    if (conn.auth.type !== 'oauth') return 'n/a';
    const targets = targetsFor(conn, id);
    if (!targets.length) return 'not connected';
    const list = targets.map(t => {
      const tok = readJsonFile(t.file);
      if (!hasAccess(tok)) return 'not connected';
      return isExpired(tok) ? 'expired' : 'connected';
    });
    if (list.every(s => s === 'connected')) return 'connected';
    return list.includes('expired') ? 'expired' : 'not connected';
  }

  async function oauthStart(id) {
    const raw = readConnectorsFile(cfg.home);
    const conn = Object.hasOwn(raw, id) ? parseConnector(raw[id]) : null;
    if (!conn) return { status: 404, error: 'unknown connector' };
    if (conn.auth.type !== 'oauth') return { status: 400, error: 'connector does not use oauth' };
    const targets = targetsFor(conn, id);
    if (!targets.length) return { status: 400, error: 'connector has no bots' };
    const meta = await discover(conn);
    const redirect = redirectUri();
    let clientId = null;
    for (const t of targets) {
      const tok = readJsonFile(t.file);
      if (tok && typeof tok.client_id === 'string' && tok.client_id) { clientId = tok.client_id; break; }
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
    p.set('scope', meta.scope);
    p.set('resource', meta.resource);
    const t = nowMs();
    for (const [s, e] of states) if (e.expiresAt <= t) states.delete(s);
    states.set(state, { id, verifier, clientId, redirectUri: redirect, tokenEndpoint: meta.token_endpoint, resource: meta.resource, scope: meta.scope, expiresAt: t + STATE_TTL_MS });
    return { url: url.toString() };
  }

  async function oauthCallback(q) {
    const fail = (status, msg) => ({ status, html: htmlPage(msg) });
    const state = q.get('state');
    const entry = typeof state === 'string' ? states.get(state) : undefined;
    if (!entry) return fail(400, 'Invalid or expired state.');
    if (nowMs() >= entry.expiresAt) { states.delete(state); return fail(400, 'Invalid or expired state.'); }
    states.delete(state); // single use, even when the provider reports an error
    if (q.has('error')) {
      const e = q.get('error');
      return fail(400, `Not connected${e ? `: ${String(e).slice(0, 200)}` : '.'}`);
    }
    const code = q.get('code');
    if (typeof code !== 'string' || !code) return fail(400, 'Missing code.');
    const raw = readConnectorsFile(cfg.home);
    const conn = Object.hasOwn(raw, entry.id) ? parseConnector(raw[entry.id]) : null;
    if (!conn || conn.auth.type !== 'oauth') return fail(400, 'Connector no longer exists.');
    const targets = targetsFor(conn, entry.id);
    if (!targets.length) return fail(400, 'Connector has no bots.');
    if (!isHttps(entry.tokenEndpoint)) return fail(400, 'Token endpoint is not https.');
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
    const token = {
      access_token: j.access_token,
      refresh_token: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : null,
      expires_at: expiresAtFrom(j.expires_in),
      client_id: entry.clientId,
      token_endpoint: entry.tokenEndpoint,
      resource: entry.resource,
      scope: typeof j.scope === 'string' ? j.scope : entry.scope,
    };
    try { for (const t of targets) writeTokenFile(t.file, token); } catch { return fail(500, 'Could not store the token.'); }
    return { status: 200, html: htmlPage(`Connected: ${entry.id}. You can close this tab.`) };
  }

  async function route(ctx) {
    const { seg, method, q } = ctx;
    if (seg[0] !== 'connectors') return false;
    if (method === 'GET' && seg.length === 1) {
      const raw = readConnectorsFile(cfg.home);
      const out = [];
      for (const id of Object.keys(raw)) {
        const conn = parseConnector(raw[id]);
        if (!conn) continue;
        out.push({ id, url: conn.url, oauth: conn.auth.type === 'oauth', status: connectorStatus(conn, id), bots: botsFor(id) });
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
