#!/usr/bin/env node
// Mixpanel read-only data tool (service account, HTTP Basic). Nothing sensitive is ever printed.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HOSTS = { eu: 'eu.mixpanel.com', us: 'mixpanel.com', in: 'in.mixpanel.com' };
const REAL_DATE = d => /^20\d\d-[01]\d-[0-3]\d$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const OPTS = { projects: ['region'], events: ['project', 'region'], count: ['project', 'region', 'event', 'from', 'to', 'type'] };

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) throw new Error(`bad argument: ${rest[i]}`);
    opts[rest[i].slice(2)] = rest[i + 1];
  }
  return { cmd, opts };
}

export function validate(cmd, opts) {
  if (!Object.hasOwn(OPTS, cmd)) throw new Error('usage: mixpanel.mjs projects|events|count ...');
  for (const k of Object.keys(opts)) if (!OPTS[cmd].includes(k)) throw new Error(`unknown option --${k}`);
  if (cmd !== 'projects' && !/^[0-9]{1,12}$/.test(opts.project ?? '')) throw new Error('bad --project');
  if (!Object.hasOwn(HOSTS, opts.region ?? 'eu')) throw new Error('bad --region');
  if (cmd === 'count') {
    if (!/^[A-Za-z0-9 _.:$-]{1,100}$/.test(opts.event ?? '')) throw new Error('bad --event');
    if (!REAL_DATE(opts.from ?? '') || !REAL_DATE(opts.to ?? '')) throw new Error('bad --from/--to');
    const days = (Date.parse(opts.to) - Date.parse(opts.from)) / 86400000;
    if (!(days >= 0 && days <= 91)) throw new Error('range must be 1 to 92 days');
    if (!['unique', 'general'].includes(opts.type ?? 'unique')) throw new Error('bad --type');
  }
}

// Daily uniques cannot be added up to unique users in the range: for `unique` there is dailySum and no total.
export function shapeCount(event, type, json) {
  const values = json?.data?.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('unexpected response');
  const days = Object.values(values)[0] ?? {};
  const sum = Object.values(days).reduce((a, b) => a + b, 0);
  return type === 'unique' ? { event, type, days, total: null, dailySum: sum } : { event, type, days, total: sum };
}

// the service account's projects: only ids and names, nothing about the account itself
export function shapeProjects(json) {
  const p = json?.results?.projects;
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('unexpected response');
  return { projects: Object.entries(p).map(([id, v]) => ({ id: Number(id), name: String(v?.name ?? '') })) };
}

export function buildUrl(cmd, opts) {
  const host = HOSTS[opts.region ?? 'eu'];
  if (cmd === 'projects') return `https://${host}/api/app/me`;
  const q = new URLSearchParams({ project_id: opts.project });
  if (cmd === 'events') { q.set('type', 'general'); q.set('limit', '255'); return `https://${host}/api/query/events/names?${q}`; }
  for (const [k, v] of Object.entries({ event: opts.event, from_date: opts.from, to_date: opts.to, unit: 'day', type: opts.type ?? 'unique' })) q.set(k, v);
  return `https://${host}/api/query/segmentation?${q}`;
}

export async function run(argv, env, { fetchFn = fetch } = {}) {
  let cmd, opts;
  try {
    ({ cmd, opts } = parseArgs(argv));
    validate(cmd, opts);
    for (const n of ['MIXPANEL_USER', 'MIXPANEL_SECRET']) if (!env[n]) throw new Error(`missing ${n}`);
  } catch (e) { return { code: 2, stderr: e.message }; }
  try {
    const auth = Buffer.from(`${env.MIXPANEL_USER}:${env.MIXPANEL_SECRET}`).toString('base64');
    const res = await fetchFn(buildUrl(cmd, opts), { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    if (!res.ok) {
      const detail = String(json?.error ?? json?.message ?? '').slice(0, 300);
      return { code: 1, stdout: JSON.stringify({ error: 'Mixpanel request failed', status: res.status, detail }) };
    }
    if (cmd === 'events' && !Array.isArray(json)) throw new Error('unexpected response');
    const stdout = JSON.stringify(cmd === 'projects' ? shapeProjects(json) : cmd === 'events' ? { events: json } : shapeCount(opts.event, opts.type ?? 'unique', json));
    if (stdout.length > 60_000) throw new Error('output too large');
    return { code: 0, stdout };
  } catch (e) {
    return { code: 1, stdout: JSON.stringify({ error: String(e.message).slice(0, 300), status: 0, detail: '' }) };
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const r = await run(process.argv.slice(2), process.env);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
