import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { createRunStore } from '../lib/runs.js';
import { createRunner } from '../lib/runner.js';

const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise(r => setTimeout(r, 5)); };
const bot = { name: 'alpha', model: 'sonnet', effort: 'low', fallbackModel: null, timeoutMin: 5, preset: 'ops', instructions: 'Do things.' };
const line = o => JSON.stringify(o) + '\n';
const TEXT = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });
const RESULT = line({ type: 'result', subtype: 'success', is_error: false, result: 'all done', num_turns: 2, total_cost_usd: 0.5, session_id: 's1' });
const GONE = line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'x', num_turns: 0 });

function setup({ active = ['active', 'active'], runExit = { code: 0, stdout: '', stderr: '' }, onStart, onEvent } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
  const cfg = loadConfig({ BOTS_HOME: tmp, BOTS_DATA: path.join(tmp, 'data'), BOTS_SECRETS: path.join(tmp, 'sec'), BOTS_CTL: path.join(tmp, 'ctl') });
  fs.mkdirSync(path.join(cfg.ctlDir, bot.name), { recursive: true });
  const store = createRunStore(path.join(tmp, 'runs'));
  const calls = [];
  const queue = [...active];
  let streamFile;
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'systemd-run') {
      streamFile = args.find(a => a.startsWith('StandardOutput=file:')).slice('StandardOutput=file:'.length);
      onStart?.(streamFile);
      return runExit;
    }
    if (cmd === 'systemctl' && args[0] === 'is-active') return { code: 0, stdout: (queue.length ? queue.shift() : 'inactive') + '\n', stderr: '' };
    if (args[1] === 'stop') queue.length = 0; // unit goes inactive once stopped
    return { code: 0, stdout: '', stderr: '' };
  };
  const events = [];
  let finish;
  const done = new Promise(r => { finish = r; });
  const counter = { finishes: 0 };
  const runner = createRunner({
    cfg, store, exec,
    onEvent: (r, ev) => { events.push(ev); onEvent?.(r, ev); },
    onFinish: (r) => { counter.finishes++; finish(r); },
    pollMs: 5, checkMs: 10, stopGraceMs: 20,
  });
  const run = store.create({ bot: bot.name, trigger: 'chat', prompt: 'secret prompt text', sessionId: 'sess-1', resume: false });
  return { counter, tmp, cfg, store, calls, events, runner, run, done, stream: () => streamFile };
}

test('start pre-creates stream and err files owned by the server user, mode 0600', async () => {
  const t = setup({ active: [] });
  await t.runner.start(t.run, bot, 'common');
  await t.done;
  const p = t.store.paths(bot.name, t.run.id);
  for (const f of [p.stream, p.err]) {
    const st = fs.statSync(f);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(st.uid, process.getuid());
  }
});

test('start writes ctl files and calls systemd-run', async () => {
  const t = setup({ active: [] });
  await t.runner.start(t.run, bot, 'common <name>');
  await t.done;
  const d = path.join(t.cfg.ctlDir, bot.name);
  const policy = JSON.parse(fs.readFileSync(path.join(d, 'policy.json'), 'utf8'));
  assert.ok(policy.claudeMdExcludes);
  assert.match(fs.readFileSync(path.join(d, 'system.md'), 'utf8'), /alpha/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, 'mcp.json'), 'utf8')), { mcpServers: {} });
  assert.equal(fs.statSync(path.join(d, 'policy.json')).mode & 0o777, 0o640);
  const [sudo, first] = t.calls[0];
  assert.equal(sudo, t.cfg.sudo);
  assert.equal(first, 'systemd-run');
  assert.ok(!t.calls[0].some(a => a.includes('secret prompt text')));
});

test('streams events and finishes done', async () => {
  const t = setup({ onStart: f => {
    setTimeout(() => fs.appendFileSync(f, TEXT), 8);
    setTimeout(() => fs.appendFileSync(f, RESULT), 25);
  } });
  await t.runner.start(t.run, bot, 'c');
  assert.equal(t.run.status, 'running');
  const r = await t.done;
  assert.deepEqual(t.events.map(e => e.type), ['text', 'result']);
  assert.equal(r.status, 'done');
  assert.equal(r.resultText, 'all done');
  assert.equal(r.costUsd, 0.5);
  assert.equal(r.numTurns, 2);
  assert.ok(r.endedAt);
  assert.equal(t.store.get(bot.name, t.run.id).status, 'done');
  assert.deepEqual(t.runner.watching(), []);
});

test('multi-byte char split across reads is decoded correctly', async () => {
  const whole = Buffer.from(line({ type: 'assistant', message: { content: [{ type: 'text', text: 'ğüşç' }] } }));
  const cut = whole.indexOf(Buffer.from('ü')) + 1; // mid-character
  const t = setup({ active: ['active', 'active', 'active'], onStart: f => {
    setTimeout(() => fs.appendFileSync(f, whole.subarray(0, cut)), 2);
    setTimeout(() => fs.appendFileSync(f, whole.subarray(cut)), 12);
  } });
  await t.runner.start(t.run, bot, 'c');
  await t.done;
  assert.equal(t.events.find(e => e.type === 'text').text, 'ğüşç');
});

