import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BIN = path.resolve('opt/bin/bots');

// Runs the CLI against a temp unix socket; resolves { req, code, out } (req = parsed request line, null if none arrived).
async function run(argv, stdin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-cli-'));
  const sock = path.join(dir, 's.sock');
  let line = null;
  const srv = net.createServer(c => {
    let b = '';
    c.on('data', d => { b += d; if (b.includes('\n')) { line = b.split('\n')[0]; c.end('{"ok":true}\n'); } });
  });
  await new Promise(r => srv.listen(sock, r));
  const p = spawn(BIN, argv, { env: { PATH: process.env.PATH, BOTS_SOCK: sock } });
  if (stdin !== undefined) p.stdin.end(stdin); // else it stays open: the client must not wait for it
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { out += d; });
  const code = await new Promise(r => p.on('close', r));
  srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
  return { req: line && JSON.parse(line), code, out: out.trim() };
}

test('secret-run sends the id as arg and flags as data', async () => {
  const r = await run(['secret-run', 'gh', '--api-key', 'abc', '--user', 'bob']);
  assert.deepEqual(r.req, { cmd: 'secret-run', args: ['gh'], data: { 'api-key': 'abc', user: 'bob' } });
  assert.equal(r.code, 0);
  assert.equal(r.out, '{"ok":true}');
  assert.deepEqual((await run(['secret-run', 'gh'])).req, { cmd: 'secret-run', args: ['gh'], data: {} });
});

test('secret-run rejects bad flag names without contacting the socket', async () => {
  for (const argv of [['secret-run', 'gh', '--Bad', 'x'], ['secret-run', 'gh', '-x', 'y'], ['secret-run', 'gh', '--k'], ['secret-run']]) {
    const r = await run(argv);
    assert.equal(r.req, null, argv.join(' '));
    assert.equal(r.code, 2);
  }
});

test('night list and night COMMAND', async () => {
  assert.deepEqual((await run(['night', 'list'])).req, { cmd: 'night', args: ['list'], data: {} });
  assert.deepEqual((await run(['night', 'ffmpeg', '-i', 'a.mp4', 'b.mp4'])).req, { cmd: 'night', args: ['add'], data: { command: 'ffmpeg -i a.mp4 b.mp4' } });
  assert.equal((await run(['night'])).req, null);
});

test('existing commands unchanged', async () => {
  assert.deepEqual((await run(['notify', 'hi', 'there'])).req, { cmd: 'notify', args: [], data: { text: 'hi there' } });
});

test('secret-run sends piped stdin, only when there is some, and refuses more than 64 KB', async () => {
  assert.deepEqual((await run(['secret-run', 'gh', '--n', '1'], 'a\nb')).req, { cmd: 'secret-run', args: ['gh'], data: { n: '1' }, stdin: 'a\nb' });
  assert.equal((await run(['secret-run', 'gh'], '')).req.stdin, undefined);
  const big = await run(['secret-run', 'gh'], 'x'.repeat(65537));
  assert.equal(big.req, null);
  assert.equal(big.code, 2);
});

test('secret-ask, tools, command and tool requests', async () => {
  assert.deepEqual((await run(['secret-ask', 'tok', '--label', 'A token', '--why', 'because'])).req, { cmd: 'secret-ask', args: ['tok'], data: { label: 'A token', why: 'because' } });
  assert.deepEqual((await run(['secret-ask', '--list'])).req.args, ['--list']);
  assert.deepEqual((await run(['tools'])).req, { cmd: 'tools', args: [], data: {} });
  assert.deepEqual((await run(['command', 'set', 'x-cmd'], '{"argv":["/usr/bin/jq"]}')).req, { cmd: 'command', args: ['set', 'x-cmd'], data: { argv: ['/usr/bin/jq'] } });
  assert.equal((await run(['command', 'set', 'x-cmd'], 'not json')).req, null);
  assert.deepEqual((await run(['command', 'use', 'lib', '--as', 'mine'])).req, { cmd: 'command', args: ['use', 'lib'], data: { as: 'mine' } });
  assert.deepEqual((await run(['command', 'enable', 'op'])).req.args, ['enable', 'op']);
  assert.deepEqual((await run(['command', 'request', 'op', '--why', 'to read mail'])).req, { cmd: 'command', args: ['request', 'op'], data: { why: 'to read mail' } });
  assert.deepEqual((await run(['command', 'request', 'op'])).req, { cmd: 'command', args: ['request', 'op'], data: {} });
  for (const argv of [['command', 'request'], ['command', 'request', 'op', '--bogus', 'x']]) assert.equal((await run(argv)).req, null, argv.join(' '));
  assert.deepEqual((await run(['tool', 'publish', 'lib', '--description', 'D'])).req, { cmd: 'tool', args: ['publish', 'lib'], data: { description: 'D' } });
  for (const argv of [['secret-ask', 'tok', '--bogus', 'x'], ['command', 'remove'], ['tool', 'publish']]) assert.equal((await run(argv)).req, null);
});

test('ask: question and options', async () => {
  assert.deepEqual((await run(['ask', 'Which?', '--option', 'A', '--option', 'B'])).req, { cmd: 'ask', args: [], data: { question: 'Which?', options: ['A', 'B'] } });
  for (const argv of [['ask'], ['ask', 'Q', '--opt', 'A'], ['ask', 'Q', '--option'], ['ask', '--option', 'A']]) assert.equal((await run(argv)).req, null, argv.join(' '));
});
