// Create, trash, restore and purge bots from the web app: same privileged sequences as bin/bots-admin.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { parseBot } from './botdef.js';
import { loadProviderCatalog, providerInstance, validateSelection } from './providers.js';
import * as A from './admin.js';
import { executableAdapter } from './providers/index.js';

const DAY = 86_400_000;
const KEEP_DAYS = 7;
const MAX_INSTRUCTIONS = 20000;
const SELECTION_KEYS = ['primary', 'fallback'];
const CREATE_KEYS = ['name', 'project', 'displayName', 'description', 'preset', 'model', 'effort', 'primary', 'fallback', 'timeoutMin', 'schedule', 'instructions'];
const DEF_KEYS = ['project', 'displayName', 'description', 'preset', 'model', 'effort', 'primary', 'fallback', 'timeoutMin', 'schedule'];
const SETTING_KEYS = ['displayName', 'model', 'effort', 'primary', 'fallback']; // editable from the bot profile
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const MAX_PATHS = 50;
const firstLine = s => String(s || '').split('\n').find(Boolean) || 'step failed';

export function createBotAdminFeature({ cfg, engine, exec, now = () => new Date(), userdb = '/etc/passwd' }) {
  let chain = Promise.resolve();
  const serial = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const trashDir = path.join(cfg.home, '_trash');
  let timer = null;
  const notified = new Set(); // one purge notification per bot per server run

  // operator-managed: an sre definition, or an unreadable one with no bot user (an sre bot has none); live dir or trash
  const managed = name => {
    for (const d of [path.join(cfg.home, name), trashDir + '/' + name]) {
      let raw;
      try { raw = fs.readFileSync(path.join(d, 'bot.json'), 'utf8'); } catch { continue; }
      try { if (JSON.parse(raw).preset === 'sre') return true; } catch { if (!A.userExists(name, userdb)) return true; }
    }
    return false;
  };
  const notSre = name => { if (managed(name)) throw fail(403, 'operator-managed bot'); };
  const catalog = () => loadProviderCatalog(cfg, { onError: e => console.error(`botadmin: ${e.message}`) });
  function validated(selection, cat, def) {
    try {
      const result = validateSelection(selection, cat);
      const adapter = executableAdapter(result, cat);
      const preset = def.preset === 'research' ? 'ops' : def.preset ?? 'ops';
      if (!adapter?.supportsPreset(preset) || (providerInstance(cat, result.providerId)?.driver === 'inference-broker' && def.connectors?.length)) {
        throw new Error('provider is not compatible with this bot');
      }
      return result;
    } catch (e) { throw fail(400, e.message); }
  }
  // Explicit Claude selections keep the legacy bot.json fields in step until adapters own launch.
  function applyPrimary(def, primary) {
    if (!primary) { delete def.primary; return; }
    def.primary = primary;
    if (primary.providerId !== 'claude') return;
    def.model = primary.model;
    def.effort = primary.options?.effort ?? 'medium';
    if (primary.options?.fallbackModel) def.fallbackModel = primary.options.fallbackModel;
    else delete def.fallbackModel;
  }
  const isSelectionValue = v => v === null || typeof v === 'string' || (v && typeof v === 'object' && !Array.isArray(v));

  async function steps(list, tolerate = {}) {
    for (const argv of list) {
      const r = await exec(cfg.sudo, argv);
      if (!(tolerate[argv[0]] ?? [0]).includes(r.code)) throw fail(500, firstLine(r.stderr));
    }
  }

  async function create(body) {
    for (const k of Object.keys(body)) if (!CREATE_KEYS.includes(k)) throw fail(400, `unknown key: ${k}`);
    const { name, instructions } = body;
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw fail(400, 'invalid bot name');
    if (typeof instructions !== 'string' || instructions.length > MAX_INSTRUCTIONS) throw fail(400, `instructions must be a string of at most ${MAX_INSTRUCTIONS} chars`);
    if (body.preset !== undefined && body.preset !== 'research' && body.preset !== 'ops') throw fail(400, 'preset must be ops');
    const def = {};
    for (const k of DEF_KEYS) if (body[k] !== undefined) def[k] = body[k];
    const cat = catalog();
    for (const k of SELECTION_KEYS) if (def[k] != null && typeof def[k] !== 'string') def[k] = validated(def[k], cat, def);
    if (def.primary) applyPrimary(def, def.primary);
    try { parseBot(name, def, instructions); } catch (e) { throw fail(400, e.message); }
    if (name === 'builder') throw fail(409, 'builder is reserved');
    if (engine.names().includes(name) || fs.existsSync(path.join(cfg.home, name)) || fs.existsSync(path.join(trashDir, name)) || A.userExists(name, userdb)) throw fail(409, `${name} already exists`);
    const dir = path.join(cfg.home, name);
    try {
      await steps(A.createSteps(cfg, name));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify(def, null, 2) + '\n');
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), instructions);
    } catch (e) { await rollbackCreate(name); throw e; }
    engine.reload();
    return { name };
  }

  // Undo a half-made create so the name is free again; errors are logged, the caller replies with the original one.
  async function rollbackCreate(name) {
    try {
      fs.rmSync(path.join(cfg.ctlDir, name), { recursive: true, force: true });
      fs.rmSync(path.join(cfg.home, name), { recursive: true, force: true }); // create checked it did not exist
      await steps([['rm', '-rf', '--one-file-system', `${cfg.data}/${name}`]]);
      if (!A.userExists(name, userdb)) return; // useradd never ran
      const left = await purgeGate(name);
      if (left) throw new Error(`files still owned by bot-${name}`);
    } catch (e) { console.error(`botadmin: rollback of create ${name} failed: ${e.message}`); }
  }

  async function trash(name) {
    if (name === 'builder') throw fail(409, 'builder cannot be trashed');
    notSre(name);
    if (!fs.existsSync(path.join(cfg.home, name))) throw fail(404, 'not found');
    if (fs.existsSync(path.join(trashDir, name))) throw fail(409, `${name} is already in the trash`);
    try {
      await steps(A.trashSteps(cfg, name));
      A.trashLocal(cfg, name);
      engine.dropWaiting(name); // queued runs would start later as `unknown bot` and push an error
    } catch (e) { if (!e.status) console.error(`botadmin: trash ${name} failed: ${e.message}`); throw e; } finally { engine.reload(); }
  }

  function restore(name) {
    notSre(name);
    if (!fs.existsSync(path.join(trashDir, name))) throw fail(404, 'not found');
    if (fs.existsSync(path.join(cfg.home, name))) throw fail(409, `${name} already exists`);
    A.restoreLocal(cfg, name);
    fs.rmSync(path.join(cfg.home, name, '.trashed-at'), { force: true });
    engine.reload();
  }

  // Find gate then userdel. Returns null when the user was removed, else { paths, detail } (user kept).
  async function purgeGate(name) {
    const f = await exec(cfg.sudo, ['env', 'LC_ALL=C', ...A.purgeFindStep(cfg, name)]);
    if (!A.purgeFindClear(f)) return { paths: f.stdout.split('\n').filter(Boolean), detail: firstLine(f.stderr) };
    await steps([A.purgeUserdelStep(name)]);
    return null;
  }

  async function purge(name, mode) {
    if (mode === 'full') {
      await steps(A.purgeSteps(cfg, name), { pkill: [0, 1] });
      A.purgeLocal(cfg, name);
    }
    const left = await purgeGate(name);
    engine.reload();
    return left;
  }

  const keptText = (name, left) => (left.paths.length ? `files still owned by bot-${name}` : `find failed (${left.detail})`) + `; user kept. Finish with: bots-admin purge ${name} --yes`;

  // No usable marker: start the 7 days now (a late purge is harmless, an early one is not).
  const trashedAt = name => {
    const file = path.join(trashDir, name, '.trashed-at');
    try { const v = fs.readFileSync(file, 'utf8').trim(); if (ISO_RE.test(v) && Number.isFinite(Date.parse(v))) return Date.parse(v); } catch { /* no marker */ }
    const t = now();
    try { fs.writeFileSync(file, t.toISOString()); } catch (e) { console.error(`botadmin: cannot write ${file}: ${e.message}`); }
    return t.getTime();
  };

  function listTrash() {
    let names = [];
    try { names = fs.readdirSync(trashDir, { withFileTypes: true }).filter(d => d.isDirectory() && NAME_RE.test(d.name)).map(d => d.name); } catch { /* none */ }
    return names.map(name => {
      let description = '';
      try { const d = JSON.parse(fs.readFileSync(path.join(trashDir, name, 'bot.json'), 'utf8')).description; if (typeof d === 'string') description = d; } catch { /* unreadable */ }
      const t = trashedAt(name);
      return { name, description, trashedAt: new Date(t).toISOString(), purgeAt: new Date(t + KEEP_DAYS * DAY).toISOString() };
    });
  }

  const autoPurge = () => serial(async () => {
    for (const b of listTrash()) {
      if (Date.parse(b.purgeAt) > now().getTime() || managed(b.name)) continue;
      let text = null;
      try {
        if (A.purgeMode(cfg, b.name, userdb) !== 'full') continue;
        const left = await purge(b.name, 'full');
        if (left) text = `Auto purge of ${b.name} stopped: ${keptText(b.name, left)}`;
      } catch (e) { text = `Auto purge of ${b.name} failed: ${e.message}`; }
      if (text && !notified.has(b.name)) { notified.add(b.name); engine.notify(b.name, text); }
    }
  }).catch(e => console.error(`botadmin auto purge failed: ${e.message}`));

  return {
    name: 'botadmin',
    autoPurge,
    start() { timer = setInterval(autoPurge, 3_600_000); timer.unref(); },
    close() { clearInterval(timer); },
    async route(ctx) {
      const [a, b, c] = ctx.seg;
      const ok = NAME_RE.test(b ?? '');
      if (ctx.method === 'GET' && a === 'trash' && ctx.seg.length === 1) { ctx.send(200, listTrash()); return true; }
      if (a === 'bots' && c === 'instructions' && ctx.seg.length === 3) {
        if (!ok || !engine.names().includes(b)) ctx.fail(404, 'not found');
        const file = path.join(cfg.home, b, 'CLAUDE.md');
        if (ctx.method === 'GET') {
          let text = '';
          try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          ctx.send(200, { text, editable: !managed(b) }); return true;
        }
        if (ctx.method !== 'POST') return false;
        const { text } = ctx.body;
        if (typeof text !== 'string' || text.length > MAX_INSTRUCTIONS) ctx.fail(400, `text must be a string of at most ${MAX_INSTRUCTIONS} chars`);
        await serial(() => {
          notSre(b); // its instructions are changed in the repo, not from the app
          fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file);
          engine.reload();
        });
        ctx.send(200, { ok: true }); return true;
      }
      if (ctx.method !== 'POST') return false;
      if (a === 'bots' && c === 'settings' && ctx.seg.length === 3) {
        if (!ok || !engine.names().includes(b)) ctx.fail(404, 'not found');
        const body = ctx.body, keys = Object.keys(body);
        if (!keys.length || keys.some(k => !SETTING_KEYS.includes(k))
          || keys.some(k => SELECTION_KEYS.includes(k) ? !isSelectionValue(body[k]) : typeof body[k] !== 'string')) {
          ctx.fail(400, `body must have valid values for some of ${SETTING_KEYS.join(', ')}`);
        }
        await serial(() => {
          notSre(b);
          const file = path.join(cfg.home, b, 'bot.json');
          const def = JSON.parse(fs.readFileSync(file, 'utf8'));
          const cat = catalog();
          for (const k of ['displayName', 'model', 'effort']) {
            if (!(k in body)) continue;
            if (body[k].trim()) def[k] = body[k].trim(); else delete def[k]; // empty: back to the default
            if (def.primary?.providerId === 'claude' && k === 'model') def.primary.model = def.model ?? 'opus';
            if (def.primary?.providerId === 'claude' && k === 'effort') {
              def.primary.options = { ...(def.primary.options ?? {}), effort: def.effort ?? 'medium' };
            }
          }
          if ('primary' in body) {
            if (body.primary === null || (typeof body.primary === 'string' && !body.primary.trim())) delete def.primary;
            else applyPrimary(def, validated(body.primary, cat, def));
          }
          if ('fallback' in body) {
            if (body.fallback === null || (typeof body.fallback === 'string' && !body.fallback.trim())) delete def.fallback;
            else def.fallback = validated(body.fallback, cat, def);
          }
          try { parseBot(b, def); } catch (e) { throw fail(400, e.message); }
          if (def.primary && ('primary' in body || (def.primary.providerId === 'claude' && ('model' in body || 'effort' in body)))) {
            def.primary = validated(def.primary, cat, def);
          }
          if (def.fallback && 'fallback' in body) def.fallback = validated(def.fallback, cat, def);
          fs.writeFileSync(file + '.tmp', JSON.stringify(def, null, 2) + '\n'); fs.renameSync(file + '.tmp', file);
          engine.reload();
        });
        ctx.send(200, { ok: true }); return true;
      }
      if (a === 'bots' && ctx.seg.length === 1) { ctx.send(201, await serial(() => create(ctx.body))); return true; }
      if (a === 'bots' && c === 'trash' && ctx.seg.length === 3) {
        if (!ok) ctx.fail(404, 'not found');
        await serial(() => trash(b)); ctx.send(200, { ok: true }); return true;
      }
      if (a === 'trash' && c === 'restore' && ctx.seg.length === 3) {
        if (!ok) ctx.fail(404, 'not found');
        await serial(() => restore(b)); ctx.send(200, { ok: true }); return true;
      }
      if (a === 'trash' && c === 'purge' && ctx.seg.length === 3) {
        if (!ok) ctx.fail(404, 'not found');
        if (ctx.body.confirm !== b) ctx.fail(400, 'confirm must equal the bot name');
        const left = await serial(async () => {
          notSre(b);
          let mode;
          try { mode = A.purgeMode(cfg, b, userdb); } catch (e) { throw fail(404, e.message); }
          return purge(b, mode);
        });
        if (left) ctx.send(409, { error: keptText(b, left), paths: left.paths.slice(0, MAX_PATHS), count: left.paths.length }); else ctx.send(200, { ok: true });
        return true;
      }
      return false;
    },
  };
}
