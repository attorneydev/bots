#!/usr/bin/env node
// App Store Connect read-only data tool. Credentials come from env; nothing sensitive is ever printed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const API = 'https://api.appstoreconnect.apple.com';
const b64u = b => Buffer.from(b).toString('base64url');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 100) / 100]));
const fail = (error, detail = '') => Object.assign(new Error(error), { detail });

// The vault field is single-line: the key may have lost its newlines and/or its BEGIN/END lines, or carry quotes or literal "\n".
export function normalizePem(s) {
  const body = String(s).replace(/\\[nr]/g, '').replace(/["']/g, '').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END PRIVATE KEY-----\n`;
}

export function makeJwt({ keyId, issuer, pem, now = Math.floor(Date.now() / 1000) }) {
  let key;
  try { key = crypto.createPrivateKey(normalizePem(pem)); } catch { throw new Error('ASC_PRIVATE_KEY is not a valid .p8 key'); }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('ASC_PRIVATE_KEY is not a P-256 key');
  const data = `${b64u(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))}.${b64u(JSON.stringify({ iss: issuer, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }))}`;
  return `${data}.${b64u(crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }))}`;
}

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) throw new Error(`bad argument: ${rest[i]}`);
    opts[rest[i].slice(2)] = rest[i + 1];
  }
  return { cmd, opts };
}

export const splitKeywords = s => String(s ?? '').split(',').map(k => k.trim()).filter(Boolean);

export function findRank(results, trackId) {
  const i = results.findIndex(r => String(r.trackId) === String(trackId));
  return i < 0 ? null : i + 1;
}

const IAP = t => t.startsWith('IA') || t.startsWith('FI');
const KIND = Object.fromEntries([
  ...['1', '1F', '1T', 'F1', '1E', '1EP', '1EU', '1-B', 'F1-B'].map(t => [t, 'downloads']),
  ...['7', '7F', '7T', 'F7'].map(t => [t, 'updates']),
  ...['3', '3F', '3T', 'F3'].map(t => [t, 'redownloads']),
]);
const COLS = ['SKU', 'Product Type Identifier', 'Units', 'Developer Proceeds', 'Currency of Proceeds', 'Parent Identifier'];

export function parseSales(tsv, date) {
  const [head, ...lines] = String(tsv).split(/\r?\n/).filter(l => l.trim());
  const h = (head ?? '').split('\t').map(c => c.trim());
  if (!COLS.every(c => h.includes(c))) throw fail('unexpected report format');
  const rows = lines.map(l => { const c = l.split('\t'); return Object.fromEntries(h.map((n, i) => [n, (c[i] ?? '').trim()])); });
  const apps = new Map(), orphans = new Map(), total = {};
  const entry = (r, extra = {}) => ({ appleId: r['Apple Identifier'], title: r.Title, sku: r.SKU, downloads: 0, updates: 0, redownloads: 0, iapUnits: 0, proceeds: {}, ...extra });
  // The sign comes from Units only: a refund subtracts whichever sign Apple prints in the price column.
  const money = (e, r) => {
    const cur = r['Currency of Proceeds'], u = Number(r.Units), v = Math.sign(u) * Math.abs(u * Number(r['Developer Proceeds']));
    if (!cur || !Number.isFinite(v)) return;
    e.proceeds[cur] = (e.proceeds[cur] ?? 0) + v;
    total[cur] = (total[cur] ?? 0) + v;
  };
  for (const r of rows) if (!IAP(r['Product Type Identifier'])) {
    if (!apps.has(r.SKU)) apps.set(r.SKU, entry(r));
    const e = apps.get(r.SKU), k = KIND[r['Product Type Identifier']];
    if (k) e[k] += Number(r.Units) || 0;
    money(e, r);
  }
  for (const r of rows) if (IAP(r['Product Type Identifier'])) {
    const p = r['Parent Identifier'];
    if (!apps.has(p) && !orphans.has(p)) orphans.set(p, { kind: 'iap', parentSku: p, iapUnits: 0, proceeds: {} });
    const e = apps.get(p) ?? orphans.get(p);
    e.iapUnits += Number(r.Units) || 0;
    money(e, r);
  }
  const out = [...apps.values(), ...orphans.values()];
  for (const e of out) e.proceeds = round(e.proceeds);
  return { date, apps: out, totalProceeds: round(total) };
}

