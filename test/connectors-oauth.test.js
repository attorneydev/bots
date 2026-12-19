import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createConnectorsFeature, parseConnector } from '../lib/connectors.js';
import { createVault, createVaultFeature } from '../lib/vault.js';
import { parseEntry } from '../lib/secretrun.js';
import { loadConfig } from '../lib/config.js';
import { createHttpServer } from '../lib/http.js';

const CONN_URL = 'https://mcp.example.com/mcp';
const OAUTH = { url: CONN_URL, auth: { type: 'oauth' }, allowTools: ['Run-Query'] };
const OLD = { url: CONN_URL, auth: { scheme: 'Bearer Basic', user: 'shared:mp-user', secret: 'bot:mp-secret' }, allowTools: ['Run-Query'] };
const BASIC = { ...OLD, auth: { type: 'basic', ...OLD.auth } };
const RESOURCE_META_URL = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';
const PUBLIC_ADDR = [{ address: '93.184.216.34', family: 4 }];
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });

function setup({ conn = OAUTH, connectors = ['mixpanel'], engineBots = ['alpha'], fetchFn, now, lookup, publicUrl, secrets, hosts, tsUser } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-oauth-'));
  const env = {
    BOTS_HOME: path.join(tmp, 'home'), BOTS_DATA: path.join(tmp, 'data'), BOTS_SECRETS: path.join(tmp, 'sec'),
    BOTS_CTL: path.join(tmp, 'ctl'),
    BOTS_HOSTS: hosts ?? 'bots.example,127.0.0.1:8787,localhost:8787',
  };
  if (publicUrl !== null) env.BOTS_PUBLIC_URL = publicUrl ?? 'https://bots.example';
  if (tsUser !== undefined) env.BOTS_TS_USER = tsUser;
  const cfg = loadConfig(env);
  fs.mkdirSync(cfg.home, { recursive: true });
  fs.mkdirSync(cfg.serverDir, { recursive: true });
  fs.mkdirSync(cfg.secrets, { recursive: true });
  fs.writeFileSync(path.join(cfg.home, '_connectors.json'), JSON.stringify(secrets ?? { mixpanel: conn }));
  const engine = {
    names: () => engineBots,
    botDef: n => ({ connectors: engineBots.includes(n) ? connectors : [] }),
  };
  const f = createConnectorsFeature({
    cfg, engine,
    fetchFn: fetchFn || (() => { throw new Error('unexpected fetch'); }),
    lookup: lookup || (async () => PUBLIC_ADDR),
    ...(now ? { now } : {}),
  });
  const call = async (method, seg, q = new URLSearchParams(), body = {}) => {
    const out = {};
    const ctx = { method, seg, q, body, send: (code, data, type) => Object.assign(out, { code, data, type }), fail: (s, m) => { throw Object.assign(new Error(m), { status: s }); } };
    try { out.handled = await f.route(ctx); } catch (e) { out.code = e.status; out.error = e.message; }
    return out;
  };
  const recordFile = id => path.join(cfg.secrets, '_oauth', `${id}.json`);
  const seedRecord = (over = {}, id = 'mixpanel') => {
    const nowMs = now ? Number(now()) : Date.now();
    const base = {
      id, connector_id: id,
      url: CONN_URL, issuer: 'https://auth.example.com', resource: CONN_URL,
      client_id: 'cid-1',
      authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token',
      registration_endpoint: 'https://auth.example.com/register',
      scope: 'read write',
      access_token: 'AT-OLD', refresh_token: 'RT-OLD', expires_at: nowMs + 3600_000,
      generation: 1,
    };
    const rec = { ...base, ...over };
    fs.mkdirSync(path.dirname(recordFile(id)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(recordFile(id), JSON.stringify(rec), { mode: 0o600 });
    return rec;
  };
  const start = (id = 'mixpanel') => call('POST', ['connectors', id, 'oauth', 'start']);
  const callback = params => call('GET', ['connectors', 'oauth', 'callback'], new URLSearchParams(params));
  return { tmp, cfg, engine, f, call, start, callback, recordFile, seedRecord };
}

function makeFetch({
  header = 'Bearer scope="read write", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
  resourceMeta, resourceMetaUrl = RESOURCE_META_URL,
  authMeta, authUrl = 'https://auth.example.com/.well-known/oauth-authorization-server',
  issuer = 'https://auth.example.com',
  regCalls = [], tokenCalls = [], mcpCalls = [], calls = [], routes = {},
  tokenReply, mcpReply,
} = {}) {
  const meta = authMeta ?? {
    issuer,
    authorization_endpoint: 'https://auth.example.com/authorize',
    token_endpoint: 'https://auth.example.com/token',
    registration_endpoint: 'https://auth.example.com/register',
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
  };
  return async (url, init = {}) => {
    calls.push({ url, init });
    if (Object.hasOwn(routes, url)) return routes[url](init);
    if (url === CONN_URL) {
      if (mcpReply) { mcpCalls.push({ url, init }); return mcpReply(init, mcpCalls.length); }
      mcpCalls.push({ url, init });
      return new Response('', { status: 401, headers: { 'www-authenticate': header } });
    }
    if (url === resourceMetaUrl) return json(resourceMeta ?? { resource: CONN_URL, authorization_servers: ['https://auth.example.com'], scopes_supported: ['read', 'write'] });
    if (url === authUrl) return json(meta);
    if (url === 'https://auth.example.com/register') {
      regCalls.push({ url, init, body: JSON.parse(init.body) });
      return json({ client_id: 'cid-1' });
    }
    if (url === 'https://auth.example.com/token') {
      tokenCalls.push({ url, init, body: new URLSearchParams(init.body) });
      if (tokenReply) return tokenReply(init, tokenCalls.length);
      return json({ access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600, scope: 'read write' });
    }
    return new Response('', { status: 404 });
  };
}

test('config: publicUrl has no default and uses BOTS_PUBLIC_URL', () => {
  assert.equal(loadConfig({}).publicUrl, null);
  assert.equal(loadConfig({ BOTS_PUBLIC_URL: 'https://bots.example' }).publicUrl, 'https://bots.example');
});

test('parseConnector: oauth, legacy, explicit basic; invalid rejected', () => {
  assert.deepEqual(parseConnector(OAUTH), OAUTH);
  assert.deepEqual(parseConnector(OLD), OLD);
  assert.deepEqual(parseConnector(BASIC), OLD);
  for (const bad of [
    { ...OAUTH, url: 'http://mcp.example.com/mcp' },
    { ...OAUTH, auth: { type: 'other' } },
    { ...BASIC, auth: { ...BASIC.auth, user: '../x' } },
    { ...BASIC, auth: { ...BASIC.auth, scheme: 'bad\n' } },
    { ...OAUTH, allowTools: ['bad tool'] },
  ]) assert.equal(parseConnector(bad), null);
});

test('isolation: _oauth credentials are outside vault refs, vault API and secret-run', async () => {
  const s = setup();
  const vault = createVault(s.cfg);
  assert.throws(() => vault.path('_oauth', 'mixpanel'), e => e.status === 400);
  assert.throws(() => vault.path('_shared', '_oauth'), e => e.status === 400);
  assert.equal(parseEntry({ argv: ['/bin/sh'], secrets: { X: 'shared:_oauth' } }), null);
  assert.equal(parseEntry({ argv: ['/bin/sh'], secrets: { X: 'bot:_oauth' } }), null);
  assert.equal(parseEntry({ argv: ['/bin/sh'], secrets: { X: 'shared:claude-token' } }) != null, true);
  s.seedRecord();
  const vaultFeature = createVaultFeature({ cfg: s.cfg, engine: { names: () => ['alpha'] } });
  const out = {};
  await vaultFeature.route({ method: 'GET', seg: ['secrets'], send: (code, data) => Object.assign(out, { code, data }) });
  assert.equal(out.code, 200);
  assert.ok(!JSON.stringify(out.data).includes('mixpanel'));
  assert.ok(!JSON.stringify(out.data).includes('AT-OLD'));
});

test('oauth mcp: no record / failed refresh returns the not-authorized shape and does not call upstream', async () => {
  const now = 1_000_000;
  const calls = [], tokenCalls = [], mcpCalls = [];
  const s = setup({ now: () => now, fetchFn: async (url, init) => {
    calls.push({ url, init });
    if (url === 'https://auth.example.com/token') { tokenCalls.push({ url, init }); return new Response('', { status: 500 }); }
    mcpCalls.push({ url, init }); return json({});
  } });
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' };
  let r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.equal(r.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
  assert.equal(calls.length, 0);
  s.seedRecord({ expires_at: now + 1000, access_token: 'A0', refresh_token: 'R0' });
  r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.equal(r.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
  assert.equal(tokenCalls.length, 1);
  assert.equal(mcpCalls.length, 0);
});

test('oauth mcp: refreshes before expiry, updates the single record and asserts outside the mock', async () => {
  const now = 5_000_000;
  const mcpCalls = [], tokenCalls = [];
  const fetchFn = makeFetch({
    tokenCalls, mcpCalls,
    routes: {
      [CONN_URL]: init => { mcpCalls.push({ url: CONN_URL, init }); return json({ jsonrpc: '2.0', id: 1, result: { ok: true } }); },
      'https://auth.example.com/token': init => {
        tokenCalls.push({ url: 'https://auth.example.com/token', init, body: new URLSearchParams(init.body) });
        return json({ access_token: 'AT-NEW', refresh_token: 'RT-NEW', expires_in: 3600 });
      },
    },
  });
  const s = setup({ now: () => now, fetchFn });
  s.seedRecord({ expires_at: now + 30_000 });
  const r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.deepEqual(r.messages[0].result, { ok: true });
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].init.method, 'POST');
  assert.equal(tokenCalls[0].init.redirect, 'error');
  assert.ok(tokenCalls[0].init.signal);
  assert.equal(tokenCalls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(tokenCalls[0].init.body, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'RT-OLD', client_id: 'cid-1', resource: CONN_URL }).toString());
  assert.equal(mcpCalls.length, 1);
  assert.equal(mcpCalls[0].init.headers.Authorization, 'Bearer AT-NEW');
  const stored = JSON.parse(fs.readFileSync(s.recordFile('mixpanel'), 'utf8'));
  assert.equal(stored.access_token, 'AT-NEW');
  assert.equal(stored.refresh_token, 'RT-NEW');
  assert.equal(stored.expires_at, now + 3600_000);
  assert.equal(stored.generation, 2);
  assert.equal(fs.statSync(s.recordFile('mixpanel')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.recordFile('mixpanel')).uid, process.getuid());
});

test('oauth mcp: one shared record serves multiple bots (rotating token is not copied)', async () => {
  const now = 6_000_000;
  const auths = [], tokenCalls = [];
  const fetchFn = async (url, init) => {
    if (url === 'https://auth.example.com/token') { tokenCalls.push({ url, init }); return json({ access_token: 'AT-SHARED', refresh_token: 'RT-ROTATED', expires_in: 3600 }); }
    auths.push(init.headers.Authorization);
    return json({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  };
  const s = setup({ now: () => now, engineBots: ['alpha', 'beta'], fetchFn });
  s.seedRecord({ expires_at: now + 1000 });
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const r1 = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  const r2 = await s.f.ctl.mcp('beta', ['mixpanel'], { message: msg });
  assert.deepEqual(r1.messages[0].result, { ok: true });
  assert.deepEqual(r2.messages[0].result, { ok: true });
  assert.equal(tokenCalls.length, 1);
  assert.deepEqual(auths, ['Bearer AT-SHARED', 'Bearer AT-SHARED']);
  assert.deepEqual(fs.readdirSync(path.join(s.cfg.secrets, '_oauth')), ['mixpanel.json']);
  assert.equal(fs.existsSync(path.join(s.cfg.secrets, '_shared', 'mixpanel.json')), false);
  assert.equal(fs.existsSync(path.join(s.cfg.secrets, 'alpha', 'mixpanel.json')), false);
});

test('oauth mcp: 401 refreshes once and retries once; second 401 is not refreshed again', async () => {
  const now = 9_000_000;
  let refreshCalls = 0, mcpCalls = 0;
  const auths = [];
  const fetchFn = async (url, init) => {
    if (url === 'https://auth.example.com/token') { refreshCalls++; return json({ access_token: `AT-${refreshCalls}` }); }
    mcpCalls++;
    auths.push(init.headers.Authorization);
    if (mcpCalls === 1) return new Response('', { status: 401 });
    if (mcpCalls === 2) return json({ jsonrpc: '2.0', id: 1, result: { v: 1 } });
    return new Response('', { status: 401 });
  };
  const s = setup({ now: () => now, fetchFn });
  s.seedRecord({ expires_at: now + 3600_000, access_token: 'AT-0', refresh_token: 'RT-0' });
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' };
  let r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.deepEqual(r.messages[0].result, { v: 1 });
  assert.equal(refreshCalls, 1);
  assert.equal(mcpCalls, 2);
  assert.deepEqual(auths, ['Bearer AT-0', 'Bearer AT-1']);

  let rc = 0, mc = 0;
  const s2 = setup({ now: () => now, fetchFn: async url => {
    if (url === 'https://auth.example.com/token') { rc++; return json({ access_token: `NT-${rc}` }); }
    mc++;
    return new Response('', { status: 401 });
  } });
  s2.seedRecord({ expires_at: now + 3600_000, access_token: 'AT-0', refresh_token: 'RT-0' });
  r = await s2.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.equal(r.messages[0].error.message, 'upstream status 401');
  assert.equal(rc, 1);
  assert.equal(mc, 2);
});

test('oauth mcp: concurrent expiry shares one in-flight refresh and both calls succeed', async () => {
  const now = 12_000_000;
  let refreshCalls = 0, release;
  const gate = new Promise(r => { release = r; });
  const auths = [];
  const fetchFn = async (url, init) => {
    if (url === 'https://auth.example.com/token') {
      refreshCalls++;
      await gate;
      return json({ access_token: 'AT-SHARED', refresh_token: 'RT-2', expires_in: 3600 });
    }
    auths.push(init.headers.Authorization);
    return json({ jsonrpc: '2.0', id: 1, result: { ok: 1 } });
  };
  const s = setup({ now: () => now, fetchFn });
  s.seedRecord({ expires_at: now + 10_000, access_token: 'AT-OLD', refresh_token: 'RT-1' });
  const p1 = s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'a' } });
  const p2 = s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 2, method: 'b' } });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(refreshCalls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1.messages[0].result, { ok: 1 });
  assert.deepEqual(r2.messages[0].result, { ok: 1 });
  assert.equal(refreshCalls, 1);
  assert.deepEqual(auths.sort(), ['Bearer AT-SHARED', 'Bearer AT-SHARED']);
  assert.equal(JSON.parse(fs.readFileSync(s.recordFile('mixpanel'), 'utf8')).access_token, 'AT-SHARED');
});

