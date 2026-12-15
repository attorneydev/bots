import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createConnectorsFeature, parseConnector } from '../lib/connectors.js';
import { loadConfig } from '../lib/config.js';
import { createHttpServer } from '../lib/http.js';

const OLD = { url: 'https://mcp.example.com/mcp', auth: { scheme: 'Bearer Basic', user: 'shared:mp-user', secret: 'bot:mp-secret' }, allowTools: ['Run-Query'] };
const OAUTH = { url: 'https://mcp.example.com/mcp', auth: { type: 'oauth', token: 'shared:mp-token' }, allowTools: ['Run-Query'] };
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });

function setup({ conn = OAUTH, connectors = ['mixpanel'], engineBots = ['alpha'], fetchFn, now } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-oauth-'));
  const cfg = loadConfig({
    BOTS_HOME: path.join(tmp, 'home'), BOTS_DATA: path.join(tmp, 'data'), BOTS_SECRETS: path.join(tmp, 'sec'),
    BOTS_CTL: path.join(tmp, 'ctl'), BOTS_PUBLIC_URL: 'https://bots.example',
  });
  fs.mkdirSync(cfg.home, { recursive: true });
  fs.mkdirSync(cfg.serverDir, { recursive: true });
  fs.mkdirSync(cfg.secrets, { recursive: true });
  const defs = { mixpanel: conn };
  fs.writeFileSync(path.join(cfg.home, '_connectors.json'), JSON.stringify(defs));
  const engine = {
    names: () => engineBots,
    botDef: n => ({ connectors: engineBots.includes(n) ? connectors : [] }),
  };
  const f = createConnectorsFeature({ cfg, engine, fetchFn: fetchFn || (() => { throw new Error('unexpected fetch'); }), ...(now ? { now } : {}) });
  const call = async (method, seg, q = new URLSearchParams(), body = {}) => {
    const out = {};
    const ctx = { method, seg, q, body, send: (code, data, type) => Object.assign(out, { code, data, type }), fail: (s, m) => { throw Object.assign(new Error(m), { status: s }); } };
    try { out.handled = await f.route(ctx); } catch (e) { out.code = e.status; out.error = e.message; }
    return out;
  };
  return { tmp, cfg, engine, f, call, tokenFile: path.join(cfg.secrets, '_shared', 'mp-token') };
}

const start = call => call('POST', ['connectors', 'mixpanel', 'oauth', 'start']);
const callback = (call, params) => call('GET', ['connectors', 'oauth', 'callback'], new URLSearchParams(params));

function discoveryFetch({ regCalls = [], tokenCalls = [], mcpCalls = [], tokenReply, ...rest } = {}) {
  return async (url, init = {}) => {
    if (url === OAUTH.url) {
      mcpCalls.push({ url, init });
      if (rest.mcp) return rest.mcp(init, mcpCalls.length);
      return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer scope="read write", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"' } });
    }
    if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: OAUTH.url, authorization_servers: ['https://auth.example.com'], scopes_supported: ['read', 'write'] });
    }
    if (url === 'https://mcp.example.com/.well-known/oauth-authorization-server') return new Response('', { status: 404 });
    if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
      return json({
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
      });
    }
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

test('config: publicUrl default and BOTS_PUBLIC_URL', () => {
  assert.equal(loadConfig({}).publicUrl, 'https://homeserver.tailde836b.ts.net');
  assert.equal(loadConfig({ BOTS_PUBLIC_URL: 'https://bots.example' }).publicUrl, 'https://bots.example');
});

test('parseConnector: old and oauth forms; invalid forms are rejected', () => {
  assert.deepEqual(parseConnector(OLD), OLD);
  assert.deepEqual(parseConnector(OAUTH), OAUTH);
  const botRef = { ...OAUTH, auth: { type: 'oauth', token: 'bot:mp-token' } };
  assert.deepEqual(parseConnector(botRef), botRef);
  for (const bad of [
    { ...OAUTH, url: 'http://mcp.example.com/mcp' },
    { ...OAUTH, auth: { type: 'oauth' } },
    { ...OAUTH, auth: { type: 'oauth', token: '../x' } },
    { ...OAUTH, auth: { type: 'basic', token: 'shared:mp-token' } },
    { ...OAUTH, allowTools: ['bad tool'] },
    { ...OLD, auth: { ...OLD.auth, user: '../x' } },
  ]) assert.equal(parseConnector(bad), null);
});

