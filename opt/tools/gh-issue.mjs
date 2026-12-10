#!/usr/bin/env node
// GitHub issues tool: list, open and comment. The token comes from GITHUB_TOKEN and is never printed.
// Which repos a bot may reach is decided by the repo enum of its secret-run command entry, not here.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const API = 'https://api.github.com';
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const LABEL_RE = /^[A-Za-z0-9 _.:\/-]{1,50}$/;
const MAX_BODY = 60000;
const OPTS = { list: ['repo', 'state', 'search'], create: ['repo', 'title', 'labels'], comment: ['repo', 'number'] };

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) throw new Error(`bad argument: ${rest[i]}`);
    opts[rest[i].slice(2)] = rest[i + 1];
  }
  return { cmd, opts };
}

export function validate(cmd, opts, stdin = '') {
  if (!Object.hasOwn(OPTS, cmd)) throw new Error('usage: gh-issue.mjs list|create|comment ...');
  for (const k of Object.keys(opts)) if (!OPTS[cmd].includes(k)) throw new Error(`unknown option --${k}`);
  if (!REPO_RE.test(opts.repo ?? '')) throw new Error('bad --repo');
  if (cmd === 'list') {
    if (!['open', 'closed', 'all'].includes(opts.state ?? 'open')) throw new Error('bad --state');
    if (opts.search !== undefined && !(opts.search.length >= 1 && opts.search.length <= 100 && !/[\0-\x1f\x7f]/.test(opts.search))) throw new Error('bad --search');
    return;
  }
  if (stdin.length < 1 || stdin.length > MAX_BODY) throw new Error(`body (stdin) must be 1-${MAX_BODY} chars`);
  if (cmd === 'comment' && !/^[0-9]{1,9}$/.test(opts.number ?? '')) throw new Error('bad --number');
  if (cmd === 'create') {
    if (typeof opts.title !== 'string' || opts.title.length < 1 || opts.title.length > 200 || /[\0-\x1f\x7f]/.test(opts.title)) throw new Error('bad --title');
    if (opts.labels !== undefined && !(parseLabels(opts.labels).length <= 10 && parseLabels(opts.labels).every(l => LABEL_RE.test(l)))) throw new Error('bad --labels');
  }
}

const parseLabels = s => (s ? s.split(',').map(l => l.trim()).filter(Boolean) : []);

export const footer = bot => `\n\n---\nOpened by the bots platform${/^[a-z0-9-]{1,30}$/.test(bot ?? '') ? ` (${bot})` : ''}.`;

export function shapeIssues(items) {
  if (!Array.isArray(items)) throw new Error('unexpected response');
  return {
    issues: items.filter(i => !i.pull_request).slice(0, 50).map(i => ({
      number: i.number, title: String(i.title ?? ''), state: i.state, labels: (i.labels ?? []).map(l => (typeof l === 'string' ? l : l.name)), created: i.created_at, url: i.html_url,
    })),
  };
}

export async function run(argv, env, { fetchFn = fetch, stdin = '' } = {}) {
  let cmd, opts;
  try {
    ({ cmd, opts } = parseArgs(argv));
    validate(cmd, opts, stdin);
    if (!env.GITHUB_TOKEN) throw new Error('missing GITHUB_TOKEN');
  } catch (e) { return { code: 2, stderr: e.message }; }
  const call = async (method, url, body) => {
    const res = await fetchFn(url, {
      method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bots-platform', 'Content-Type': 'application/json' },
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    return { res, json };
  };
  const fail = (res, json) => ({ code: 1, stdout: JSON.stringify({ error: 'GitHub request failed', status: res.status, detail: String(json?.message ?? '').slice(0, 300) }) });
  try {
    let r;
    if (cmd === 'list') {
      const state = opts.state ?? 'open';
      if (opts.search === undefined) {
        r = await call('GET', `${API}/repos/${opts.repo}/issues?${new URLSearchParams({ state, per_page: '50' })}`);
        if (!r.res.ok) return fail(r.res, r.json);
        return { code: 0, stdout: JSON.stringify(shapeIssues(r.json)) };
      }
      const q = `repo:${opts.repo} is:issue${state === 'all' ? '' : ` is:${state}`} ${opts.search}`;
      r = await call('GET', `${API}/search/issues?${new URLSearchParams({ q, per_page: '50' })}`);
      if (!r.res.ok) return fail(r.res, r.json);
      return { code: 0, stdout: JSON.stringify(shapeIssues(r.json?.items)) };
    }
    if (cmd === 'comment') {
      r = await call('POST', `${API}/repos/${opts.repo}/issues/${opts.number}/comments`, { body: stdin });
      if (!r.res.ok) return fail(r.res, r.json);
      return { code: 0, stdout: JSON.stringify({ url: r.json?.html_url }) };
    }
    const issue = { title: opts.title, body: stdin + footer(env.BOTS_BOT) };
    const labels = parseLabels(opts.labels);
    const url = `${API}/repos/${opts.repo}/issues`;
    r = await call('POST', url, labels.length ? { ...issue, labels } : issue);
    if (!r.res.ok && r.res.status === 422 && labels.length) r = await call('POST', url, issue); // unknown label: open it without labels
    if (!r.res.ok) return fail(r.res, r.json);
    return { code: 0, stdout: JSON.stringify({ number: r.json?.number, url: r.json?.html_url }) };
  } catch (e) {
    return { code: 1, stdout: JSON.stringify({ error: String(e.message).slice(0, 300), status: 0, detail: '' }) };
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  let stdin = '';
  if (['create', 'comment'].includes(process.argv[2])) { try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ } }
  const r = await run(process.argv.slice(2), process.env, { stdin });
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