test('result without text stores empty resultText', async () => {
  const t = setup({ active: [], onStart: f => fs.appendFileSync(f, line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1 })) });
  await t.runner.start(t.run, bot, 'c');
  assert.equal((await t.done).resultText, '');
});

test('no result line -> interrupted', async () => {
  const t = setup({ active: ['active'], onStart: f => setTimeout(() => fs.appendFileSync(f, TEXT + '{"type":"assis'), 3) });
  await t.runner.start(t.run, bot, 'c');
  assert.equal((await t.done).status, 'interrupted');
});

test('gone result -> gone', async () => {
  const t = setup({ active: [], onStart: f => fs.appendFileSync(f, GONE) });
  await t.runner.start(t.run, bot, 'c');
  assert.equal((await t.done).status, 'gone');
});

test('systemd-run exit 1 -> error with stderr', async () => {
  const t = setup({ runExit: { code: 1, stdout: '', stderr: 'boom'.padEnd(600, 'x') } });
  await t.runner.start(t.run, bot, 'c');
  const r = await t.done;
  assert.equal(r.status, 'error');
  assert.equal(r.error.length, 500);
  assert.match(r.error, /^boom/);
  assert.deepEqual(t.runner.watching(), []);
});

test('stops the unit after the result line', async () => {
  const t = setup({ active: Array(8).fill('active'), onStart: f => fs.appendFileSync(f, RESULT) });
  await t.runner.start(t.run, bot, 'c');
  const r = await t.done;
  const stop = t.calls.find(c => c[1] === 'systemctl' && c[2] === 'stop');
  assert.ok(stop);
  assert.equal(stop[3], `${t.run.unit}.service`);
  assert.equal(r.status, 'done');
});

test('stop() without a result -> stopped', async () => {
  const t = setup({ active: Array(50).fill('active') });
  await t.runner.start(t.run, bot, 'c');
  await t.runner.stop(t.run);
  const r = await t.done;
  assert.equal(r.status, 'stopped');
  assert.ok(t.calls.some(c => c[2] === 'stop'));
});

const settle = ms => new Promise(r => setTimeout(r, ms));

test('stop() racing finalize and double adopt: onFinish exactly once', async () => {
  const t = setup({ active: Array(3).fill('active'), onStart: f => fs.appendFileSync(f, RESULT) });
  await t.runner.start(t.run, bot, 'c');
  t.runner.adopt(t.run); // already watched: no second watcher
  assert.deepEqual(t.runner.watching(), [t.run.id]);
  await t.runner.stop(t.run);
  await t.done;
  await settle(60);
  assert.equal(t.counter.finishes, 1);
});

test('adopt re-reads the stream from offset 0', async () => {
  const t = setup({ active: [] });
  const p = t.store.paths(bot.name, t.run.id);
  fs.writeFileSync(p.stream, TEXT + RESULT);
  t.run.unit = 'bots-alpha-x';
  t.runner.adopt(t.run);
  const r = await t.done;
  assert.deepEqual(t.events.map(e => e.type), ['text', 'result']);
  assert.equal(r.status, 'done');
  await settle(40);
  assert.equal(t.counter.finishes, 1);
});

test('onEvent throwing on one event does not lose later events or the result', async () => {
  const t = setup({ active: [], onStart: f => fs.appendFileSync(f, TEXT + RESULT), onEvent: (r, ev) => { if (ev.type === 'text') throw new Error('consumer bug'); } });
  const orig = console.error; console.error = () => {};
  try {
    await t.runner.start(t.run, bot, 'c');
    const r = await t.done;
    assert.equal(r.status, 'done');
    assert.equal(r.resultText, 'all done');
    assert.equal(t.counter.finishes, 1);
  } finally { console.error = orig; }
});

test('store.save failing in finalize still gives exactly one onFinish', async () => {
  const t = setup({ active: [], onStart: f => fs.appendFileSync(f, RESULT) });
  const orig = console.error; console.error = () => {};
  try {
    await t.runner.start(t.run, bot, 'c');
    t.store.save = () => { throw new Error('disk full'); };
    await t.done;
    await settle(40);
    assert.equal(t.counter.finishes, 1);
  } finally { console.error = orig; }
});

test('exec rejecting on systemd-run -> error, one onFinish, not watched', async () => {
  const t = setup();
  const runner = createRunner({ cfg: t.cfg, store: t.store, exec: async () => { throw new Error('spawn died'); },
    onEvent() {}, onFinish: () => { t.counter.finishes++; }, pollMs: 5, checkMs: 5 });
  await runner.start(t.run, bot, 'c');
  assert.equal(t.run.status, 'error');
  assert.match(t.run.error, /spawn died/);
  assert.equal(t.counter.finishes, 1);
  assert.deepEqual(runner.watching(), []);
});

