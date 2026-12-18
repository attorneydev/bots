// Engine: wires config, bot definitions, queue, runner, scheduler, sessions, pause, recovery.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { NAME_RE } from './config.js';
import { loadBots } from './botdef.js';
import { loadProjects, iconFile, createMirror } from './projects.js';
import { nextRun } from './schedule.js';
import { subagents, toolCounts, lite } from './stream.js';
import { createRunStore } from './runs.js';
import { defaultProviderCatalog, loadProviderCatalog, resolveSelection, resolveFallbackSelection, validateSelection, providerInstance, ProviderError } from './providers.js';
import { availability, streamAdapterForRun, executableAdapter, catalogView } from './providers/index.js';
import { createCooldowns } from './cooldowns.js';
import { createQueue } from './queue.js';
import { createScheduler } from './scheduler.js';
import { createRunner } from './runner.js';
import { createNotifyLimiter } from './ctl.js';
import { mentions, contextBlock } from './mention.js';
import { conversationHandoff } from './handoff.js';

const DEFAULT_COMMON = 'You are an autonomous bot. Follow your instructions and stay within your workspace.';
const RESUME_PROMPT = 'You were interrupted by a server restart, reboot or outage. Check the current state first, then continue the task.';
const LIMIT_PROMPT = 'You were stopped by a usage limit. Continue the task.';
const LIVE = /^(active|activating|deactivating|reloading)$/;
const DAY = 86400e3;

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}
function writeAtomic(file, data) {
  fs.writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export function createEngine({ cfg, exec, now = () => new Date(), runnerOpts = {}, onReload = () => {}, onError = (e) => console.error('engine error', e) }) {
  const iso = () => now().toISOString();
  const dir = cfg.serverDir;
  fs.mkdirSync(path.join(dir, 'schedules'), { recursive: true, mode: 0o700 });
  const files = {
    sessions: path.join(dir, 'sessions.json'),
    paused: path.join(dir, 'paused.json'),
    notes: path.join(dir, 'notifications.jsonl'),
    sched: path.join(dir, 'scheduler.json'),
    limit: path.join(dir, 'limit.json'),
    seen: path.join(dir, 'seen.json'), // bot -> ISO time the owner last had its chat open (any device)
  };
  const store = createRunStore(path.join(dir, 'runs'));
  let bots = new Map();
  let errors = [];
  let catalog = defaultProviderCatalog(cfg);
  let common = DEFAULT_COMMON;
  let projects = new Map(), projectsError = null;
  const mirror = createMirror({ cfg, exec, now: () => now().getTime(), log: (m) => onError(new Error(m)) });
  const subs = new Map(); // run.id -> Set<fn>
  const finished = new WeakSet(); // run objects already passed to handleFinish (queue.done exactly once)
  const adopting = new Set();
  let pruneTimer = null;
  const listeners = { notify: new Set(), finish: new Set() };
  const on = (event, fn) => { listeners[event].add(fn); return () => listeners[event].delete(fn); };
  const emit = (event, v) => { for (const fn of listeners[event]) { try { const r = fn(v); if (r && typeof r.catch === 'function') r.catch(onError); } catch (e) { onError(e); } } };

  // ---- definitions
  function reload() {
    try {
      const r = loadBots(cfg.home);
      bots = r.bots; errors = r.errors;
    } catch (e) {
      bots = new Map(); errors = [{ name: '(home)', error: e.message }];
    }
    catalog = loadProviderCatalog(cfg, { onError });
    try { common = fs.readFileSync(path.join(cfg.home, '_common.md'), 'utf8'); } catch { common = DEFAULT_COMMON; }
    const pr = loadProjects(cfg.home);
    projects = pr.projects;
    if (pr.error && pr.error !== projectsError) onError(new Error(pr.error));
    projectsError = pr.error;
    try { onReload([...bots.keys()]); } catch (e) { onError(e); }
  }

  // ---- notifications (synchronous, never throws: handleCtl does not await it)
  function notify(bot, text) {
    try {
      const n = { bot, text, at: iso() };
      fs.appendFileSync(files.notes, JSON.stringify(n) + '\n', { mode: 0o600 });
      emit('notify', n);
    } catch (e) { onError(e); }
  }
  function notifications({ limit = 50 } = {}) {
    let lines;
    try { lines = fs.readFileSync(files.notes, 'utf8').split('\n'); } catch { return []; }
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try { if (lines[i]) out.push(JSON.parse(lines[i])); } catch { /* skip bad line */ }
    }
    return out; // newest first
  }

  // ---- pause
  const pausedState = () => { const p = readJson(files.paused, {}); return { all: p.all === true, bots: Array.isArray(p.bots) ? p.bots : [] }; };
  const isPaused = (name) => { const p = pausedState(); return p.all || p.bots.includes(name); };
  const savePaused = (p) => writeAtomic(files.paused, JSON.stringify(p));

  // ---- run lifecycle
  const view = (r) => {
    if (!r) return null;
    const { unit, ...rest } = r; // unit name is internal
    return rest;
  };
  function endSubs(run) {
    const set = subs.get(run.id);
    subs.delete(run.id);
    for (const fn of set ?? []) { try { fn({ type: 'end', run: view(run) }); } catch { /* subscriber failed */ } }
  }
  function fail(run, error) {
    run.status = 'error'; run.error = String(error).slice(0, 500); run.endedAt = iso();
    store.save(run);
  }

  const cooldowns = createCooldowns({ file: path.join(dir, 'cooldowns.json'), legacyFile: files.limit, now, holdMs: cfg.limitHoldMin * 60e3, maxHoldMs: 24 * 60 * 60e3, onError });
  let holdTimer = null;
  const pool = (run) => run.quotaPoolId ?? providerInstance(catalog, run.selection?.providerId ?? 'claude')?.quotaPoolId ?? 'claude';
  function ready(selection, bot, manualChat = false) {
    const adapter = executableAdapter(selection, catalog);
    const provider = providerInstance(catalog, selection?.providerId ?? 'claude');
    if (!provider?.enabled || !adapter?.supportsPreset(bot?.preset, provider)) return false;
    if (adapter.isChatGPTPlan?.(provider)) {
      return (bot.preset === 'draft' || manualChat) && availability(provider, cfg).status === 'ready';
    }
    if (adapter.driver === 'inference-broker') return !bot?.connectors?.length && availability(provider, cfg).status === 'ready';
    return true;
  }
  function fallbackFor(run) {
    const selection = run.fallbackSelection;
    if (!selection || run.resume || run.limitRetry || run.selectionSource === 'fallback') return null;
    const candidate = { selection };
    return pool(candidate) !== pool(run) && !held(candidate) && ready(selection, bots.get(run.bot)) ? selection : null;
  }
  const held = (run) => run ? cooldowns.until(pool(run)) > now().getTime() : !!cooldowns.next();
  const hhmm = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: cfg.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
  function armHold() {
    clearTimeout(holdTimer); holdTimer = null;
    const next = cooldowns.next();
    if (closed || !next) return;
    holdTimer = setTimeout(() => { try { queue.kick(); } catch (err) { onError(err); } armHold(); }, Math.min(Math.max(1, next - now().getTime() + 50), 2 ** 31 - 1));
    holdTimer.unref?.();
  }
  function startHold(run) {
    const id = pool(run), previous = cooldowns.until(id);
    const until = previous && !run.quota?.resetAt ? previous : cooldowns.set(id, run.quota?.resetAt);
    if (!previous) notify(run.bot, id === 'claude' ? `Usage limit reached; bots wait until ${hhmm(until)}.` : `Usage limit reached; provider waits until ${hhmm(until)}.`);
    armHold();
  }
  const queue = createQueue({ maxParallel: cfg.maxParallel, start: (run) => startRun(run), now: () => now().getTime(), canStart: (run) => !held(run) || adopting.has(run.id) || !!fallbackFor(run) });
  const runner = createRunner({
    cfg, store, exec, prepare: prepareProject, ...runnerOpts,
    catalog: () => catalog,
    onEvent: (run, ev) => { for (const fn of subs.get(run.id) ?? []) { try { fn(ev); } catch { /* subscriber failed */ } } },
    onFinish: (run) => handleFinish(run),
  });

  // Stream parser for an adapter-selected run (legacy records have no selection and stay Claude).
  function streamParser(name, id) {
    const run = store.get(name, id);
    const a = streamAdapterForRun(run, catalog);
    return a ? a.createParser() : null;
  }

  // The bot's project, with its code mirror synced when due (never fails the run: no mirror then).
  async function prepareProject(bot) {
    const p = bot.preset !== 'sre' && bot.project ? projects.get(bot.project) : null; // sre runs as the operator
    if (!p) return null;
    let mirrored = false;
    try {
      if (p.paths.length && await mirror.ensure(p)) {
        const u = `bot-${bot.name}`; // the mount point must exist and be the bot's
        const r = await exec(cfg.sudo, ['install', '-d', '-o', u, '-g', u, '-m', '700', `${cfg.data}/${bot.name}/project`]);
        mirrored = r.code === 0;
      }
    } catch (e) { onError(e); }
    return { id: p.id, name: p.name, mirrored };
  }

  let closed = false;
  function startRun(run) {
    if (closed) return; // after close() nothing new may start
    const bot = bots.get(run.bot);
    if (!bot) { adopting.delete(run.id); failAndFinish(run, 'unknown bot'); return; }
    if (adopting.delete(run.id)) { runner.adopt(run); return; }
    try {
      const fallback = held(run) ? fallbackFor(run) : null;
      if (fallback) {
        const prompt = userPrompt(run);
        writeAtomic(store.paths(run.bot, run.id).prompt, prompt);
        run.ctxLen = 0;
        run.selection = fallback;
        run.selectionSource = 'fallback';
        run.sessionId = randomUUID();
        run.handoff = !!run.conversationId;
        if (run.trigger === 'chat' && sessionOf(run.bot)?.conversationId === run.conversationId) rememberSession(run);
      }
      if (run.handoff) materializeHandoff(run);
      run.quotaPoolId = pool({ selection: run.selection });
      runner.start(run, bot, common).catch((e) => failAndFinish(run, e.message));
    } catch (e) { failAndFinish(run, e.message); }
  }

  // The slot must be freed even if saving the record fails (disk full).
  function failAndFinish(run, error) {
    try { fail(run, error); } catch (e) { onError(e); } finally { handleFinish(run); }
  }

  function handleFinish(run) {
    if (finished.has(run)) return;
    finished.add(run);
    let limited = false;
    try { // must not stop the slot being freed below
      if (run.status === 'error' && run.limited === true) { // runner records 'error'; the engine refines it
        limited = true; run.status = 'limited'; startHold(run); store.save(run);
      }
    } catch (e) { onError(e); }
    try {
      endSubs(run);
      emit('finish', view(run));
      queue.done(run.bot);
      if (limited) retryLimited(run);
      else if (run.status === 'gone') retryGone(run);
      // no auto resume: a run that hit RuntimeMaxSec must not repeat (recover() resumes after reboots)
      else if (run.status === 'interrupted') notify(run.bot, `Run ${run.id} ended without a result (timeout, kill or crash); not resumed.`);
    } catch (e) { onError(e); }
  }

  function enqueue(run) {
    const bot = bots.get(run.bot);
    if (!bot) { fail(run, 'unknown bot'); return { ok: false, reason: 'unknown_bot' }; }
    const r = queue.enqueue(run, bot);
    if (!r.ok) fail(run, r.reason);
    return r;
  }

  function setSession(name, id) {
    const s = readJson(files.sessions, {});
    s[name] = id;
    writeAtomic(files.sessions, JSON.stringify(s));
  }

  function sessionOf(name) {
    const current = readJson(files.sessions, {})[name];
    if (!current) return null;
    return typeof current === 'string' ? { id: current, providerId: 'claude', conversationId: current }
      : { ...current, conversationId: current.conversationId ?? current.id };
  }

  function rememberSession(run) {
    setSession(run.bot, { id: run.sessionId, providerId: run.selection?.providerId ?? 'claude',
      selection: run.selection, override: run.selectionOverride === true, conversationId: run.conversationId ?? run.sessionId });
  }

  function ownPrompt(run) {
    try { return fs.readFileSync(store.paths(run.bot, run.id).prompt, 'utf8').slice(run.ctxLen ?? 0); }
    catch { return run.prompt; }
  }

  function materializeHandoff(run) {
    if (run.handoffApplied) return;
    const all = store.list(run.bot, { limit: Infinity });
    const earlier = all.filter(item => item.id !== run.id && (item.conversationId ?? item.sessionId) === run.conversationId
      && ['chat', 'resume'].includes(item.trigger)
      && (item.createdAt < run.createdAt || (item.createdAt === run.createdAt && item.id < run.id)));
    earlier.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    const history = conversationHandoff(earlier, ownPrompt);
    const current = ownPrompt(run);
    if (!history || current.startsWith('Conversation handoff (')) { run.handoffApplied = true; store.save(run); return; }
    writeAtomic(store.paths(run.bot, run.id).prompt, history + '\n\n' + current);
    run.ctxLen = history.length + 2;
    run.handoffApplied = true;
    store.save(run);
  }

  // The session is unknown to claude: retry once with a new session; a resume run retries with the root prompt.
  function retryGone(run) {
    if (run.goneRetry || isPaused(run.bot)) return;
    let src = run;
    for (let i = 0; src.trigger === 'resume' && src.parentId && i < 10; i++) src = store.get(run.bot, src.parentId) ?? src;
    let prompt = src.prompt, context = '';
    try { // the prompt file is context + typed prompt; ctxLen marks where the typed text starts
      const f = fs.readFileSync(store.paths(src.bot, src.id).prompt, 'utf8'), n = src.ctxLen ?? 0;
      prompt = f.slice(n); context = f.slice(0, Math.max(0, n - 2));
    } catch { /* keep the stored prompt */ }
    const sessionId = randomUUID();
    const n = store.create({ bot: run.bot, trigger: run.trigger, prompt, context, sessionId, resume: false, parentId: run.id, resumes: run.resumes, selection: run.selection, conversationId: run.conversationId ?? (run.trigger === 'chat' ? run.sessionId : null), selectionOverride: run.selectionOverride });
    n.goneRetry = true;
    if (run.limitRetry) n.limitRetry = true; // the at-most-once bounds hold along a mixed chain
    store.save(n);
    if (run.trigger === 'chat' && sessionOf(run.bot)?.id === run.sessionId) rememberSession(n);
    run.retriedBy = n.id;
    store.save(run);
    enqueue(n);
  }

  // Continue the same session after the hold; a retry that is limited again is not retried.
  function retryLimited(run) {
    if (run.limitRetry || run.retriedBy || isPaused(run.bot)) return;
    // The draft preset exposes no tools. A fresh request in this preset can
    // restart on the explicitly configured fallback without replaying effects.
    const bot = bots.get(run.bot);
    const alternate = bot?.preset === 'draft' && run.tools && Object.values(run.tools).every(n => n === 0) && !run.subagents?.length ? fallbackFor(run) : null;
    if (alternate) {
      const result = submit(run.bot, { trigger: 'resume', prompt: userPrompt(run), newSession: true,
        selection: alternate, parentId: run.id, limitRetry: true, source: 'fallback', conversationId: run.conversationId ?? run.sessionId });
      if (result.ok) { run.retriedBy = result.run.id; store.save(run); return; }
    }
    if (executableAdapter(run.selection, catalog)?.supportsResume === false || !run.sessionId) return;
    const n = store.create({ bot: run.bot, trigger: 'resume', prompt: LIMIT_PROMPT, sessionId: run.sessionId, resume: true, parentId: run.id, resumes: run.resumes, selection: run.selection, conversationId: run.conversationId ?? (run.trigger === 'chat' ? run.sessionId : null), selectionOverride: run.selectionOverride });
    n.limitRetry = true;
    if (run.goneRetry) n.goneRetry = true;
    n.fallbackSelection = run.fallbackSelection;
    n.selectionSource = run.selectionSource;
    store.save(n);
    run.retriedBy = n.id;
    store.save(run);
    if (!enqueue(n).ok) notify(run.bot, `Run ${run.id} hit the usage limit and could not be retried (${n.error}).`);
  }

  function submit(name, { trigger = 'chat', prompt, replyTo = null, newSession = false, context = '', selection: requestedSelection, parentId = null, limitRetry = false, source = 'primary', conversationId: inheritedConversation = null, manualChat = false } = {}) {
    if (!bots.has(name)) return { ok: false, reason: 'unknown_bot' };
    if (isPaused(name)) return { ok: false, reason: 'paused' };
    const refused = queue.refusal(bots.get(name), trigger);
    if (refused) {
      if (trigger === 'schedule') notify(name, `Scheduled run of ${name} skipped: ${refused}.`);
      return { ok: false, reason: refused };
    }
    const bot = bots.get(name);
    const session = trigger === 'chat' && !newSession ? sessionOf(name) : null;
    const ignoreOverride = !manualChat && bot?.preset !== 'draft' &&
      providerInstance(catalog, session?.selection?.providerId)?.launch?.transport === 'chatgpt-plan';
    const current = ignoreOverride ? null : session;
    let selection;
    let fallbackSelection = null;
    try {
      selection = requestedSelection ? validateSelection(requestedSelection, catalog)
        : current?.selection && current.override ? validateSelection(current.selection, catalog)
        : resolveSelection(bot, catalog);
      if (!ready(selection, bot, trigger === 'chat' && manualChat)) throw new ProviderError('unsupported provider or preset', 'provider_unavailable');
      if (!requestedSelection) {
        try {
          const candidate = resolveFallbackSelection(bot, catalog);
          if (candidate && ready(candidate, bot) && pool({ selection: candidate }) !== pool({ selection })) fallbackSelection = candidate;
        } catch { /* a disabled fallback does not prevent use of the primary */ }
      }
    }
    catch (e) {
      const reason = ['provider_disabled', 'provider_unavailable'].includes(e?.code) ? e.code : 'invalid_selection';
      if (trigger === 'schedule') notify(name, `Scheduled run of ${name} skipped: ${reason}.`);
      return { ok: false, reason };
    }
    let sessionId; let resume = false; let save = false; let handoff = false;
    let conversationId = inheritedConversation;
    if (replyTo != null) {
      const prior = store.get(name, replyTo);
      if (!prior?.sessionId) return { ok: false, reason: 'bad_reply' };
      const sameProvider = (prior.selection?.providerId ?? 'claude') === selection.providerId;
      if (!sameProvider && !requestedSelection && !current?.override) return { ok: false, reason: 'bad_reply' };
      if (sameProvider && executableAdapter(selection, catalog)?.supportsResume !== false) {
        if (!requestedSelection) selection = prior.selection ?? selection;
        sessionId = prior.sessionId;
        resume = true;
      } else {
        sessionId = randomUUID();
        handoff = true;
        save = !!requestedSelection;
      }
      conversationId = prior.conversationId ?? prior.sessionId;
    } else if (trigger === 'chat') {
      if (current && current.providerId === selection.providerId && executableAdapter(selection, catalog)?.supportsResume !== false) {
        sessionId = current.id; resume = true;
      } else {
        sessionId = randomUUID(); save = true;
        handoff = !!(current || inheritedConversation);
      }
      conversationId ??= current?.conversationId ?? sessionId;
    } else {
      sessionId = randomUUID();
      handoff = !!inheritedConversation;
    }
    const run = store.create({ bot: name, trigger, prompt: String(prompt ?? ''), sessionId, resume,
      context: selection.providerId === 'claude' ? context : '', selection, parentId, fallbackSelection, limitRetry,
      selectionSource: source, conversationId, handoff, manualChat, selectionOverride: !!requestedSelection || current?.override === true });
    const r = enqueue(run);
    if (!r.ok) return { ok: false, reason: r.reason };
    if (!ignoreOverride && (save || (trigger === 'chat' && requestedSelection && !replyTo))) rememberSession(run);
    return { ok: true, run: view(run) };
  }

  // Recent chats of the bots @mentioned in text (existing, not trashed, not the bot itself), as one block for the prompt.
  function mentionContext(self, text) {
    return mentions(text, self, n => bots.has(n)).map(n => contextBlock(n, bots.get(n).displayName, store.list(n, { limit: 20 }))).join('\n\n');
  }

  // Replaces the prompt of a still-queued chat run; the prompt file is context + typed text (ctxLen marks the split).
  function edit(name, id, text, context = '') {
    const run = queue.waitingRun(id);
    if (!run || run.bot !== name || run.status !== 'queued' || run.trigger !== 'chat') return { ok: false, reason: 'not_queued' };
    if (run.selection?.providerId && run.selection.providerId !== 'claude') context = '';
    writeAtomic(store.paths(name, id).prompt, context ? `${context}\n\n${text}` : text);
    run.prompt = text.slice(0, 2000); run.ctxLen = context ? context.length + 2 : 0;
    store.save(run);
    return { ok: true, run: view(run) };
  }

  function stop(name, id) {
    const run = store.get(name, id);
    if (!run) return { ok: false, reason: 'unknown_run' };
    if (run.status === 'queued') {
      if (!queue.remove(run.id)) return { ok: false, reason: 'not_running' };
      run.status = 'stopped'; run.endedAt = iso(); store.save(run); endSubs(run);
      return { ok: true };
    }
    if (run.status !== 'running') return { ok: false, reason: 'not_running' };
    runner.stop(run).catch(onError);
    return { ok: true };
  }

  // ---- pause api
  function dropWaiting(name) {
    for (const run of queue.drop(name, (r) => adopting.has(r.id))) {
      run.status = 'stopped'; run.endedAt = iso(); store.save(run); endSubs(run);
    }
  }
  // first start: nothing is unread yet
  if (!fs.existsSync(files.seen)) { try { writeAtomic(files.seen, JSON.stringify({ '*': iso() })); } catch (err) { onError(err); } }
  const seenAt = (name) => { const s = readJson(files.seen, {}); return s[name] ?? s['*'] ?? null; };
  function markSeen(name) { const s = readJson(files.seen, {}); s[name] = iso(); writeAtomic(files.seen, JSON.stringify(s)); }

  function pause(name) {
    if (!NAME_RE.test(name)) return;
    const p = pausedState();
    if (!p.bots.includes(name)) p.bots.push(name);
    savePaused(p);
    dropWaiting(name);
  }
  function unpause(name) {
    const p = pausedState();
    savePaused({ ...p, bots: p.bots.filter((b) => b !== name) });
  }
  function pauseAll() {
    savePaused({ ...pausedState(), all: true });
    for (const name of Object.keys(queue.snapshot().waiting)) dropWaiting(name);
  }
  const pausedAll = () => pausedState().all;
  function unpauseAll() { savePaused({ all: false, bots: [] }); }

  // ---- views
  const dynamic = {
    get(name) {
      if (!NAME_RE.test(name)) return [];
      const v = readJson(path.join(dir, 'schedules', `${name}.json`), []);
      return Array.isArray(v) ? v : [];
    },
    set(name, list) {
      if (!NAME_RE.test(name)) throw new Error('bad bot name');
      writeAtomic(path.join(dir, 'schedules', `${name}.json`), JSON.stringify(list));
    },
  };
  // key: "d<index>" for a bot.json entry, the id for one the bot added; paused entries are listed but never run
  const allEntries = (name) => [
    ...(bots.get(name)?.schedule ?? []).map((e, i) => ({ id: null, key: `d${i}`, source: 'definition', ...e })),
    ...(bots.get(name)?.preset === 'sre' ? [] : dynamic.get(name)).map((e) => ({ source: 'bot', key: e.id, ...e })), // an sre bot's own schedules never run
  ];
  const liveEntries = (name) => allEntries(name).filter((e) => !e.paused);
  const withNext = (e) => ({ ...e, next: e.paused ? null : nextRun(e, now(), cfg.tz) });

  // Rewrite a bot's bot.json schedule with change(list); 404 when entry i does not exist. Shared by the app and the bot's ctl.
  function editDefinition(name, i, change) {
    const file = path.join(cfg.home, name, 'bot.json');
    const def = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(def.schedule) || !def.schedule[i]) return { status: 404, error: 'routine not found' };
    def.schedule = change(def.schedule);
    writeAtomic(file, JSON.stringify(def, null, 2) + '\n');
    reload();
    return { status: 200 };
  }

  // Pause, resume or delete one routine from the app. bot.json entries are edited in place; the bot's own in its schedules file.
  function routine(name, key, action) {
    const b = bots.get(name);
    if (!b) return { status: 404, error: 'not found' };
    if (b.preset === 'sre') return { status: 403, error: 'routines of this bot are managed by the operator' };
    if (!['pause', 'resume', 'delete'].includes(action)) return { status: 400, error: 'action must be pause, resume or delete' };
    const change = (list, i) => {
      if (action === 'delete') return list.filter((_, j) => j !== i);
      const { paused, ...rest } = list[i];
      return list.map((e, j) => (j === i ? (action === 'pause' ? { ...rest, paused: true } : rest) : e));
    };
    if (/^d\d{1,2}$/.test(String(key))) {
      return editDefinition(name, Number(key.slice(1)), (list) => change(list, Number(key.slice(1))));
    } else {
      const list = dynamic.get(name), i = list.findIndex((e) => e.id === key);
      if (i < 0) return { status: 404, error: 'routine not found' };
      dynamic.set(name, change(list, i));
    }
    return { status: 200 };
  }

  function botView(b) {
    const snap = queue.snapshot();
    const current = sessionOf(b.name);
    const nexts = liveEntries(b.name).map((e) => nextRun(e, now(), cfg.tz)).filter(Boolean).sort();
    return {
      name: b.name, project: b.project, displayName: b.displayName, model: b.model, effort: b.effort, fallbackModel: b.fallbackModel, primary: b.primary, fallback: b.fallback, seenAt: seenAt(b.name), description: b.description, preset: b.preset,
      status: queue.isBusy(b.name) ? 'running' : snap.waiting[b.name] ? 'queued' : isPaused(b.name) ? 'paused' : 'idle',
      lastRun: view(store.list(b.name, { limit: 1 })[0] ?? null),
      nextRun: nexts[0] ?? null,
      sessionId: current?.id ?? null,
      activeSelection: current?.override ? current.selection : null,
      sessionSelection: current?.selection ?? null,
    };
  }
  const botsList = () => [...bots.values()].map(botView);
  function bot(name) {
    const b = bots.get(name);
    if (!b) return null;
    return { bot: botView(b), schedules: allEntries(name).map(withNext), runs: store.list(name, { limit: 20 }).map(view) };
  }

  function events(name, id) {
    const run = store.get(name, id);
    if (!run) return [];
    const a = streamAdapterForRun(run, catalog);
    if (!a) return [];
    try { return a.parseAll(fs.readFileSync(store.paths(name, id).stream, 'utf8')); } catch { return []; }
  }
  function subscribe(name, id, fn) {
    const run = store.get(name, id);
    if (!run) return null;
    if (run.status !== 'queued' && run.status !== 'running') { fn({ type: 'end', run: view(run) }); return () => {}; }
    if (!subs.has(id)) subs.set(id, new Set());
    subs.get(id).add(fn);
    return () => { subs.get(id)?.delete(fn); };
  }

  // ---- recovery
  async function recover() {
    // readdir order is arbitrary: a chat's --resume run must not start before its --session-id run
    const all = store.unfinished().sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.id < y.id ? -1 : 1));
    for (const run of all.filter((r) => r.status === 'running')) {
      let active = true; // unknown (spawn failure) counts as alive: the watcher finalizes a dead unit safely
      try {
        const r = await exec('systemctl', ['is-active', `${run.unit}.service`]);
        if (r.code !== -1) active = LIVE.test(String(r.stdout).trim());
      } catch { /* unknown */ }
      if (active) {
        adopting.add(run.id);
        const r = enqueue(run);
        if (!r.ok) { adopting.delete(run.id); notify(run.bot, `Run ${run.id} is still running but could not be re-attached (${r.reason}).`); }
      } else finalizeDead(run, all);
    }
    for (const run of all.filter((r) => r.status === 'queued')) {
      if (isPaused(run.bot)) { run.status = 'stopped'; run.endedAt = iso(); store.save(run); } else enqueue(run);
    }
  }

  function finalizeDead(run, all) {
    const adapter = streamAdapterForRun(run, catalog);
    let evs = [];
    if (adapter) { try { evs = adapter.parseAll(fs.readFileSync(store.paths(run.bot, run.id).stream, 'utf8')); } catch { /* no stream */ } }
    if (!adapter) {
      run.status = 'error'; run.error = 'provider is not supported by the runner'; run.endedAt = iso(); store.save(run);
      return;
    }
    const o = adapter.outcome(evs);
    run.status = o.status; run.endedAt = iso(); run.authFailed = o.authFailed;
    run.limited = o.limited; run.quota = o.quota ?? null;
    const subs = lite(subagents(evs)); if (subs.length) run.subagents = subs;
    run.tools = toolCounts(evs);
    if (o.result) {
      run.resultText = o.result.text ?? ''; run.costUsd = o.result.costUsd ?? null; run.numTurns = o.result.numTurns ?? null;
      if (o.result.sessionId) run.sessionId = o.result.sessionId;
    }
    if (o.limited && o.status === 'error') {
      run.status = 'limited';
      startHold(run);
      const child = all.find((item) => item.parentId === run.id);
      if (child) run.retriedBy ??= child.id;
      store.save(run);
      retryLimited(run);
      emit('finish', view(run));
      return;
    }
    if (o.status === 'gone') { store.save(run); retryGone(run); return; }
    if (o.status !== 'interrupted') { store.save(run); emit('finish', view(run)); return; } // announced like a live finish
    const child = all.find((r) => r.parentId === run.id); // created before a crash, not yet linked
    if (run.resumedBy || child) { run.resumedBy ??= child.id; store.save(run); return; }
    if (run.resumes >= 1 || adapter.supportsResume === false) {
      store.save(run);
      notify(run.bot, `Run ${run.id} was interrupted and not resumed.`);
      return;
    }
    if (isPaused(run.bot)) {
      store.save(run);
      notify(run.bot, `Run ${run.id} was interrupted; bot is paused, not resumed.`);
      return;
    }
    const n = store.create({ bot: run.bot, trigger: 'resume', prompt: RESUME_PROMPT, sessionId: run.sessionId, resume: true, parentId: run.id, resumes: run.resumes + 1, selection: run.selection, conversationId: run.conversationId });
    run.resumedBy = n.id; // linked before the new run is enqueued
    store.save(run);
    enqueue(n);
  }

  // ---- health
  function health() {
    const snap = queue.snapshot();
    const lastTick = scheduler.lastTick();
    const ok = lastTick !== null && now().getTime() - Date.parse(lastTick) <= 180e3;
    let last = null; // the latest run that says something about auth: an auth failure or a clean finish
    for (const name of bots.keys()) {
      for (const r of store.list(name, { limit: 20 })) {
        if (r.selection?.providerId && r.selection.providerId !== 'claude') continue;
        if ((r.authFailed === true || r.status === 'done') && r.endedAt && (!last || r.endedAt > last.endedAt)) last = r;
      }
    }
    return { ok, limitedUntil: held() ? new Date(cooldowns.next()).toISOString() : null, running: snap.running.length, queued: Object.values(snap.waiting).reduce((a, b) => a + b, 0), lastTick, authOk: !last?.authFailed };
  }

  // ---- lifecycle
  const scheduler = createScheduler({
    tz: cfg.tz,
    statePath: files.sched,
    now,
    onError,
    submit: (name, { trigger, prompt }) => submit(name, { trigger, prompt }),
    entries: () => {
      reload(); // once per minute: pick up new/changed bots
      return [...bots.keys()].flatMap((name) => liveEntries(name).map((entry) => ({ bot: name, entry })));
    },
  });

  async function start() {
    reload();
    await recover();
    try { store.prune(); } catch (e) { onError(e); }
    pruneTimer = setInterval(() => { try { store.prune(); } catch (e) { onError(e); } }, DAY);
    pruneTimer.unref?.();
    armHold();
    scheduler.catchUp();
    scheduler.startTimer();
  }
  function close() {
    closed = true;
    runner.close();
    scheduler.stopTimer();
    clearInterval(pruneTimer);
    pruneTimer = null;
    clearTimeout(holdTimer);
    holdTimer = null;
  }

  function userPrompt(run) {
    let source = run;
    for (let i = 0; source.trigger === 'resume' && source.parentId && i < 10; i++) {
      const parent = store.get(source.bot, source.parentId);
      if (!parent) break;
      source = parent;
    }
    return ownPrompt(source);
  }

  function continueRun(name, id, { selection, confirm = false } = {}) {
    const prior = store.get(name, id);
    if (!prior) return { ok: false, reason: 'unknown_run' };
    if (!['limited', 'error'].includes(prior.status) || prior.continuedBy) return { ok: false, reason: 'bad_run' };
    if (!selection) return { ok: false, reason: 'invalid_selection' };
    if (!confirm) return { ok: false, reason: 'confirmation_required' };
    const retry = prior.retriedBy ? store.get(name, prior.retriedBy) : null;
    if (retry && !['queued', 'stopped'].includes(retry.status)) return { ok: false, reason: 'already_retried' };
    const switching = (prior.selection?.providerId ?? 'claude') !== selection.providerId;
    const result = submit(name, { prompt: userPrompt(prior), selection, newSession: true, parentId: id, limitRetry: true, manualChat: true,
      ...(switching ? { conversationId: prior.conversationId ?? prior.sessionId } : {}) });
    if (result.ok) {
      prior.continuedBy = result.run.id;
      store.save(prior);
      if (retry?.status === 'queued') stop(name, retry.id);
    }
    return result;
  }

  const notifyLimiter = createNotifyLimiter({ now: () => now().getTime() });
  // For server.js: handle = (bot, req) => handleCtl(bot, req, engine.ctlContext())
  const ctlContext = () => ({ managed: (n) => bots.get(n)?.preset === 'sre', editDefinition, definition: (n) => bots.get(n)?.schedule ?? [], dynamic, notify, notifyLimiter, now, tz: cfg.tz });

  return {
    reload, start, close, recover, health, tick: () => scheduler.tick(), routine,
    bots: botsList, bot, names: () => [...bots.keys()], errors: () => errors,
    submit, continueRun, providers: () => catalogView(catalog, cfg).map(provider => ({
      ...provider, limitedUntil: cooldowns.until(provider.quotaPoolId) ? new Date(cooldowns.until(provider.quotaPoolId)).toISOString() : null,
    })), mentionContext, edit, stop, markSeen, isPaused, dropWaiting, pausedAll, pause, unpause, pauseAll, unpauseAll,
    runView: (name, id) => view(store.get(name, id)),
    events, subscribe, notifications, notify, ctlContext, streamParser,
    projects: () => [...projects.values()].map(p => ({ id: p.id, name: p.name, hasIcon: !!iconFile(cfg, p) && fs.existsSync(iconFile(cfg, p)) })),
    projectIcon: (id) => iconFile(cfg, projects.get(id)),
    on, notices: () => (held() ? [`Usage limit reached; bots resume at ${hhmm(cooldowns.next())}.`] : []), botDef: (name) => bots.get(name) ?? null,
  };
}