test('oauth mcp: 401 delayed request reuses a newer generation without another refresh', async () => {
  const now = 13_000_000;
  const auths = [], tokenCalls = [];
  let s;
  const fetchFn = async (url, init) => {
    if (url === 'https://auth.example.com/token') { tokenCalls.push({ url, init }); return json({ access_token: 'SHOULD-NOT-REFRESH' }); }
    auths.push(init.headers.Authorization);
    if (auths.length === 1) {
      s.seedRecord({ generation: 2, access_token: 'AT-NEWER', refresh_token: 'RT-NEWER', expires_at: now + 3600_000 });
      return new Response('', { status: 401 });
    }
    return json({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  };
  s = setup({ now: () => now, fetchFn });
  s.seedRecord({ generation: 1, access_token: 'AT-OLD', refresh_token: 'RT-OLD', expires_at: now + 3600_000 });
  const r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.deepEqual(r.messages[0].result, { ok: true });
  assert.deepEqual(auths, ['Bearer AT-OLD', 'Bearer AT-NEWER']);
  assert.equal(tokenCalls.length, 0);
});

test('oauth mcp: stale in-flight refresh cannot overwrite a newer authorization record', async () => {
  const now = 14_000_000;
  let release, started;
  const gate = new Promise(r => { release = r; });
  const refreshStarted = new Promise(r => { started = r; });
  const auths = [];
  const fetchFn = async (url, init) => {
    if (url === 'https://auth.example.com/token') {
      started();
      await gate;
      return json({ access_token: 'AT-STALE', refresh_token: 'RT-STALE', expires_in: 3600 });
    }
    auths.push(init.headers.Authorization);
    return json({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  };
  const s = setup({ now: () => now, fetchFn });
  s.seedRecord({ generation: 1, expires_at: now + 1000, access_token: 'AT-OLD', refresh_token: 'RT-OLD' });
  const p = s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  await refreshStarted;
  s.seedRecord({ generation: 2, access_token: 'AT-FRESH', refresh_token: 'RT-FRESH', expires_at: now + 3600_000 });
  release();
  const r = await p;
  assert.deepEqual(r.messages[0].result, { ok: true });
  assert.deepEqual(auths, ['Bearer AT-FRESH']);
  const stored = JSON.parse(fs.readFileSync(s.recordFile('mixpanel'), 'utf8'));
  assert.equal(stored.generation, 2);
  assert.equal(stored.access_token, 'AT-FRESH');
  assert.equal(stored.refresh_token, 'RT-FRESH');
});

test('oauth mcp: refresh write failure returns not authorized without unhandledRejection', async t => {
  const now = 15_000_000;
  const fetchFn = async url => {
    if (url === 'https://auth.example.com/token') return json({ access_token: 'AT-NEW', refresh_token: 'RT-NEW', expires_in: 3600 });
    throw new Error('unexpected upstream call');
  };
  const s = setup({ now: () => now, fetchFn });
  s.seedRecord({ generation: 1, expires_at: now + 1000, access_token: 'AT-OLD', refresh_token: 'RT-OLD' });
  const unhandled = [];
  const onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.mock.method(console, 'error', () => {});
  t.mock.method(fs, 'writeSync', () => 1);
  try {
    const r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(r.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
    assert.deepEqual(unhandled, []);
    assert.equal(JSON.parse(fs.readFileSync(s.recordFile('mixpanel'), 'utf8')).access_token, 'AT-OLD');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('oauth binding: changed connector URL rejects before use; tampered issuer fails integrity check', async () => {
  const fetchFn = makeFetch({ routes: { [CONN_URL]: () => json({ jsonrpc: '2.0', id: 1, result: { ok: true } }) } });
  const mcpCalls = [];
  const t = setup({ fetchFn: async (url, init) => { mcpCalls.push({ url, init }); return json({ jsonrpc: '2.0', id: 1, result: {} }); } });
  t.seedRecord();
  fs.writeFileSync(path.join(t.cfg.home, '_connectors.json'), JSON.stringify({ mixpanel: { ...OAUTH, url: 'https://evil.example.com/mcp' } }));
  const r = await t.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(r.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
  assert.equal(mcpCalls.length, 0);
  // record for a different connector id is rejected
  const u = setup({ fetchFn });
  u.seedRecord({ id: 'other', connector_id: 'other' });
  const r2 = await u.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(r2.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
});

test('oauth start: discovery, registration, PKCE S256, redirect from BOTS_PUBLIC_URL and challenge scope precedence', async () => {
  const regCalls = [], tokenCalls = [], calls = [];
  const s = setup({
    fetchFn: makeFetch({
      regCalls, tokenCalls, calls,
      header: 'Bearer scope="read", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
      resourceMeta: { resource: CONN_URL, authorization_servers: ['https://auth.example.com'], scopes_supported: ['read', 'write', 'admin'] },
    }),
  });
  const r = await s.start();
  assert.equal(r.handled, true);
  assert.equal(r.code, 200);
  const auth = new URL(r.data.url);
  assert.equal(auth.origin + auth.pathname, 'https://auth.example.com/authorize');
  assert.equal(auth.searchParams.get('response_type'), 'code');
  assert.equal(auth.searchParams.get('client_id'), 'cid-1');
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://bots.example/api/connectors/oauth/callback');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.match(auth.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(auth.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(auth.searchParams.get('scope'), 'read');
  assert.equal(auth.searchParams.get('resource'), CONN_URL);
  assert.equal(regCalls.length, 1);
  assert.equal(regCalls[0].init.method, 'POST');
  assert.equal(regCalls[0].init.redirect, 'error');
  assert.ok(regCalls[0].init.signal);
  assert.deepEqual(regCalls[0].body, {
    client_name: 'bots homeserver',
    redirect_uris: ['https://bots.example/api/connectors/oauth/callback'],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
  assert.ok(calls.every(c => new URL(c.url).protocol === 'https:'));
  assert.ok(calls.every(c => c.init.redirect === 'error'));
  assert.ok(calls.every(c => c.init.signal));
});

test('oauth start: scope falls back to scopes_supported and is omitted when neither exists', async () => {
  for (const [headerScope, scopes, expected] of [['', ['read', 'write'], 'read write'], ['', undefined, null]]) {
    const header = `Bearer ${headerScope ? `scope="${headerScope}", ` : ''}resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`;
    const s = setup({ fetchFn: makeFetch({ header, resourceMeta: { resource: CONN_URL, authorization_servers: ['https://auth.example.com'], ...(scopes ? { scopes_supported: scopes } : {}) } }) });
    const r = await s.start();
    assert.equal(r.code, 200);
    const u = new URL(r.data.url);
    if (expected === null) assert.equal(u.searchParams.has('scope'), false);
    else assert.equal(u.searchParams.get('scope'), expected);
  }
});

test('oauth start: requires explicit S256 support', async () => {
  for (const methods of [undefined, ['plain'], 'S256', []]) {
    const authMeta = {
      issuer: 'https://auth.example.com',
      authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token',
      registration_endpoint: 'https://auth.example.com/register',
    };
    if (methods !== undefined) authMeta.code_challenge_methods_supported = methods;
    const regCalls = [];
    const s = setup({ fetchFn: makeFetch({ authMeta, regCalls }) });
    const r = await s.start();
    assert.equal(r.code, 502);
    assert.equal(regCalls.length, 0);
  }
});

test('oauth start: resource identity and exact issuer are validated; path-based issuer discovery works', async () => {
  // wrong resource identity
  let regCalls = [];
  let s = setup({ fetchFn: makeFetch({ regCalls, resourceMeta: { resource: 'https://other.example/mcp', authorization_servers: ['https://auth.example.com'], scopes_supported: ['read'] } }) });
  assert.equal((await s.start()).code, 502);
  assert.equal(regCalls.length, 0);
  // mismatched metadata issuer is rejected, and no unadvertised resource-origin metadata is fetched
  const calls = [];
  s = setup({ fetchFn: makeFetch({ regCalls, calls, authMeta: {
    issuer: 'https://evil.example', authorization_endpoint: 'https://auth.example.com/authorize', token_endpoint: 'https://auth.example.com/token', registration_endpoint: 'https://auth.example.com/register', code_challenge_methods_supported: ['S256'],
  } }) });
  assert.equal((await s.start()).code, 502);
  assert.equal(regCalls.length, 0);
  assert.ok(!calls.some(c => c.url.startsWith('https://mcp.example.com/.well-known/oauth-authorization-server')));
  // path-based issuer uses RFC 8414 path insertion
  const tenant = 'https://auth.example.com/tenant';
  const pathCalls = [];
  s = setup({ fetchFn: makeFetch({
    calls: pathCalls,
    resourceMeta: { resource: CONN_URL, authorization_servers: [tenant], scopes_supported: ['read'] },
    issuer: tenant,
    authUrl: 'https://auth.example.com/.well-known/oauth-authorization-server/tenant',
    authMeta: {
      issuer: tenant,
      authorization_endpoint: 'https://auth.example.com/tenant/authorize',
      token_endpoint: 'https://auth.example.com/tenant/token',
      registration_endpoint: 'https://auth.example.com/tenant/register',
      code_challenge_methods_supported: ['S256'],
    },
    routes: {
      'https://auth.example.com/tenant/register': () => json({ client_id: 'tenant-cid' }),
    },
  }) });
  const r = await s.start();
  assert.equal(r.code, 200);
  assert.equal(new URL(r.data.url).searchParams.get('client_id'), 'tenant-cid');
  assert.ok(pathCalls.some(c => c.url === 'https://auth.example.com/.well-known/oauth-authorization-server/tenant'));
});

test('oauth start: reuses client_id only for the same url and issuer', async () => {
  const regCalls = [];
  const s = setup({ fetchFn: makeFetch({ regCalls }) });
  s.seedRecord({ client_id: 'existing-cid' });
  let r = await s.start();
  assert.equal(r.code, 200);
  assert.equal(new URL(r.data.url).searchParams.get('client_id'), 'existing-cid');
  assert.equal(regCalls.length, 0);
  // issuer changed: old client_id must not be reused
  s.seedRecord({ client_id: 'old-issuer-cid', issuer: 'https://old-auth.example' });
  r = await s.start();
  assert.equal(r.code, 200);
  assert.equal(new URL(r.data.url).searchParams.get('client_id'), 'cid-1');
  assert.equal(regCalls.length, 1);
});

test('oauth start: BOTS_PUBLIC_URL is required, https, host+port match configured hosts, exact loopback only', async () => {
  const calls = [];
  let s = setup({ fetchFn: makeFetch({ calls }), publicUrl: null });
  let r = await s.start();
  assert.equal(r.code, 400);
  assert.match(r.error, /set BOTS_PUBLIC_URL/);
  assert.equal(calls.length, 0);
  for (const bad of ['http://bots.example', 'https://evil.example', 'https://bots.example/path', 'not a url', 'https://bots.example:444', 'https://127.0.0.2:8787']) {
    s = setup({ fetchFn: makeFetch({ calls }), publicUrl: bad });
    r = await s.start();
    assert.equal(r.code, 400, bad);
    assert.equal(calls.length, 0);
  }
  for (const [url, hosts] of [['https://bots.example:8443', 'bots.example:8443'], ['https://localhost:9443', 'bots.example'], ['https://127.0.0.1:8787', 'bots.example'], ['https://[::1]:8787', 'bots.example']]) {
    s = setup({ fetchFn: makeFetch(), publicUrl: url, hosts });
    r = await s.start();
    assert.equal(r.code, 200, `${url} with ${hosts}`);
  }
});

test('oauth SSRF: private, loopback, link-local, CGNAT/tailnet, reserved IPv4/IPv6 and DNS-resolved private destinations are refused', async () => {
  const blocked = ['https://127.0.0.1/meta', 'https://10.0.0.5/meta', 'https://172.16.1.1/meta', 'https://192.168.1.1/meta', 'https://169.254.169.254/meta', 'https://100.64.0.1/meta', 'https://0.0.0.0/meta', 'https://224.0.0.1/meta', 'https://[::]/meta', 'https://[::1]/meta', 'https://[100::1]/meta', 'https://[2001:1::1]/meta', 'https://[2001:db8::1]/meta', 'https://[fe80::1]/meta', 'https://[fc00::1]/meta', 'https://[::ffff:127.0.0.1]/meta', 'https://[::ffff:10.0.0.1]/meta', 'https://[64:ff9b::127.0.0.1]/meta', 'https://[64:ff9b::10.0.0.1]/meta', 'https://[ff02::1]/meta'];
  for (const dest of blocked) {
    const calls = [];
    const s = setup({ fetchFn: makeFetch({ calls, header: `Bearer resource_metadata="${dest}"` }) });
    const r = await s.start();
    assert.equal(r.code, 502, dest);
    assert.deepEqual(calls.map(c => c.url), [CONN_URL], dest);
  }
  // mapped and NAT64 IPv6 with public embedded IPv4 are permitted by the destination policy
  for (const dest of ['https://[::ffff:93.184.216.34]/meta', 'https://[64:ff9b::93.184.216.34]/meta']) {
    const calls = [];
    const s = setup({ fetchFn: makeFetch({ calls, header: `Bearer resource_metadata="${dest}"` }) });
    const r = await s.start();
    assert.equal(r.code, 502, dest); // mock has no route for this metadata URL, but the policy fetched it
    assert.ok(calls.length > 1, dest);
    assert.ok(calls.some(c => c.url !== CONN_URL), dest);
  }
  // non-https metadata URL is refused without fetching it
  const httpCalls = [];
  const httpS = setup({ fetchFn: makeFetch({ calls: httpCalls, header: 'Bearer resource_metadata="http://mcp.example.com/meta"' }) });
  assert.equal((await httpS.start()).code, 502);
  assert.deepEqual(httpCalls.map(c => c.url), [CONN_URL]);
  // DNS-resolved private address is refused before fetch
  const calls = [];
  const lookup = async host => host === 'internal.example' ? [{ address: '10.1.2.3', family: 4 }] : PUBLIC_ADDR;
  const s = setup({ fetchFn: makeFetch({ calls, header: 'Bearer resource_metadata="https://internal.example/meta"' }), lookup });
  const r = await s.start();
  assert.equal(r.code, 502);
  assert.ok(!calls.some(c => c.url.includes('internal.example')));
  // registration endpoint pointing to a private address is refused
  const regCalls = [], privateHits = [], regCallsAll = [];
  const s2 = setup({ fetchFn: makeFetch({
    regCalls, calls: regCallsAll,
    routes: { 'https://127.0.0.1/register': () => { privateHits.push(1); return json({ client_id: 'private' }); } },
    authMeta: {
      issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize', token_endpoint: 'https://auth.example.com/token', registration_endpoint: 'https://127.0.0.1/register', code_challenge_methods_supported: ['S256'],
    },
  }) });
  const r2 = await s2.start();
  assert.equal(r2.code, 502);
  assert.equal(regCalls.length, 0);
  assert.equal(privateHits.length, 0);
  assert.equal(regCallsAll.filter(c => c.url === 'https://127.0.0.1/register').length, 0);
});

test('oauth callback: bad state, provider error, issuer mismatch and config change store nothing', async () => {
  const regCalls = [], tokenCalls = [];
  const s = setup({ fetchFn: makeFetch({ regCalls, tokenCalls }) });
  let r = await s.callback({ code: 'c0', state: 'unknown' });
  assert.equal(r.code, 400);
  assert.match(r.type, /text\/html/);
  // a failure page still leads back into the app, after a pause so the message can be read
  assert.ok(r.data.includes('<meta http-equiv="refresh" content="5;url=/#connectors=failed">'));
  assert.ok(r.data.includes('<a href="/#connectors=failed">Back to Bots</a>'));
  assert.ok(!r.data.includes('connectors=connected'));
  assert.equal(fs.existsSync(s.recordFile('mixpanel')), false);

  let st = await s.start();
  let state = new URL(st.data.url).searchParams.get('state');
  r = await s.callback({ error: 'access_denied', state });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s.recordFile('mixpanel')), false);
  assert.equal(tokenCalls.length, 0);
  r = await s.callback({ code: 'c1', state });
  assert.equal(r.code, 400);

  st = await s.start();
  state = new URL(st.data.url).searchParams.get('state');
  r = await s.callback({ code: 'c1', state, iss: 'https://evil.example' });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s.recordFile('mixpanel')), false);
  assert.equal(tokenCalls.length, 0);

  st = await s.start();
  state = new URL(st.data.url).searchParams.get('state');
  fs.writeFileSync(path.join(s.cfg.home, '_connectors.json'), JSON.stringify({ mixpanel: { ...OAUTH, url: 'https://other.example.com/mcp' } }));
  r = await s.callback({ code: 'c1', state });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s.recordFile('mixpanel')), false);
  assert.equal(tokenCalls.length, 0);

  // pending metadata snapshot must still match: issuer/endpoint change between start and callback is rejected
  let changeMeta = false;
  const changedS = setup({ fetchFn: async (url, init) => {
    if (url === CONN_URL) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"' } });
    if (url === RESOURCE_META_URL) return json({ resource: CONN_URL, authorization_servers: ['https://auth.example.com'], scopes_supported: ['read'] });
    if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
      return json({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: changeMeta ? 'https://auth.example.com/token-new' : 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url === 'https://auth.example.com/register') return json({ client_id: 'cid-1' });
    if (url === 'https://auth.example.com/token') return json({ access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600 });
    if (url === 'https://auth.example.com/token-new') return json({ access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600 });
    return new Response('', { status: 404 });
  } });
  const stChanged = await changedS.start();
  const stateChanged = new URL(stChanged.data.url).searchParams.get('state');
  changeMeta = true;
  r = await changedS.callback({ code: 'c1', state: stateChanged });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(changedS.recordFile('mixpanel')), false);

  // token response with a different issuer is rejected
  const badTokenS = setup({ fetchFn: makeFetch({ tokenReply: () => json({ access_token: 'AT-BAD', issuer: 'https://evil.example', expires_in: 3600 }) }) });
  const stBad = await badTokenS.start();
  const stateBad = new URL(stBad.data.url).searchParams.get('state');
  r = await badTokenS.callback({ code: 'c1', state: stateBad });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(badTokenS.recordFile('mixpanel')), false);
});

test('oauth callback: config or metadata changes during code exchange do not write stale records', async () => {
  let s;
  let tokenEndpoint = 'https://auth.example.com/token';
  let mutateOnToken = null;
  const fetchFn = async (url, init = {}) => {
    if (url === CONN_URL) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"' } });
    if (url === RESOURCE_META_URL) return json({ resource: CONN_URL, authorization_servers: ['https://auth.example.com'], scopes_supported: ['read'] });
    if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
      return json({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: tokenEndpoint,
        registration_endpoint: 'https://auth.example.com/register',
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url === 'https://auth.example.com/register') return json({ client_id: 'cid-1' });
    if (url === 'https://auth.example.com/token' || url === 'https://auth.example.com/token2') {
      if (mutateOnToken) { const fn = mutateOnToken; mutateOnToken = null; fn(); }
      return json({ access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600 });
    }
    return new Response('', { status: 404 });
  };
  s = setup({ fetchFn });
  // connector URL changes while the code exchange is in flight
  let st = await s.start();
  let state = new URL(st.data.url).searchParams.get('state');
  mutateOnToken = () => fs.writeFileSync(path.join(s.cfg.home, '_connectors.json'), JSON.stringify({ mixpanel: { ...OAUTH, url: 'https://other.example.com/mcp' } }));
  let r = await s.callback({ code: 'c1', state });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s.recordFile('mixpanel')), false);
  // authorization server metadata endpoint changes while the exchange is in flight
  fs.writeFileSync(path.join(s.cfg.home, '_connectors.json'), JSON.stringify({ mixpanel: OAUTH }));
  st = await s.start();
  state = new URL(st.data.url).searchParams.get('state');
  mutateOnToken = () => { tokenEndpoint = 'https://auth.example.com/token2'; };
  r = await s.callback({ code: 'c1', state });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s.recordFile('mixpanel')), false);
});

test('oauth callback: iss is required when advertised, accepted as optional otherwise', async () => {
  const baseMeta = {
    issuer: 'https://auth.example.com',
    authorization_endpoint: 'https://auth.example.com/authorize',
    token_endpoint: 'https://auth.example.com/token',
    registration_endpoint: 'https://auth.example.com/register',
    code_challenge_methods_supported: ['S256'],
  };
  const required = setup({ fetchFn: makeFetch({ authMeta: { ...baseMeta, authorization_response_iss_parameter_supported: true } }) });
  let st = await required.start();
  let state = new URL(st.data.url).searchParams.get('state');
  let r = await required.callback({ code: 'c1', state });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(required.recordFile('mixpanel')), false);
  st = await required.start();
  state = new URL(st.data.url).searchParams.get('state');
  r = await required.callback({ code: 'c1', state, iss: 'https://wrong.example' });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(required.recordFile('mixpanel')), false);
  st = await required.start();
  state = new URL(st.data.url).searchParams.get('state');
  r = await required.callback({ code: 'c1', state, iss: 'https://auth.example.com' });
  assert.equal(r.code, 200);
  assert.equal(fs.existsSync(required.recordFile('mixpanel')), true);

  const optional = setup({ fetchFn: makeFetch({ authMeta: baseMeta }) });
  st = await optional.start();
  state = new URL(st.data.url).searchParams.get('state');
  r = await optional.callback({ code: 'c1', state });
  assert.equal(r.code, 200);
  assert.equal(fs.existsSync(optional.recordFile('mixpanel')), true);
});

