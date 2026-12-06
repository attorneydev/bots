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

export function memPct(meminfo) {
  const get = k => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1]);
  const total = get('MemTotal'), avail = get('MemAvailable');
  return total > 0 && avail >= 0 ? r1(clamp(100 * (total - avail) / total)) : 0;
}

const netTotals = text => {
  let rx = 0, tx = 0;
  for (const l of text.split('\n')) {
    const [name, rest] = l.split(':');
    if (rest === undefined || name.trim() === 'lo') continue;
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
  setInterval, clearInterval, now: Date.now,
});

export const createMonitorFeature = ({ cfg, deps = {} } = {}) => {
  const d = { ...realDeps(cfg), ...deps };
  const clients = new Set();
  let timer = null, prev = null;

  const sample = () => {
    const cur = { stat: d.stat(), net: d.netdev(), at: d.now() };
    const dt = prev ? (cur.at - prev.at) / 1000 : 0;
    const out = {
      cpu: prev ? cpuPct(prev.stat, cur.stat) : 0,
      mem: memPct(d.meminfo()),
      disk: d.disk(),
      ...(prev ? netBps(prev.net, cur.net, dt) : { rxBps: 0, txBps: 0 }),
      tempC: tempC(d.temps()),
    };
    prev = cur;
    return out;
  };
  const tick = () => {
    let msg;
    try { msg = `data: ${JSON.stringify(sample())}\n\n`; } catch (e) { console.error(`monitor sample failed: ${e.message}`); return; }
    for (const c of clients) c.res.write(msg);
  };
  const drop = c => {
    clients.delete(c);
    if (!clients.size && timer) { d.clearInterval(timer); timer = null; prev = null; }
  };

  return {
    name: 'monitor',
    route(ctx) {
      if (ctx.seg[0] !== 'monitor' || ctx.method !== 'GET' || ctx.seg.length !== 1) return false;
      const { req, res } = ctx;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      const c = { res };
      clients.add(c);
      req.on('close', () => drop(c));
      if (!timer) { prev = null; timer = d.setInterval(tick, 3000); try { tick(); } catch { /* logged inside */ } }
      else res.write(`data: ${JSON.stringify(sample())}\n\n`);
      return true;
    },
    close() {
      for (const c of clients) c.res.end();
      clients.clear();
      if (timer) { d.clearInterval(timer); timer = null; }
    },
  };
};
