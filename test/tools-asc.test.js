import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { normalizePem, makeJwt, parseArgs, parseSales, findRank, ranks, run } from '../opt/tools/asc.mjs';
import { parseEntry } from '../lib/secretrun.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');

test('normalizePem accepts spaces, no newlines, missing PEM lines, quotes and literal \\n', () => {
  for (const v of [pem, pem.replace(/\n/g, ' '), body, pem.replace(/\n/g, ''), `"${pem.replace(/\n/g, '\\n')}"`]) {
    assert.equal(normalizePem(v), pem);
    crypto.createPrivateKey(normalizePem(v));
  }
});

test('makeJwt is a valid ES256 token; bad keys give a plain error', () => {
  const t = makeJwt({ keyId: 'KID', issuer: 'ISS', pem: pem.replace(/\n/g, ' '), now: 1000 });
  const [h, p, s] = t.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KID', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iss: 'ISS', iat: 1000, exp: 1600, aud: 'appstoreconnect-v1' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
  assert.throws(() => makeJwt({ keyId: 'K', issuer: 'I', pem: 'AAAA' + body.slice(4) }), e => e.message === 'ASC_PRIVATE_KEY is not a valid .p8 key' && !e.message.includes(body.slice(10, 30)));
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(() => makeJwt({ keyId: 'K', issuer: 'I', pem: p384 }), /P-256/);
});

test('parseArgs and findRank', () => {
  assert.deepEqual(parseArgs(['ranks', '--app', '1', '--country', 'nl']), { cmd: 'ranks', opts: { app: '1', country: 'nl' } });
  assert.throws(() => parseArgs(['ranks', '--app']));
  assert.throws(() => parseArgs(['ranks', 'app', '1']));
  assert.equal(findRank([{ trackId: 5 }, { trackId: 7 }], '7'), 2);
  assert.equal(findRank([{ trackId: 5 }], '7'), null);
});

const H = ['Title', 'SKU', 'Apple Identifier', 'Product Type Identifier', 'Units', 'Developer Proceeds', 'Currency of Proceeds', 'Country Code', 'Parent Identifier'];
const tsv = (rows, nl = '\n') => [H, ...rows].map(r => r.join('\t')).join(nl) + nl;

test('parseSales: types, in-app rows with a parent, two currencies', () => {
  const r = parseSales(tsv([
    ['App', 'sku1', '111', '1', '10', '0', 'EUR', 'NL', ''],
    ['App', 'sku1', '111', '1E', '1', '0', 'EUR', 'NL', ''],
    ['App', 'sku1', '111', '7', '4', '0', 'EUR', 'NL', ''],
    ['App', 'sku1', '111', '3', '2', '0', 'EUR', 'NL', ''],
    ['Pro', 'iap1', '222', 'IAY', '3', '4.5', 'EUR', 'NL', 'sku1'],
    ['Pro', 'iap1', '222', 'IA1', '2', '2.5', 'USD', 'US', 'sku1'],
  ]), '2026-12-01');
  assert.deepEqual(r.apps, [{ appleId: '111', title: 'App', sku: 'sku1', downloads: 11, updates: 4, redownloads: 2, iapUnits: 5, proceeds: { EUR: 13.5, USD: 5 } }]);
  assert.deepEqual(r.totalProceeds, { EUR: 13.5, USD: 5 });
});

test('parseSales: refund subtracts for either sign of the price column', () => {
  for (const price of ['-20.5', '20.5']) {
    const r = parseSales(tsv([
      ['Pro', 'iap1', '222', 'IAY', '1', '20.5', 'EUR', 'NL', 'sku1'],
      ['Pro', 'iap1', '222', 'IAY', '-1', price, 'EUR', 'NL', 'sku1'],
      ['Pro', 'iap1', '222', 'IAY', '2', '1', 'EUR', 'NL', 'sku1'],
    ]), 'd');
    assert.deepEqual(r.totalProceeds, { EUR: 2 }, price);
  }
});