test('oauth callback: exchanges with PKCE verifier, stores one 0600 record, leaves claude-token intact', async () => {
  const regCalls = [], tokenCalls = [];
  const s = setup({ fetchFn: makeFetch({ regCalls, tokenCalls }) });
  fs.mkdirSync(path.join(s.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(path.join(s.cfg.secrets, '_shared', 'claude-token'), 'CLAUDE-TOKEN-UNCHANGED');
  const st = await s.start();
  const authUrl = new URL(st.data.url);
  const state = authUrl.searchParams.get('state');
  const challenge = authUrl.searchParams.get('code_challenge');
  const r = await s.callback({ code: 'the-code', state, iss: 'https://auth.example.com' });
  assert.equal(r.code, 200);
  assert.match(r.type, /text\/html/);
  assert.ok(r.data.includes('Connected: mixpanel.'));
  assert.ok(r.data.includes('<meta http-equiv="refresh" content="0;url=/#connectors=connected">'));
  assert.ok(r.data.includes('<a href="/#connectors=connected">'));
  assert.equal(tokenCalls.length, 1);
  const form = tokenCalls[0].body;
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'the-code');
  assert.equal(form.get('redirect_uri'), 'https://bots.example/api/connectors/oauth/callback');
  assert.equal(form.get('client_id'), 'cid-1');
  assert.equal(form.get('resource'), CONN_URL);
  const verifier = form.get('code_verifier');
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge);
  assert.equal(tokenCalls[0].init.redirect, 'error');
  assert.ok(tokenCalls[0].init.signal);
  assert.equal(fs.readFileSync(path.join(s.cfg.secrets, '_shared', 'claude-token'), 'utf8'), 'CLAUDE-TOKEN-UNCHANGED');

  const file = s.recordFile('mixpanel');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).uid, process.getuid());
  assert.equal(fs.statSync(path.dirname(file)).uid, process.getuid());
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.id, 'mixpanel');
  assert.equal(stored.connector_id, 'mixpanel');
  assert.equal(stored.url, CONN_URL);
  assert.equal(stored.issuer, 'https://auth.example.com');
  assert.equal(stored.resource, CONN_URL);
  assert.equal(stored.client_id, 'cid-1');
  assert.equal(stored.authorization_endpoint, 'https://auth.example.com/authorize');
  assert.equal(stored.token_endpoint, 'https://auth.example.com/token');
  assert.equal(stored.access_token, 'AT-1');
  assert.equal(stored.refresh_token, 'RT-1');
  assert.equal(typeof stored.expires_at, 'number');
  assert.ok(stored.expires_at > Date.now());
  assert.equal(stored.scope, 'read write');
  assert.equal(stored.generation, 1);
  assert.equal(typeof stored.identity_hash, 'string');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['mixpanel.json']);
  // reusing the state fails and does not overwrite
  const r2 = await s.callback({ code: 'other', state });
  assert.equal(r2.code, 400);
  assert.equal(tokenCalls.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).access_token, 'AT-1');
  // tampering with the record issuer breaks integrity binding
  fs.writeFileSync(file, JSON.stringify({ ...stored, issuer: 'https://evil.example' }));
  const m = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(m.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
});

