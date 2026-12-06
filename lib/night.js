import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sandboxProps } from './unit.js';

const MAX_PENDING = 5;
const KEEP_DONE = 20;
const LIVE = /^(active|activating|deactivating|reloading)$/;

export function createNightFeature({ cfg, engine, exec, now }) {
  const dir = path.join(cfg.serverDir, 'night');
  const fileOf = (bot) => path.join(dir, `${bot}.json`);
  let timer = null;
  let closed = false;
  let ticking = false;
  let busy = false; // one night job at a time on the whole machine
  const adopted = new Set(); // job ids found running after a restart, polled until their unit ends

  function load(bot) {
    try { const v = JSON.parse(fs.readFileSync(fileOf(bot), 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  function save(bot, jobs) {
    const done = jobs.filter((j) => j.status === 'done').slice(-KEEP_DONE);
    const keep = jobs.filter((j) => j.status !== 'done').concat(done);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${fileOf(bot)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(keep), { mode: 0o600 });
    fs.renameSync(tmp, fileOf(bot));
  }
  const bots = () => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch { return []; } };
  const hour = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: cfg.tz, hour: '2-digit', hourCycle: 'h23' }).format(now()));

  function finish(bot, id, exit) {
    const jobs = load(bot);
    const j = jobs.find((x) => x.id === id);
    if (!j || j.status === 'done') return;
    j.status = 'done';
    j.exit = exit;
    save(bot, jobs);
    engine.notify(bot, `Night job ${id} of ${bot} finished (exit ${exit}). Log: night/${id}.log`);
  }

  async function runJob(bot, j) {
    const data = `${cfg.data}/${bot}`;
    // --expand-environment=no: systemd would otherwise rewrite ${VAR} and $$ in the command before the shell sees it
    const argv = [
      'systemd-run', '--wait', '--collect', '--quiet', '--expand-environment=no', '--unit', j.unit, '--slice=agents.slice', `--uid=bot-${bot}`, `--gid=bot-${bot}`,
      ...[...sandboxProps({ bot: { name: bot }, cfg }), `WorkingDirectory=${data}`, 'Nice=15', 'CPUWeight=20', 'RuntimeMaxSec=14400'].flatMap((p) => ['-p', p]),
      ...[`HOME=${data}`, `PATH=${cfg.claudeBinDir}:${cfg.binDir}:/usr/bin:/bin`, 'LANG=C.UTF-8', `TZ=${cfg.tz}`].flatMap((e) => ['--setenv', e]),
      '--', '/bin/sh', '-c', 'mkdir -p night && exec >"night/$1.log" 2>&1 && eval "$2"', 'sh', j.id, j.command,
    ];
    const r = await exec(cfg.sudo, argv);
    if (closed) return; // shutdown killed the waiting client, not the unit: the next start adopts or closes the job
    finish(bot, j.id, r.code);
  }

  async function tick() {
    if (ticking || closed) return;
    ticking = true;
    try {
      for (const id of [...adopted]) {
        const [bot, jid] = id.split('/');
        const j = load(bot).find((x) => x.id === jid);
        const r = await exec('systemctl', ['is-active', `${j?.unit}.service`]);
        if (closed) return;
        // unknown state (spawn failure) counts as alive, but a unit cannot outlive RuntimeMaxSec (4 h) plus a margin
        const expired = j?.startedAt && now().getTime() - Date.parse(j.startedAt) > 14400_000 + 600_000;
        if (!expired && (r.code === -1 || LIVE.test(String(r.stdout).trim()))) continue;
        adopted.delete(id);
        finish(bot, jid, null);
      }
      if (busy || adopted.size) return;
      const h = hour();
      if (h < 1 || h >= 6) return;
      const pend = bots().flatMap((b) => load(b).filter((j) => j.status === 'pending').map((j) => ({ bot: b, j })))
        .sort((a, b) => (a.j.createdAt < b.j.createdAt ? -1 : a.j.createdAt > b.j.createdAt ? 1 : a.j.id < b.j.id ? -1 : 1));
      for (const { bot, j } of pend) {
        // a trashed bot, or one that is no longer ops, must not get its queued jobs run
        if (engine.botDef(bot)?.preset !== 'ops') { finish(bot, j.id, null); continue; }
        if (engine.isPaused(bot)) continue; // paused (or all paused): stays pending
        const jobs = load(bot);
        const cur = jobs.find((x) => x.id === j.id);
        cur.status = 'running';
        cur.unit = `bots-night-${bot}-${j.id}`;
        cur.startedAt = now().toISOString();
        save(bot, jobs);
        busy = true;
        runJob(bot, cur)
          .catch(() => { console.error(`night job ${j.id} failed to run`); try { finish(bot, j.id, -1); } catch { /* best effort */ } })
          .finally(() => { busy = false; });
        break;
      }
    } catch (e) { console.error(`night tick failed: ${e.message}`); } finally { ticking = false; }
  }

  async function start() {
    try {
      for (const bot of bots()) {
        for (const j of load(bot).filter((x) => x.status === 'running')) {
          let active = false;
          try {
            const r = await exec('systemctl', ['is-active', `${j.unit}.service`]);
            active = r.code === -1 || LIVE.test(String(r.stdout).trim()); // unknown counts as alive
          } catch { active = true; }
          if (active) adopted.add(`${bot}/${j.id}`); else finish(bot, j.id, null);
        }
      }
    } catch (e) { console.error(`night start failed: ${e.message}`); }
    timer = setInterval(tick, 60_000);
    timer.unref();
  }

  return {
    name: 'night',
    start,
    close() { closed = true; clearInterval(timer); },
    ctl: {
      night(bot, args, data) {
        const sub = Array.isArray(args) ? args[0] : undefined;
        if (sub === 'add') {
          if (engine.botDef(bot)?.preset !== 'ops') return { ok: false, error: 'night is only for ops bots' };
          const command = data && typeof data === 'object' && !Array.isArray(data) ? data.command : undefined;
          if (typeof command !== 'string' || command.length < 1 || command.length > 2000 || command.includes('\0')) return { ok: false, error: 'command must be 1-2000 characters without NUL' };
          const jobs = load(bot);
          if (jobs.filter((j) => j.status === 'pending').length >= MAX_PENDING) return { ok: false, error: `at most ${MAX_PENDING} pending night jobs` };
          const id = crypto.randomBytes(4).toString('hex');
          jobs.push({ id, command, status: 'pending', unit: null, exit: null, createdAt: now().toISOString() });
          save(bot, jobs);
          return { ok: true, id };
        }
        if (sub === 'list') return { ok: true, jobs: load(bot).filter((j) => j.status !== 'done') };
        return { ok: false, error: 'usage: night add|list' };
      },
    },
  };
}
