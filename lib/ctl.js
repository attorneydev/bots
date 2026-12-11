import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseEntry, nextRun, localDate } from './schedule.js';

const MAX_LINE = 512 * 1024; // room for a 64 KB stdin of a command run, JSON-escaped
const MAX_SCHEDULES = 10;
const MAX_NOTIFY = 10;
const HOUR = 3600e3;
const NOT_FOUND = { ok: false, error: 'not found' };

// Sliding-window limiter owned by the engine; allow(bot) records a hit and returns whether it is within the limit.
export function createNotifyLimiter({ max = MAX_NOTIFY, windowMs = HOUR, now = Date.now } = {}) {
  const hits = new Map();
  return {
    allow(bot) {
      const t = now();
      const list = (hits.get(bot) || []).filter(x => t - x < windowMs);
      if (list.length >= max) { hits.set(bot, list); return false; }
      list.push(t);
      hits.set(bot, list);
      return true;
    },
  };
}

const hhmm = e => `${String(e.hour).padStart(2, '0')}:${String(e.minute).padStart(2, '0')}`;
const withNext = (e, ctx) => ({ ...e, next: nextRun(e, ctx.now(), ctx.tz) });

// bot.json keeps entries in the raw form (time "HH:MM"); the parsed form has hour/minute.
const raw = (e) => ({ freq: e.freq, time: hhmm(e), ...(e.day != null ? { day: e.day } : {}), prompt: e.prompt, ...(e.every ? { every: e.every, from: e.from } : {}), ...(e.paused ? { paused: true } : {}) });

// Merge an update into an old parsed entry. A new "every" re-anchors to today; "every 1" or another freq drops it.
function merged(old, data, ctx) {
  const m = { freq: old.freq, time: hhmm(old), day: old.day, prompt: old.prompt, paused: old.paused, every: old.every, from: old.from, ...data };
  if (data.every !== undefined && data.from === undefined) m.from = undefined;
  if (m.every === 1 || m.freq !== 'daily') { m.every = undefined; m.from = undefined; }
  return parseEntry(m, localDate(ctx.now(), ctx.tz));
}

function schedule(bot, args, data, ctx) {
  const [sub, id] = args;
  const mine = ctx.dynamic.get(bot);
  if (sub === 'list') {
    return {
      ok: true,
      schedules: [
        ...ctx.definition(bot).map((e, i) => withNext({ id: `d${i}`, source: 'definition', ...e }, ctx)),
        ...mine.map(e => withNext({ source: 'bot', ...e }, ctx)),
      ],
    };
  }
  if (ctx.managed?.(bot) && ['add', 'update', 'remove'].includes(sub)) return { ok: false, error: 'schedules of this bot are managed by the operator' };
  if (sub === 'add') {
    if (mine.length >= MAX_SCHEDULES) return { ok: false, error: `too many schedules (max ${MAX_SCHEDULES})` };
    const entry = parseEntry(data, localDate(ctx.now(), ctx.tz));
    const newId = crypto.randomBytes(4).toString('hex');
    ctx.dynamic.set(bot, [...mine, { id: newId, ...entry }]);
    return { ok: true, id: newId };
  }
  if (sub === 'update' || sub === 'remove') {
    if (typeof id === 'string' && /^d\d{1,2}$/.test(id)) { // an entry of bot.json
      const i = Number(id.slice(1)), old = ctx.definition(bot)[i];
      if (!old) return NOT_FOUND;
      const entry = sub === 'update' ? raw(merged(old, data, ctx)) : null;
      const r = ctx.editDefinition(bot, i, (list) => (entry ? list.map((e, j) => (j === i ? entry : e)) : list.filter((_, j) => j !== i)));
      return r.status === 200 ? { ok: true } : NOT_FOUND;
    }
    const i = typeof id === 'string' ? mine.findIndex(e => e.id === id) : -1;
    if (i < 0) return NOT_FOUND;
    if (sub === 'update') ctx.dynamic.set(bot, [...mine.slice(0, i), { id, ...merged(mine[i], data, ctx) }, ...mine.slice(i + 1)]);
    else ctx.dynamic.set(bot, mine.filter((_, j) => j !== i));
    return { ok: true };
  }
  return { ok: false, error: 'unknown command' };
}

// Log only a well-formed command name and a one-line, capped message: no bot-controlled free text, no journal injection.
function logFail(bot, req, e) {
  const cmd = typeof req?.cmd === 'string' && /^[a-z][a-z0-9-]{0,30}$/.test(req.cmd) ? req.cmd : '?';
  console.error(`ctl: ${bot} ${cmd} failed: ${String(e?.message).replace(/\s+/g, ' ').slice(0, 200)}`);
}