test('parseSales: in-app rows without a parent row merge per parent; CRLF and padding are handled', () => {
  const r = parseSales(tsv([
    ['Pro', 'iap1', '222', 'IAY', '1', '4', 'EUR', 'NL', 'skuX '],
    ['Pro', 'iap1', '222', 'IAY', '2', '4', 'EUR', 'DE', 'skuX'],
    ['Max', 'iap2', '223', 'IA1', '1', '1', 'EUR', 'DE', 'skuY'],
  ], '\r\n'), 'd');
  assert.deepEqual(r.apps, [
    { kind: 'iap', parentSku: 'skuX', iapUnits: 3, proceeds: { EUR: 12 } },
    { kind: 'iap', parentSku: 'skuY', iapUnits: 1, proceeds: { EUR: 1 } },
  ]);
});

test('parseSales: a body that is not a report throws', () => {
  assert.throws(() => parseSales('<html>no</html>', 'd'), /unexpected report format/);
  assert.throws(() => parseSales('', 'd'), /unexpected report format/);
});

const resp = (status, json) => ({ status, ok: status < 300, json: async () => json });
const kw = n => Array.from({ length: n }, (_, i) => `k${i}`);
const found = { results: [{ trackId: 1 }, { trackId: 9 }] };

function clockEnv(fetchMs = 0, start = 0) {
  const e = { t: start, sleeps: [] };
  e.clock = () => e.t;
  e.sleepFn = async ms => { e.sleeps.push(ms); e.t += ms; };
  e.wrap = f => async (url, init) => { assert.ok(init.signal, 'every fetch has a timeout'); e.t += fetchMs; return f(url); };
  return e;
}

test('ranks: finds the app, retries once on 429, reports errors and throws', async () => {
  const e = clockEnv();
  const calls = [];
  const fetchFn = e.wrap(async url => {
    calls.push(url);
    if (url.includes('term=a') && calls.filter(u => u === url).length === 1) return resp(429, {});
    if (url.includes('term=b')) return resp(500, {});
    if (url.includes('term=d')) throw new Error('The operation was aborted due to timeout');
    if (url.includes('term=e')) return resp(403, {});
    return resp(200, found);
  });
  const r = await ranks({ keywords: ['a', 'b', 'c', 'd', 'e'], app: '9', locale: 'en-US', country: 'nl', fetchFn, sleepFn: e.sleepFn, clock: e.clock });
  assert.deepEqual(r.ranks, [
    { keyword: 'a', rank: 2, results: 2 }, { keyword: 'b', rank: null, error: '500' }, { keyword: 'c', rank: 2, results: 2 },
    { keyword: 'd', rank: null, error: 'The operation was aborted due to timeout' }, { keyword: 'e', rank: null, error: '403' }]);
  assert.equal(r.next, null);
  assert.match(calls[0], /country=nl&entity=software&limit=200/);
});

test('ranks: lookups are spaced by start, not by end', async () => {
  const e = clockEnv(4000);
  await ranks({ keywords: kw(3), app: '9', locale: 'en', country: 'nl', fetchFn: e.wrap(async () => resp(200, found)), sleepFn: e.sleepFn, clock: e.clock });
  assert.deepEqual(e.sleeps, []);
  const f = clockEnv(500);
  await ranks({ keywords: kw(3), app: '9', locale: 'en', country: 'nl', fetchFn: f.wrap(async () => resp(200, found)), sleepFn: f.sleepFn, clock: f.clock });
  assert.deepEqual(f.sleeps, [2500, 2500]);
});

