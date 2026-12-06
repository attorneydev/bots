// Create, trash, restore and purge bots from the web app: same privileged sequences as bin/bots-admin.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { parseBot } from './botdef.js';
import * as A from './admin.js';

const DAY = 86_400_000;
const KEEP_DAYS = 7;
const MAX_INSTRUCTIONS = 20000;
const CREATE_KEYS = ['name', 'description', 'preset', 'model', 'effort', 'timeoutMin', 'schedule', 'instructions'];
const DEF_KEYS = ['description', 'preset', 'model', 'effort', 'timeoutMin', 'schedule'];
const firstLine = s => String(s || '').split('\n').find(Boolean) || 'step failed';

export function createBotAdminFeature({ cfg, engine, exec, now = () => new Date(), userdb = '/etc/passwd' }) {
  let chain = Promise.resolve();
  const serial = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const trashDir = path.join(cfg.home, '_trash');
  let timer = null;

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
    if (body.preset !== 'research' && body.preset !== 'ops') throw fail(400, 'preset must be research or ops');
    const def = {};
    for (const k of DEF_KEYS) if (body[k] !== undefined) def[k] = body[k];
    try { parseBot(name, def, instructions); } catch (e) { throw fail(400, e.message); }
    if (name === 'builder') throw fail(409, 'builder is reserved');
    if (engine.names().includes(name) || fs.existsSync(path.join(cfg.home, name)) || fs.existsSync(path.join(trashDir, name)) || A.userExists(name, userdb)) throw fail(409, `${name} already exists`);
    await steps(A.createSteps(cfg, name));
    const dir = path.join(cfg.home, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify(def, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), instructions);
    engine.reload();
    return { name };
  }

  async function trash(name) {
    if (name === 'builder') throw fail(409, 'builder cannot be trashed');
    if (!fs.existsSync(path.join(cfg.home, name))) throw fail(404, 'not found');
    await steps(A.trashSteps(cfg, name));
    try { A.trashLocal(cfg, name); } catch (e) { throw fail(409, e.message); }
    engine.reload();
  }

  function restore(name) {
    if (!fs.existsSync(path.join(trashDir, name))) throw fail(404, 'not found');
    try { A.restoreLocal(cfg, name); } catch (e) { throw fail(409, e.message); }
    fs.rmSync(path.join(cfg.home, name, '.trashed-at'), { force: true });
    engine.reload();
  }

  // Returns the blocking paths when the find gate is not clear (user kept), else null.
  async function purge(name, mode) {
    if (mode === 'full') {
      await steps(A.purgeSteps(cfg, name), { pkill: [0, 1] });
      A.purgeLocal(cfg, name);
    }
    const f = await exec(cfg.sudo, ['env', 'LC_ALL=C', ...A.purgeFindStep(cfg, name)]);
    if (!A.purgeFindClear(f)) return f.stdout.split('\n').filter(Boolean);
    await steps([A.purgeUserdelStep(name)]);
    engine.reload();
    return null;
  }

  const trashedAt = name => {
    const d = path.join(trashDir, name);
    try { const t = Date.parse(fs.readFileSync(path.join(d, '.trashed-at'), 'utf8').trim()); if (Number.isFinite(t)) return t; } catch { /* no marker */ }
    return fs.statSync(d).mtimeMs; // trashed before the marker existed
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
      if (Date.parse(b.purgeAt) > now().getTime()) continue;
      try {
        const paths = await purge(b.name, 'full');
        if (paths) engine.notify(b.name, `Auto purge of ${b.name} stopped: files still owned by bot-${b.name}.`);
      } catch (e) { engine.notify(b.name, `Auto purge of ${b.name} failed: ${e.message}`); }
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
      if (ctx.method !== 'POST') return false;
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
        const paths = await serial(async () => {
          let mode;
          try { mode = A.purgeMode(cfg, b, userdb); } catch (e) { throw fail(404, e.message); }
          return purge(b, mode);
        });
        if (paths) ctx.send(409, { error: `files still owned by bot-${b}; user kept`, paths }); else ctx.send(200, { ok: true });
        return true;
      }
      return false;
    },
  };
}
