import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createInferenceServer } from '../opt/inference-broker.mjs';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const planScope = 'chatgpt.tokens.use.direct';
const callback = '/api/chatgpt/callback';
const random = () => crypto.randomBytes(32).toString('base64url');

async function writeJSON(file, value) {
  const temp = file + '.' + random();
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

async function readJSON(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return fallback; }
}

export function validatedIdentity(jwt, keys, clientId, nonce, now) {
  const parts = jwt.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[\w-]+$/.test(p))) throw new Error('invalid identity');
  const [header, claims] = parts.slice(0, 2).map(p => JSON.parse(Buffer.from(p, 'base64url')));
  const jwk = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig'));
  if (header.alg !== 'RS256' || !jwk || !crypto.verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')),
    crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) throw new Error('invalid identity signature');
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== issuer || !audience.includes(clientId) ||
      (audience.length > 1 && claims.azp !== clientId) || claims.nonce !== nonce ||
      !Number.isFinite(claims.exp) || claims.exp <= now / 1000 ||
      typeof claims.sub !== 'string' || !claims.sub) throw new Error('invalid identity claims');
  return claims.sub;
}

function credentials(data, now, priorScope) {
  if (typeof data.access_token !== 'string' || !data.access_token ||
      typeof data.refresh_token !== 'string' || !data.refresh_token ||
      typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer' ||
      !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
      !(data.scope ?? priorScope ?? '').split(/\s+/).includes(planScope)) throw new Error('ChatGPT plan permission missing');
  return { accessToken: data.access_token, refreshToken: data.refresh_token,
    scope: data.scope ?? priorScope, expires: now + data.expires_in * 1000 };
}

export async function planCompletion(request, token, model, input, signal, effort) {
  const [system, user] = input;
  const upstream = await request(resource + '/responses', {
    method: 'POST', redirect: 'error', signal,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, instructions: system.content, input: [user],
      store: false, stream: true, tools: [], tool_choice: 'none', ...(effort ? { reasoning: { effort } } : {}) }),
  });
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return { status: upstream.status, retry: upstream.headers.get('retry-after') };
  }
  const decoder = new TextDecoder();
  let buffer = '', content = '', total = 0;
  for await (const chunk of upstream.body) {
    total += chunk.byteLength;
    if (total > 2 * 1024 * 1024) return { status: 502 };
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trimEnd();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const event = JSON.parse(line.slice(5));
      if (event.type === 'response.output_text.delta') content += event.delta;
      if (event.type === 'response.completed' && content) return { choice: { finish_reason: 'stop', message: { content } } };
      if (['error', 'response.incomplete', 'response.failed'].includes(event.type)) {
        const code = event.response?.error?.code ?? event.code;
        return { status: code === 'subscription_sharing_usage_limit_exceeded' ? 429 : 502 };
      }
    }
  }
  return { status: 502 };
}

