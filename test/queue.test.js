import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../lib/queue.js';

const bot = (name, o = {}) => ({ name, priority: false, maxRunsPerHour: 100, ...o });
function mk(maxParallel = 2, t = { v: 0 }) {
  const started = [];
  const q = createQueue({ maxParallel, start: (r) => started.push(r), now: () => t.v });
  return { q, started, t };
}

test('one running run per bot, rest wait in order', () => {
  const { q, started } = mk();
  const a = bot('a');
  assert.deepEqual(q.enqueue('a1', a), { ok: true });
  q.enqueue('a2', a);
  assert.deepEqual(started, ['a1']);
  assert.deepEqual(q.snapshot(), { running: ['a'], waiting: { a: 1 } });
  q.done('a');
  assert.deepEqual(started, ['a1', 'a2']);
  assert.equal(q.isBusy('a'), true);
  q.done('a');
  assert.equal(q.isBusy('a'), false);
});

test('global cap 2 with three bots', () => {
  const { q, started } = mk(2);
  q.enqueue('a1', bot('a'));
  q.enqueue('b1', bot('b'));
  q.enqueue('c1', bot('c'));
  assert.deepEqual(started, ['a1', 'b1']);
  assert.deepEqual(q.snapshot().waiting, { c: 1 });
  q.done('a');
  assert.deepEqual(started, ['a1', 'b1', 'c1']);
});

test('priority bot ignores and does not count toward the cap', () => {
  const { q, started } = mk(1);
  q.enqueue('a1', bot('a'));
  q.enqueue('p1', bot('p', { priority: true }));
  assert.deepEqual(started, ['a1', 'p1']);
  q.done('a');
  q.enqueue('b1', bot('b')); // p still running, cap still free
  assert.deepEqual(started, ['a1', 'p1', 'b1']);
});

test('6th waiting run is queue_full', () => {
  const { q } = mk();
  const a = bot('a');
  q.enqueue('r0', a);
  for (let i = 1; i <= 5; i++) assert.equal(q.enqueue('r' + i, a).ok, true);
  assert.deepEqual(q.enqueue('r6', a), { ok: false, reason: 'queue_full' });
});

test('breaker after maxRunsPerHour, recovers after 3600 s', () => {
  const { q, t } = mk();
  const a = bot('a', { maxRunsPerHour: 2 });
  assert.equal(q.enqueue('1', a).ok, true);
  t.v = 1000;
  assert.equal(q.enqueue('2', a).ok, true);
  t.v = 2000;
  assert.deepEqual(q.enqueue('3', a), { ok: false, reason: 'breaker' });
  t.v = 3600 * 1000; // first enqueue (t=0) aged out
  assert.equal(q.enqueue('4', a).ok, true);
});

test('FIFO across bots after done', () => {
  const { q, started } = mk(1);
  q.enqueue('a1', bot('a'));
  q.enqueue('b1', bot('b'));
  q.enqueue('c1', bot('c'));
  q.enqueue('a2', bot('a'));
  q.done('a');
  assert.deepEqual(started, ['a1', 'b1']);
  q.done('b');
  assert.deepEqual(started, ['a1', 'b1', 'c1']);
  q.done('c');
  assert.deepEqual(started, ['a1', 'b1', 'c1', 'a2']);
});

test('drop returns waiting runs of that bot only', () => {
  const { q } = mk(1);
  q.enqueue('a1', bot('a'));
  q.enqueue('a2', bot('a'));
  q.enqueue('a3', bot('a'));
  q.enqueue('b1', bot('b'));
  assert.deepEqual(q.drop('a'), ['a2', 'a3']);
  assert.deepEqual(q.snapshot().waiting, { b: 1 });
});

test('remove takes one waiting run out without touching the breaker or the order', () => {
  const { q, started } = mk(4);
  const a = bot('a', { maxRunsPerHour: 6 });
  const runs = [0, 1, 2, 3, 4].map((i) => ({ id: `r${i}` }));
  for (const r of runs) assert.deepEqual(q.enqueue(r, a), { ok: true });
  assert.equal(q.remove('r2'), true);
  assert.equal(q.remove('r2'), false);
  for (const id of ['r1', 'r3', 'r4']) { q.done('a'); assert.equal(started.at(-1).id, id); }
});

test('drop keeps runs the predicate protects', () => {
  const { q } = mk(1);
  q.enqueue('x', bot('x'));
  q.enqueue('a1', bot('a')); q.enqueue('a2', bot('a'));
  assert.deepEqual(q.drop('a', (r) => r === 'a1'), ['a2']);
  assert.deepEqual(q.snapshot().waiting, { a: 1 });
});

test('refusal reports breaker and queue_full without recording', () => {
  const { q } = mk(2);
  const a = bot('a', { maxRunsPerHour: 2 });
  for (let i = 0; i < 10; i++) assert.equal(q.refusal(a), null);
  assert.equal(q.enqueue('a1', a).ok, true);
  assert.equal(q.enqueue('a2', a).ok, true);
  assert.equal(q.refusal(a), 'breaker');
  const b = bot('b');
  for (let i = 0; i < 6; i++) q.enqueue(`b${i}`, b); // 1 running + 5 waiting
  assert.equal(q.refusal(b), 'queue_full');
});

test('canStart holds everything (priority too) until kick', () => {
  let ok = false;
  const started = [];
  const q = createQueue({ maxParallel: 2, start: (r) => started.push(r), canStart: () => ok });
  q.enqueue('a1', bot('a'));
  q.enqueue('p1', bot('p', { priority: true }));
  assert.deepEqual(started, []);
  q.kick();
  assert.deepEqual(started, []);
  ok = true;
  q.kick();
  assert.deepEqual(started, ['a1', 'p1']);
});

test('canStart is evaluated per run: a passing run starts during a hold', () => {
  const started = [];
  const q = createQueue({ maxParallel: 2, start: (r) => started.push(r), canStart: (r) => r === 'adopt' });
  q.enqueue('a1', bot('a'));
  q.enqueue('adopt', bot('b'));
  assert.deepEqual(started, ['adopt']);
});
