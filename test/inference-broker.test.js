import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createBroker } from '../opt/inference-broker.mjs';
import { parseAll } from '../lib/providers/broker.js';

test('tool-free worker reaches only the regional provider through its private broker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inference-broker-'));
  const socket = join(dir, 's'), instructions = join(dir, 'system');
  await writeFile(instructions, 'Answer in plain text');
  const expected = 'inert-test-auth';
  let request;
  const server = createBroker({ region: 'eu', models: ['model'], apiKey: expected,
    request: async (url, options) => {
      request = { url, options };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'answer' } }] });
    } });
  server.listen(socket);
  await once(server, 'listening');
  try {
    const child = spawn(process.execPath, ['opt/inference-worker.mjs', socket, instructions, 'model'], { env: {} });
    child.stdin.end('hello');
    const finished = once(child, 'close');
    let text = '';
    for await (const chunk of child.stdout) text += chunk;
    assert.deepEqual(await finished, [0, null]);
    assert.equal(parseAll(text).at(-1).text, 'answer');
    assert.ok(!text.includes(expected));
    assert.equal(request.url, 'https://eu.api.openai.com/v1/chat/completions');
    assert.equal(request.options.headers.authorization, 'Bearer ' + expected);
    assert.equal(request.options.redirect, 'error');
    assert.deepEqual(JSON.parse(request.options.body), { model: 'model', store: false, messages: [
      { role: 'system', content: 'Answer in plain text' }, { role: 'user', content: 'hello' },
    ] });
    assert.throws(() => createBroker({ region: 'global', models: ['model'], apiKey: expected }), /invalid broker/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
