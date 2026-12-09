import fs from 'node:fs';
import path from 'node:path';
import { createVault } from './vault.js';

const TOOL_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const REF_RE = /^(shared|bot):([a-z][a-z0-9-]{0,30}[a-z0-9])$/;
const TIMEOUT_MS = 60_000;
const MAX_BODY = 4 * 1024 * 1024;
const plain = v => v && typeof v === 'object' && !Array.isArray(v);

// Normalized entry or null (an invalid entry disables only itself).
export function parseConnector(e) {
  if (!plain(e) || !plain(e.auth) || typeof e.url !== 'string' || !Array.isArray(e.allowTools)) return null;
  try { if (new URL(e.url).protocol !== 'https:') return null; } catch { return null; }
  const { scheme, user, secret } = e.auth;
  if (typeof scheme !== 'string' || !/^[A-Za-z][A-Za-z ]{0,30}$/.test(scheme) || !REF_RE.test(user) || !REF_RE.test(secret)) return null;
  if (!e.allowTools.every(t => typeof t === 'string' && TOOL_RE.test(t))) return null;
  return { url: e.url, auth: { scheme, user, secret }, allowTools: e.allowTools };
}

// Read on each call so edits to _connectors.json apply without a restart. Missing/broken file: no connectors.
export function loadConnector(home, id) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(home, '_connectors.json'), 'utf8')); } catch { return null; }
  return plain(raw) && Object.hasOwn(raw, id) ? parseConnector(raw[id]) : null;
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

export function createConnectorsFeature({ cfg, engine, fetchFn = (...a) => globalThis.fetch(...a) }) {
  const vault = createVault(cfg);
  const hidden = new Set(); // tool names already logged as hidden
  const read = (bot, ref) => {
    const [, scope, name] = REF_RE.exec(ref);
    return fs.readFileSync(vault.path(scope === 'shared' ? '_shared' : bot, name), 'utf8').replace(/\n+$/, '');
  };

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
    let key;
    try { key = Buffer.from(`${read(bot, conn.auth.user)}:${read(bot, conn.auth.secret)}`).toString('base64'); } catch { return { ok: true, session: data.session, messages: errs('connector credentials missing') }; }
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `${conn.auth.scheme} ${key}` };
    if (data.session) headers['Mcp-Session-Id'] = data.session;
    let res, text;
    try {
      res = await fetchFn(conn.url, { method: 'POST', headers, body: JSON.stringify(msg), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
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

  return { name: 'connectors', ctl: { mcp } };
}
