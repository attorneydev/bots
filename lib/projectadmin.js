// Operator-side project management for `bots-admin project ...`: edits <BOTS_HOME>/_projects.json (the web API never does).
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { checkSource, loadProjects } from './projects.js';
import { parseBot } from './botdef.js';

const ICON_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_ICON = 1024 * 1024;
const file = cfg => path.join(cfg.home, '_projects.json');
const iconDir = cfg => path.join(cfg.home, '_projects');
const needId = id => { if (typeof id !== 'string' || !NAME_RE.test(id)) throw new Error(`invalid project id: ${id} (lowercase letters, digits, "-", 2-24 chars)`); return id; };

function readRaw(cfg) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file(cfg), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`_projects.json is unreadable: ${e.message}`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('_projects.json must be an object');
  return raw;
}
function writeRaw(cfg, raw) { // atomic
  fs.mkdirSync(cfg.home, { recursive: true });
  const tmp = `${file(cfg)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file(cfg));
}
function botsOf(cfg, id) {
  const out = [];
  for (const d of fs.existsSync(cfg.home) ? fs.readdirSync(cfg.home, { withFileTypes: true }) : []) {
    if (!d.isDirectory() || d.name.startsWith('_')) continue;
    try { if (JSON.parse(fs.readFileSync(path.join(cfg.home, d.name, 'bot.json'), 'utf8')).project === id) out.push(d.name); } catch { /* broken bot.json: not ours to judge */ }
  }
  return out;
}

export function projectAdd(cfg, id, { name, paths = [], icon, update = false }) {
  needId(id);
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 40) throw new Error('--name is required (1-40 chars)');
  if (paths.length > 20) throw new Error('at most 20 paths');
  const raw = readRaw(cfg);
  if (raw[id] && !update) throw new Error(`project ${id} already exists (use --update to replace it)`);
  const real = paths.map(p => { checkSource(cfg, p); return p; });
  const entry = { name: name.trim() };
  if (real.length) entry.paths = real;
  let copy = null;
  if (icon) {
    const ext = path.extname(icon).toLowerCase();
    if (!ICON_EXT.has(ext)) throw new Error('icon must be a png, jpg or webp file');
    let st; try { st = fs.statSync(icon); if (!st.isFile()) throw new Error('x'); } catch { throw new Error(`icon is not a file: ${icon}`); }
    if (st.size > MAX_ICON) throw new Error('icon is larger than 1 MB');
    entry.icon = `${id}${ext === '.jpeg' ? '.jpg' : ext}`;
    copy = path.join(iconDir(cfg), entry.icon);
  } else if (update && raw[id]?.icon) entry.icon = raw[id].icon;
  if (update && raw[id]?.order !== undefined) entry.order = raw[id].order;
  raw[id] = entry;
  if (copy) {
    fs.mkdirSync(iconDir(cfg), { recursive: true, mode: 0o700 });
    fs.copyFileSync(icon, copy);
  }
  writeRaw(cfg, raw);
  return entry;
}

// Lower numbers come first in the app's list; `none` removes the number (the project goes after the ordered ones).
export function projectOrder(cfg, id, n) {
  needId(id);
  const raw = readRaw(cfg);
  if (!raw[id]) throw new Error(`no such project: ${id}`);
  if (n === 'none') delete raw[id].order;
  else if (n !== '' && Number.isFinite(Number(n))) raw[id].order = Number(n);
  else throw new Error(`order must be a number or "none": ${n}`);
  writeRaw(cfg, raw);
}

export function projectList(cfg) {
  const { projects, error } = loadProjects(cfg.home);
  return { projects: [...projects.values()].map(p => ({ ...p, bots: botsOf(cfg, p.id) })), error };
}

export function projectRemove(cfg, id) {
  needId(id);
  const raw = readRaw(cfg);
  if (!raw[id]) throw new Error(`no such project: ${id}`);
  const icon = raw[id].icon;
  delete raw[id];
  writeRaw(cfg, raw);
  if (icon && /^[\w.-]+$/.test(icon)) fs.rmSync(path.join(iconDir(cfg), icon), { force: true });
  return { bots: botsOf(cfg, id), mirror: path.join(cfg.data, '_mirror', id) };
}

// `none` removes the field. Same validation as the settings route (parseBot); sre bots are allowed here (operator CLI).
export function projectAssign(cfg, bot, id) {
  const f = path.join(cfg.home, bot, 'bot.json');
  if (!NAME_RE.test(bot) || !fs.existsSync(f)) throw new Error(`no such bot: ${bot}`);
  if (id !== 'none') { needId(id); if (!readRaw(cfg)[id]) throw new Error(`no such project: ${id} (add it first)`); }
  const def = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (id === 'none') delete def.project; else def.project = id;
  parseBot(bot, def);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(def, null, 2) + '\n'); fs.renameSync(`${f}.tmp`, f);
}
