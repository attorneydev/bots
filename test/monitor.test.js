import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { cpuPct, memPct, memGB, memTotalGB, netBps, tempC, createMonitorFeature } from '../lib/monitor.js';

// Captured from this host (/proc/stat first line, /proc/meminfo, /proc/net/dev); STAT2 is STAT1 plus a
// hand-set delta with non-zero guest columns (guest is already inside user/nice: must not count twice).
const STAT1 = 'cpu  8229872 2234626 2307120 154676710 60406 0 87670 0 0 0\ncpu0 1028978 274423 294429 19222309 7044 0 43898 0 0 0\nintr 1\n';
// delta: user+400 nice+0 system+100 idle+450 iowait+50 softirq+0 steal+0 guest+300 guest_nice+100 -> total 1000, idle 500
const STAT2 = 'cpu  8230272 2234626 2307220 154677160 60456 0 87670 0 300 100\ncpu0 1028978 274423 294429 19222309 7044 0 43898 0 0 0\nintr 2\n';
const MEM = 'MemTotal:       40805900 kB\nMemFree:         9941524 kB\nMemAvailable:   32329104 kB\nBuffers:          820504 kB\n';
const NET1 = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 28963634257 1624770    0    0    0     0          0         0 28963634257 1624770    0    0    0     0       0          0
enx9c69d3760cae: 19351403803 18698125    0    0    0     0          0         0 3989271559 8310301    0    0    0     0       0          0
  wlo1:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
