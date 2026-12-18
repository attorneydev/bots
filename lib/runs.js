import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NAME_RE, RUN_ID_RE } from './config.js';

const EXTS = ['json', 'prompt', 'jsonl', 'err'];

function newId(now = new Date()) {
  const ts = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${ts}-${crypto.randomBytes(2).toString('hex')}`;
}

const cloneSelection = sel => ({ ...sel, ...(sel.options ? { options: { ...sel.options } } : {}) });
function withSelection(run) {
  if (!run || typeof run !== 'object') return run;
  if (!run.selection || typeof run.selection !== 'object' || Array.isArray(run.selection)) return { ...run, selection: null };
  return run;
}

export function createRunStore(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const botDir = bot => path.join(dir, bot);
  const paths = (bot, id) => {
    const b = path.join(dir, bot, id);
    return { record: `${b}.json`, prompt: `${b}.prompt`, stream: `${b}.jsonl`, err: `${b}.err` };
  };

  function write(file, data) {
    fs.writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  function save(run) {
    if (!NAME_RE.test(run.bot) || !RUN_ID_RE.test(run.id)) throw new Error('bad run bot/id');
    fs.mkdirSync(botDir(run.bot), { recursive: true, mode: 0o700 });
    write(paths(run.bot, run.id).record, JSON.stringify(withSelection(run)));
  }

  function get(bot, id) {
    if (typeof bot !== 'string' || typeof id !== 'string' || !NAME_RE.test(bot) || !RUN_ID_RE.test(id)) return null;
    try { return withSelection(JSON.parse(fs.readFileSync(paths(bot, id).record, 'utf8'))); } catch { return null; }
  }

  function ids(bot) {
    if (typeof bot !== 'string' || !NAME_RE.test(bot)) return [];
    try {
      return fs.readdirSync(botDir(bot))
        .filter(f => f.endsWith('.json') && RUN_ID_RE.test(f.slice(0, -5)))
        .map(f => f.slice(0, -5));
    } catch { return []; }
  }

  function create({ bot, trigger, prompt, sessionId, resume, parentId = null, resumes = 0, context = '', selection = null, fallbackSelection = null, limitRetry = false, selectionSource = 'primary', conversationId = null, handoff = false, selectionOverride = false, manualChat = false }) {
    if (!NAME_RE.test(bot)) throw new Error('bad bot name');
    fs.mkdirSync(botDir(bot), { recursive: true, mode: 0o700 });
    let id;
    do id = newId(); while (fs.existsSync(paths(bot, id).record));
    const effective = selection && typeof selection === 'object' && !Array.isArray(selection)
      ? cloneSelection(selection)
      : null;
    const run = {
      id, bot, trigger, prompt: String(prompt).slice(0, 2000), sessionId, resume, parentId, resumes,
      selection: effective,
      ...(conversationId ? { conversationId } : {}),
      ...(handoff ? { handoff: true } : {}),
      ...(selectionOverride ? { selectionOverride: true } : {}),
      ...(manualChat ? { manualChat: true } : {}),
      ...(fallbackSelection ? { fallbackSelection: cloneSelection(fallbackSelection) } : {}),
      ...(limitRetry ? { limitRetry } : {}),
      ...(selectionSource !== 'primary' ? { selectionSource } : {}),
      resumedBy: null, ctxLen: context ? context.length + 2 : 0, unit: null, status: 'queued', createdAt: new Date().toISOString(),
      startedAt: null, endedAt: null, resultText: null, costUsd: null, numTurns: null, error: null,
    };
    write(paths(bot, id).prompt, context ? `${context}\n\n${prompt}` : String(prompt)); // stdin of claude; run.prompt stays what the owner typed, and a retry rereads this file
    save(run);
    return run;
  }

  function list(bot, { limit = 50, before = null } = {}) {
    // ids sort chronologically (UTC timestamp prefix)
    return ids(bot).sort().reverse()
      .filter(id => !before || id < before)
      .slice(0, limit)
      .map(id => get(bot, id))
      .filter(Boolean);
  }

  function bots() {
    return fs.readdirSync(dir).filter(n => NAME_RE.test(n));
  }

  function unfinished() {
    return bots().flatMap(b => ids(b).map(id => get(b, id)))
      .filter(r => r && (r.status === 'queued' || r.status === 'running'));
  }

  function prune({ days = 90, maxBytes = 1024 ** 3, now = new Date() } = {}) {
    const cutoff = now.getTime() - days * 86400e3;
    // record (.json) goes last: a crash mid-delete leaves a record the next prune finds again
    const rm = (b, id) => { for (const e of [...EXTS.slice(1), 'json']) fs.rmSync(`${path.join(dir, b, id)}.${e}`, { force: true }); };
    const finished = [];
    for (const b of bots()) {
      for (const id of ids(b)) {
        const r = get(b, id);
        if (!r || r.status === 'queued' || r.status === 'running') continue;
        const t = Date.parse(r.endedAt || r.createdAt);
        // unparseable date: survives the age pass but still counts toward the size cap
        if (!Number.isNaN(t) && t < cutoff) rm(b, id); else finished.push({ b, id });
      }
    }
    const size = ({ b, id }) => EXTS.reduce((n, e) => {
      try { return n + fs.statSync(`${path.join(dir, b, id)}.${e}`).size; } catch { return n; }
    }, 0);
    let total = finished.reduce((n, f) => n + size(f), 0);
    finished.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    for (const f of finished) {
      if (total <= maxBytes) break;
      total -= size(f);
      rm(f.b, f.id);
    }
  }

  function removeBot(bot) {
    if (typeof bot !== 'string' || !NAME_RE.test(bot)) return;
    fs.rmSync(botDir(bot), { recursive: true, force: true });
  }

  return { paths, create, save, get, list, unfinished, prune, removeBot };
}
