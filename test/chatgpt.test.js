import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createChatGPTFeature, planCompletion, validatedIdentity } from '../lib/chatgpt.js';

test('ChatGPT plan route sends bot instructions and history as text with tools disabled', async () => {
  const events = [
    { type: 'response.output_text.delta', delta: 'The date was Friday.' },
    { type: 'response.completed' },
  ];
  const messages = [
    { role: 'system', content: 'Bot instructions' },
    { role: 'user', content: 'Historical conversation\n\nWhat was the date?' },
  ];
  const fake = async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.redirect, 'error');
    const { authorization } = options.headers;
    assert.equal(authorization, 'Bearer synthetic-token');
    assert.deepEqual(JSON.parse(options.body), {
      model: 'gpt-6.2-sol', instructions: messages[0].content, input: [messages[1]],
      store: false, stream: true, tools: [], tool_choice: 'none',
    });
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  };
  const complete = () => planCompletion(fake, 'synthetic-token', 'gpt-6.2-sol', messages);
  assert.equal((await complete()).choice.message.content, 'The date was Friday.');
  events.pop();
  assert.equal((await complete()).status, 502);
  events.push({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } });
  assert.equal((await complete()).status, 429);
});

test('ChatGPT identity must be signed for this client and authorization attempt', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keys = [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' }];
  const pack = object => Buffer.from(JSON.stringify(object)).toString('base64url');
  const now = Date.now();
  function jwt(changes = {}) {
    const input = pack({ alg: 'RS256', kid: 'fixture' }) + '.' + pack({
      iss: 'https://auth.openai.com', aud: 'client', exp: now / 1000 + 300, nonce: 'one',
      sub: 'account', ...changes,
    });
    return input + '.' + crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  }
  assert.equal(validatedIdentity(jwt(), keys, 'client', 'one', now), 'account');
  assert.throws(() => validatedIdentity(jwt({ nonce: 'two' }), keys, 'client', 'one', now), /claims/);
  assert.throws(() => validatedIdentity(jwt(), keys, 'other', 'one', now), /claims/);
  const tampered = jwt().split('.');
  tampered[1] = pack({ sub: 'unverified' });
  assert.throws(() => validatedIdentity(tampered.join('.'), keys, 'client', 'one', now), /signature/);
});

test('ChatGPT sign-in needs opt-out confirmation and a matching localhost callback', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bots-sign-in-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cfg = { secrets: path.join(dir, 'secrets'), serverDir: path.join(dir, 'server'),
    providersFile: path.join(dir, 'providers.json'), port: 8787, maxParallel: 2 };
  let requests = 0;
  const feature = createChatGPTFeature({ cfg, engine: { reload() {} }, request: async () => {
    requests++;
    throw new Error('inert upstream');
  } });
  let reply;
  const send = (status, data) => { reply = { status, data }; };
  const ctx = { method: 'POST', seg: ['chatgpt', 'connect'], send };
  await feature.route(ctx);
  assert.equal(reply.status, 400);
  await feature.route({ ...ctx, body: { modelImprovementOff: true } });
  assert.equal(reply.status, 200);
  const authorization = new URL(reply.data.url);
  assert.equal(authorization.origin, 'https://auth.openai.com');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  const url = new URL(authorization.searchParams.get('redirect_uri'));
  const req = { method: 'GET', headers: { host: url.host }, socket: { remoteAddress: '127.0.0.1' } };
  url.searchParams.set('code', 'inert-test-code');
  url.searchParams.set('client_id', 'oaiapp_fixture');
  await feature.loopback({ req, url, send });
  assert.equal(reply.status, 400);
  assert.equal(requests, 0);
  url.searchParams.set('state', authorization.searchParams.get('state'));
  assert.equal(await feature.loopback({ req: { ...req, headers: { host: 'elsewhere' } }, url, send }), false);
  await feature.loopback({ req, url, send });
  assert.equal(requests, 1);
  await feature.loopback({ req, url, send });
  assert.equal(requests, 1);
});

test('ChatGPT plan turns carry a validated reasoning effort to the upstream request', async () => {
  const { validateSelection } = await import('../lib/providers.js');
  const catalog = { codex: { vendor: 'openai', driver: 'inference-broker', quotaPoolId: 'codex-chatgpt', enabled: true,
    models: ['gpt-6.2-sol'], launch: { transport: 'chatgpt-plan' } } };
  const sel = { providerId: 'codex', model: 'gpt-6.2-sol', options: { effort: 'high' } };
  assert.deepEqual(validateSelection(sel, catalog), sel);
  assert.throws(() => validateSelection({ ...sel, options: { effort: 'max' } }, catalog), /options/);
  assert.throws(() => validateSelection({ ...sel, options: { effort: 'low', fallbackModel: 'x' } }, catalog), /options/);
  let body;
  const fake = async (url, options) => {
    body = JSON.parse(options.body);
    return new Response('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' }) + '\n\n'
      + 'data: ' + JSON.stringify({ type: 'response.completed' }) + '\n\n');
  };
  await planCompletion(fake, 't', 'gpt-6.2-sol', [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], undefined, 'high');
  assert.deepEqual(body.reasoning, { effort: 'high' });
});