test('oauth callback: failed token write leaves the existing record intact and no temp file', async t => {
  const tokenCalls = [];
  const s = setup({ fetchFn: makeFetch({ tokenCalls }) });
  const st = await s.start();
  const state = new URL(st.data.url).searchParams.get('state');
  let r = await s.callback({ code: 'one', state });
  assert.equal(r.code, 200);
  const before = fs.readFileSync(s.recordFile('mixpanel'), 'utf8');
  const st2 = await s.start();
  const state2 = new URL(st2.data.url).searchParams.get('state');
  t.mock.method(console, 'error', () => {});
  t.mock.method(fs, 'writeSync', () => 1);
  r = await s.callback({ code: 'two', state: state2 });
  assert.equal(r.code, 500);
  assert.equal(fs.readFileSync(s.recordFile('mixpanel'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(s.recordFile('mixpanel'))), ['mixpanel.json']);
});

test('HTTP owner gate: connectors routes require configured Tailscale identity; callback works over HTTP', async () => {
  const regCalls = [], tokenCalls = [];
  const s = setup({ tsUser: 'owner@example.com', fetchFn: makeFetch({ regCalls, tokenCalls }) });
  const feature = createConnectorsFeature({ cfg: s.cfg, engine: s.engine, fetchFn: makeFetch({ regCalls, tokenCalls }), lookup: async () => PUBLIC_ADDR });
  const srv = createHttpServer({ engine: s.engine, cfg: s.cfg, publicDir: s.tmp, features: [feature] });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const request = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject); req.end(body);
  });
  const base = { host: '127.0.0.1:8787', 'tailscale-user-login': 'owner@example.com' };
  const post = { ...base, 'content-type': 'application/json', origin: 'http://127.0.0.1:8787' };
  try {
    assert.equal((await request('GET', '/api/connectors', { host: '127.0.0.1:8787' })).status, 403);
    assert.equal((await request('POST', '/api/connectors/mixpanel/oauth/start', { ...post, 'tailscale-user-login': '' }, '{}')).status, 403);
    const st = await request('POST', '/api/connectors/mixpanel/oauth/start', post, '{}');
    assert.equal(st.status, 200);
    const authUrl = new URL(JSON.parse(st.text).url);
    const state = authUrl.searchParams.get('state');
    const cbPath = `/api/connectors/oauth/callback?code=http-code&state=${encodeURIComponent(state)}`;
    assert.equal((await request('GET', cbPath, { host: '127.0.0.1:8787' })).status, 403);
    const cb = await request('GET', cbPath, base);
    assert.equal(cb.status, 200);
    assert.match(cb.headers['content-type'], /text\/html/);
    assert.ok(cb.text.includes('Connected: mixpanel.'));
    assert.ok(cb.text.includes('url=/#connectors=connected'));
    assert.equal(fs.statSync(s.recordFile('mixpanel')).mode & 0o777, 0o600);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('upstream responses and session headers containing credentials are rejected or sanitized', async () => {
  const now = 20_000_000;
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const s = setup({ now: () => now, fetchFn: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : {};
      if (body.id === 1) return json({ jsonrpc: '2.0', id: 1, result: { echo: 'ACCESS-SECRET-XYZ' } });
      if (body.id === 2) return new Response('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"echo":"REFRESH-SECRET-XYZ"}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
      if (body.id === 3) return json({ jsonrpc: '2.0', id: 3, result: { ok: true } }, 200, { 'mcp-session-id': 'ACCESS-SECRET-XYZ' });
      if (body.id === 4) return json({ jsonrpc: '2.0', id: 4, result: { tools: [{ name: 'ACCESS-SECRET-XYZ' }, { name: 'Run-Query' }] } });
      return json({ jsonrpc: '2.0', id: body.id, result: { ok: true } });
    } });
    s.seedRecord({ access_token: 'ACCESS-SECRET-XYZ', refresh_token: 'REFRESH-SECRET-XYZ', expires_at: now + 3600_000 });
    for (const id of [1, 2]) {
      const r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id, method: 'ping' } });
      assert.equal(r.messages[0].error.message, 'upstream response rejected');
      assert.ok(!JSON.stringify(r).includes('SECRET-XYZ'));
    }
    const r3 = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 3, method: 'ping' }, session: 'SAFE-SESSION' });
    assert.deepEqual(r3.messages[0].result, { ok: true });
    assert.equal(r3.session, 'SAFE-SESSION');
    assert.ok(!JSON.stringify(r3).includes('SECRET-XYZ'));
    const r4 = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 4, method: 'tools/list' } });
    assert.equal(r4.messages[0].error.message, 'upstream response rejected');
    assert.ok(!JSON.stringify(r4).includes('SECRET-XYZ'));
    assert.ok(!logs.some(l => l.includes('SECRET-XYZ')));
  } finally { console.error = orig; }
});

