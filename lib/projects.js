// Projects: operator-defined bot groups (BOTS_HOME/_projects.json) and a sanitized read-only code mirror for their bots.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';

export const MIRROR_TTL_MS = 10 * 60e3;
const ICON_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|webp)$/i;
const firstLine = s => String(s || '').split('\n').find(Boolean) || 'failed';

// rsync --exclude patterns: secrets, credentials, build output and big binaries never reach the mirror.
export const EXCLUDES = [
  '.git/', 'node_modules/', '.env*', '*.env', '.dev.vars*', 'secrets/', '.secrets/', '*.pem', '*.key', '*.p8', '*.p12', '*.pfx', '*.jks', '*.keystore',
  '*.mobileprovision', '*credentials*', 'service-account*.json', 'GoogleService-Info.plist', 'google-services.json', 'id_rsa*', 'id_ed25519*',
  '.npmrc', '.netrc', '.git-credentials', '*.tfstate*', '.claude/settings.local.json', '.wrangler/', 'target/', 'build/', 'dist/', '.next/', 'Pods/',
  'DerivedData/', '.venv/', 'venv/', '__pycache__/', '*.sqlite*', '*.db', '*.mp4', '*.mov', '*.wav', '*.mp3', '*.zip',
  '*secret*', '*Secret*', '.envrc', '*.gpg', '*.asc', '.aws/', '.ssh/', '*.keychain*', 'auth.json', '*.tsbuildinfo',
];

// { projects: Map(id -> { id, name, icon, paths }), error }: a missing file is no projects and no error; bad entries are skipped.
export function loadProjects(home) {
  const projects = new Map();
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(home, '_projects.json'), 'utf8')); } catch (e) { return { projects, error: e.code === 'ENOENT' ? null : `_projects.json: ${e.message}` }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { projects, error: '_projects.json: must be an object' };
  const bad = [];
  for (const [id, v] of Object.entries(raw)) {
    const ok = NAME_RE.test(id) && v && typeof v === 'object' && typeof v.name === 'string' && v.name.trim() && v.name.length <= 40
      && (v.icon === undefined || (typeof v.icon === 'string' && ICON_RE.test(v.icon)))
      && (v.order === undefined || Number.isFinite(v.order))
      && (v.paths === undefined || (Array.isArray(v.paths) && v.paths.length <= 20 && v.paths.every(p => typeof p === 'string')));
    if (ok) projects.set(id, { id, name: v.name.trim(), icon: v.icon ?? null, paths: v.paths ?? [], order: v.order ?? null }); else bad.push(id);
  }
  // optional `order`: lower first, projects without one keep their place in the file after the ordered ones (sort is stable)
  const sorted = new Map([...projects].sort(([, a], [, b]) => (a.order ?? Infinity) - (b.order ?? Infinity) || 0));
  return { projects: sorted, error: bad.length ? `_projects.json: invalid entries: ${bad.join(', ')}` : null };
}

export const iconFile = (cfg, p) => (p?.icon && ICON_RE.test(p.icon) ? path.join(cfg.home, '_projects', p.icon) : null);

// Returns the real path of a source dir the mirror may copy; throws otherwise.
export function checkSource(cfg, src) {
  if (typeof src !== 'string' || !path.isAbsolute(src)) throw new Error(`source is not absolute: ${src}`);
  let real;
  try { real = fs.realpathSync(src); if (!fs.statSync(real).isDirectory()) throw new Error('x'); } catch { throw new Error(`source is not a directory: ${src}`); }
  const inside = (p, root) => p === root || p.startsWith(root + '/');
  const home = cfg.serverHome;
  if (['/', '/home', home].includes(real)) throw new Error(`source refused: ${real}`);
  if (inside(real, home) && path.relative(home, real).startsWith('.')) throw new Error(`source refused (hidden dir in home): ${real}`);
  for (const r of [cfg.data, cfg.home, cfg.secrets].map(p => path.resolve(p))) if (inside(real, r) || inside(r, real)) throw new Error(`source refused (platform data): ${real}`);
  return real;
}

export function createMirror({ cfg, exec, now = () => Date.now(), log = console.error }) {
  const root = path.join(cfg.data, '_mirror');
  const last = new Map(); // project id -> time of the last successful sync
  const busy = new Map(); // project id -> running sync (serialized, shared by waiting runs)
  const sudo = async (argv, ok = [0]) => {
    const r = await exec(cfg.sudo, argv);
    if (!ok.includes(r.code)) throw new Error(`${argv[0]}: ${firstLine(r.stderr)}`);
  };

  async function gitLog(src, dest, group, id) {
    if (!fs.existsSync(path.join(src, '.git'))) return;
    const r = await exec('git', ['-C', src, 'log', '--oneline', '--date=short', '--format=%h %ad %s', '-50']); // as the operator, not root
    if (r.code !== 0) return;
    const tmp = path.join(cfg.serverDir, `gitlog-${id}.tmp`);
    fs.writeFileSync(tmp, r.stdout, { mode: 0o600 });
    try { await sudo(['install', '-o', 'root', '-g', group, '-m', '640', tmp, `${dest}/GIT-LOG.txt`]); } finally { fs.rmSync(tmp, { force: true }); }
  }

  async function sync(p) {
    const group = `botsp-${p.id}`, dir = `${root}/${p.id}`;
    await sudo(['groupadd', '--system', group], [0, 9]); // 9: exists
    await sudo(['install', '-d', '-o', 'root', '-g', 'root', '-m', '755', root]);
    await sudo(['install', '-d', '-o', 'root', '-g', group, '-m', '750', dir]);
    const seen = new Set();
    const failed = [];
    for (const src of p.paths) {
      try {
        const real = checkSource(cfg, src);
        const base = path.basename(src);
        if (seen.has(base)) throw new Error(`two paths share the name ${base}`);
        seen.add(base);
        const dest = `${dir}/${base}`;
        await sudo(['install', '-d', '-o', 'root', '-g', group, '-m', '750', dest]);
        await sudo(['rsync', '-a', '--delete', '--delete-excluded', '--safe-links', '--max-size=2M', `--chown=root:${group}`, '--chmod=D750,F640',
          ...EXCLUDES.map(e => `--exclude=${e}`), `${real}/`, `${dest}/`]);
        await gitLog(real, dest, group, p.id);
      } catch (e) { failed.push(`${src}: ${e.message}`); }
    }
    if (failed.length) throw new Error(failed.join('; '));
  }

  // true when the project has a mirror (fresh, or the old one after a failed sync); never throws
  async function ensure(p) {
    if (now() - (last.get(p.id) ?? -Infinity) >= MIRROR_TTL_MS) {
      if (!busy.has(p.id)) busy.set(p.id, sync(p).then(() => last.set(p.id, now())).catch(e => log(`mirror ${p.id}: ${e.message}`)).finally(() => busy.delete(p.id)));
      await busy.get(p.id);
    }
    return fs.existsSync(path.join(root, p.id));
  }
  return { ensure, root };
}
