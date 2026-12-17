// Pure step builders for bots-admin (argv arrays, run with cfg.sudo) plus small local fs helpers.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { parseBot } from './botdef.js';
import { createRunStore } from './runs.js';

function check(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`invalid bot name: ${name}`);
  return name;
}

const root = (...a) => ['install', '-o', 'root', '-g', 'root', '-m', '755', ...a];

export function initSteps(cfg) {
  const u = cfg.serverUser;
  const o = cfg.opt;
  return [
    ['install', '-d', '-o', 'root', '-g', 'root', '-m', '755', cfg.data, o, `${o}/claude`, `${o}/claude/versions`, `${o}/claude/bin`],
    ['install', '-d', '-o', u, '-g', u, '-m', '700', cfg.home],
    ['install', '-d', '-o', u, '-g', u, '-m', '700', cfg.serverDir],
    ['install', '-d', '-o', u, '-g', u, '-m', '711', cfg.ctlDir],
  ];
}

export function initLocal(cfg, tplDir) {
  const dst = path.join(cfg.home, '_common.md');
  if (!fs.existsSync(dst)) fs.copyFileSync(path.join(tplDir, '_common.md'), dst);
}

export function installSteps(cfg, srcDir, stamp) {
  const rel = `${cfg.opt}/rel-${stamp}`;
  return [
    ['install', '-d', '-o', 'root', '-g', 'root', '-m', '755', rel, `${rel}/bin`, `${rel}/tools`],
    root(`${srcDir}/opt/claude-wrap.sh`, `${rel}/claude-wrap.sh`),
    root(`${srcDir}/opt/inference-worker.mjs`, `${rel}/inference-worker.mjs`),
    root(`${srcDir}/opt/inference-broker.mjs`, `${rel}/inference-broker.mjs`),
    root(`${srcDir}/opt/guard.mjs`, `${rel}/guard.mjs`),
    root(`${srcDir}/opt/secret-wrap.sh`, `${rel}/secret-wrap.sh`),
    root(`${srcDir}/opt/bin/bots`, `${rel}/bin/bots`),
    root(`${srcDir}/opt/tools/asc.mjs`, `${rel}/tools/asc.mjs`),
    root(`${srcDir}/opt/tools/mixpanel.mjs`, `${rel}/tools/mixpanel.mjs`),
    root(`${srcDir}/opt/tools/gh-issue.mjs`, `${rel}/tools/gh-issue.mjs`),
    root(`${srcDir}/opt/tools/gmail.mjs`, `${rel}/tools/gmail.mjs`),
    root(`${srcDir}/opt/tools/gcp-alerts`, `${rel}/tools/gcp-alerts`),
    ['ln', '-sfn', `rel-${stamp}`, `${cfg.opt}/current.tmp`],
    ['mv', '-T', `${cfg.opt}/current.tmp`, `${cfg.opt}/current`],
  ];
}

export function claudeUpdateSteps(cfg, version, srcPath) {
  const v = `${cfg.opt}/claude/versions/${version}`;
  const l = `${cfg.opt}/claude/bin/claude`;
  return [root(srcPath, v), ['ln', '-sfn', v, `${l}.tmp`], ['mv', '-T', `${l}.tmp`, l]];
}

// Newest entry by numeric semver sort; null if none.
export function newestVersion(dir) {
  const key = v => v.split('.').map(n => parseInt(n, 10) || 0);
  const cmp = (a, b) => { const x = key(a), y = key(b); for (let i = 0; i < 4; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
  const vs = fs.readdirSync(dir).filter(v => /^\d+(\.\d+)*$/.test(v)).sort(cmp);
  return vs.length ? vs[vs.length - 1] : null;
}

export function createSteps(cfg, name, preset) {
  check(name);
  const sre = preset === 'sre'; // runs as the operator: no bot user
  const u = sre ? cfg.serverUser : `bot-${name}`;
  const d = `${cfg.data}/${name}`;
  const own = p => ['install', '-d', '-o', u, '-g', u, '-m', '700', p];
  if (sre) return [own(d), own(`${d}/claude`), own(`${d}/memory`), ['install', '-d', '-o', u, '-g', u, '-m', '2710', `${cfg.ctlDir}/${name}`]];
  return [
    ['useradd', '--system', '--user-group', '--home-dir', d, '--no-create-home', '--shell', '/usr/sbin/nologin', u],
    own(d), own(`${d}/claude`), own(`${d}/memory`),
    ['install', '-d', '-o', cfg.serverUser, '-g', u, '-m', '2710', `${cfg.ctlDir}/${name}`],
  ];
}

// Pure: template + flags -> validated definition. Call before any privileged step.
export function buildDef(name, { description, preset }, tplDir) {
  check(name);
  const def = JSON.parse(fs.readFileSync(path.join(tplDir, 'bot.json'), 'utf8'));
  def.description = description;
  if (preset) def.preset = preset;
  const md = fs.readFileSync(path.join(tplDir, 'CLAUDE.md'), 'utf8').replaceAll('{{name}}', name);
  parseBot(name, def, md);
  return { def, md };
}

export function createLocal(cfg, name, flags, tplDir) {
  const { def, md } = buildDef(name, flags, tplDir);
  const dir = path.join(cfg.home, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of [['bot.json', JSON.stringify(def, null, 2) + '\n'], ['CLAUDE.md', md]]) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) fs.writeFileSync(p, body);
  }
}

