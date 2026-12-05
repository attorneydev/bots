import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { createRunStore } from '../lib/runs.js';
import { createRunner } from '../lib/runner.js';

const bot = { name: 'alpha', model: 'sonnet', effort: 'low', fallbackModel: null, timeoutMin: 5, preset: 'research', instructions: 'Do things.' };
const line = o => JSON.stringify(o) + '\n';
const TEXT = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });
const RESULT = line({ type: 'result', subtype: 'success', is_error: false, result: 'all done', num_turns: 2, total_cost_usd: 0.5, session_id: 's1' });
const GONE = line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'x', num_turns: 0 });

function setup({ active = ['active', 'active'], runExit = { code: 0, stdout: '', stderr: '' }, onStart } = {}) {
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
  const runner = createRunner({ cfg, store, exec, onEvent: (r, ev) => events.push(ev), onFinish: finish, pollMs: 5, checkMs: 10, stopGraceMs: 20 });
  const run = store.create({ bot: bot.name, trigger: 'chat', prompt: 'secret prompt text', sessionId: 'sess-1', resume: false });
  return { tmp, cfg, store, calls, events, runner, run, done, stream: () => streamFile };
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
