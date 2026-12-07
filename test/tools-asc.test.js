import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { normalizePem, makeJwt, parseArgs, parseSales, findRank, ranks, run } from '../opt/tools/asc.mjs';
import { parseEntry } from '../lib/secretrun.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

test('normalizePem accepts spaces, no newlines and missing PEM lines', () => {
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  for (const v of [pem, pem.replace(/\n/g, ' '), body, pem.replace(/\n/g, '')]) {
    assert.equal(normalizePem(v), pem);
    crypto.createPrivateKey(normalizePem(v));
  }
});

test('makeJwt is a valid ES256 token', () => {
  const t = makeJwt({ keyId: 'KID', issuer: 'ISS', pem: pem.replace(/\n/g, ' '), now: 1000 });
  const [h, p, s] = t.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KID', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iss: 'ISS', iat: 1000, exp: 1600, aud: 'appstoreconnect-v1' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['ranks', '--app', '1', '--country', 'nl']), { cmd: 'ranks', opts: { app: '1', country: 'nl' } });
  assert.throws(() => parseArgs(['ranks', '--app']));
  assert.throws(() => parseArgs(['ranks', 'app', '1']));
});

test('findRank', () => {
  assert.equal(findRank([{ trackId: 5 }, { trackId: 7 }], '7'), 2);
  assert.equal(findRank([{ trackId: 5 }], '7'), null);
});

const H = ['Title', 'SKU', 'Apple Identifier', 'Product Type Identifier', 'Units', 'Developer Proceeds', 'Currency of Proceeds', 'Country Code', 'Parent Identifier'];
const tsv = rows => [H, ...rows].map(r => r.join('\t')).join('\n') + '\n';

test('parseSales', () => {
  const r = parseSales(tsv([
    ['App', 'sku1', '111', '1', '10', '0', 'EUR', 'NL', ''],
    ['App', 'sku1', '111', '7', '4', '0', 'EUR', 'NL', ''],
    ['App', 'sku1', '111', '3', '2', '0', 'EUR', 'NL', ''],
    ['Pro', 'iap1', '222', 'IAY', '3', '4.5', 'EUR', 'NL', 'sku1'],
    ['Pro', 'iap1', '222', 'IAY', '-1', '4.5', 'EUR', 'NL', 'sku1'],
    ['Pro', 'iap1', '222', 'IA1', '2', '2.5', 'USD', 'US', 'sku1'],
    ['Lost', 'iap2', '333', 'IA1', '1', '1.11', 'USD', 'US', 'nomatch'],
  ]), '2026-12-01');
  assert.equal(r.apps.length, 2);
  assert.deepEqual(r.apps[0], { appleId: '111', title: 'App', sku: 'sku1', downloads: 10, updates: 4, redownloads: 2, iapUnits: 4, proceeds: { EUR: 9, USD: 5 } });
  assert.equal(r.apps[1].kind, 'iap');
  assert.deepEqual(r.totalProceeds, { EUR: 9, USD: 6.11 });
});

const resp = (status, body) => ({ status, ok: status < 300, json: async () => body });
const kw = n => Array.from({ length: n }, (_, i) => `k${i}`);

test('ranks: finds the app, retries once on 429, reports errors', async () => {
  const sleeps = [];
  const calls = [];
  const fetchFn = async url => {
    calls.push(url);
    if (url.includes('term=a') && calls.filter(u => u === url).length === 1) return resp(429, {});
    if (url.includes('term=b')) return resp(500, {});
    return resp(200, { results: [{ trackId: 1 }, { trackId: 9 }] });
  };
  const r = await ranks({ keywords: ['a', 'b', 'c'], app: '9', locale: 'en-US', country: 'nl', fetchFn, sleepFn: async ms => sleeps.push(ms) });
  assert.deepEqual(r.ranks, [{ keyword: 'a', rank: 2, results: 2 }, { keyword: 'b', rank: null, error: '500' }, { keyword: 'c', rank: 2, results: 2 }]);
  assert.deepEqual(sleeps, [10000, 3000, 3000]);
  assert.match(calls[0], /country=nl&entity=software&limit=200/);
});

test('ranks: time budget skips the rest', async () => {
  let t = 0;
  const r = await ranks({ keywords: kw(4), app: '9', locale: 'en', country: 'nl', fetchFn: async () => resp(200, { results: [] }), sleepFn: async ms => { t += ms * 40; }, clock: () => t });
  assert.equal(r.ranks.length, 2);
  assert.deepEqual(r.skipped, ['k2', 'k3']);
});

const env = { ASC_KEY_ID: 'K', ASC_ISSUER_ID: 'I', ASC_PRIVATE_KEY: pem, ASC_VENDOR_NUMBER: '123' };

test('run: argument and env errors exit 2', async () => {
  assert.equal((await run(['keywords'], env)).code, 2);
  assert.equal((await run(['sales', '--date', 'x'], env)).code, 2);
  assert.equal((await run(['apps'], {})).code, 2);
  assert.equal((await run(['nope'], env)).code, 2);
});

test('run: apps, sales 404, API error, no credential in output', async () => {
  const seen = [];
  const f = r => async (url, init) => { seen.push(init?.headers); return r; };
  const ok = await run(['apps'], env, { fetchFn: f(resp(200, { data: [{ id: '1', attributes: { name: 'N', bundleId: 'b', sku: 's' } }] })) });
  assert.deepEqual(JSON.parse(ok.stdout), [{ id: '1', name: 'N', bundleId: 'b', sku: 's' }]);
  const nf = await run(['sales', '--date', '2026-12-01'], env, { fetchFn: f(resp(404, {})) });
  assert.deepEqual([nf.code, JSON.parse(nf.stdout)], [0, { date: '2026-12-01', available: false }]);
  const gz = zlib.gzipSync(tsv([['App', 's', '1', '1', '2', '0', 'EUR', 'NL', '']]));
  const s = await run(['sales', '--date', '2026-12-01'], env, { fetchFn: f({ status: 200, ok: true, arrayBuffer: async () => gz }) });
  assert.equal(JSON.parse(s.stdout).apps[0].downloads, 2);
  const bad = await run(['apps'], env, { fetchFn: f(resp(401, { errors: [{ title: 'x', detail: 'd'.repeat(500) }] })) });
  const j = JSON.parse(bad.stdout);
  assert.deepEqual([bad.code, j.status, j.detail.length], [1, 401, 300]);
  assert.ok(!bad.stdout.includes('Bearer') && !bad.stdout.includes(pem.slice(40, 80)));
});

test('examples/commands.json is valid for the server parser', () => {
  const cmds = JSON.parse(fs.readFileSync(new URL('../examples/commands.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(cmds).length, 6);
  for (const [id, e] of Object.entries(cmds)) assert.ok(parseEntry(e), id);
  assert.equal(parseEntry(cmds['aso-ranks']).timeoutSec, 120);
});
