import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const regions = { eu: 'eu.api.openai.com', us: 'us.api.openai.com' };
const maxBody = 1024 * 1024;
const requestTimeout = 110_000;

async function jsonBody(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBody) throw new Error('inference body too large');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createInferenceServer({ allows, complete, parallel = Infinity }) {
  let active = 0;
  return http.createServer({ requestTimeout }, async (req, res) => {
    const reply = (status, data, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data));
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return reply(404, { error: 'unknown route' });
    let body;
    try { body = await jsonBody(req); } catch { return reply(400, { error: 'invalid request' }); }
    if (!allows(body?.model) || !Array.isArray(body.messages) || body.messages.length !== 2 ||
      body.messages[0]?.role !== 'system' || body.messages[1]?.role !== 'user' ||
      body.messages.some(message => typeof message.content !== 'string') ||
      (body.reasoning_effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(body.reasoning_effort))) return reply(400, { error: 'invalid request' });
    if (active >= parallel) return reply(503, { error: 'inference broker busy' });
    active++;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), requestTimeout);
    res.on('close', () => abort.abort());
    try {
      const { choice, status, retry } = await complete(body.model, body.messages.map(({ role, content }) => ({ role, content })), abort.signal, body.reasoning_effort);
      if (status) return reply([401, 403, 429].includes(status) ? status : 502,
        { error: 'upstream inference failed' }, retry ? { 'retry-after': retry } : {});
      if (typeof choice?.message?.content !== 'string' || !['stop', 'length'].includes(choice.finish_reason)) {
        return reply(502, { error: 'invalid inference response' });
      }
      reply(200, { choices: [{ finish_reason: choice.finish_reason, message: { role: 'assistant', content: choice.message.content } }] });
    } catch { if (!res.destroyed) reply(502, { error: 'upstream inference failed' }); }
    finally { active--; clearTimeout(timeout); }
  });
}

export function createBroker({ region, models, apiKey, request = fetch }) {
  if (!Object.hasOwn(regions, region) || !models.length || !apiKey) throw new Error('invalid broker configuration');
  const allowed = new Set(models);
  return createInferenceServer({ allows: model => allowed.has(model), async complete(model, messages, signal) {
    const upstream = await request(`https://${regions[region]}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, store: false }), redirect: 'error', signal,
    });
    if (!upstream.ok) {
      const retry = upstream.status === 429 ? upstream.headers.get('retry-after') : null;
      await upstream.body?.cancel();
      return { status: upstream.status, retry };
    }
    return { choice: (await jsonBody(upstream.body))?.choices?.[0] };
  } });
}

async function start() {
  const [region, socket, ...models] = process.argv.slice(2);
  if (!socket || !path.isAbsolute(socket) || !process.env.CREDENTIALS_DIRECTORY) throw new Error('broker requires a Unix socket and a systemd credential');
  const apiKey = (await fs.readFile(path.join(process.env.CREDENTIALS_DIRECTORY, 'openai-api-key'), 'utf8')).trim();
  const server = createBroker({ region, models, apiKey });
  // Initial access is owner-only. The service operator grants one bot group
  // access after binding, without making the socket world-accessible.
  process.umask(0o177);
  server.listen(socket);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch(() => { console.error('Inference broker configuration failed'); process.exitCode = 1; });
}