test('systemctl spawn failure (code -1) does not finalize a live run', async () => {
  const t = setup({ active: [] });
  const base = t.calls;
  let n = 0;
  const run = t.run;
  const exec = async (cmd, args) => {
    if (args[0] === 'systemd-run') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'is-active') return n++ < 3 ? { code: -1, stdout: '', stderr: 'spawn' } : { code: 3, stdout: 'inactive\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createRunner({ cfg: t.cfg, store: t.store, exec, onEvent() {}, onFinish: () => { base.finished = n; }, pollMs: 5, checkMs: 5, stopGraceMs: 20 });
  await runner.start(run, bot, 'c');
  await settle(80);
  assert.ok(base.finished >= 4);
});

test('stop() during the systemd-run window stops the unit once it exists', async () => {
  const t = setup();
  let release;
  const gate = new Promise(r => { release = r; });
  const calls = [];
  const runner = createRunner({
    cfg: t.cfg, store: t.store, onEvent() {}, onFinish() {}, pollMs: 5, checkMs: 10, stopGraceMs: 20,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === 'systemd-run') { await gate; return { code: 0, stdout: '', stderr: '' }; }
      if (args[0] === 'is-active') return { code: 0, stdout: calls.some(c => c[2] === 'stop') ? 'inactive\n' : 'active\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const p = runner.start(t.run, bot, 'c');
  await settle(20);
  await runner.stop(t.run); // unit doesn't exist yet
  release();
  await p;
  await settle(20);
  const iRun = calls.findIndex(c => c[1] === 'systemd-run');
  assert.ok(calls.findIndex((c, i) => i > iRun && c[2] === 'stop') > iRun, 'systemctl stop issued after start');
  assert.equal(calls.filter(c => c[2] === 'stop').length, 2);
});

test('close stops polling and never finishes', async () => {
  const t = setup({ active: Array(100).fill('active') });
  await t.runner.start(t.run, bot, 'common');
  await new Promise(r => setTimeout(r, 30));
  t.runner.close();
  const n = t.calls.length;
  await new Promise(r => setTimeout(r, 60));
  assert.equal(t.calls.length, n);
  assert.equal(t.counter.finishes, 0);
});

test('a check that resolves inactive after close does not finalize', async () => {
  const t = setup({ active: [] });
  let release;
  const gate = new Promise(r => { release = r; });
  const calls = [];
  const exec = async (cmd, args) => {
    if (args[0] === 'is-active') { calls.push(1); await gate; return { code: 0, stdout: 'inactive\n', stderr: '' }; }
    return { code: 0, stdout: '', stderr: '' };
  };
  let finishes = 0;
  const r = (await import('../lib/runner.js')).createRunner({ cfg: t.cfg, store: t.store, exec, onEvent() {}, onFinish: () => { finishes++; }, pollMs: 5, checkMs: 10 });
  await r.start(t.run, bot, 'common');
  await until(() => calls.length > 0);
  r.close();
  release();
  await new Promise(x => setTimeout(x, 40));
  assert.equal(finishes, 0);
});

test('finalize records authFailed', async () => {
  const fx = fs.readFileSync(new URL('./fixtures/auth-fail.jsonl', import.meta.url), 'utf8');
  const t = setup({ onStart: f => setTimeout(() => fs.appendFileSync(f, fx), 8) });
  await t.runner.start(t.run, bot, 'c');
  const r = await t.done;
  assert.equal(r.authFailed, true);
  const ok = setup({ onStart: f => setTimeout(() => fs.appendFileSync(f, RESULT), 8) });
  await ok.runner.start(ok.run, bot, 'c');
  assert.equal((await ok.done).authFailed, false);
});

test('finalize records limited', async () => {
  const fx = fs.readFileSync(new URL('./fixtures/limit.jsonl', import.meta.url), 'utf8');
  const t = setup({ onStart: f => setTimeout(() => fs.appendFileSync(f, fx), 8) });
  await t.runner.start(t.run, bot, 'c');
  const r = await t.done;
  assert.equal(r.limited, true);
  assert.equal(r.status, 'error');
  assert.deepEqual(r.quota, { limited: true, resetAt: null });
});

test('finalize records a structured quota reset time', async () => {
  const reset = '2026-12-17T18:00:00.000Z';
  const fx = line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Date.parse(reset) / 1000 } })
    + fs.readFileSync(new URL('./fixtures/limit.jsonl', import.meta.url), 'utf8');
  const t = setup({ onStart: f => setTimeout(() => fs.appendFileSync(f, fx), 8) });
  await t.runner.start(t.run, bot, 'c');
  const r = await t.done;
  assert.equal(r.status, 'error');
  assert.equal(r.limited, true);
  assert.deepEqual(r.quota, { limited: true, resetAt: reset });
});

test('persisted unsupported provider fails before systemd-run', async () => {
  const t = setup({ active: [] });
  const run = t.store.create({ bot: bot.name, trigger: 'chat', prompt: 'x', sessionId: 's2', resume: false, selection: { providerId: 'codex', model: 'gpt-5-codex' } });
  await t.runner.start(run, bot, 'c');
  const r = await t.done;
  assert.equal(r.status, 'error');
  assert.match(r.error, /provider is not supported/);
  assert.equal(t.calls.length, 0);
  assert.equal(t.counter.finishes, 1);
});