class ApiError extends Error { constructor(status, detail) { super('api error'); this.status = status; this.detail = detail; } }

// accept given = binary download.
async function call(fetchFn, url, token, accept) {
  const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}`, ...(accept && { Accept: accept }) }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) {
    let d = '';
    try { const e = (await res.json()).errors?.[0]; d = e?.detail ?? e?.title ?? ''; } catch { /* no body */ }
    throw new ApiError(res.status, String(d).slice(0, 300));
  }
  return accept ? Buffer.from(await res.arrayBuffer()) : res.json();
}

const list = r => { if (!Array.isArray(r?.data)) throw fail('unexpected response'); return r.data; };
const stateOf = v => v.attributes?.appVersionState ?? v.attributes?.appStoreState ?? null;

async function versions(get, app) {
  const q = `/v1/apps/${app}/appStoreVersions?limit=20`;
  let r;
  try { r = await get(`${q}&filter[platform]=IOS`); } catch (e) { if (!(e instanceof ApiError && e.status === 400)) throw e; }
  const v = r ? list(r) : [];
  return v.length ? v : list(await get(q));
}

export async function localeKeywords(get, app) {
  const all = await versions(get, app);
  const v = all.find(x => ['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION'].includes(stateOf(x))) ?? all[0];
  if (!v) return { app, version: null, state: null, locales: [] };
  const l = list(await get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?fields[appStoreVersionLocalizations]=locale,keywords&limit=200`));
  return { app, version: v.attributes?.versionString ?? null, state: stateOf(v), locales: l.map(x => ({ locale: x.attributes?.locale, keywords: splitKeywords(x.attributes?.keywords) })) };
}

const BUDGET = 105_000, RESERVE = 25_000; // the unit is killed at 120 s; a lookup plus its retry needs up to 23 s

