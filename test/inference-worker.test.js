import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

async function run(status, payload, headers = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'inference-'));
  const socket = join(dir, 's');
  const system = join(dir, 'system');
  await writeFile(system, 'system instructions');
  let request;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    request = { url: req.url, body: JSON.parse(Buffer.concat(chunks)) };
    res.writeHead(status, headers); res.end(payload);
  });
  await new Promise(resolve => server.listen(socket, resolve));
  try {
    const child = spawn(process.execPath, ['opt/inference-worker.mjs', socket, system, 'model'], { cwd: process.cwd() });
    let output = '';
    child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
    child.stdin.end('hello');
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    return { code, events: output.trim().split('\n').map(JSON.parse), request, output };
  } finally { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); }
}

test('sends bounded chat request and emits assistant and result', async () => {
  const r = await run(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }] }));
  assert.equal(r.code, 0);
  assert.deepEqual(r.request, { url: '/v1/chat/completions', body: { model: 'model', messages: [{ role: 'system', content: 'system instructions' }, { role: 'user', content: 'hello' }], stream: false } });
  assert.equal(r.events[0].message.content[0].text, 'answer');
  assert.equal(r.events[1].result, 'answer');
});
test('maps quota and trustworthy retry header', async () => {
  const r = await run(429, 'secret', { 'retry-after': '60' });
  assert.equal(r.code, 1); assert.equal(r.events[0].error, 'rate_limit');
  assert.ok(r.events[0].resetsAt >= Date.now() / 1000 + 55);
  assert.ok(!r.output.includes('secret'));
});
test('maps authentication and rejects malformed responses without leaking bodies', async () => {
  for (const [status, payload, error] of [[401, 'secret', 'authentication_failed'], [500, 'secret', 'api_error'], [200, 'secret', 'api_error']]) {
    const r = await run(status, payload);
    assert.equal(r.code, 1); assert.equal(r.events[0].error, error); assert.ok(!r.output.includes('secret'));
  }
});