// Exact unit shape (lib/unit.js): a bare `bots-a1-*` would also match bot `a1-x`.
// The second pattern is the night queue's unit (lib/night.js): `bots-night-<name>-<8 hex>`.
const stop = name => ['systemctl', 'stop', `bots-${name}-${'[0-9]'.repeat(14)}-????.service`, `bots-night-${name}-????????.service`];

export function trashSteps(cfg, name) { check(name); return [stop(name)]; }

export function trashLocal(cfg, name) {
  check(name);
  const to = path.join(cfg.home, '_trash', name);
  if (fs.existsSync(to)) throw new Error(`${to} already exists`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(path.join(cfg.home, name, '.trashed-at'), new Date().toISOString()); // before the move: a failed write moves nothing; auto purge counts from here
  fs.renameSync(path.join(cfg.home, name), to);
}

export function restoreLocal(cfg, name) {
  check(name);
  const to = path.join(cfg.home, name);
  if (fs.existsSync(to)) throw new Error(`${to} already exists`);
  fs.renameSync(path.join(cfg.home, '_trash', name), to);
}

export function purgeSteps(cfg, name) {
  check(name);
  return [stop(name), ['pkill', '-KILL', '-u', `bot-${name}`], ['rm', '-rf', '--one-file-system', `${cfg.data}/${name}`]];
}

// Any output means files still owned by the bot user: print and do not userdel.
export function purgeFindStep(cfg, name) {
  check(name);
  return ['find', '/srv/apps', '/home', '/tmp', '/var/tmp', '/dev/shm', '-xdev', '-user', `bot-${name}`, '-print'];
}

// Gate result of the find step: root cannot read FUSE mounts (exit 1, only "Permission denied"); anything else fails closed.
export function purgeFindClear({ code, stdout, stderr }) {
  if (stdout.trim()) return false;
  if (code === 0) return true;
  return code === 1 && stderr.split('\n').filter(Boolean).every(l => /: Permission denied$/.test(l)); // needs LC_ALL=C
}

export function purgeUserdelStep(name) { check(name); return ['userdel', `bot-${name}`]; }

export function purgeLocal(cfg, name) {
  check(name);
  fs.rmSync(path.join(cfg.ctlDir, name), { recursive: true, force: true });
  fs.rmSync(path.join(cfg.secrets, name), { recursive: true, force: true });
  createRunStore(path.join(cfg.serverDir, 'runs')).removeBot(name);
  fs.rmSync(path.join(cfg.serverDir, 'schedules', `${name}.json`), { force: true });
  fs.rmSync(path.join(cfg.serverDir, 'night', `${name}.json`), { force: true });
  fs.rmSync(path.join(cfg.serverDir, 'botcommands', `${name}.json`), { force: true });
  const creq = path.join(cfg.serverDir, 'command-requests.json');
  try {
    const all = JSON.parse(fs.readFileSync(creq, 'utf8'));
    if (all && typeof all === 'object' && Object.hasOwn(all, name)) {
      delete all[name];
      fs.writeFileSync(creq, JSON.stringify(all), { mode: 0o600 });
    }
  } catch { /* missing or unreadable: nothing to clean */ }
  fs.rmSync(path.join(cfg.home, '_trash', name), { recursive: true, force: true }); // last: it is what makes a retried purge `full`
}

export function userExists(name, userdb = '/etc/passwd') {
  try { return fs.readFileSync(userdb, 'utf8').split('\n').some(l => l.startsWith(`bot-${name}:`)); } catch { return false; }
}

// 'full' (trashed bot), 'finish' (an earlier purge stopped at the find gate: only find -> userdel), or throws.
export function purgeMode(cfg, name, userdb) {
  check(name);
  if (fs.existsSync(path.join(cfg.home, name))) throw new Error(`${name} is not trashed; trash it first`);
  if (fs.existsSync(path.join(cfg.home, '_trash', name))) return 'full';
  if (userExists(name, userdb)) return 'finish';
  throw new Error(`${name} is not trashed; trash it first`);
}

// bots-admin guards (pure: return the refusal text or null)
export function sreRemoveRefusal(cfg, name) {
  check(name);
  for (const d of [path.join(cfg.home, name), path.join(cfg.home, '_trash', name)]) {
    try { if (JSON.parse(fs.readFileSync(path.join(d, 'bot.json'), 'utf8')).preset === 'sre') return 'sre bots are removed by hand (see README)'; } catch { /* missing or unreadable */ }
  }
  return null;
}

// sre has no useradd, which was the only "already exists" stop: a reused name would inherit old state
export function sreCreateRefusal(cfg, name) {
  check(name);
  const p = [path.join(cfg.data, name), path.join(cfg.home, name), path.join(cfg.home, '_trash', name), path.join(cfg.ctlDir, name), path.join(cfg.serverDir, 'schedules', `${name}.json`)].find(x => fs.existsSync(x));
  return p ? `${p} already exists` : null;
}