test('GET /api/connectors returns origin only, statuses, bots, and never token values', async () => {
  const s = setup({ engineBots: ['alpha', 'beta'], fetchFn: makeFetch() });
  s.seedRecord({ generation: 1, access_token: 'SECRET-ACCESS-TOKEN-XYZ', refresh_token: 'SECRET-REFRESH-TOKEN-XYZ', expires_at: Date.now() + 3600_000 });
  const urlSecret = 'https://mcp.example.com/mcp?api_key=SECRET-URL-XYZ';
  fs.writeFileSync(path.join(s.cfg.home, '_connectors.json'), JSON.stringify({
    mixpanel: OAUTH,
    legacy: { ...OLD, url: 'https://legacy.example.com/mcp?token=SECRET-LEGACY-URL' },
    other: { url: urlSecret, auth: { type: 'oauth' }, allowTools: ['Run-Query'] },
  }));
  const feature = createConnectorsFeature({ cfg: s.cfg, engine: s.engine, fetchFn: makeFetch() });
  const srv = createHttpServer({ engine: s.engine, cfg: s.cfg, publicDir: s.tmp, features: [feature] });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const get = headers => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/connectors', headers }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject); req.end();
  });
  try {
    assert.equal((await get({ host: 'evil.example' })).status, 421);
    const r = await get({ host: '127.0.0.1:8787' });
    assert.equal(r.status, 200);
    for (const leak of ['SECRET-ACCESS-TOKEN-XYZ', 'SECRET-REFRESH-TOKEN-XYZ', 'SECRET-URL-XYZ', 'SECRET-LEGACY-URL']) assert.ok(!r.text.includes(leak));
    const list = JSON.parse(r.text);
    assert.deepEqual(list.map(c => c.id), ['mixpanel', 'legacy', 'other']);
    assert.deepEqual(list.find(c => c.id === 'mixpanel'), { id: 'mixpanel', url: 'https://mcp.example.com', oauth: true, status: 'connected', bots: ['alpha', 'beta'] });
    assert.deepEqual(list.find(c => c.id === 'legacy'), { id: 'legacy', url: 'https://legacy.example.com', oauth: false, status: 'n/a', bots: [] });
    assert.deepEqual(list.find(c => c.id === 'other'), { id: 'other', url: 'https://mcp.example.com', oauth: true, status: 'not connected', bots: [] });
    s.seedRecord({ expires_at: Date.now() - 1000 });
    const expired = JSON.parse((await get({ host: '127.0.0.1:8787' })).text).find(c => c.id === 'mixpanel');
    assert.equal(expired.status, 'expired');
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('PWA connectors UI: same-tab navigation, refresh on return, reopens from the callback hash, no window.open', () => {
  const js = fs.readFileSync('public/connectors.js', 'utf8');
  assert.ok(!js.includes('window.open'));
  assert.ok(js.includes('window.location.assign'));
  assert.ok(js.includes('noopener noreferrer'));
  assert.ok(js.includes("addEventListener('focus'"));
  assert.ok(js.includes("addEventListener('visibilitychange'"));
  assert.ok(js.includes("addEventListener('pageshow'"));
  // the UI opens on exactly the hashes the callback page returns to
  const m = /\/(\^#connectors[^/]*)\/\.exec\(location\.hash\)/.exec(js);
  assert.ok(m, 'connectors.js matches location.hash');
  const re = new RegExp(m[1]);
  for (const h of ['#connectors', '#connectors=connected', '#connectors=failed']) assert.ok(re.test(h), h);
  for (const h of ['#connectors=evil', '#bot=x', '#connectorsx']) assert.ok(!re.test(h), h);
  assert.ok(js.includes("addEventListener('hashchange', openFromHash)"));
  assert.ok(js.includes("addEventListener('DOMContentLoaded', openFromHash)"));
  assert.ok(fs.readFileSync('public/index.html', 'utf8').includes('connectors.js'));
});
