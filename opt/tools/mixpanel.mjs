#!/usr/bin/env node
// Mixpanel read-only data tool (service account, HTTP Basic). Nothing sensitive is ever printed.
import fs from 'node:fs';

const HOSTS = { eu: 'eu.mixpanel.com', us: 'mixpanel.com', in: 'in.mixpanel.com' };
const DATE = /^\d{4}-\d\d-\d\d$/;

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
  if (!['events', 'count'].includes(cmd)) throw new Error('usage: mixpanel.mjs events|count ...');
  if (!/^\d{1,12}$/.test(opts.project ?? '')) throw new Error('bad --project');
  if (!Object.hasOwn(HOSTS, opts.region ?? 'eu')) throw new Error('bad --region');
  if (cmd === 'count') {
    if (!opts.event) throw new Error('missing --event');
    if (!DATE.test(opts.from ?? '') || !DATE.test(opts.to ?? '')) throw new Error('bad --from/--to');
    const days = (Date.parse(opts.to) - Date.parse(opts.from)) / 86400000;
    if (!(days >= 0 && days <= 91)) throw new Error('range must be 1 to 92 days');
    if (!['unique', 'general'].includes(opts.type ?? 'unique')) throw new Error('bad --type');
  }
}

export function shapeCount(event, type, json) {
  const days = Object.values(json?.data?.values ?? {})[0] ?? {};
  return { event, type, days, total: Object.values(days).reduce((a, b) => a + b, 0) };
}

export function buildUrl(cmd, opts) {
  const host = HOSTS[opts.region ?? 'eu'];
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
    const res = await fetchFn(buildUrl(cmd, opts), { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' } });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    if (!res.ok) {
      const detail = String(json?.error ?? json?.message ?? '').slice(0, 300);
      return { code: 1, stdout: JSON.stringify({ error: 'Mixpanel request failed', status: res.status, detail }) };
    }
    const body = cmd === 'events' ? { events: Array.isArray(json) ? json : [] } : shapeCount(opts.event, opts.type ?? 'unique', json);
    return { code: 0, stdout: JSON.stringify(body) };
  } catch (e) {
    return { code: 1, stdout: JSON.stringify({ error: String(e.message).slice(0, 300), status: 0, detail: '' }) };
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const r = await run(process.argv.slice(2), process.env);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