test('oauth mcp: no token and failed refresh return the not-authorized error shape', async () => {
  const now = 1_000_000;
  const s = setup({ now: () => now, fetchFn: async () => new Response('', { status: 500 }) });
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' };
  let r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.equal(r.ok, true);
  assert.equal(r.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
  // expiring token with a refresh_token: refresh fails -> same shape, no upstream call
  fs.mkdirSync(path.join(s.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(s.tokenFile, JSON.stringify({ access_token: 'A0', refresh_token: 'R0', expires_at: now + 1000, client_id: 'c', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
  r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.equal(r.messages[0].error.message, 'connector not authorized: owner must connect it in Settings');
});

test('oauth mcp: refreshes before expiry and uses the new bearer token', async () => {
  const now = 5_000_000;
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (url === 'https://auth.example.com/token') return json({ access_token: 'AT-NEW', refresh_token: 'RT-NEW', expires_in: 3600 });
    return json({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  };
  const s = setup({ now: () => now, fetchFn });
  fs.mkdirSync(path.join(s.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(s.tokenFile, JSON.stringify({ access_token: 'AT-OLD', refresh_token: 'RT-OLD', expires_at: now + 30_000, client_id: 'cid-1', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
  const r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.messages[0].result, { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://auth.example.com/token');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(calls[0].init.body, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'RT-OLD', client_id: 'cid-1', resource: OAUTH.url }).toString());
  assert.equal(calls[1].init.headers.Authorization, 'Bearer AT-NEW');
  const stored = JSON.parse(fs.readFileSync(s.tokenFile, 'utf8'));
  assert.equal(stored.access_token, 'AT-NEW');
  assert.equal(stored.refresh_token, 'RT-NEW');
  assert.equal(stored.expires_at, now + 3600_000);
  assert.equal(stored.client_id, 'cid-1');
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
  fs.mkdirSync(path.join(s.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(s.tokenFile, JSON.stringify({ access_token: 'AT-0', refresh_token: 'RT-0', expires_at: now + 3600_000, client_id: 'cid-1', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' };
  let r = await s.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.deepEqual(r.messages[0].result, { v: 1 });
  assert.equal(refreshCalls, 1);
  assert.equal(mcpCalls, 2);
  assert.deepEqual(auths, ['Bearer AT-0', 'Bearer AT-1']);
  // now always 401: one refresh, one retry, then upstream status 401 (no endless refresh loop)
  mcpCalls = 0; refreshCalls = 0;
  const s2 = setup({ now: () => now, fetchFn: async (url, init) => {
    if (url === 'https://auth.example.com/token') { refreshCalls++; return json({ access_token: `NT-${refreshCalls}` }); }
    mcpCalls++;
    return new Response('', { status: 401 });
  } });
  fs.mkdirSync(path.join(s2.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(s2.tokenFile, JSON.stringify({ access_token: 'AT-0', refresh_token: 'RT-0', expires_at: now + 3600_000, client_id: 'cid-1', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
  r = await s2.f.ctl.mcp('alpha', ['mixpanel'], { message: msg });
  assert.equal(r.messages[0].error.message, 'upstream status 401');
  assert.equal(refreshCalls, 1);
  assert.equal(mcpCalls, 2);
});

test('oauth mcp: concurrent expiry shares one in-flight refresh promise', async () => {
  const now = 12_000_000;
  let refreshCalls = 0, mcpCalls = 0, release;
  const gate = new Promise(r => { release = r; });
  const fetchFn = async (url, init) => {
    if (url === 'https://auth.example.com/token') {
      refreshCalls++;
      await gate;
      return json({ access_token: 'AT-SHARED', refresh_token: 'RT-2', expires_in: 3600 });
    }
    mcpCalls++;
    assert.equal(init.headers.Authorization, 'Bearer AT-SHARED');
    return json({ jsonrpc: '2.0', id: 1, result: {} });
  };
  const s = setup({ now: () => now, fetchFn });
  fs.mkdirSync(path.join(s.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(s.tokenFile, JSON.stringify({ access_token: 'AT-OLD', refresh_token: 'RT-1', expires_at: now + 10_000, client_id: 'cid-1', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
  const p1 = s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 1, method: 'a' } });
  const p2 = s.f.ctl.mcp('alpha', ['mixpanel'], { message: { jsonrpc: '2.0', id: 2, method: 'b' } });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(refreshCalls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(refreshCalls, 1);
  assert.equal(mcpCalls, 2);
  assert.equal(JSON.parse(fs.readFileSync(s.tokenFile, 'utf8')).access_token, 'AT-SHARED');
});

test('oauth start: discovery, client registration, PKCE S256 and authorization URL', async () => {
  const regCalls = [], tokenCalls = [];
  const mcpCalls = [];
  const fetchFn = discoveryFetch({ regCalls, tokenCalls, mcpCalls });
  const s = setup({ fetchFn });
  const r = await start(s.call);
  assert.equal(r.handled, true);
  assert.equal(r.code, 200);
  assert.ok(r.data.url);
  const auth = new URL(r.data.url);
  assert.equal(auth.origin + auth.pathname, 'https://auth.example.com/authorize');
  assert.equal(auth.searchParams.get('response_type'), 'code');
  assert.equal(auth.searchParams.get('client_id'), 'cid-1');
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://bots.example/api/connectors/oauth/callback');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.match(auth.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(auth.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(auth.searchParams.get('scope'), 'read write');
  assert.equal(auth.searchParams.get('resource'), OAUTH.url);
  assert.equal(regCalls.length, 1);
  assert.equal(regCalls[0].init.method, 'POST');
  assert.equal(regCalls[0].init.redirect, 'error');
  assert.deepEqual(regCalls[0].body, {
    client_name: 'bots homeserver',
    redirect_uris: ['https://bots.example/api/connectors/oauth/callback'],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
  assert.equal(mcpCalls.length, 1);
  assert.equal(mcpCalls[0].init.redirect, 'error');
  assert.ok(mcpCalls[0].init.signal);
  // discovery endpoints must be https
  const badS = setup({ fetchFn: async (url) => {
    if (url === OAUTH.url) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="http://mcp.example.com/meta"' } });
    return new Response('', { status: 404 });
  } });
  const bad = await start(badS.call);
  assert.equal(bad.code, 502);
  assert.ok(!/token/i.test(bad.error));
});

test('oauth start reuses a stored client_id without registering again', async () => {
  const regCalls = [];
  const s = setup({ fetchFn: discoveryFetch({ regCalls }) });
  fs.mkdirSync(path.join(s.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(s.tokenFile, JSON.stringify({ access_token: 'old', refresh_token: 'oldr', expires_at: Date.now() + 1000, client_id: 'existing-cid', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
  const r = await start(s.call);
  assert.equal(r.code, 200);
  assert.equal(new URL(r.data.url).searchParams.get('client_id'), 'existing-cid');
  assert.equal(regCalls.length, 0);
});

test('oauth callback: bad state, provider error and reused state store nothing', async () => {
  const regCalls = [], tokenCalls = [];
  const s = setup({ fetchFn: discoveryFetch({ regCalls, tokenCalls }) });
  let r = await callback(s.call, { code: 'c0', state: 'unknown' });
  assert.equal(r.code, 400);
  assert.match(r.type, /text\/html/);
  assert.equal(fs.existsSync(s.tokenFile), false);

  // provider error with a valid state: 400 page and nothing stored
  const st = await start(s.call);
  const state1 = new URL(st.data.url).searchParams.get('state');
  r = await callback(s.call, { error: 'access_denied', state: state1 });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s.tokenFile), false);
  assert.equal(tokenCalls.length, 0);
  // the errored state was consumed
  r = await callback(s.call, { code: 'c1', state: state1 });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s.tokenFile), false);

  // bad state on a fresh setup
  const s2 = setup({ fetchFn: discoveryFetch({ regCalls: [], tokenCalls: [] }) });
  r = await callback(s2.call, { code: 'c1', state: 'nope' });
  assert.equal(r.code, 400);
  assert.equal(fs.existsSync(s2.tokenFile), false);
});

test('oauth callback: exchanges code with PKCE verifier, stores token atomically 0600, state is single use', async () => {
  const regCalls = [], tokenCalls = [];
  const s = setup({ fetchFn: discoveryFetch({ regCalls, tokenCalls }) });
  const st = await start(s.call);
  const authUrl = new URL(st.data.url);
  const state = authUrl.searchParams.get('state');
  const challenge = authUrl.searchParams.get('code_challenge');
  const r = await callback(s.call, { code: 'the-code', state });
  assert.equal(r.code, 200);
  assert.match(r.type, /text\/html/);
  assert.ok(r.data.includes('Connected: mixpanel. You can close this tab.'));
  assert.equal(tokenCalls.length, 1);
  const form = tokenCalls[0].body;
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'the-code');
  assert.equal(form.get('redirect_uri'), 'https://bots.example/api/connectors/oauth/callback');
  assert.equal(form.get('client_id'), 'cid-1');
  assert.equal(form.get('resource'), OAUTH.url);
  const verifier = form.get('code_verifier');
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge);
  assert.equal(tokenCalls[0].init.redirect, 'error');
  assert.ok(tokenCalls[0].init.signal);

  assert.equal(fs.statSync(s.tokenFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(s.tokenFile)).mode & 0o777, 0o700);
  const stored = JSON.parse(fs.readFileSync(s.tokenFile, 'utf8'));
  assert.equal(stored.access_token, 'AT-1');
  assert.equal(stored.refresh_token, 'RT-1');
  assert.equal(typeof stored.expires_at, 'number');
  assert.ok(stored.expires_at > Date.now());
  assert.equal(stored.client_id, 'cid-1');
  assert.equal(stored.token_endpoint, 'https://auth.example.com/token');
  assert.equal(stored.resource, OAUTH.url);
  assert.equal(stored.scope, 'read write');
  assert.deepEqual(fs.readdirSync(path.dirname(s.tokenFile)), ['mp-token']);

  // reusing the state fails and does not overwrite the stored token
  const r2 = await callback(s.call, { code: 'other', state });
  assert.equal(r2.code, 400);
  assert.equal(tokenCalls.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(s.tokenFile, 'utf8')).access_token, 'AT-1');
});

test('GET /api/connectors lists status/bots and never contains token values', async () => {
  const s = setup({ engineBots: ['alpha', 'beta'], fetchFn: discoveryFetch() });
  fs.mkdirSync(path.join(s.cfg.secrets, '_shared'), { recursive: true });
  fs.writeFileSync(s.tokenFile, JSON.stringify({ access_token: 'SECRET-ACCESS-TOKEN-XYZ', refresh_token: 'SECRET-REFRESH-TOKEN-XYZ', expires_at: Date.now() + 3600_000, client_id: 'cid', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
  // old-style connector with its own vault secrets
  fs.writeFileSync(path.join(s.cfg.secrets, '_shared', 'mp-user'), 'SECRET-USER-XYZ');
  fs.writeFileSync(path.join(s.cfg.secrets, '_shared', 'mp-secret'), 'SECRET-PASS-XYZ');
  fs.writeFileSync(path.join(s.cfg.home, '_connectors.json'), JSON.stringify({
    mixpanel: OAUTH,
    legacy: { ...OLD, url: 'https://legacy.example.com/mcp' },
  }));
  const feature = createConnectorsFeature({ cfg: s.cfg, engine: s.engine, fetchFn: discoveryFetch() });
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
    assert.equal((await get({ host: 'evil.example' })).status, 421); // same owner host gate as other /api routes
    const r = await get({ host: '127.0.0.1:8787' });
    assert.equal(r.status, 200);
    for (const leak of ['SECRET-ACCESS-TOKEN-XYZ', 'SECRET-REFRESH-TOKEN-XYZ', 'SECRET-USER-XYZ', 'SECRET-PASS-XYZ']) assert.ok(!r.text.includes(leak));
    const list = JSON.parse(r.text);
    assert.deepEqual(list.map(c => c.id), ['mixpanel', 'legacy']);
    const mp = list.find(c => c.id === 'mixpanel');
    assert.deepEqual(mp, { id: 'mixpanel', url: OAUTH.url, oauth: true, status: 'connected', bots: ['alpha', 'beta'] });
    assert.deepEqual(list.find(c => c.id === 'legacy'), { id: 'legacy', url: 'https://legacy.example.com/mcp', oauth: false, status: 'n/a', bots: [] });
    // expired token is reported as expired
    fs.writeFileSync(s.tokenFile, JSON.stringify({ access_token: 'SECRET-ACCESS-TOKEN-XYZ', refresh_token: 'SECRET-REFRESH-TOKEN-XYZ', expires_at: Date.now() - 1000, client_id: 'cid', token_endpoint: 'https://auth.example.com/token', resource: OAUTH.url, scope: 'read' }));
    const expired = JSON.parse((await get({ host: '127.0.0.1:8787' })).text).find(c => c.id === 'mixpanel');
    assert.equal(expired.status, 'expired');
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});