docker0: 6307857   65573    0    0    0     0          0         0 355663024  249964    0  429    0     0       0          0
`;
const NET2 = NET1.replace('19351403803', '19351410803').replace('3989271559', '3989273559').replace('6307857 ', '6308857 ').replace('28963634257', '29963634257');

test('cpuPct: busy share of the delta, guest columns not double counted', () => {
  assert.equal(cpuPct(STAT1, STAT2), 50);
  assert.equal(cpuPct(STAT1, STAT1), 0);
});
test('memPct uses MemAvailable', () => assert.equal(memPct(MEM), 20.8));
test('memGB is used RAM in GiB; bad input is 0', () => { assert.ok(memGB(MEM) > 0); assert.equal(memGB(''), 0); assert.equal(memGB('MemTotal: 10 kB\nMemAvailable: 20 kB'), 0); assert.ok(memTotalGB(MEM) > memGB(MEM)); });
test('netBps sums physical interfaces only (not lo, docker*, veth*, br-*, tailscale*)', () => {
  // enx +7000/+2000 over 2 s; docker0 +1000 is virtual and ignored
  assert.deepEqual(netBps(NET1, NET2, 2), { rxBps: 3500, txBps: 1000 });
  const virt = ['veth1a', 'br-abc', 'tailscale0'].map(n => `${n}: 9000000 1 0 0 0 0 0 0 9000000 1 0 0 0 0 0 0\n`).join('');
  assert.deepEqual(netBps(NET1, NET2 + virt, 2), { rxBps: 3500, txBps: 1000 });
  assert.deepEqual(netBps(NET2, NET1, 2), { rxBps: 0, txBps: 0 });
});
test('tempC prefers x86_pkg_temp, else max, else null', () => {
  assert.equal(tempC([{ type: 'acpitz', milli: 90000 }, { type: 'x86_pkg_temp', milli: 54000 }]), 54);
  assert.equal(tempC([{ type: 'a', milli: 40000 }, { type: 'b', milli: 61500 }]), 61.5);
  assert.equal(tempC([]), null);
});

function harness(over = {}) {
  let n = 0, fn = null, clears = 0, started = 0, clock = 0;
  const early = [];
  const f = createMonitorFeature({ cfg: {}, deps: {
    stat: () => (n++ % 2 ? STAT2 : STAT1), meminfo: () => MEM, netdev: () => NET1, temps: () => [{ type: 'x86_pkg_temp', milli: 50000 }],
    disk: () => 12.3, now: () => (clock += 3000),
    setInterval: cb => { fn = cb; started++; return { unref() {} }; }, clearInterval: () => { clears++; fn = null; },
    setTimeout: cb => { early.push(cb); },
    ...over,
  } });
  const client = () => {
    const req = new EventEmitter(), out = []; let ended = false;
    const res = { writeHead: (c, h) => { out.status = c; out.headers = h; }, flushHeaders() {}, write: s => { out.push(s); return true; }, end: () => { ended = true; } };
    return { req, res, out, ended: () => ended };
  };
  const frames = c => c.out.filter(s => s.startsWith('data: ')).map(s => JSON.parse(s.slice(6)));
  return { f, client, frames, started: () => started, clears: () => clears, fire: () => fn?.(), early };
}
const open = (f, c) => f.route({ seg: ['monitor'], method: 'GET', req: c.req, res: c.res });

test('ignores other routes', () => {
  const { f, client } = harness(); const c = client();
  assert.ok(!f.route({ seg: ['bots'], method: 'GET', req: c.req, res: c.res }));
});
test('timer starts with first client, stops with last; fan-out to every client', () => {
  const { f, client, frames, started, clears, fire } = harness();
  const a = client(), b = client();
  assert.ok(open(f, a)); assert.ok(open(f, b));
  assert.equal(started(), 1);
  assert.equal(a.out.headers['content-type'], 'text/event-stream');
  assert.equal(frames(a).length, 0, 'no fabricated first frame before a delta exists');
  fire();
  for (const c of [a, b]) {
    const last = frames(c).at(-1);
    assert.deepEqual(Object.keys(last), ['cpu', 'mem', 'memGB', 'memTotalGB', 'disk', 'rxBps', 'txBps', 'tempC']);
    assert.equal(last.mem, 20.8); assert.equal(last.tempC, 50); assert.equal(last.disk, 12.3);
  }
  a.req.emit('close'); assert.equal(clears(), 0);
  b.req.emit('close'); assert.equal(clears(), 1);
  open(f, client()); assert.equal(started(), 2);
});
test('a joiner gets the cached frame and does not move the baseline', () => {
  const { f, client, frames, fire } = harness();
  const a = client(), b = client();
  open(f, a); fire();
  open(f, b);
  assert.deepEqual(frames(b), frames(a));
  fire();
  assert.equal(frames(a).length, 2);
});
test('a failing temps reader still yields a frame with tempC null; logged once', () => {
  const orig = console.error; const logs = []; console.error = m => logs.push(m);
  try {
    const { f, client, frames, fire } = harness({ temps: () => { throw new Error('ENOENT'); }, disk: () => { throw new Error('boom'); } });
    const a = client(); open(f, a); fire(); fire();
    assert.equal(frames(a).length, 2);
    assert.equal(frames(a)[0].tempC, null);
    assert.equal(frames(a)[0].disk, 0);
    assert.equal(logs.length, 2); // one per reader, not per tick
  } finally { console.error = orig; }
});
test('close() ends every stream, stops the timer and refuses later clients', () => {
  const { f, client, clears, started } = harness();
  const a = client(), b = client(); open(f, a); open(f, b);
  f.close();
  assert.ok(a.ended() && b.ended()); assert.equal(clears(), 1);
  const late = client(); open(f, late);
  assert.ok(late.ended()); assert.equal(late.out.status, 503); assert.equal(started(), 1);
});
test('a client that stopped reading is dropped', () => {
  const { f, client, clears, fire } = harness();
  const a = client(); open(f, a);
  a.res.writableLength = 1e6; a.res.destroy = () => {};
  fire();
  assert.equal(clears(), 1);
});
test('first frame comes early, once; not after the last client left', () => {
  const { f, client, frames, early } = harness();
  const a = client(); open(f, a);
  assert.equal(early.length, 1);
  early[0](); assert.equal(frames(a).length, 1);
  const b = client(); open(f, b); assert.equal(early.length, 1, 'only when the timer starts');
  a.req.emit('close'); b.req.emit('close');
  const c = client(); open(f, c); early[0](); // stale early tick of the old timer
  assert.equal(frames(c).length, 0);
});