// Lookups are spaced by request START (3 s); no new work starts when less than RESERVE ms of BUDGET remain.
export async function ranks({ keywords, skip = 0, app, locale, country, fetchFn, sleepFn, clock = Date.now, t0 = clock() }) {
  const out = [], left = () => BUDGET - (clock() - t0);
  let last = null, i = skip;
  for (; i < keywords.length; i++) {
    const keyword = keywords[i];
    if (left() < RESERVE) break;
    if (last !== null) {
      const wait = 3000 - (clock() - last);
      if (wait > 0) await sleepFn(wait);
      if (left() < RESERVE) break;
    }
    last = clock();
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(keyword)}&country=${country}&entity=software&limit=200`;
    const get = () => fetchFn(url, { signal: AbortSignal.timeout(10_000) });
    try {
      let res = await get();
      if ((res.status === 403 || res.status === 429) && left() >= RESERVE) { await sleepFn(10_000); last = clock(); res = await get(); }
      if (!res.ok) { out.push({ keyword, rank: null, error: String(res.status) }); continue; }
      const results = (await res.json()).results ?? [];
      out.push({ keyword, rank: findRank(results, app), results: results.length });
    } catch (e) { out.push({ keyword, rank: null, error: String(e.message).slice(0, 100) }); }
  }
  return { app, locale, country, checkedAt: new Date(clock()).toISOString(), ranks: out, skipped: keywords.slice(i), next: i < keywords.length ? i : null };
}

const REAL_DATE = d => /^20\d\d-[01]\d-[0-3]\d$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const OPTS = { apps: [], keywords: ['app'], ranks: ['app', 'locale', 'country', 'skip'], sales: ['date'] };

export function check(cmd, opts, env) {
  if (!Object.hasOwn(OPTS, cmd)) throw new Error('usage: asc.mjs apps|keywords|ranks|sales ...');
  for (const k of Object.keys(opts)) if (!OPTS[cmd].includes(k)) throw new Error(`unknown option --${k}`);
  const bad = (k, ok) => { if (!ok(opts[k] ?? '')) throw new Error(opts[k] === undefined ? `missing --${k}` : `bad --${k}`); };
  if (cmd === 'keywords' || cmd === 'ranks') bad('app', v => /^[0-9]{6,12}$/.test(v));
  if (cmd === 'ranks') {
    bad('locale', v => /^[a-z]{2}(-[A-Za-z0-9]{2,4})?$/.test(v));
    bad('country', v => /^[a-z]{2}$/i.test(v));
    if (opts.skip !== undefined) bad('skip', v => /^[0-9]{1,3}$/.test(v) && Number(v) <= 500);
  }
  if (cmd === 'sales') { bad('date', REAL_DATE); if (!env.ASC_VENDOR_NUMBER) throw new Error('missing ASC_VENDOR_NUMBER'); }
  for (const n of ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY']) if (!env[n]) throw new Error(`missing ${n}`);
}

export async function run(argv, env, { fetchFn = fetch, sleepFn = sleep, clock = Date.now } = {}) {
  const t0 = clock();
  let cmd, opts;
  try { ({ cmd, opts } = parseArgs(argv)); check(cmd, opts, env); } catch (e) { return { code: 2, stderr: e.message }; }
  try {
    const token = makeJwt({ keyId: env.ASC_KEY_ID, issuer: env.ASC_ISSUER_ID, pem: env.ASC_PRIVATE_KEY });
    const get = p => call(fetchFn, API + p, token);
    let body;
    if (cmd === 'apps') body = list(await get('/v1/apps?fields[apps]=name,bundleId,sku&limit=200')).map(a => ({ id: a.id, ...a.attributes }));
    else if (cmd === 'keywords') body = await localeKeywords(get, opts.app);
    else if (cmd === 'ranks') {
      const k = await localeKeywords(get, opts.app);
      const loc = k.locales.find(l => l.locale === opts.locale);
      if (!loc) throw fail('locale not found', `available: ${k.locales.map(l => l.locale).join(', ')}`.slice(0, 300));
      body = await ranks({ keywords: loc.keywords, skip: Number(opts.skip ?? 0), app: opts.app, locale: opts.locale, country: opts.country.toLowerCase(), fetchFn, sleepFn, clock, t0 });
    } else {
      const q = `filter[frequency]=DAILY&filter[reportType]=SALES&filter[reportSubType]=SUMMARY&filter[vendorNumber]=${encodeURIComponent(env.ASC_VENDOR_NUMBER)}&filter[reportDate]=${opts.date}&filter[version]=1_1`;
      try {
        const gz = await call(fetchFn, `${API}/v1/salesReports?${q}`, token, 'application/a-gzip, application/json');
        const text = gz.length > 1 && gz[0] === 0x1f && gz[1] === 0x8b ? zlib.gunzipSync(gz) : gz; // fetch may already have unpacked it
        body = parseSales(text.toString('utf8'), opts.date);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        body = /no sales/i.test(e.detail) ? { date: opts.date, available: true, apps: [], totalProceeds: {} } : { date: opts.date, available: false, detail: e.detail };
      }
    }
    const stdout = JSON.stringify(body);
    if (stdout.length > 60_000) throw fail('output too large');
    return { code: 0, stdout };
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0;
    const error = e instanceof ApiError ? 'App Store Connect request failed' : String(e.message).slice(0, 300);
    return { code: 1, stdout: JSON.stringify({ error, status, detail: e.detail ?? '' }) };
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const r = await run(process.argv.slice(2), process.env);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
