import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const guard = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'opt', 'guard.mjs');
const run = (input) => spawnSync('node', [guard], { input, encoding: 'utf8' });
const cmd = (command) => run(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
const environPath = ['', 'proc', '1', 'environ'].join('/');

test('blocks policy-violating commands', () => {
  for (const c of ['crontab -l', 'sudo ls', 'systemctl status x', 'docker ps', 'ssh host', `cat ${environPath}`, 'cat bots-secrets/x']) {
    const r = cmd(c);
    assert.equal(r.status, 2, c);
    assert.match(r.stderr, /blocked by platform policy/);
    assert.ok(!r.stderr.includes('/'), 'stderr has no path');
  }
});

test('allows normal commands and ignores bad input', () => {
  assert.equal(cmd('ls -la').status, 0);
  assert.equal(cmd('echo look at this').status, 0);
  assert.equal(run('garbage{').status, 0);
  assert.equal(run('').status, 0);
  assert.equal(run('{"tool_input":{}}').status, 0);
});
