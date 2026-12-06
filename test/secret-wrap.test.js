import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SH = path.resolve('opt/secret-wrap.sh');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
fs.writeFileSync(path.join(dir, 'AA'), 'sentinel-one');
fs.writeFileSync(path.join(dir, 'BB'), 'sentinel-two');
const env = { PATH: process.env.PATH, CREDENTIALS_DIRECTORY: dir };
const run = (names, ...cmd) => spawnSync('sh', [SH, names, '--', ...cmd], { cwd: dir, env, encoding: 'utf8' });

test('exports each credential to the command', () => {
  const r = run('AA,BB', 'sh', '-c', 'test "$AA" = sentinel-one && test "$BB" = sentinel-two');
  assert.equal(r.status, 0);
});

test('missing credential exits 1 and never prints a value', () => {
  const r = run('AA,ZZ', 'echo', 'ran');
  assert.equal(r.status, 1);
  assert.ok(!r.stdout.includes('ran'));
  assert.ok(!(r.stdout + r.stderr).includes('sentinel'));
});

test('bad names (glob, lowercase) and a missing command are refused with 2', () => {
  assert.equal(run('*', 'echo', 'ran').status, 2);
  assert.equal(run('aa', 'echo', 'ran').status, 2);
  assert.equal(spawnSync('sh', [SH, 'AA', '--'], { env }).status, 2);
});
