import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { cpuPct, memPct, netBps, tempC, createMonitorFeature } from '../lib/monitor.js';

const STAT1 = 'cpu  1000 0 500 8000 500 0 0 0 0 0\ncpu0 250 0 125 2000 125 0 0 0 0 0\nintr 1\n';
const STAT2 = 'cpu  1200 0 600 8100 600 0 0 0 0 0\ncpu0 300 0 150 2025 150 0 0 0 0 0\nintr 2\n';
const MEM = 'MemTotal:       40000000 kB\nMemFree:         1000000 kB\nMemAvailable:   30000000 kB\nBuffers: 1 kB\n';
const NET1 = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 99999 10 0 0 0 0 0 0 99999 10 0 0 0 0 0 0
enx9c69d3760cae: 1000 5 0 0 0 0 0 0 2000 5 0 0 0 0 0 0
tailscale0: 500 5 0 0 0 0 0 0 100 5 0 0 0 0 0 0
`;
const NET2 = NET1.replace('1000 5', '7000 5').replace('2000 5', '4000 5').replace('500 5', '1500 5').replace('99999 10', '199999 10');

test('cpuPct: busy share of the delta', () => {
  // total delta 600+... = 1200+600+8100+600 - (1000+500+8000+500) = 400+... computed: 10500-10000=500; idle delta 200 -> 60%
  assert.equal(cpuPct(STAT1, STAT2), 60);
  assert.equal(cpuPct(STAT1, STAT1), 0);
});
test('memPct uses MemAvailable', () => assert.equal(memPct(MEM), 25));
test('netBps sums all interfaces except lo', () => {
  assert.deepEqual(netBps(NET1, NET2, 2), { rxBps: 3500, txBps: 1000 });
  assert.deepEqual(netBps(NET2, NET1, 2), { rxBps: 0, txBps: 0 });
});
test('tempC prefers x86_pkg_temp, else max, else null', () => {
  assert.equal(tempC([{ type: 'acpitz', milli: 90000 }, { type: 'x86_pkg_temp', milli: 54000 }]), 54);
  assert.equal(tempC([{ type: 'a', milli: 40000 }, { type: 'b', milli: 61500 }]), 61.5);
  assert.equal(tempC([]), null);
});

function harness() {
  let n = 0, fn = null, clears = 0, started = 0;
  const f = createMonitorFeature({ cfg: {}, deps: {
    stat: () => (n++ % 2 ? STAT2 : STAT1), meminfo: () => MEM, netdev: () => NET1, temps: () => [{ type: 'x86_pkg_temp', milli: 50000 }],
    disk: () => 12.3, now: () => n * 3000,
    setInterval: cb => { fn = cb; started++; return 1; }, clearInterval: () => { clears++; fn = null; },
  } });
  const client = () => {
    const req = new EventEmitter(), out = []; let ended = false;
    const res = { writeHead: (c, h) => { out.headers = h; }, write: s => out.push(s), end: () => { ended = true; } };
    return { req, res, out, ended: () => ended };
  };
  return { f, client, started: () => started, clears: () => clears, fire: () => fn?.() };
}
const open = (f, c) => f.route({ seg: ['monitor'], method: 'GET', req: c.req, res: c.res });

test('ignores other routes', () => {
  const { f, client } = harness(); const c = client();
  assert.ok(!f.route({ seg: ['bots'], method: 'GET', req: c.req, res: c.res }));
});
test('timer starts with first client, stops with last; one timer for many', () => {
  const { f, client, started, clears, fire } = harness();
  const a = client(), b = client();
  assert.ok(open(f, a)); assert.ok(open(f, b));
  assert.equal(started(), 1);
  assert.equal(a.out.headers['content-type'], 'text/event-stream');
  fire();
  const last = JSON.parse(a.out.at(-1).replace(/^data: /, ''));
  assert.deepEqual(Object.keys(last), ['cpu', 'mem', 'disk', 'rxBps', 'txBps', 'tempC']);
  assert.equal(last.mem, 25); assert.equal(last.tempC, 50); assert.equal(last.disk, 12.3);
  a.req.emit('close'); assert.equal(clears(), 0);
  b.req.emit('close'); assert.equal(clears(), 1);
  open(f, client()); assert.equal(started(), 2);
});
test('close() ends every stream and stops the timer', () => {
  const { f, client, clears } = harness();
  const a = client(), b = client(); open(f, a); open(f, b);
  f.close();
  assert.ok(a.ended() && b.ended()); assert.equal(clears(), 1);
});
