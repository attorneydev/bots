import fs from 'node:fs';

const r1 = n => Math.round(n * 10) / 10;
const clamp = n => Math.min(100, Math.max(0, n));

// /proc/stat "cpu" line: total = user..steal (guest is already inside user/nice), idle = idle + iowait.
const cpuTimes = text => {
  const f = text.split('\n').find(l => l.startsWith('cpu '))?.trim().split(/\s+/).slice(1, 9).map(Number) || [];
  return { total: f.reduce((a, b) => a + b, 0), idle: (f[3] || 0) + (f[4] || 0) };
};
export function cpuPct(prevStat, curStat) {
  const a = cpuTimes(prevStat), b = cpuTimes(curStat);
  const dt = b.total - a.total;
  return dt > 0 ? r1(clamp(100 * (1 - (b.idle - a.idle) / dt))) : 0;
}

const memKb = meminfo => {
  const get = k => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1]);
  const total = get('MemTotal'), avail = get('MemAvailable');
  return total > 0 && avail >= 0 && avail <= total ? { total, used: total - avail } : null;
};
export function memPct(meminfo) { const m = memKb(meminfo); return m ? r1(100 * m.used / m.total) : 0; }
// used RAM in GiB (MemTotal - MemAvailable), one decimal
export function memGB(meminfo) { const m = memKb(meminfo); return m ? r1(m.used / 1048576) : 0; }
export function memTotalGB(meminfo) { const m = memKb(meminfo); return m ? r1(m.total / 1048576) : 0; }

const netTotals = text => {
  let rx = 0, tx = 0;
  for (const l of text.split('\n')) {
    const [name, rest] = l.split(':');
    if (rest === undefined || /^(lo|docker|veth|br-|tailscale)/.test(name.trim())) continue; // virtual: traffic would count twice
    const f = rest.trim().split(/\s+/).map(Number);
    rx += f[0] || 0; tx += f[8] || 0;
  }
  return { rx, tx };
};
export function netBps(prev, cur, dtSec) {
  const a = netTotals(prev), b = netTotals(cur);
  if (!(dtSec > 0)) return { rxBps: 0, txBps: 0 };
  return { rxBps: Math.max(0, Math.round((b.rx - a.rx) / dtSec)), txBps: Math.max(0, Math.round((b.tx - a.tx) / dtSec)) };
}

// readings: [{ type, milli }] from thermal zones
export function tempC(readings) {
  const ok = (readings || []).filter(x => Number.isFinite(x?.milli));
  if (!ok.length) return null;
  const pkg = ok.find(x => x.type === 'x86_pkg_temp');
  return r1((pkg ? pkg.milli : Math.max(...ok.map(x => x.milli))) / 1000);
}

const THERMAL = '/sys/class/thermal';
const realDeps = cfg => ({
  stat: () => fs.readFileSync('/proc/stat', 'utf8'),
  meminfo: () => fs.readFileSync('/proc/meminfo', 'utf8'),
  netdev: () => fs.readFileSync('/proc/net/dev', 'utf8'),
  temps: () => fs.readdirSync(THERMAL).filter(d => d.startsWith('thermal_zone')).map(d => {
    try {
      return { type: fs.readFileSync(`${THERMAL}/${d}/type`, 'utf8').trim(), milli: Number(fs.readFileSync(`${THERMAL}/${d}/temp`, 'utf8')) };
    } catch { return null; }
  }).filter(Boolean),
  disk: () => { const s = fs.statfsSync(cfg.data); return s.blocks ? r1(clamp(100 * (1 - s.bavail / s.blocks))) : 0; },
  setInterval, clearInterval, setTimeout, now: Date.now,
});

const MAX_BUFFERED = 64 * 1024; // a client that stops reading is dropped past this

export const createMonitorFeature = ({ cfg, deps = {} } = {}) => {
  const d = { ...realDeps(cfg), ...deps };
  const clients = new Set();
  const failing = new Set();
  let timer = null, prev = null, last = null, closed = false;

  // A failing reader yields its fallback; it is logged once per failure episode, not per tick.
  const safe = (name, fn, fallback) => {
    try { const v = fn(); failing.delete(name); return v; } catch (e) {
      if (!failing.has(name)) { failing.add(name); console.error(`monitor ${name} failed: ${e.message}`); }
      return fallback;
    }
  };
  const read = () => ({ stat: safe('stat', d.stat, ''), net: safe('netdev', d.netdev, ''), at: d.now() });

  const sample = () => {
    const cur = read();
    const dt = (cur.at - prev.at) / 1000;
    const mi = safe('meminfo', d.meminfo, '');
    const out = {
      cpu: cpuPct(prev.stat, cur.stat),
      mem: memPct(mi),
      memGB: memGB(mi),
      memTotalGB: memTotalGB(mi),
      disk: safe('disk', d.disk, 0),
      ...netBps(prev.net, cur.net, dt),
      tempC: tempC(safe('temps', d.temps, [])),
    };
    prev = cur;
    return out;
  };
  const drop = c => {
    clients.delete(c);
    if (!clients.size && timer) { d.clearInterval(timer); timer = null; prev = null; last = null; }
  };
  const tick = () => {
    try {
      last = `data: ${JSON.stringify(sample())}\n\n`;
      for (const c of [...clients]) {
        if (c.res.destroyed || c.res.writableEnded || c.res.writableLength > MAX_BUFFERED) { c.res.destroy?.(); drop(c); continue; }
        c.res.write(last);
      }
    } catch (e) { console.error(`monitor tick failed: ${e.message}`); }
  };

  return {
    name: 'monitor',
    route(ctx) {
      if (ctx.seg[0] !== 'monitor' || ctx.method !== 'GET' || ctx.seg.length !== 1) return false;
      const { req, res } = ctx;
      res.writeHead(closed ? 503 : 200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      if (closed || res.destroyed) { res.end(); return true; }
      res.flushHeaders?.();
      res.write(': connected\n\n');
      const c = { res };
      clients.add(c);
      req.on('close', () => drop(c));
      if (last) res.write(last); // joiners never move the shared baseline
      if (!timer) {
        prev = read(); // first frame comes after one interval, when a real delta exists
        timer = d.setInterval(tick, 5000);
        timer.unref?.();
        const t = timer;
        d.setTimeout(() => { if (timer === t) tick(); }, 1000)?.unref?.(); // a first frame soon, so the chip is not blank for 5 s
      }
      return true;
    },
    close() {
      closed = true;
      for (const c of clients) c.res.end();
      clients.clear();
      if (timer) { d.clearInterval(timer); timer = null; }
    },
  };
};