// ctx = {commands?:{cmd:(bot,args,data)=>result|Promise}, definition(bot), editDefinition(bot,i,change)=>{status}, dynamic:{get,set}, notify(bot,text), notifyLimiter:{allow(bot)}, now(), tz}
export function handleCtl(bot, req, ctx) {
  try {
    const args = Array.isArray(req?.args) ? req.args : [];
    const data = req?.data && typeof req.data === 'object' ? req.data : {};
    const custom = typeof req?.cmd === 'string' && Object.hasOwn(ctx.commands ?? {}, req.cmd) ? ctx.commands[req.cmd] : null;
    if (custom) return custom(bot, args, data, req.stdin);
    if (req?.cmd === 'schedule') return schedule(bot, args, data, ctx);
    if (req?.cmd === 'notify') {
      const text = data.text;
      if (typeof text !== 'string' || text.length < 1 || text.length > 500) return { ok: false, error: 'text must be 1-500 chars' };
      if (!ctx.notifyLimiter.allow(bot)) return { ok: false, error: 'rate limited' };
      ctx.notify(bot, text);
      return { ok: true };
    }
    return { ok: false, error: 'unknown command' };
  } catch (e) {
    if (!e.field) logFail(bot, req, e);
    return { ok: false, error: e.field ? `${e.field}: ${e.message}` : 'internal error' };
  }
}

function serve(bot, handle, timeoutMs, maxConnections) {
  const conns = new Set();
  const srv = net.createServer(c => {
    conns.add(c);
    let buf = '';
    let done = false;
    let got = false; // request line accepted: later bytes are ignored (no second dispatch, no buffer growth)
    // Absolute deadline for reading the request line only (trickling cannot extend it); handlers may run longer.
    let t = setTimeout(() => c.destroy(), timeoutMs);
    c.on('close', () => { clearTimeout(t); conns.delete(c); });
    // After the reply the peer has timeoutMs to close: a connection that never closes must not hold a slot forever.
    const reply = obj => { if (done) return; done = true; clearTimeout(t); t = setTimeout(() => c.destroy(), timeoutMs); c.end(JSON.stringify(obj) + '\n'); };
    c.setEncoding('utf8');
    c.on('error', () => {});
    c.on('data', d => {
      if (done || got) return;
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) { if (buf.length > MAX_LINE) reply({ ok: false, error: 'bad request' }); return; }
      if (nl > MAX_LINE) return reply({ ok: false, error: 'bad request' });
      const line = buf.slice(0, nl);
      got = true; buf = '';
      clearTimeout(t);
      let req;
      try { req = JSON.parse(line); } catch { return reply({ ok: false, error: 'bad request' }); }
      Promise.resolve().then(() => handle(bot, req)).then(reply, e => {
        logFail(bot, req, e);
        reply({ ok: false, error: 'internal error' });
      });
    });
  });
  srv.maxConnections = maxConnections;
  return { srv, conns };
}

// One server per bot; identity is the closure's `bot`, never anything in the request.
export function createCtlServer({ cfg, names, handle, timeoutMs = 5000, maxConnections = 4 }) {
  const servers = new Map();
  let pending = [];
  const track = (p) => { pending.push(p); p.finally(() => { pending = pending.filter(x => x !== p); }); }; // no unbounded growth
  const warned = new Set(); // log a missing bot dir once, not on every reload
  // libuv unlinks the socket path when the server handle closes, so no rmSync after close.
  const closeOne = ({ srv, conns }) => new Promise(r => {
    srv.close(() => r());
    for (const c of conns) c.destroy();
  });

  function open(name) {
    try {
      const dir = path.join(cfg.ctlDir, name);
      if (!fs.existsSync(dir)) {
        if (!warned.has(name)) { warned.add(name); console.log(`ctl: no dir for bot ${name}, skipped`); }
        return;
      }
      warned.delete(name);
      const sock = path.join(dir, 'bots.sock');
      fs.rmSync(sock, { force: true });
      const entry = serve(name, handle, timeoutMs, maxConnections);
      const { srv } = entry;
      srv.on('error', e => {
        console.log(`ctl: listen failed for ${name}: ${e.message}`);
        if (servers.get(name) === entry) servers.delete(name);
      });
      const old = process.umask(0o117); // socket born 0660; dir is setgid bot-<name>, so no chgrp
      try {
        track(new Promise(r => { srv.once('listening', r); srv.once('error', r); }));
        srv.listen(sock);
      } finally { process.umask(old); }
      servers.set(name, entry);
    } catch (e) {
      console.log(`ctl: cannot open ${name}: ${e.message}`);
    }
  }

  function sync(list) {
    const want = new Set(list);
    for (const [name, entry] of servers) {
      if (want.has(name)) continue;
      servers.delete(name);
      track(closeOne(entry));
    }
    for (const name of want) if (!servers.has(name)) open(name);
  }

  sync(names);
  return {
    sync,
    ready: async () => { const p = pending; pending = []; await Promise.all(p); },
    close: async () => { sync([]); const p = pending; pending = []; await Promise.all(p); },
  };
}
