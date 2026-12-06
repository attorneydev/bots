import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVault, createVaultFeature } from '../lib/vault.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  const cfg = { secrets: root };
  const f = createVaultFeature({ cfg, engine: { names: () => ['alpha'] } });
  const call = async (method, seg, body = {}) => {
    const out = {};
    const ctx = { method, seg, body, send: (code, data) => Object.assign(out, { code, data }), fail: (s, m) => { throw Object.assign(new Error(m), { status: s }); } };
    try { out.handled = await f.route(ctx); } catch (e) { out.code = e.status; out.error = e.message; }
    return out;
  };
  return { cfg, root, call };
}
const VAL = 'sup3r-s3cret-value';

test('write then list: name present, value nowhere, mode 600/700, replace keeps one file', async () => {
  const { root, call } = setup();
  assert.equal((await call('POST', ['secrets'], { scope: 'alpha', name: 'api-key', value: VAL })).code, 200);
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

test('bad scope, name and value are 400 and the value is not echoed', async () => {
  const { call } = setup();
  const bad = [
    { scope: 'nobody', name: 'ok-name', value: VAL },
    { scope: 'alpha', name: 'Bad', value: VAL },
    { scope: 'alpha', name: '../x', value: VAL },
    { scope: 'alpha', name: 'ok-name', value: 'a\0b' },
    { scope: 'alpha', name: 'ok-name', value: 'x'.repeat(8193) },
    { scope: 'alpha', name: 'ok-name', value: '' },
    { scope: 'alpha', name: 'ok-name', value: 5 },
  ];
  for (const b of bad) {
    const r = await call('POST', ['secrets'], b);
    assert.equal(r.code, 400, JSON.stringify(b).slice(0, 60));
    assert.ok(!String(r.error).includes('sup3r'));
  }
  assert.equal((await call('POST', ['secrets'], { scope: 'alpha', name: 'ok-name', value: 'x'.repeat(8192) })).code, 200);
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
