import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCooldowns } from '../lib/cooldowns.js';

test('holds pools independently, clamps hints, persists and expires', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cooldowns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = 10000;
  const options = { file: path.join(dir, 'holds.json'), now: () => new Date(time), holdMs: 1000, maxHoldMs: 5000 };
  const c = createCooldowns(options);
  assert.equal(c.set('claude'), 11000);
  assert.equal(c.set('other', 30000), 15000);
  assert.equal(c.set('other', 12000), 15000);
  assert.equal(c.next(), 11000);
  assert.equal(fs.statSync(options.file).mode & 0o777, 0o600);
  assert.deepEqual(createCooldowns(options).active(), { claude: 11000, other: 15000 });
  time = 11000;
  assert.equal(c.until('claude'), 0);
  assert.deepEqual(c.active(), { other: 15000 });
  time = 15000;
  assert.equal(c.next(), 0);
  assert.deepEqual(createCooldowns(options).active(), {});
});

test('migrates legacy hold lazily and handles malformed data', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cooldowns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'new.json');
  const legacyFile = path.join(dir, 'old.json');
  fs.writeFileSync(legacyFile, JSON.stringify({ until: new Date  (20000).toISOString() }));
  const errors = [];
  const options = { file, legacyFile, now: () => 10000, holdMs: 1000, maxHoldMs: 5000, onError: e => errors.push(e) };
  const c = createCooldowns(options);
  assert.equal(fs.existsSync(file), false);
  assert.equal(c.until('claude'), 11000);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { claude: 11000 });
  fs.writeFileSync(file, '{');
  assert.deepEqual(createCooldowns(options).active(), {});
  assert.equal(errors.length, 1);
});