test('ranks: budget stops new lookups, lists the rest and a next value', async () => {
  const e = clockEnv(4000);
  const r = await ranks({ keywords: kw(30), app: '9', locale: 'en', country: 'nl', fetchFn: e.wrap(async () => resp(200, found)), sleepFn: e.sleepFn, clock: e.clock });
  assert.ok(r.ranks.length >= 15 && r.ranks.length < 30);
  assert.equal(r.next, r.ranks.length);
  assert.deepEqual(r.skipped, kw(30).slice(r.next));
  assert.ok(e.t <= 105_000, `ended at ${e.t}`);
  const cont = await ranks({ keywords: kw(30), skip: r.next, app: '9', locale: 'en', country: 'nl', fetchFn: clockEnv().wrap(async () => resp(200, found)), sleepFn: async () => {}, clock: () => 0 });
  assert.equal(cont.ranks[0].keyword, `k${r.next}`);
  assert.equal(cont.next, null);
  assert.deepEqual((await ranks({ keywords: kw(3), skip: 9, app: '9', locale: 'en', country: 'nl', fetchFn: async () => {}, sleepFn: async () => {} })).next, null);
});

test('ranks: a 403 late in the budget is not retried', async () => {
  const e = clockEnv(1000, 80_000);
  const r = await ranks({ keywords: kw(2), app: '9', locale: 'en', country: 'nl', t0: 0, fetchFn: e.wrap(async () => resp(403, {})), sleepFn: e.sleepFn, clock: e.clock });
  assert.deepEqual(r.ranks, [{ keyword: 'k0', rank: null, error: '403' }]);
  assert.deepEqual(r.skipped, ['k1']);
  assert.ok(!e.sleeps.includes(10_000));
});

const env = { ASC_KEY_ID: 'K', ASC_ISSUER_ID: 'I', ASC_PRIVATE_KEY: pem, ASC_VENDOR_NUMBER: '123' };
const loc = (locale, keywords) => ({ attributes: { locale, keywords } });

// Routes by URL substring; records [url, init] pairs.
function api(routes) {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push([url, init]);
    for (const [k, v] of routes) if (url.includes(k)) return typeof v === 'function' ? v(url) : v;
    return resp(500, {});
  };
  return { seen, fetchFn };
}
const ver = (id, state, key = 'appVersionState') => ({ id, attributes: { versionString: `v${id}`, [key]: state } });

