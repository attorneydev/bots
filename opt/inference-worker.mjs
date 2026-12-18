import http from 'node:http';
import { open } from 'node:fs/promises';
import path from 'node:path';

const LIMIT = 1024 * 1024;
const TIMEOUT = 120000;
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
function fail(error = 'api_error', reset) {
  const event = { type: 'assistant', error, message: { content: [] } };
  if (reset) event.resetsAt = reset;
  emit(event);
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Inference request failed', num_turns: 1 });
  process.exitCode = 1;
}
function retryAfter(value) {
  if (typeof value !== 'string') return undefined;
  const now = Date.now();
  let ms;
  if (/^\d{1,7}$/.test(value)) ms = now + Number(value) * 1000;
  else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < now || ms > now + 30 * 86400000) return undefined;
  return Math.ceil(ms / 1000);
}
async function main() {
  const [socketPath, systemPath, model, effort, ...extra] = process.argv.slice(2);
  if (!socketPath || !systemPath || !model || extra.length || model.length > 1024 || (effort !== undefined && !/^[a-z]{1,16}$/.test(effort))) throw Error();
  const file = await open(systemPath === '-' ? path.join(process.env.CREDENTIALS_DIRECTORY, 'system.md') : systemPath, 'r');
  let system;
  try {
    const buffer = Buffer.alloc(LIMIT + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > LIMIT) throw Error();
    system = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally { await file.close(); }
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > LIMIT) throw Error();
    chunks.push(chunk);
  }
  const prompt = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const body = JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], stream: false, ...(effort ? { reasoning_effort: effort } : {}) });
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      const parts = []; let length = 0;
      res.on('data', chunk => { length += chunk.length; if (length > LIMIT) req.destroy(Error()); else parts.push(chunk); });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    const timer = setTimeout(() => req.destroy(Error()), TIMEOUT);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });
  if (response.status === 429) return fail('rate_limit', retryAfter(response.headers['retry-after']));
  if (response.status === 401 || response.status === 403) return fail('authentication_failed');
  if (response.status !== 200) return fail();
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body));
  const choice = data?.choices?.[0];
  if (choice?.message?.role !== 'assistant' || typeof choice.message.content !== 'string' || (choice.finish_reason !== 'stop' && choice.finish_reason !== 'length')) throw Error();
  const content = choice.message.content;
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: content }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: content, num_turns: 1 });
}
main().catch(() => fail());