export function createChatGPTFeature({ cfg, engine, request = fetch }) {
  const dir = path.join(cfg.secrets, '_chatgpt');
  const accountFile = path.join(dir, 'account.json');
  const socketDir = path.join(cfg.serverDir, 'chatgpt-plan');
  const socket = path.join(socketDir, 'inference.sock');
  const redirect = `http://127.0.0.1:${cfg.port}${callback}`;
  let pending, account, refresh, broker, changing = false;
  async function json(url, options = {}) {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(10_000), ...options });
    if (!response.ok) { await response.body?.cancel(); throw new Error('ChatGPT request failed'); }
    return response.json();
  }
  const exchange = fields => json(issuer + '/api/accounts/oauth/token', {
    method: 'POST', body: new URLSearchParams({ ...fields, resource }),
  });
  async function accessToken() {
    const current = account;
    if (!current) return null;
    if (current.expires > Date.now() + 60_000) return current.accessToken;
    if (changing) return null;
    refresh ??= (async () => {
      const data = await exchange({ grant_type: 'refresh_token', client_id: current.clientId, refresh_token: current.refreshToken });
      if (account !== current) return null;
      const next = { ...current, ...credentials(data, Date.now(), current.scope) };
      await writeJSON(accountFile, next);
      account = next;
      return next.accessToken;
    })().catch(() => null).finally(() => { refresh = null; });
    return refresh;
  }

  async function bind() {
    if (broker) return;
    await fs.mkdir(socketDir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
    for (const dir of [cfg.serverDir, socketDir]) {
      const info = await fs.lstat(dir);
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('insecure provider socket directory');
    }
    const previous = await fs.lstat(socket).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (previous && !previous.isSocket()) throw new Error('invalid provider socket');
    if (previous) await fs.unlink(socket);
    const server = createInferenceServer({ allows: model => account?.models.includes(model), parallel: Math.max(1, cfg.maxParallel),
      async complete(model, messages, signal, effort) {
        const token = await accessToken();
        if (!token) return { status: 401 };
        const result = await planCompletion(request, token, model, messages, signal, effort);
        if (result.status === 401 && account?.accessToken === token) account.expires = 0;
        return result;
      } });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, () => { server.off('error', reject); resolve(); });
    });
    broker = server;
    await fs.chmod(socket, 0o666);
  }

  async function eligibleCatalog() {
    const catalog = await readJSON(cfg.providersFile, {});
    const codex = catalog.codex;
    if (codex && codex.blockedReason !== 'tool_isolation_unavailable' && codex.launch?.transport !== 'chatgpt-plan') {
      throw new Error('Codex is already configured');
    }
    return catalog;
  }

  async function installCatalog(models) {
    const catalog = await eligibleCatalog();
    catalog.codex = { vendor: 'openai', driver: 'inference-broker', quotaPoolId: 'codex-chatgpt',
      enabled: true, models, launch: { transport: 'chatgpt-plan' } };
    await writeJSON(cfg.providersFile, catalog);
    engine.reload();
  }

  return {
    name: 'chatgpt',
    async start() {
      const catalog = await readJSON(cfg.providersFile, {});
      if (!catalog.codex?.enabled || catalog.codex.launch?.transport !== 'chatgpt-plan') return;
      account = await readJSON(accountFile, null);
      if (account) await bind();
    },
    async close() {
      if (!broker) return;
      broker.closeAllConnections();
      await new Promise(resolve => broker.close(resolve));
    },
    async route({ method, seg, body, send }) {
      if (method !== 'POST' || seg.join('/') !== 'chatgpt/connect') return false;
      if (body?.modelImprovementOff !== true) {
        send(400, { error: 'Confirm that model improvement is off in ChatGPT Data controls.' });
        return true;
      }
      if (changing) { send(409, { error: 'ChatGPT connection in progress' }); return true; }
      changing = true;
      try {
        await eligibleCatalog();
        account ??= await readJSON(accountFile, null);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const hostFile = path.join(dir, 'host.json');
        let host = await readJSON(hostFile, null);
        if (!host) { host = 'urn:uuid:' + crypto.randomUUID(); await writeJSON(hostFile, host); }
        const state = random(), nonce = random(), verifier = random();
        const clientId = account?.clientId ?? 'dynamic_agent_client';
        const params = new URLSearchParams({ client_id: clientId, ext_agent_host_id: host,
          response_type: 'code', redirect_uri: redirect, resource, state, nonce,
          scope: `openid profile email offline_access resource.invoke ${planScope}`,
          code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url') });
        if (!account) params.set('agent_name_hint', 'Bots');
        pending = { state, nonce, verifier, clientId, until: Date.now() + 10 * 60_000 };
        send(200, { url: issuer + '/api/accounts/authorize?' + params });
      } catch { send(502, { error: 'Could not start ChatGPT sign-in' }); }
      finally { changing = false; }
      return true;
    },
    async loopback({ req, url, send }) {
      if (req.method !== 'GET' || url.pathname !== callback || req.socket.remoteAddress !== '127.0.0.1' ||
          req.headers.host !== `127.0.0.1:${cfg.port}` || req.headers['tailscale-user-login']) return false;
      const attempt = pending;
      const fail = () => send(400, 'ChatGPT authorization did not complete. Return to Bots and start sign-in again.', 'text/plain');
      if (!attempt || changing || attempt.until < Date.now() || attempt.state !== url.searchParams.get('state')) {
        fail();
        return true;
      }
      pending = null;
      changing = true;
      try {
        await eligibleCatalog();
        if (url.searchParams.has('error')) throw new Error('authorization declined');
        const code = url.searchParams.get('code');
        const issued = url.searchParams.get('client_id');
        const clientId = issued ?? attempt.clientId;
        if (!code || clientId === 'dynamic_agent_client' || (account && clientId !== attempt.clientId)) throw new Error('invalid callback');
        const data = await exchange({ grant_type: 'authorization_code', client_id: clientId, code,
          code_verifier: attempt.verifier, redirect_uri: redirect });
        const jwks = await json(issuer + '/.well-known/jwks.json');
        const subject = validatedIdentity(data.id_token, jwks.keys, clientId, attempt.nonce, Date.now());
        if (account && subject !== account.subject) throw new Error('different account');
        const auth = credentials(data, Date.now());
        const catalog = await json(resource + '/models', { headers: { authorization: 'Bearer ' + auth.accessToken } });
        const models = [...new Set(catalog.models.filter(m => m.visibility === 'list' && /^gpt-[a-z0-9][a-z0-9.-]{0,75}$/.test(m.slug)).map(m => m.slug))].slice(0, 100);
        if (!models.length) throw new Error('no supported models');
        if (refresh) await refresh;
        await bind();
        const next = { ...auth, clientId, subject, models };
        await writeJSON(accountFile, next);
        account = next;
        await installCatalog(models);
        send(200, 'ChatGPT is connected. Return to Bots, reload the page and select a GPT model on a draft bot.', 'text/plain');
      } catch { fail(); }
      finally { changing = false; }
      return true;
    },
  };
}
