import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVault, createVaultFeature } from '../lib/vault.js';

function setup() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  const root = path.join(parent, 'vault');
  fs.mkdirSync(root);
  const cfg = { secrets: root };
  const f = createVaultFeature({ cfg, engine: { names: () => ['alpha'] } });
  const call = async (method, seg, body = {}) => {
    const out = {};
    const ctx = { method, seg, body, send: (code, data) => Object.assign(out, { code, data }), fail: (s, m) => { throw Object.assign(new Error(m), { status: s }); } };
    try { out.handled = await f.route(ctx); } catch (e) { out.code = e.status; out.error = e.message; }
    return out;
  };
  return { cfg, root, parent, call };
}
const VAL = 'sup3r-s3cret-value';

test('write then list: name present, value nowhere, mode 600/700, replace keeps one file', async () => {
  const { root, call } = setup();
  const w = await call('POST', ['secrets'], { scope: 'alpha', name: 'api-key', value: VAL });
  assert.equal(w.code, 200);
  assert.deepEqual(w.data, { ok: true });
  await call('POST', ['secrets'], { scope: 'alpha', name: 'api-key', value: VAL + '2' });
  const r = await call('GET', ['secrets']);
  assert.equal(r.data.bots.alpha.length, 1);
  assert.equal(r.data.bots.alpha[0].name, 'api-key');
  assert.match(r.data.bots.alpha[0].updatedAt, /^\d{4}-/);
  assert.deepEqual(r.data.shared, []);
  assert.ok(!JSON.stringify(r).includes('sup3r'));
  const dir = path.join(root, 'alpha');
  assert.equal(fs.statSync(path.join(dir, 'api-key')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(dir), ['api-key']);
});

test('dot and odd files are not listed', async () => {
  const { root, call } = setup();
  await call('POST', ['secrets'], { scope: '_shared', name: 'foo', value: 'x' });
  fs.writeFileSync(path.join(root, '_shared', '.tmp-1'), 'x');
  fs.writeFileSync(path.join(root, '_shared', 'Bad_Name'), 'x');
  assert.deepEqual((await call('GET', ['secrets'])).data.shared.map(s => s.name), ['foo']);
});

test('delete, and claude-token cannot be deleted but can be replaced', async () => {
  const { root, call } = setup();
  await call('POST', ['secrets'], { scope: '_shared', name: 'claude-token', value: 'a' });
  await call('POST', ['secrets'], { scope: '_shared', name: 'claude-token', value: 'b' });
  assert.equal(fs.readFileSync(path.join(root, '_shared', 'claude-token'), 'utf8'), 'b');
  assert.equal((await call('POST', ['secrets', 'delete'], { scope: '_shared', name: 'claude-token' })).code, 409);
  assert.ok(fs.existsSync(path.join(root, '_shared', 'claude-token')));
  await call('POST', ['secrets'], { scope: 'alpha', name: 'tmp', value: 'a' });
  assert.equal((await call('POST', ['secrets', 'delete'], { scope: 'alpha', name: 'tmp' })).code, 200);
  assert.equal((await call('POST', ['secrets', 'delete'], { scope: 'alpha', name: 'tmp' })).code, 404);
});

test('bad scope, name and value are 400, nothing is written outside the vault, value not echoed', async () => {
  const { root, parent, call } = setup();
  const bad = [
    { scope: 'nobody', name: 'ok-name', value: VAL },
    { scope: '../x', name: 'ok-name', value: VAL },
    { scope: '_shared/..', name: 'ok-name', value: VAL },
    { scope: 'alpha/..', name: 'ok-name', value: VAL },
    { scope: ['alpha'], name: 'ok-name', value: VAL },
    { scope: 'alpha', name: 'Bad', value: VAL },
    { scope: 'alpha', name: '../x', value: VAL },
    { scope: 'alpha', name: 'a/b', value: VAL },
    { scope: 'alpha', name: ['ok-name'], value: VAL },
    { scope: 'alpha', name: 'ok-name', value: 'a\0b' },
    { scope: 'alpha', name: 'ok-name', value: 'x'.repeat(8193) },
    { scope: 'alpha', name: 'ok-name', value: '' },
    { scope: 'alpha', name: 'ok-name', value: 5 },
  ];
  for (const b of bad) {
    const r = await call('POST', ['secrets'], b);
    assert.equal(r.code, 400, JSON.stringify(b).slice(0, 60));
    assert.ok(!JSON.stringify(r).includes('sup3r'));
  }
  for (const b of bad.filter(b => b.value === VAL)) {
    assert.equal((await call('POST', ['secrets', 'delete'], b)).code, 400, JSON.stringify(b).slice(0, 60));
  }
  assert.deepEqual(fs.readdirSync(parent), ['vault']);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal((await call('POST', ['secrets'], { scope: 'alpha', name: 'ok-name', value: 'x'.repeat(8192) })).code, 200);
});

test('reserved-name look-alikes cannot delete claude-token', async () => {
  const { root, call } = setup();
  await call('POST', ['secrets'], { scope: '_shared', name: 'claude-token', value: 'a' });
  for (const name of ['claude-token ', './claude-token', 'claude-token/', 'Claude-token']) {
    assert.equal((await call('POST', ['secrets', 'delete'], { scope: '_shared', name })).code, 400, name);
  }
  assert.ok(fs.existsSync(path.join(root, '_shared', 'claude-token')));
});

test('a failed write (rename onto a directory) leaves siblings intact, no temp file, logs only the code', async () => {
  const { root, call } = setup();
  const dir = path.join(root, 'alpha');
  await call('POST', ['secrets'], { scope: 'alpha', name: 'keep', value: 'old' });
  fs.mkdirSync(path.join(dir, 'is-dir'));
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  try {
    // rename onto a directory fails after the temp file exists
    assert.equal((await call('POST', ['secrets'], { scope: 'alpha', name: 'is-dir', value: VAL })).code, 500);
  } finally { console.error = orig; }
  assert.equal(fs.readFileSync(path.join(dir, 'keep'), 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['is-dir', 'keep']);
  assert.ok(logs.length === 1 && logs.every(l => l.startsWith('vault: write failed for alpha/') && !l.includes('sup3r')));
});

test('directories are not listed and has() is false for them; an existing wide dir is tightened', async () => {
  const { root, cfg, call } = setup();
  fs.mkdirSync(path.join(root, '_shared', 'a-dir'), { recursive: true });
  fs.chmodSync(path.join(root, '_shared'), 0o755);
  assert.deepEqual((await call('GET', ['secrets'])).data.shared, []);
  assert.equal(createVault(cfg).has('_shared', 'a-dir'), false);
  await call('POST', ['secrets'], { scope: '_shared', name: 'foo', value: 'x' });
  assert.equal(fs.statSync(path.join(root, '_shared')).mode & 0o777, 0o700);
});

test('write failure is 500 with a fixed text', async () => {
  const { root, call } = setup();
  fs.writeFileSync(path.join(root, 'alpha'), 'file in the way');
  const r = await call('POST', ['secrets'], { scope: 'alpha', name: 'kk', value: VAL });
  assert.equal(r.code, 500);
  assert.equal(r.error, 'could not store secret');
});

test('routes that are not ours fall through', async () => {
  const { call } = setup();
  assert.equal((await call('GET', ['state'])).handled, false);
  assert.equal((await call('GET', ['secrets', 'x'])).handled, false);
});

test('createVault path/has validate', async () => {
  const { cfg, root, call } = setup();
  const v = createVault(cfg);
  assert.equal(v.path('_shared', 'foo'), path.join(root, '_shared', 'foo'));
  assert.throws(() => v.path('_shared', '../x'), e => e.status === 400);
  assert.throws(() => v.path('Bad', 'foo'), e => e.status === 400);
  assert.equal(v.has('_shared', 'foo'), false);
  await call('POST', ['secrets'], { scope: '_shared', name: 'foo', value: 'x' });
  assert.equal(v.has('_shared', 'foo'), true);
});

test('a short write fails with 500 and the existing secret is untouched', async t => {
  const { root, call } = setup();
  const dir = path.join(root, 'alpha');
  await call('POST', ['secrets'], { scope: 'alpha', name: 'keep', value: 'old' });
  t.mock.method(console, 'error', () => {});
  const m = t.mock.method(fs, 'writeSync', () => 1);
  const r = await call('POST', ['secrets'], { scope: 'alpha', name: 'keep', value: VAL });
  m.mock.restore();
  assert.equal(r.code, 500);
  assert.equal(fs.readFileSync(path.join(dir, 'keep'), 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['keep']);
});
