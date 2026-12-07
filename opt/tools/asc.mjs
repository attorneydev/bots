#!/usr/bin/env node
// App Store Connect read-only data tool. Credentials come from env; nothing sensitive is ever printed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

const API = 'https://api.appstoreconnect.apple.com';
const b64u = b => Buffer.from(b).toString('base64url');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 100) / 100]));

// The vault field is single-line: the key may have lost its newlines and/or its BEGIN/END lines.
export function normalizePem(s) {
  const body = String(s).replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  return `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END PRIVATE KEY-----\n`;
}

export function makeJwt({ keyId, issuer, pem, now = Math.floor(Date.now() / 1000) }) {
  const data = `${b64u(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))}.${b64u(JSON.stringify({ iss: issuer, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }))}`;
  const key = crypto.createPrivateKey(normalizePem(pem));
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
const KIND = { 1: 'downloads', '1F': 'downloads', '1T': 'downloads', F1: 'downloads', 7: 'updates', '7F': 'updates', '7T': 'updates', F7: 'updates', 3: 'redownloads', '3F': 'redownloads', '3T': 'redownloads', F3: 'redownloads' };

export function parseSales(tsv, date) {
  const [head, ...lines] = tsv.split('\n').filter(l => l.trim());
  const h = head.split('\t');
  const rows = lines.map(l => { const c = l.split('\t'); return Object.fromEntries(h.map((n, i) => [n, c[i] ?? ''])); });
  const apps = new Map(), orphans = [], total = {};
  const entry = (r, extra = {}) => ({ appleId: r['Apple Identifier'], title: r.Title, sku: r.SKU, downloads: 0, updates: 0, redownloads: 0, iapUnits: 0, proceeds: {}, ...extra });
  const money = (e, r) => {
    const cur = r['Currency of Proceeds'], v = Number(r.Units) * Number(r['Developer Proceeds']);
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
    let e = apps.get(r['Parent Identifier']);
    if (!e) { e = entry(r, { kind: 'iap' }); orphans.push(e); }
    e.iapUnits += Number(r.Units) || 0;
    money(e, r);
  }
  const out = [...apps.values(), ...orphans];
  for (const e of out) e.proceeds = round(e.proceeds);
  return { date, apps: out, totalProceeds: round(total) };
}

class ApiError extends Error { constructor(status, detail) { super('api error'); this.status = status; this.detail = detail; } }

// accept given = binary download; a 404 then means "no report yet" and returns null.
async function call(fetchFn, url, token, accept) {
  const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}`, ...(accept && { Accept: accept }) } });
  if (res.status === 404 && accept) return null;
  if (!res.ok) {
    let d = '';
    try { const e = (await res.json()).errors?.[0]; d = e?.detail ?? e?.title ?? ''; } catch { /* no body */ }
    throw new ApiError(res.status, String(d).slice(0, 300));
  }
  return accept ? Buffer.from(await res.arrayBuffer()) : res.json();
}

async function localeKeywords(get, app) {
  let r = await get(`/v1/apps/${app}/appStoreVersions?filter[appStoreState]=READY_FOR_SALE&limit=1`);
  if (!r.data.length) r = await get(`/v1/apps/${app}/appStoreVersions?limit=1`);
  const v = r.data[0];
  if (!v) return { app, version: null, state: null, locales: [] };
  const l = await get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?fields[appStoreVersionLocalizations]=locale,keywords&limit=200`);
  return { app, version: v.attributes.versionString, state: v.attributes.appStoreState, locales: l.data.map(x => ({ locale: x.attributes.locale, keywords: splitKeywords(x.attributes.keywords) })) };
}

export async function ranks({ keywords, app, locale, country, fetchFn, sleepFn, clock = Date.now }) {
  const t0 = clock(), out = [], skipped = [];
  for (const [i, keyword] of keywords.entries()) {
    if (clock() - t0 > 100_000) { skipped.push(...keywords.slice(i)); break; }
    if (i) await sleepFn(3000);
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(keyword)}&country=${country}&entity=software&limit=200`;
    try {
      let res = await fetchFn(url);
      if (res.status === 403 || res.status === 429) { await sleepFn(10_000); res = await fetchFn(url); }
      if (!res.ok) { out.push({ keyword, rank: null, error: String(res.status) }); continue; }
      const results = (await res.json()).results ?? [];
      out.push({ keyword, rank: findRank(results, app), results: results.length });
    } catch (e) { out.push({ keyword, rank: null, error: String(e.message).slice(0, 100) }); }
  }
  return { app, locale, country, checkedAt: new Date(clock()).toISOString(), ranks: out, skipped };
}

function check(cmd, opts, env) {
  const need = (...names) => { for (const n of names) if (!opts[n]) throw new Error(`missing --${n}`); };
  if (!['apps', 'keywords', 'ranks', 'sales'].includes(cmd)) throw new Error('usage: asc.mjs apps|keywords|ranks|sales ...');
  if (cmd === 'keywords') need('app');
  if (cmd === 'ranks') { need('app', 'locale', 'country'); if (!/^[a-z]{2}$/i.test(opts.country)) throw new Error('bad --country'); }
  if (cmd === 'sales') {
    need('date');
    if (!/^\d{4}-\d\d-\d\d$/.test(opts.date)) throw new Error('bad --date');
    if (!env.ASC_VENDOR_NUMBER) throw new Error('missing ASC_VENDOR_NUMBER');
  }
  for (const n of ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY']) if (!env[n]) throw new Error(`missing ${n}`);
}

export async function run(argv, env, { fetchFn = fetch, sleepFn = sleep, clock = Date.now } = {}) {
  let cmd, opts;
  try { ({ cmd, opts } = parseArgs(argv)); check(cmd, opts, env); } catch (e) { return { code: 2, stderr: e.message }; }
  try {
    const token = makeJwt({ keyId: env.ASC_KEY_ID, issuer: env.ASC_ISSUER_ID, pem: env.ASC_PRIVATE_KEY });
    const get = p => call(fetchFn, API + p, token);
    let body;
    if (cmd === 'apps') body = (await get('/v1/apps?fields[apps]=name,bundleId,sku&limit=200')).data.map(a => ({ id: a.id, ...a.attributes }));
    else if (cmd === 'keywords') body = await localeKeywords(get, opts.app);
    else if (cmd === 'ranks') {
      const k = await localeKeywords(get, opts.app);
      const keywords = k.locales.find(l => l.locale === opts.locale)?.keywords ?? [];
      body = await ranks({ keywords, app: opts.app, locale: opts.locale, country: opts.country.toLowerCase(), fetchFn, sleepFn, clock });
    } else {
      const q = `filter[frequency]=DAILY&filter[reportType]=SALES&filter[reportSubType]=SUMMARY&filter[vendorNumber]=${encodeURIComponent(env.ASC_VENDOR_NUMBER)}&filter[reportDate]=${opts.date}&filter[version]=1_1`;
      const gz = await call(fetchFn, `${API}/v1/salesReports?${q}`, token, 'application/a-gzip');
      body = gz ? parseSales(zlib.gunzipSync(gz).toString('utf8'), opts.date) : { date: opts.date, available: false };
    }
    return { code: 0, stdout: JSON.stringify(body) };
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0;
    const error = e instanceof ApiError ? 'App Store Connect request failed' : String(e.message).slice(0, 300);
    return { code: 1, stdout: JSON.stringify({ error, status, detail: e.detail ?? '' }) };
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const r = await run(process.argv.slice(2), process.env);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