test('keywords: IOS filter, state preference, either state attribute, locale keywords split', async () => {
  const a = api([
    ['/appStoreVersions?', resp(200, { data: [ver('1', 'PREPARE_FOR_SUBMISSION'), ver('2', 'READY_FOR_DISTRIBUTION'), ver('3', 'READY_FOR_SALE')] })],
    ['/appStoreVersions/2/appStoreVersionLocalizations', resp(200, { data: [loc('en-US', ' a, b ,,c'), loc('nl-NL', '')] })],
  ]);
  const r = await run(['keywords', '--app', '123456'], env, { fetchFn: a.fetchFn });
  assert.deepEqual(JSON.parse(r.stdout), { app: '123456', version: 'v2', state: 'READY_FOR_DISTRIBUTION', locales: [{ locale: 'en-US', keywords: ['a', 'b', 'c'] }, { locale: 'nl-NL', keywords: [] }] });
  assert.match(a.seen[0][0], /\/v1\/apps\/123456\/appStoreVersions\?limit=20&filter\[platform\]=IOS$/);
  assert.match(a.seen[1][0], /fields\[appStoreVersionLocalizations\]=locale,keywords&limit=200$/);
  assert.match(a.seen[0][1].headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
});

test('keywords: falls back after a 400, after an empty answer, and to the newest version', async () => {
  const calls = [];
  const a = api([
    ['filter[platform]', resp(400, { errors: [{ detail: 'bad filter' }] })],
    ['/appStoreVersions?limit=20', resp(200, { data: [ver('7', 'PREPARE_FOR_SUBMISSION', 'appStoreState'), ver('6', 'READY_FOR_SALE', 'appStoreState')] })],
    ['/appStoreVersions/6/', resp(200, { data: [] })],
  ]);
  const r = JSON.parse((await run(['keywords', '--app', '123456'], env, { fetchFn: a.fetchFn })).stdout);
  assert.deepEqual([r.version, r.state], ['v6', 'READY_FOR_SALE']);
  const b = api([['filter[platform]', resp(200, { data: [] })], ['/appStoreVersions?limit=20', resp(200, { data: [ver('9', 'DEVELOPER_REJECTED')] })], ['/appStoreVersions/9/', resp(200, { data: [] })]]);
  assert.equal(JSON.parse((await run(['keywords', '--app', '123456'], env, { fetchFn: b.fetchFn })).stdout).version, 'v9');
  const c = api([['/appStoreVersions?', resp(200, { data: [] })]]);
  assert.deepEqual(JSON.parse((await run(['keywords', '--app', '123456'], env, { fetchFn: c.fetchFn })).stdout).locales, []);
  const d = api([['filter[platform]', resp(401, { errors: [{ title: 'nope' }] })]]);
  assert.equal((await run(['keywords', '--app', '123456'], env, { fetchFn: d.fetchFn })).code, 1);
  void calls;
});

test('ranks run: unknown locale lists the available ones; known locale resumes with skip', async () => {
  const routes = [['/appStoreVersions?', resp(200, { data: [ver('2', 'READY_FOR_SALE')] })], ['Localizations', resp(200, { data: [loc('en-US', 'a,b,c'), loc('nl-NL', 'x')] })], ['itunes.apple.com', resp(200, found)]];
  const bad = await run(['ranks', '--app', '123456', '--locale', 'de-DE', '--country', 'NL'], env, { fetchFn: api(routes).fetchFn });
  assert.deepEqual([bad.code, JSON.parse(bad.stdout)], [1, { error: 'locale not found', status: 0, detail: 'available: en-US, nl-NL' }]);
  const ok = await run(['ranks', '--app', '123456', '--locale', 'en-US', '--country', 'NL', '--skip', '2'], env, { fetchFn: api(routes).fetchFn, sleepFn: async () => {} });
  const j = JSON.parse(ok.stdout);
  assert.deepEqual([ok.code, j.country, j.ranks.map(x => x.keyword), j.next], [0, 'nl', ['c'], null]);
});

test('run: argument and env errors exit 2, own validation', async () => {
  const bad = [
    [['keywords'], env], [['sales', '--date', 'x'], env], [['sales', '--date', '2026-99-99'], env], [['apps'], {}], [['nope'], env],
    [['keywords', '--app', '../users'], env], [['keywords', '--app', '1?x='], env], [['keywords', '--app', '123456', '--junk', 'y'], env],
    [['ranks', '--app', '123456', '--locale', 'en-US', '--country', 'nld'], env], [['ranks', '--app', '123456', '--locale', 'en_US', '--country', 'nl'], env],
    [['ranks', '--app', '123456', '--locale', 'en-US', '--country', 'nl', '--skip', '501'], env], [['ranks', '--app', '123456', '--locale', 'en-US', '--country', 'nl', '--skip', '-1'], env],
    [['sales', '--date', '2026-12-01'], { ...env, ASC_VENDOR_NUMBER: '' }],
  ];
  for (const [a, e] of bad) { const r = await run(a, e, { fetchFn: async () => assert.fail('no request') }); assert.equal(r.code, 2, a.join(' ')); assert.equal(r.stdout, undefined); }
});

test('run: apps, unexpected shape, malformed key, API error', async () => {
  const ok = await run(['apps'], env, { fetchFn: api([['/v1/apps', resp(200, { data: [{ id: '1', attributes: { name: 'N', bundleId: 'b', sku: 's' } }] })]]).fetchFn });
  assert.deepEqual(JSON.parse(ok.stdout), [{ id: '1', name: 'N', bundleId: 'b', sku: 's' }]);
  const odd = await run(['apps'], env, { fetchFn: api([['/v1/apps', resp(200, { nope: 1 })]]).fetchFn });
  assert.deepEqual([odd.code, JSON.parse(odd.stdout).error], [1, 'unexpected response']);
  const key = await run(['apps'], { ...env, ASC_PRIVATE_KEY: 'garbage' }, { fetchFn: async () => assert.fail('no request') });
  assert.deepEqual([key.code, JSON.parse(key.stdout).error], [1, 'ASC_PRIVATE_KEY is not a valid .p8 key']);
  const bad = await run(['apps'], env, { fetchFn: api([['/v1/apps', resp(401, { errors: [{ title: 'x', detail: 'd'.repeat(500) }] })]]).fetchFn });
  const j = JSON.parse(bad.stdout);
  assert.deepEqual([bad.code, j.status, j.detail.length], [1, 401, 300]);
  assert.ok(!bad.stdout.includes('Bearer') && !bad.stdout.includes(body.slice(40, 80)));
});

test('sales: request, gzip and plain bodies, both kinds of 404, other errors', async () => {
  const day = ['sales', '--date', '2026-12-01'];
  const gz = zlib.gzipSync(tsv([['App', 's', '1', '1', '2', '0', 'EUR', 'NL', '']]));
  const bin = b => ({ status: 200, ok: true, arrayBuffer: async () => b });
  const a = api([['salesReports', bin(gz)]]);
  const s = await run(day, env, { fetchFn: a.fetchFn });
  assert.equal(JSON.parse(s.stdout).apps[0].downloads, 2);
  const [url, init] = a.seen[0];
  assert.equal(url, 'https://api.appstoreconnect.apple.com/v1/salesReports?filter[frequency]=DAILY&filter[reportType]=SALES&filter[reportSubType]=SUMMARY&filter[vendorNumber]=123&filter[reportDate]=2026-12-01&filter[version]=1_1');
  assert.match(init.headers.Accept, /^application\/a-gzip/);
  assert.match(init.headers.Authorization, /^Bearer /);
  const plain = await run(day, env, { fetchFn: api([['salesReports', bin(Buffer.from(tsv([['App', 's', '1', '1', '5', '0', 'EUR', 'NL', '']])))]]).fetchFn });
  assert.equal(JSON.parse(plain.stdout).apps[0].downloads, 5);
  const none = await run(day, env, { fetchFn: api([['salesReports', resp(404, { errors: [{ detail: 'There were no sales for the date specified.' }] })]]).fetchFn });
  assert.deepEqual([none.code, JSON.parse(none.stdout)], [0, { date: '2026-12-01', available: true, apps: [], totalProceeds: {} }]);
  const later = await run(day, env, { fetchFn: api([['salesReports', resp(404, { errors: [{ detail: 'Report is not available yet.' }] })]]).fetchFn });
  assert.deepEqual([later.code, JSON.parse(later.stdout)], [0, { date: '2026-12-01', available: false, detail: 'Report is not available yet.' }]);
  const html = await run(day, env, { fetchFn: api([['salesReports', bin(Buffer.from('<html></html>'))]]).fetchFn });
  assert.deepEqual([html.code, JSON.parse(html.stdout).error], [1, 'unexpected report format']);
  const e400 = await run(day, env, { fetchFn: api([['salesReports', resp(400, { errors: [{ detail: 'wrong version' }] })]]).fetchFn });
  assert.deepEqual([e400.code, JSON.parse(e400.stdout).status], [1, 400]);
});

test('examples/commands.json is valid for the server parser', () => {
  const cmds = JSON.parse(fs.readFileSync(new URL('../examples/commands.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(cmds).length, 21);
  assert.equal(parseEntry(cmds["gh-issue-new-app2"]).stdin, true);
  assert.deepEqual(parseEntry(cmds["gh-issues-app3"]).rules.repo.enum, ["acme/app3"]);
  for (const [id, e] of Object.entries(cmds)) assert.ok(parseEntry(e), id);
  const r = parseEntry(cmds['aso-ranks']);
  assert.equal(r.timeoutSec, 120);
  assert.deepEqual(Object.keys(r.rules), ['app', 'locale', 'country', 'skip']);
});
