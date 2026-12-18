import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { unitName, runArgv } from './unit.js';
import { providerInstance, selectionForRun } from './providers.js';
import { executableAdapter, streamAdapterForRun } from './providers/index.js';
import { subagents, toolCounts, lite } from './stream.js';

const LIVE = /^(active|activating|deactivating|reloading)$/;

function writeAtomic(file, data, mode) {
  fs.writeFileSync(`${file}.tmp`, data, { mode });
  fs.chmodSync(`${file}.tmp`, mode);
  fs.renameSync(`${file}.tmp`, file);
}

export function createRunner({ cfg, store, exec, onEvent, onFinish, prepare = async () => null, pollMs = 500, checkMs = 2000, stopGraceMs = 10_000, catalog = null }) {
  const watches = new Map(); // run.id -> { stopped }
  let closed = false;
  const catalogNow = () => (typeof catalog === 'function' ? catalog() : catalog);

  async function start(run, bot, common) {
    const dir = path.join(cfg.ctlDir, bot.name);
    const selection = selectionForRun(bot, run);
    const adapter = executableAdapter(selection, catalogNow());
    const provider = providerInstance(catalogNow(), selection.providerId);
    if (!adapter || !adapter.supportsPreset(bot.preset, provider) ||
        (adapter.isChatGPTPlan?.(provider) && bot.preset !== 'draft' && !run.manualChat)) {
      const msg = adapter ? `provider ${adapter.driver} does not support preset ${bot.preset}` : 'provider is not supported by the runner';
      run.status = 'error';
      run.error = msg.slice(0, 500);
      run.endedAt = new Date().toISOString();
      store.save(run);
      onFinish(run);
      return;
    }
    const project = adapter.driver === 'inference-broker' ? null : await prepare(bot);
    for (const f of adapter.controlFiles({ bot, common, project, cfg, provider })) {
      const file = path.join(dir, f.name);
      if (f.remove) fs.rmSync(file, { force: true });
      else writeAtomic(file, f.content, 0o640);
    }
    const files = store.paths(bot.name, run.id);
    // systemd opens `file:` without truncating and would create it root-owned (UMask=0077)
    for (const f of [files.stream, files.err]) fs.closeSync(fs.openSync(f, 'a', 0o600));
    run.driver = adapter.driver;
    run.unit = unitName(bot.name, new Date(), crypto.randomBytes(2).toString('hex'));
    run.status = 'running';
    run.startedAt = new Date().toISOString();
    store.save(run);
    watches.set(run.id, { stopped: false, active: false }); // so stop() during systemd-run is remembered
    let r;
    try { r = await exec(cfg.sudo, runArgv({ bot, run: { ...run, files }, cfg, project, catalog: catalogNow(), adapter })); }
    catch (e) { r = { code: -1, stderr: String(e?.message ?? e) }; }
    if (r.code !== 0) {
      watches.delete(run.id);
      run.status = 'error';
      run.error = String(r.stderr).slice(0, 500);
      run.endedAt = new Date().toISOString();
      store.save(run);
      onFinish(run);
      return;
    }
    // stop() ran before the unit existed: stop it now that it does
    if (watches.get(run.id)?.stopped) exec(cfg.sudo, ['systemctl', 'stop', `${run.unit}.service`]).catch(() => {});
    watch(run);
  }

  function watch(run) {
    if (closed) return; // start() was still awaiting systemd-run when close() ran
    const state = watches.get(run.id) ?? { stopped: false };
    if (state.active) return; // already watched: onFinish must fire once
    const adapter = streamAdapterForRun(run, catalogNow());
    if (!adapter) {
      watches.delete(run.id);
      try {
        run.status = 'error';
        run.error = 'provider is not supported by the runner';
        run.endedAt = new Date().toISOString();
        store.save(run);
      } catch (e) { console.error(`runner: unsupported provider save failed for ${run.id}: ${e.message}`); }
      finally { onFinish(run); }
      return;
    }
    const file = store.paths(run.bot, run.id).stream;
    const parser = adapter.createParser();
    const decoder = new StringDecoder('utf8');
    state.active = true;
    watches.set(run.id, state);
    const events = [];
    let offset = 0;
    let stopTimer = null;
    let finishing = false;
    let checking = false;

    const take = (evs) => {
      for (const ev of evs) {
        events.push(ev);
        if (ev.type === 'result') {
          run.resultText = ev.text ?? '';
          run.costUsd = ev.costUsd ?? null;
          run.numTurns = ev.numTurns ?? null;
          if (ev.sessionId) run.sessionId = ev.sessionId;
          // the process may outlive its result line; stop it if it lingers
          if (!finishing) stopTimer ??= setTimeout(() => {
            exec(cfg.sudo, ['systemctl', 'stop', `${run.unit}.service`]).catch(() => {});
          }, stopGraceMs);
        }
        try { onEvent(run, ev); } catch (e) { console.error(`runner: onEvent failed for ${run.id}: ${e.message}`); }
      }
    };
    const readNew = () => {
      let fd;
      try { fd = fs.openSync(file, 'r'); } catch { return; }
      try {
        const size = fs.fstatSync(fd).size;
        if (size <= offset) return;
        const buf = Buffer.alloc(size - offset);
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        offset += n;
        take(parser.push(decoder.write(buf.subarray(0, n))));
      } finally { fs.closeSync(fd); }
    };
    state.close = () => { finishing = true; clearInterval(poll); clearInterval(check); clearTimeout(stopTimer); };
    const poll = setInterval(() => { try { readNew(); } catch { /* retry next tick */ } }, pollMs);
    const check = setInterval(async () => {
      if (checking || finishing) return;
      checking = true;
      try {
        const r = await exec('systemctl', ['is-active', `${run.unit}.service`]);
        if (r.code === -1) return; // systemctl itself failed to spawn: state unknown
        if (!finishing && !closed && !LIVE.test(String(r.stdout).trim())) await finalize();
      } catch { /* retry next tick */ } finally { checking = false; }
    }, checkMs);

    async function finalize() {
      finishing = true;
      clearInterval(poll); clearInterval(check);
      watches.delete(run.id);
      try {
        readNew();
        take(parser.push(decoder.end()));
        take(parser.end());
      } catch (e) { console.error(`runner: finalize flush failed for ${run.id}: ${e.message}`); }
      finally {
        clearTimeout(stopTimer);
        try {
          const o = adapter.outcome(events);
          run.status = o.status === 'interrupted' && state.stopped ? 'stopped' : o.status;
          run.authFailed = o.authFailed;
          run.limited = o.limited;
          run.quota = o.quota ?? null;
          const subs = lite(subagents(events)); if (subs.length) run.subagents = subs; // the chat's compact row; old runs have none
          run.tools = toolCounts(events);
          run.endedAt = new Date().toISOString();
          store.save(run);
        } catch (e) { console.error(`runner: finalize save failed for ${run.id}: ${e.message}`); }
        finally { onFinish(run); }
      }
    }
  }

  async function stop(run) {
    const w = watches.get(run.id);
    if (w) w.stopped = true;
    await exec(cfg.sudo, ['systemctl', 'stop', `${run.unit}.service`]);
  }

  // Shutdown: stop all timers, finalize nothing (a unit still running is adopted again by recover()).
  function close() {
    closed = true;
    for (const w of watches.values()) w.close?.();
    watches.clear();
  }

  return { start, stop, close, adopt: watch, watching: () => [...watches.keys()] };
}
