// Bots: scheduled Claude prompts (Grok Tasks replacement). Zero deps.
// Binds to localhost only; exposed to the phone via `tailscale serve` (tailnet = auth).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const DIR = path.dirname(new URL(import.meta.url).pathname);
const DATA = path.join(DIR, 'data');
const RUNS = path.join(DATA, 'runs');
const TASKS_FILE = path.join(DATA, 'tasks.json');
const PORT = Number(process.env.PORT || 8787);
export const TZ = process.env.BOTS_TZ || 'Europe/Amsterdam';
const TOOLS = process.env.BOTS_TOOLS || 'WebSearch,WebFetch,Read,Glob,Grep';
const TIMEOUT_MS = 20 * 60 * 1000;
const FREQS = ['hourly', 'daily', 'weekly', 'monthly'];

// ---------- schedule ----------
const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hourCycle: 'h23', weekday: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric',
});
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function local(d) {
  const p = Object.fromEntries(fmt.formatToParts(d).map(x => [x.type, x.value]));
  return { wd: WD[p.weekday], dom: +p.day, h: +p.hour, m: +p.minute };
}
export function matches(t, d) {
  const l = local(d);
  if (l.m !== t.minute) return false;
  if (t.freq === 'hourly') return true;
  if (l.h !== t.hour) return false;
  if (t.freq === 'weekly') return l.wd === t.day;
  if (t.freq === 'monthly') return l.dom === t.day;
  return true;
}
// shortcut: steps whole hours, assumes TZ offset is whole hours (true for Europe/Amsterdam); minute-step if you move to e.g. India.
export function nextRun(t, now = new Date()) {
  const start = new Date(now); start.setUTCMinutes(0, 0, 0);
  for (let h = 0; h < 24 * 63; h++) {
    const d = new Date(start.getTime() + h * 3600e3 + t.minute * 60e3);
    if (d > now && matches(t, d)) return d.toISOString();
  }
  return null;
}

// ---------- storage ----------
fs.mkdirSync(RUNS, { recursive: true });
const load = () => (fs.existsSync(TASKS_FILE) ? JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')) : []);
let tasks = load();
function save() {
  fs.writeFileSync(TASKS_FILE + '.tmp', JSON.stringify(tasks, null, 2));
  fs.renameSync(TASKS_FILE + '.tmp', TASKS_FILE); // atomic, no half-written file on crash
}

function validate(b) {
  const err = m => { throw Object.assign(new Error(m), { status: 400 }); };
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100) err('name');
  if (typeof b.prompt !== 'string' || b.prompt.length > 50000) err('prompt');
  if (!FREQS.includes(b.freq)) err('freq');
  const [hour, minute] = String(b.time || '').split(':').map(Number);
  if (!(hour >= 0 && hour < 24 && minute >= 0 && minute < 60)) err('time');
  const day = Number(b.day ?? 0);
  if (b.freq === 'weekly' && !(day >= 0 && day <= 6)) err('day');
  if (b.freq === 'monthly' && !(day >= 1 && day <= 28)) err('day (1-28)');
  const cwd = b.cwd ? path.resolve(String(b.cwd).replace(/^~/, process.env.HOME)) : '';
  if (cwd && !fs.existsSync(cwd)) err('cwd yok: ' + cwd);
  return { name: b.name.trim(), prompt: b.prompt, freq: b.freq, hour, minute, day, cwd, enabled: !!b.enabled };
}

// ---------- runner ----------
const running = new Map(); // taskId -> child
function run(task) {
  if (running.has(task.id)) return false;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(RUNS, task.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, stamp + '.md');
  const out = fs.createWriteStream(file);
  const child = spawn('claude', ['-p', task.prompt, '--allowedTools', TOOLS], {
    cwd: task.cwd || process.env.HOME, stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.set(task.id, child);
  child.stdout.pipe(out, { end: false });
  child.stderr.on('data', d => out.write(d));
  const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
  const done = (code, error) => {
    clearTimeout(timer);
    running.delete(task.id);
    const status = code === 0 ? 'ok' : 'error';
    out.end(error ? `\n\n[hata] ${error}` : code === 0 ? '' : `\n\n[çıkış kodu ${code}]`);
    const t = tasks.find(x => x.id === task.id);
    if (t) { t.last = { at: new Date().toISOString(), status, file: stamp + '.md' }; save(); }
  };
  child.on('error', e => done(1, e.message));
  child.on('close', code => done(code));
  return true;
}

// shortcut: runs missed while the server is down are skipped (Grok does the same); add catch-up if it matters.
let lastTick = '';
const tick = () => {
  const now = new Date();
  const key = now.toISOString().slice(0, 16);
  if (key === lastTick) return;
  lastTick = key;
  for (const t of tasks) if (t.enabled && t.prompt.trim() && matches(t, now)) run(t);
};

// ---------- http ----------
const view = t => ({ ...t, running: running.has(t.id), next: t.enabled ? nextRun(t) : null });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

async function body(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 1e6) throw Object.assign(new Error('too big'), { status: 413 }); }
  return JSON.parse(s || '{}');
}
const send = (res, code, data, type = 'application/json') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean); // ['api','tasks',id,...]
  if (parts[0] !== 'api') {
    const f = path.join(DIR, 'public', path.normalize(url.pathname === '/' ? 'index.html' : url.pathname).replace(/^(\.\.[/\\])+/, ''));
    if (!f.startsWith(path.join(DIR, 'public')) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return send(res, 404, 'not found', 'text/plain');
    return send(res, 200, fs.readFileSync(f), MIME[path.extname(f)] || 'application/octet-stream');
  }
  const [, , id, sub, file] = parts;
  const task = id && tasks.find(t => t.id === id);
  if (id && !task) return send(res, 404, { error: 'task yok' });

  if (!id && req.method === 'GET') return send(res, 200, { tz: TZ, tasks: tasks.map(view) });
  if (!id && req.method === 'POST') {
    const t = { id: randomUUID().slice(0, 8), ...validate(await body(req)) };
    tasks.push(t); save(); return send(res, 201, view(t));
  }
  if (!sub && req.method === 'PUT') { Object.assign(task, validate(await body(req))); save(); return send(res, 200, view(task)); }
  if (!sub && req.method === 'DELETE') {
    tasks = tasks.filter(t => t !== task); save();
    fs.rmSync(path.join(RUNS, task.id), { recursive: true, force: true });
    return send(res, 200, { ok: true });
  }
  if (sub === 'run' && req.method === 'POST') {
    if (!task.prompt.trim()) return send(res, 400, { error: 'prompt boş' });
    return send(res, 200, { started: run(task) });
  }
  if (sub === 'runs' && req.method === 'GET') {
    const dir = path.join(RUNS, task.id);
    if (!file) {
      const list = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().reverse().slice(0, 50) : [];
      return send(res, 200, list);
    }
    if (!/^[\w-]+\.md$/.test(file) || !fs.existsSync(path.join(dir, file))) return send(res, 404, { error: 'yok' });
    return send(res, 200, fs.readFileSync(path.join(dir, file), 'utf8'), 'text/plain; charset=utf-8');
  }
  send(res, 405, { error: 'method' });
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  setInterval(tick, 10e3);
  http.createServer((req, res) => handle(req, res).catch(e => send(res, e.status || 500, { error: e.message })))
    .listen(PORT, '127.0.0.1', () => console.log(`bots on 127.0.0.1:${PORT} tz=${TZ}`));
}
