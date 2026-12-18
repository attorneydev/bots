import { parseEntry } from '../lib/schedule.js';
import { handleCtl } from '../lib/ctl.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { loadConfig } from '../lib/config.js';
import { createRunStore } from "../lib/runs.js";
import { createEngine } from '../lib/engine.js';

const line = o => JSON.stringify(o) + '\n';
const RESULT = line({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1, total_cost_usd: 0.1 });
const GONE = line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'x', num_turns: 0 });
const wait = (ms = 30) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 2000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(5); } };

const DEAD = new Set(); // shared by all engines of a test, so adopting engines see the same units
const ALL = [];
afterEach(async () => { for (const e of ALL.splice(0)) { e.engine.close(); for (const s of e.started) DEAD.add(s.unit); } await wait(80); });

function mk({ env = {}, bots = { alpha: {}, beta: {} }, tmp, now, onError, cfgOverrides } = {}) {
  tmp ??= fs.mkdtempSync(path.join(os.tmpdir(), 'engine-'));
  const home = path.join(tmp, 'home');
  for (const [n, extra] of Object.entries(bots)) {
    fs.mkdirSync(path.join(home, n), { recursive: true });
    fs.writeFileSync(path.join(home, n, 'bot.json'), JSON.stringify({ description: n, maxRunsPerHour: 60, ...extra }));
  }
  const cfg = { ...loadConfig({ BOTS_HOME: home, BOTS_DATA: path.join(tmp, 'data'), BOTS_SECRETS: path.join(tmp, 'sec'), BOTS_TZ: 'UTC', ...env }), ...cfgOverrides };
  for (const n of Object.keys(bots)) fs.mkdirSync(path.join(cfg.ctlDir, n), { recursive: true });
  const started = []; // {args, stream, unit}
  const dead = DEAD; // units reported inactive
  let runFail = null;
  const exec = async (cmd, args) => {
    if (args[0] === 'systemd-run') {
      if (runFail) return runFail;
      const stream = args.find(a => a.startsWith('StandardOutput=file:')).slice('StandardOutput=file:'.length);
      const unit = args.find(a => a.startsWith('--unit='))?.slice(7) ?? args[args.indexOf('--unit') + 1];
      started.push({ args, stream, unit });
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'is-active') {
      const u = args[1].replace(/\.service$/, '');
      return { code: 0, stdout: dead.has(u) ? 'inactive\n' : 'active\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const engine = createEngine({ cfg, exec, now, ...(onError && { onError }), runnerOpts: { pollMs: 5, checkMs: 10, stopGraceMs: 20 } });
  engine.reload();
  const finish = async (i, text = RESULT) => {
    const s = started[i];
    fs.appendFileSync(s.stream, text);
    dead.add(s.unit);
  };
  const status = (b, id) => engine.runView(b, id).status;
  const idleDone = async () => { for (let i = 0; i < started.length; i++) { dead.add(started[i].unit); } await wait(40); };
  const res = { tmp, cfg, engine, started, dead, finish, status, exec, idleDone, setFail: v => { runFail = v; } };
  ALL.push(res);
  return res;
}
const sessionArg = a => a.args[a.args.indexOf('--session-id') + 1];
const hasArg = (s, x) => s.args.includes(x);

test('chat creates a session and the next message resumes it', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '4' } });
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'hi' });
  assert.ok(a.ok); assert.equal(a.run.resume, false);
  await until(() => t.started.length === 1);
  await t.finish(0);
  await until(() => t.status('alpha', a.run.id) === 'done');
  const b = t.engine.submit('alpha', { trigger: 'chat', prompt: 'again' });
  assert.equal(b.run.resume, true);
  assert.equal(b.run.sessionId, a.run.sessionId);
  assert.equal(t.engine.bots().find(x => x.name === 'alpha').sessionId, a.run.sessionId);
  await until(() => t.started.length === 2);
  await t.idleDone();
});

test('second chat message resumes the same session', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'one' });
  const b = t.engine.submit('alpha', { trigger: 'chat', prompt: 'two' });
  await until(() => t.started.length === 1);
  assert.equal(t.status('alpha', b.run.id), 'queued');
  await t.finish(0);
  await until(() => t.started.length === 2);
  const rb = t.engine.runView('alpha', b.run.id);
  assert.equal(rb.resume, true);
  assert.equal(rb.sessionId, a.run.sessionId);
  await t.idleDone();
});

test('two chat messages queued behind a full global cap share one session', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '1' } });
  const x = t.engine.submit('alpha', { trigger: 'chat', prompt: 'busy' });
  const a = t.engine.submit('beta', { trigger: 'chat', prompt: '1' });
  const b = t.engine.submit('beta', { trigger: 'chat', prompt: '2' });
  assert.equal(a.run.sessionId, b.run.sessionId);
  assert.equal(a.run.resume, false);
  assert.equal(b.run.resume, true);
  await until(() => t.started.length === 1);
  await t.finish(0);
  await until(() => t.started.length === 2);
  await t.finish(1);
  await until(() => t.started.length === 3);
  await t.idleDone();
  assert.ok(x.ok);
});

test('replyTo resumes that run session; newSession starts fresh; foreign id is bad_reply', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '4' } });
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: '1' });
  const o = t.engine.submit('beta', { trigger: 'chat', prompt: 'other' });
  await until(() => t.started.length === 2);
  await t.finish(0);
  await until(() => t.status('alpha', a.run.id) === 'done');
  const r = t.engine.submit('alpha', { trigger: 'chat', prompt: 'r', replyTo: a.run.id });
  assert.equal(r.run.sessionId, a.run.sessionId); assert.equal(r.run.resume, true);
  const n = t.engine.submit('alpha', { trigger: 'chat', prompt: 'n', newSession: true });
  assert.notEqual(n.run.sessionId, a.run.sessionId); assert.equal(n.run.resume, false);
  assert.equal(t.engine.submit('alpha', { trigger: 'chat', prompt: 'x', replyTo: o.run.id }).reason, 'bad_reply');
  assert.equal(t.engine.submit('alpha', { trigger: 'chat', prompt: 'x', replyTo: 'nope' }).reason, 'bad_reply');
  assert.equal(t.engine.submit('nobody', { prompt: 'x' }).reason, 'unknown_bot');
  await t.idleDone();
});

test('gone retries once with a new session (and not twice)', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '4' } });
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'task one' });
  await until(() => t.started.length === 1);
  await t.finish(0, GONE);
  await until(() => t.started.length === 2);
  const retry = t.engine.bot('alpha').runs.find(r => r.parentId === a.run.id);
  assert.equal(retry.resume, false);
  assert.notEqual(retry.sessionId, a.run.sessionId);
  assert.equal(retry.trigger, 'chat');
  assert.equal(t.engine.bots().find(x => x.name === 'alpha').sessionId, retry.sessionId);
  await t.finish(1, GONE);
  await until(() => t.status('alpha', retry.id) === 'gone');
  await wait(60);
  assert.equal(t.started.length, 2);
  await t.idleDone();
});

test('a gone resume run retries with the root prompt', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '4' } });
  const root = t.engine.submit('alpha', { trigger: 'schedule', prompt: 'ROOT TASK' });
  await until(() => t.started.length === 1);
  // simulate a restart: new engine, dead unit without result -> resume run
  t.dead.add(t.started[0].unit);
  await wait(40);
  t.engine.close();
  const t2 = mk({ tmp: t.tmp, env: { BOTS_MAX_PARALLEL: '4' } });
  // the first engine may have finalized the record before close(); make it look unfinished
  const store = path.join(t.cfg.serverDir, 'runs', 'alpha', root.run.id + '.json');
  const rec = JSON.parse(fs.readFileSync(store, 'utf8'));
  rec.status = 'running'; rec.endedAt = null;
  fs.writeFileSync(store, JSON.stringify(rec));
  t2.dead.add(rec.unit);
  await t2.engine.recover();
  await until(() => t2.started.length === 1);
  const resumeRun = t2.engine.bot('alpha').runs.find(r => r.trigger === 'resume');
  assert.equal(resumeRun.resumes, 1);
  await t2.finish(0, GONE);
  await until(() => t2.started.length === 2);
  const retry = t2.engine.bot('alpha').runs.find(r => r.parentId === resumeRun.id);
  const prompt = fs.readFileSync(path.join(t.cfg.serverDir, 'runs', 'alpha', retry.id + '.prompt'), 'utf8');
  assert.equal(prompt, 'ROOT TASK');
  assert.equal(retry.trigger, 'resume');
  await t2.idleDone();
});

test('a crash between saving and creating the resume run does not resume twice', async () => {
  const t = mk();
  const run = t.engine.submit('alpha', { trigger: 'schedule', prompt: 'p' });
  await until(() => t.started.length === 1);
  t.engine.close();
  const t2 = mk({ tmp: t.tmp });
  const f = path.join(t.cfg.serverDir, 'runs', 'alpha', run.run.id + '.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  rec.status = 'running'; rec.resumedBy = '20260101-000000-abcd';
  fs.writeFileSync(f, JSON.stringify(rec));
  t2.dead.add(rec.unit);
  await t2.engine.recover();
  await wait(30);
  assert.equal(t2.started.length, 0);
  assert.equal(t2.engine.bot('alpha').runs.length, 1);
  await t.idleDone();
});

test('pause refuses submit and drops waiting runs; pauseAll survives a new engine', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '1' } });
  t.engine.submit('alpha', { trigger: 'chat', prompt: 'busy' });
  const w = t.engine.submit('beta', { trigger: 'chat', prompt: 'wait' });
  await until(() => t.started.length === 1);
  assert.equal(t.status('beta', w.run.id), 'queued');
  t.engine.pause('beta');
  assert.equal(t.status('beta', w.run.id), 'stopped');
  assert.equal(t.engine.submit('beta', { prompt: 'x' }).reason, 'paused');
  assert.equal(t.engine.bots().find(b => b.name === 'beta').status, 'paused');
  t.engine.unpause('beta');
  assert.ok(t.engine.submit('beta', { prompt: 'x' }).ok);
  t.engine.pauseAll();
  assert.equal(t.engine.submit('alpha', { prompt: 'x' }).reason, 'paused');
  const e2 = mk({ tmp: t.tmp });
  assert.equal(e2.engine.submit('alpha', { prompt: 'x' }).reason, 'paused');
  e2.engine.unpauseAll();
  assert.equal(e2.engine.submit('alpha', { prompt: 'x' }).ok, true);
  await t.idleDone(); await e2.idleDone();
});

test('recover adopts active unit', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'long' });
  await until(() => t.started.length === 1);
  t.engine.close();
  const t2 = mk({ tmp: t.tmp });
  const seen = [];
  await t2.engine.recover();
  const unsub = t2.engine.subscribe('alpha', a.run.id, ev => seen.push(ev.type));
  fs.appendFileSync(t.started[0].stream, line({ type: 'assistant', message: { content: [{ type: 'text', text: 'more' }] } }));
  await until(() => seen.includes('text'));
  assert.equal(t2.started.length, 0);
  assert.equal(t2.engine.bot('alpha').runs.length, 1);
  fs.appendFileSync(t.started[0].stream, RESULT);
  t.dead.add(t.started[0].unit); t2.dead.add(t.started[0].unit);
  await until(() => seen.includes('end'));
  unsub();
  assert.equal(t2.engine.runView('alpha', a.run.id).status, 'done');
  await t.idleDone();
});

test('recover resumes once', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'long' });
  await until(() => t.started.length === 1);
  t.engine.close();
  const t2 = mk({ tmp: t.tmp });
  t2.dead.add(t.started[0].unit);
  await t2.engine.recover();
  await until(() => t2.started.length === 1);
  const runs = t2.engine.bot('alpha').runs;
  assert.equal(runs.length, 2);
  const res = runs.find(r => r.trigger === 'resume');
  assert.equal(res.resumes, 1); assert.equal(res.resume, true);
  assert.equal(res.sessionId, a.run.sessionId); assert.equal(res.parentId, a.run.id);
  assert.equal(t2.engine.runView('alpha', a.run.id).status, 'interrupted');
  assert.equal(t2.engine.runView('alpha', a.run.id).resumedBy, res.id);
  t2.engine.close();
  const t3 = mk({ tmp: t.tmp });
  t3.dead.add(t2.started[0].unit);
  await t3.engine.recover();
  await wait(40);
  assert.equal(t3.started.length, 0);
  assert.equal(t3.engine.bot('alpha').runs.length, 2);
  assert.match(t3.engine.notifications({})[0].text, /interrupted and not resumed/);
  await t.idleDone(); await t2.idleDone();
});

test('scheduled runs use new sessions and skip paused bots', async () => {
  const sched = [{ freq: 'daily', time: '10:00', prompt: 'daily job' }];
  const now = () => new Date('2026-12-05T10:00:30Z');
  const t = mk({ bots: { alpha: { schedule: sched }, beta: { schedule: sched } }, now, env: { BOTS_MAX_PARALLEL: '4' } });
  t.engine.pause('beta');
  t.engine.tick();
  await until(() => t.started.length === 1);
  const runs = t.engine.bot('alpha').runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, 'schedule'); assert.equal(runs[0].resume, false);
  assert.equal(t.engine.bot('beta').runs.length, 0);
  assert.equal(t.engine.bots().find(b => b.name === 'alpha').sessionId, null);
  await t.idleDone();
});

test('runner.start rejection marks error, ends subscribers and frees the slot', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '1' } });
  fs.rmSync(path.join(t.cfg.ctlDir, 'alpha'), { recursive: true }); // runner write fails before systemd-run
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'x' });
  await until(() => t.status('alpha', a.run.id) === 'error');
  const b = t.engine.submit('beta', { trigger: 'chat', prompt: 'y' });
  await until(() => t.started.length === 1); // slot was freed
  assert.ok(b.ok);
  await t.idleDone();
});

test('notify never throws and notifications are listed newest first', () => {
  const t = mk();
  t.engine.notify('alpha', 'one'); t.engine.notify('alpha', 'two');
  assert.deepEqual(t.engine.notifications({ limit: 1 }).map(n => n.text), ['two']);
  fs.rmSync(t.cfg.serverDir, { recursive: true });
  assert.doesNotThrow(() => t.engine.notify('alpha', 'lost'));
});

test('engine.on fires for notify and finish, unsubscribes, and sync/async listener failures go to onError', async () => {
  const errs = [];
  const t = mk({ onError: e => errs.push(e.message) });
  const seen = [];
  const off = t.engine.on('notify', n => seen.push(['notify', n.bot, n.text]));
  t.engine.on('notify', () => { throw new Error('boom'); });
  t.engine.on('notify', async () => { throw new Error('async boom'); });
  t.engine.notify('alpha', 'one');
  await wait(20);
  assert.deepEqual(seen, [['notify', 'alpha', 'one']]);
  assert.deepEqual(errs, ['boom', 'async boom']);
  off();
  t.engine.notify('alpha', 'two');
  assert.equal(seen.length, 1);
  assert.deepEqual(t.engine.notices(), []);
  assert.equal(t.engine.botDef('alpha').name, 'alpha');
  assert.equal(t.engine.botDef('nope'), null);
  const fin = [];
  t.engine.on('finish', () => { throw new Error('finish boom'); }); // must not keep the slot busy
  t.engine.on('finish', r => fin.push(r));
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'hi' });
  await until(() => t.started.length === 1);
  await t.finish(0);
  await until(() => fin.length === 1);
  assert.equal(fin[0].id, a.run.id);
  assert.equal(fin[0].status, 'done');
  assert.ok(!('unit' in fin[0]));
  assert.ok(errs.includes('finish boom'));
  assert.notEqual(t.engine.bots().find(x => x.name === 'alpha').status, 'running'); // slot freed
  await t.idleDone();
});

test('a run finalized during recovery emits finish', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'hi' });
  await until(() => t.started.length === 1);
  const stream = t.started[0].stream;
  t.engine.close(); // the old process goes away; the unit ends while "down"
  fs.appendFileSync(stream, RESULT);
  t.dead.add(t.started[0].unit);
  const t2 = mk({ tmp: t.tmp });
  const fin = [];
  t2.engine.on('finish', r => fin.push(r));
  await t2.engine.recover();
  assert.deepEqual(fin.map(r => [r.id, r.status]), [[a.run.id, 'done']]);
});

test('reload tolerates a missing home dir', () => {
  const t = mk();
  fs.rmSync(path.join(t.tmp, 'home'), { recursive: true });
  t.engine.reload();
  assert.deepEqual(t.engine.names(), []);
  assert.equal(t.engine.errors().length, 1);
});

test('edit of a queued chat run rewrites prompt file and ctxLen; running or unknown is refused; cancel works', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '4' } });
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'one' });
  const b = t.engine.submit('alpha', { trigger: 'chat', prompt: 'two', context: 'OLDCTX' });
  await until(() => t.started.length === 1);
  const pf = id => fs.readFileSync(path.join(t.cfg.data, '_server', 'runs', 'alpha', id + '.prompt'), 'utf8');
  assert.equal(t.engine.edit('alpha', a.run.id, 'x').ok, false); // already running
  assert.deepEqual(t.engine.edit('alpha', 'nope', 'x'), { ok: false, reason: 'not_queued' });
  assert.equal(t.engine.edit('alpha', b.run.id, 'new', 'CTX').ok, true);
  assert.equal(pf(b.run.id), 'CTX\n\nnew');
  const v = t.engine.runView('alpha', b.run.id);
  assert.equal(v.prompt, 'new'); assert.equal(v.ctxLen, 5);
  t.engine.edit('alpha', b.run.id, 'plain');
  assert.equal(pf(b.run.id), 'plain'); assert.equal(t.engine.runView('alpha', b.run.id).ctxLen, 0);
  await t.finish(0);
  await until(() => t.started.length === 2);
  assert.equal(t.engine.runView('alpha', b.run.id).prompt, 'plain'); // the live object kept the edit through start
  const c = t.engine.submit('alpha', { trigger: 'chat', prompt: 'three' });
  assert.deepEqual(t.engine.stop('alpha', c.run.id), { ok: true }); // cancel a queued message
  assert.equal(t.status('alpha', c.run.id), 'stopped');
  await t.idleDone();
});

test('stop of a queued run keeps the others queued, in order, and does not use breaker slots', async () => {
  const t = mk({ bots: { alpha: { maxRunsPerHour: 6 }, beta: {} }, env: { BOTS_MAX_PARALLEL: '4' } });
  const runs = [0, 1, 2, 3, 4].map(i => t.engine.submit('alpha', { trigger: 'schedule', prompt: 'p' + i }));
  assert.ok(runs.every(r => r.ok));
  await until(() => t.started.length === 1);
  assert.deepEqual(t.engine.stop('alpha', runs[2].run.id), { ok: true });
  assert.equal(t.status('alpha', runs[2].run.id), 'stopped');
  for (const i of [1, 3, 4]) assert.equal(t.status('alpha', runs[i].run.id), 'queued');
  for (const i of [1, 3, 4]) {
    const n = t.started.length;
    await t.finish(n - 1);
    await until(() => t.started.length === n + 1);
    assert.equal(t.status('alpha', runs[i].run.id), 'running');
  }
  assert.equal(t.engine.stop('alpha', runs[2].run.id).ok, false);
  await t.idleDone();
});

test('a failing record save still frees the slot', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '1' } });
  fs.rmSync(path.join(t.cfg.ctlDir, 'alpha'), { recursive: true }); // runner.start rejects
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'x' });
  const dir = path.join(t.cfg.serverDir, 'runs', 'alpha');
  fs.chmodSync(dir, 0o500); // fail() cannot save
  const seen = [];
  const errs = [];
  t.engine.subscribe('alpha', a.run.id, ev => seen.push(ev.type));
  await wait(40);
  fs.chmodSync(dir, 0o700);
  const b = t.engine.submit('beta', { trigger: 'chat', prompt: 'y' });
  await until(() => t.started.length === 1);
  assert.ok(b.ok);
  assert.deepEqual(seen, ['end']);
  await t.idleDone();
});

test('recover respects pause: queued runs are stopped, interrupted runs are not resumed', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { trigger: 'schedule', prompt: 'p' });
  const q = t.engine.submit('alpha', { trigger: 'schedule', prompt: 'q' });
  await until(() => t.started.length === 1);
  t.engine.close();
  t.engine.pauseAll(); // drops the waiting run
  const f = path.join(t.cfg.serverDir, 'runs', 'alpha', q.run.id + '.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8')); rec.status = 'queued'; fs.writeFileSync(f, JSON.stringify(rec));
  const t2 = mk({ tmp: t.tmp });
  t2.dead.add(t.started[0].unit);
  await t2.engine.recover();
  await wait(30);
  assert.equal(t2.started.length, 0);
  assert.equal(t2.engine.runView('alpha', q.run.id).status, 'stopped');
  assert.equal(t2.engine.runView('alpha', a.run.id).status, 'interrupted');
  assert.equal(t2.engine.runView('alpha', a.run.id).resumedBy, null);
  assert.equal(t2.engine.bot('alpha').runs.length, 2);
  assert.match(t2.engine.notifications({})[0].text, /paused/);
});

test('pauseAll drops waiting runs and pausedAll reflects it; adopted runs are kept', async () => {
  const t = mk({ env: { BOTS_MAX_PARALLEL: '1' } });
  t.engine.submit('alpha', { trigger: 'chat', prompt: 'busy' });
  const w = t.engine.submit('beta', { trigger: 'chat', prompt: 'wait' });
  await until(() => t.started.length === 1);
  assert.equal(t.engine.pausedAll(), false);
  t.engine.pauseAll();
  assert.equal(t.engine.pausedAll(), true);
  assert.equal(t.status('beta', w.run.id), 'stopped');
  t.engine.unpauseAll();
  assert.equal(t.engine.pausedAll(), false);
  await t.idleDone();
});

test('recover links an existing unlinked resume child instead of creating another', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { trigger: 'schedule', prompt: 'p' });
  await until(() => t.started.length === 1);
  t.engine.close();
  const t2 = mk({ tmp: t.tmp });
  const child = path.join(t.cfg.serverDir, 'runs');
  // simulate the crash: child record exists (queued), parent still running without resumedBy
  const { createRunStore } = await import('../lib/runs.js');
  const c = createRunStore(child).create({ bot: 'alpha', trigger: 'resume', prompt: 'r', sessionId: a.run.sessionId, resume: true, parentId: a.run.id, resumes: 1 });
  t2.dead.add(t.started[0].unit);
  await t2.engine.recover();
  await until(() => t2.started.length === 1); // the child itself is re-enqueued
  assert.equal(t2.engine.bot('alpha').runs.length, 2);
  assert.equal(t2.engine.runView('alpha', a.run.id).resumedBy, c.id);
});

test('a bot-added schedule is shown with source "bot"', () => {
  const t = mk({ now: () => new Date('2026-12-05T08:00:00Z') });
  fs.writeFileSync(path.join(t.cfg.serverDir, 'schedules', 'alpha.json'), JSON.stringify([{ id: 's1', ...parseEntry({ freq: 'daily', time: '09:00', prompt: 'x' }) }]));
  const e = t.engine.bot('alpha').schedules.find(s => s.id === 's1');
  assert.equal(e.source, 'bot');
});

test('recover re-enqueues queued runs oldest first, not in readdir order', async () => {
  const t = mk();
  const store = createRunStore(path.join(t.cfg.serverDir, 'runs'));
  const a = store.create({ bot: 'alpha', trigger: 'chat', prompt: 'A', sessionId: 'sess-a', resume: false });
  const b = store.create({ bot: 'alpha', trigger: 'chat', prompt: 'B', sessionId: 'sess-a', resume: true });
  // make b sort first by id and (on tmpfs) list first, but be newer
  const [lo, hi] = [a.id, b.id].sort();
  for (const r of [a, b]) fs.rmSync(store.paths('alpha', r.id).record);
  const rec = (r, id, createdAt) => {
    store.save({ ...r, id, createdAt });
    fs.renameSync(store.paths('alpha', r.id).prompt, store.paths('alpha', id).prompt);
  };
  rec(a, hi, '2026-01-01T00:00:00.000Z');
  rec(b, lo, '2026-01-01T00:00:01.000Z');
  const t2 = mk({ tmp: t.tmp });
  await t2.engine.recover();
  await until(() => t2.started.length >= 1);
  assert.equal(t2.started[0].args.includes('--resume'), false, 'run a (--session-id) starts first');
  await t2.idleDone();
});

test('refused submits create no files', () => {
  const t = mk({ bots: { alpha: { maxRunsPerHour: 1 } } });
  assert.ok(t.engine.submit('alpha', { trigger: 'schedule', prompt: 'a' }).ok);
  assert.deepEqual(t.engine.submit('alpha', { trigger: 'schedule', prompt: 'b' }), { ok: false, reason: 'breaker' });
  const d = path.join(t.cfg.serverDir, 'runs', 'alpha');
  assert.equal(fs.readdirSync(d).filter(f => f.endsWith('.json')).length, 1);
});

test('close stops watchers: a unit that dies after close is not finalized', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { prompt: 'x' });
  await until(() => t.started.length === 1);
  t.engine.close();
  await t.finish(0, '');
  await wait(80);
  assert.equal(t.status('alpha', a.run.id), 'running');
});

test('close: a run submitted after close() is not started', async () => {
  const t = mk();
  t.engine.close();
  t.engine.submit('alpha', { prompt: 'x' });
  await wait(60);
  assert.equal(t.started.length, 0);
});

test('an interrupted run notifies', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { prompt: 'x' });
  await until(() => t.started.length === 1);
  await t.finish(0, '');
  await until(() => t.status('alpha', a.run.id) !== 'running');
  assert.equal(t.status('alpha', a.run.id), 'interrupted');
  const n = t.engine.notifications();
  assert.equal(n.length, 1);
  assert.match(n[0].text, new RegExp(`${a.run.id}.*not resumed`));
});

test('a refused scheduled submit notifies; owner chat is not limited by the breaker', () => {
  const t = mk({ bots: { alpha: { maxRunsPerHour: 1 } } });
  assert.ok(t.engine.submit('alpha', { trigger: 'schedule', prompt: 'a' }).ok);
  assert.ok(t.engine.submit('alpha', { trigger: 'chat', prompt: 'b' }).ok);
  assert.equal(t.engine.notifications().length, 0);
  assert.equal(t.engine.submit('alpha', { trigger: 'schedule', prompt: 'c' }).reason, 'breaker');
  const n = t.engine.notifications();
  assert.equal(n.length, 1);
  assert.equal(n[0].text, 'Scheduled run of alpha skipped: breaker.');
});

const AUTH = fs.readFileSync(new URL('./fixtures/auth-fail.jsonl', import.meta.url), 'utf8');

test('health authOk follows the latest decisive run and survives a new engine', async () => {
  const t = mk();
  const run = async (i, text) => {
    const r = t.engine.submit('alpha', { prompt: 'x' });
    await until(() => t.started.length === i + 1);
    await t.finish(i, text);
    await until(() => t.status('alpha', r.run.id) !== 'running');
    await wait(5); // distinct endedAt
  };
  assert.equal(t.engine.health().authOk, true);
  await run(0, AUTH);
  assert.equal(t.engine.health().authOk, false);
  assert.equal(mk({ tmp: t.tmp }).engine.health().authOk, false);
  await run(1, RESULT);
  assert.equal(t.engine.health().authOk, true);
  await run(2, '');
  assert.equal(t.engine.health().authOk, true);
});

test('health authOk stays false after an interrupted run and a non-auth error run', async () => {
  const t = mk();
  const run = async (i, text) => {
    const r = t.engine.submit('alpha', { prompt: 'x' });
    await until(() => t.started.length === i + 1);
    await t.finish(i, text);
    await until(() => t.status('alpha', r.run.id) !== 'running');
    await wait(5);
  };
  await run(0, AUTH);
  await run(1, '');
  await run(2, line({ type: 'result', subtype: 'success', is_error: true, result: 'Tool failed: HTTP 500', num_turns: 1 }));
  assert.equal(t.engine.health().authOk, false);
});

test('health reports running, queued and a fresh tick', async () => {
  let at = new Date('2026-12-06T10:00:00Z');
  const t = mk({ env: { BOTS_MAX_PARALLEL: '1' }, now: () => at });
  assert.equal(t.engine.health().ok, false);
  assert.equal(t.engine.health().lastTick, null);
  t.engine.tick();
  const h = t.engine.health();
  assert.equal(h.ok, true);
  assert.equal(h.lastTick, '2026-12-06T10:00:00.000Z');
  t.engine.submit('alpha', { prompt: 'a' });
  t.engine.submit('beta', { prompt: 'b' });
  const h2 = t.engine.health();
  assert.equal(h2.running, 1); assert.equal(h2.queued, 1);
  at = new Date('2026-12-06T10:05:00Z');
  assert.equal(t.engine.health().ok, false);
  await until(() => t.started.length === 1);
});

const LIMIT = fs.readFileSync(new URL('./fixtures/limit.jsonl', import.meta.url), 'utf8');

test('usage limit: status, one notice with a bot, hold, resume retry after the hold, no second retry', async () => {
  let at = new Date('2026-12-06T10:00:00Z');
  const t = mk({ env: { BOTS_LIMIT_HOLD_MIN: '30' }, now: () => at });
  const a = t.engine.submit('alpha', { prompt: 'x' });
  const b = t.engine.submit('beta', { prompt: 'y' });
  await until(() => t.started.length === 2);
  await t.finish(0, LIMIT);
  await until(() => t.status('alpha', a.run.id) === 'limited');
  at = new Date('2026-12-06T10:10:00Z');
  await t.finish(1, LIMIT); // a second limited run inside the hold: no second notice, hold not moved
  await until(() => t.status('beta', b.run.id) === 'limited');
  assert.equal(t.engine.health().limitedUntil, '2026-12-06T10:30:00.000Z');
  assert.deepEqual(t.engine.notices(), ["Usage limit reached; bots resume at 10:30."]);
  const notes = t.engine.notifications();
  assert.deepEqual(notes.map((n) => [n.bot, n.text]), [['alpha', 'Usage limit reached; bots wait until 10:30.']]);
  const retryId = t.engine.runView('alpha', a.run.id).retriedBy;
  await wait(60);
  assert.equal(t.started.length, 2);
  assert.equal(t.status('alpha', retryId), 'queued');
  // hold over (restart after the hold): the queued retry starts
  at = new Date('2026-12-06T10:31:00Z');
  const t2 = mk({ tmp: t.tmp, now: () => at });
  await t2.engine.start();
  await until(() => t2.started.length >= 1);
  assert.equal(t2.engine.health().limitedUntil, null);
  const r = t2.engine.runView('alpha', retryId);
  assert.equal(r.trigger, 'resume');
  assert.equal(r.prompt, 'You were stopped by a usage limit. Continue the task.');
  assert.equal(r.parentId, a.run.id);
  const s = t2.started.find((x) => x.args.includes('--resume') && x.args.includes(t2.engine.runView('alpha', a.run.id).sessionId));
  assert.ok(s);
  await t2.finish(t2.started.indexOf(s), LIMIT);
  await until(() => t2.status('alpha', retryId) === 'limited');
  assert.equal(t2.engine.runView('alpha', retryId).retriedBy, undefined);
});

test('a configured regional draft fallback starts during a Claude hold, while tools stay on Claude', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-'));
  const t = mk({ tmp, cfgOverrides: { current: path.join(tmp, 'opt') },
    bots: { alpha: { preset: 'draft', fallback: { providerId: 'regional', model: 'model' } }, beta: {} } });
  fs.mkdirSync(t.cfg.current, { recursive: true });
  fs.writeFileSync(path.join(t.cfg.current, 'inference-worker.mjs'), '');
  const dir = path.join(t.cfg.serverDir, 'provider-brokers');
  fs.mkdirSync(dir);
  const socket = path.join(dir, 'regional.sock');
  const server = net.createServer();
  server.listen(socket);
  await once(server, 'listening');
  try {
    fs.writeFileSync(t.cfg.providersFile, JSON.stringify({
      regional: { vendor: 'openai', driver: 'inference-broker', quotaPoolId: 'openai-eu',
        enabled: true, models: ['model'], launch: { region: 'eu' } },
    }));
    t.engine.reload();
    assert.equal(t.engine.providers().find(provider => provider.id === 'regional').status, 'ready');
    const bad = t.engine.submit('beta', { prompt: 'unsupported', selection: { providerId: 'regional', model: 'model' } });
    assert.equal(bad.reason, 'provider_unavailable');
    const a = t.engine.submit('alpha', { prompt: 'hello', context: 'do not forward this context' });
    assert.equal(a.ok, true);
    await until(() => t.started.length === 1);
    await t.finish(0, LIMIT);
    await until(() => t.started.length === 2);
    const previous = t.engine.runView('alpha', a.run.id);
    const alternate = t.engine.runView('alpha', previous.retriedBy);
    assert.equal(alternate.selection.providerId, 'regional');
    assert.equal(alternate.parentId, a.run.id);
    assert.equal(alternate.resume, false);
    assert.equal(alternate.prompt, 'hello');
    assert.notEqual(alternate.sessionId, a.run.sessionId);
    const { args } = t.started[1];
    assert.ok(args.includes('RestrictAddressFamilies=AF_UNIX'));
    assert.ok(args.includes('PrivateNetwork=yes'));
    assert.ok(args.includes(`BindReadOnlyPaths=${socket}:/run/bots-inference.sock`));
    assert.ok(!args.some(arg => arg.startsWith('LoadCredential=')));
    const waiting = t.engine.submit('beta', { prompt: 'hold' });
    assert.equal(waiting.run.status, 'queued');
    await t.finish(1);
    await until(() => t.status('alpha', alternate.id) === 'done');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('provider switching carries the conversation into a fresh session and keeps the selected route', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  const t = mk({ tmp, cfgOverrides: { current: path.join(tmp, 'opt') }, bots: { alpha: { preset: 'draft' } } });
  fs.writeFileSync(path.join(t.tmp, 'home', '_common.md'), 'SHARED INSTRUCTION');
  fs.writeFileSync(path.join(t.tmp, 'home', 'alpha', 'CLAUDE.md'), 'BOT INSTRUCTION');
  fs.mkdirSync(t.cfg.current, { recursive: true });
  fs.writeFileSync(path.join(t.cfg.current, 'inference-worker.mjs'), '');
  const dir = path.join(t.cfg.serverDir, 'provider-brokers');
  fs.mkdirSync(dir);
  const server = net.createServer();
  server.listen(path.join(dir, 'regional.sock'));
  await once(server, 'listening');
  try {
    fs.writeFileSync(t.cfg.providersFile, JSON.stringify({
      regional: { vendor: 'openai', driver: 'inference-broker', quotaPoolId: 'openai-eu',
        enabled: true, models: ['model'], launch: { region: 'eu' } },
    }));
    t.engine.reload();
    const first = t.engine.submit('alpha', {
      prompt: 'Remember the project deadline.\n\nAttached (read with the Read tool; deleted after 7 days, copy what you need to keep):\n- /old-provider/file',
      context: 'Other bot context',
    });
    await until(() => t.started.length === 1);
    await t.finish(0, line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Private tool response' }] } }) + RESULT);
    await until(() => t.status('alpha', first.run.id) === 'done');

    const second = t.engine.submit('alpha', { prompt: 'What did we decide?', selection: { providerId: 'regional', model: 'model' } });
    assert.ok(second.ok);
    assert.equal(second.run.resume, false);
    assert.equal(second.run.conversationId, first.run.conversationId);
    assert.notEqual(second.run.sessionId, first.run.sessionId);
    await until(() => t.started.length === 2);
    const prompt = t.started[1].args.find(a => a.startsWith('StandardInput=file:')).slice('StandardInput=file:'.length);
    const replay = fs.readFileSync(prompt, 'utf8');
    assert.match(replay, /\[Historical user; user_message; run=[^\]]+\]\nRemember the project deadline\./);
    assert.match(replay, /\[Historical assistant; assistant_message; run=[^\]]+\]\nok/);
    assert.ok(replay.endsWith('What did we decide?'));
    assert.doesNotMatch(replay, /Private tool response|Other bot context|old-provider/);
    const system = fs.readFileSync(path.join(t.cfg.ctlDir, 'alpha', 'system.md'), 'utf8');
    assert.match(system, /SHARED INSTRUCTION/);
    assert.match(system, /BOT INSTRUCTION/);
    await t.finish(1);
    await until(() => t.status('alpha', second.run.id) === 'done');

    const third = t.engine.submit('alpha', { prompt: 'And the next milestone?' });
    assert.equal(third.run.selection.providerId, 'regional');
    assert.equal(third.run.conversationId, first.run.conversationId);
    await until(() => t.started.length === 3);
    await t.finish(2);
    await until(() => t.status('alpha', third.run.id) === 'done');

    const back = t.engine.submit('alpha', { prompt: 'Back to Claude', replyTo: third.run.id,
      selection: { providerId: 'claude', model: 'sonnet' } });
    assert.ok(back.ok);
    assert.equal(back.run.resume, false);
    assert.equal(back.run.conversationId, first.run.conversationId);
    await until(() => t.started.length === 4);
    const backPrompt = t.started[3].args.find(a => a.startsWith('StandardInput=file:')).slice('StandardInput=file:'.length);
    assert.match(fs.readFileSync(backPrompt, 'utf8'), /And the next milestone/);
    const fresh = t.engine.submit('alpha', { prompt: 'Unrelated', newSession: true });
    assert.notEqual(fresh.run.conversationId, first.run.conversationId);
    assert.ok(!fresh.run.handoff);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('manual continuation requires confirmation and links a fresh session once', async () => {
  const t = mk();
  const a = t.engine.submit('alpha', { prompt: 'task', context: 'private context' });
  await until(() => t.started.length === 1);
  await t.finish(0, LIMIT);
  await until(() => t.engine.runView('alpha', a.run.id).retriedBy);
  const selection = { providerId: 'claude', model: 'sonnet' };
  assert.equal(t.engine.continueRun('alpha', a.run.id, { selection }).reason, 'confirmation_required');
  const b = t.engine.continueRun('alpha', a.run.id, { selection, confirm: true });
  assert.equal(b.ok, true);
  assert.equal(b.run.parentId, a.run.id);
  assert.equal(b.run.resume, false);
  assert.notEqual(b.run.sessionId, a.run.sessionId);
  assert.equal(b.run.prompt, 'task');
  const parent = t.engine.runView('alpha', a.run.id);
  assert.equal(parent.continuedBy, b.run.id);
  assert.equal(t.status('alpha', parent.retriedBy), 'stopped');
  assert.equal(t.engine.continueRun('alpha', a.run.id, { selection, confirm: true }).reason, 'bad_run');
});

test('usage limit: no retry for a bot paused before the finish', async () => {
  const t = mk({ now: () => new Date('2026-12-06T10:00:00Z') });
  const run = t.engine.submit('alpha', { prompt: 'x' });
  await until(() => t.started.length === 1);
  t.engine.pause('alpha');
  await t.finish(0, LIMIT);
  await until(() => t.status('alpha', run.run.id) === 'limited');
  assert.equal(t.engine.runView('alpha', run.run.id).retriedBy, undefined);
});

test('usage limit: hold from limit.json ends by its own timer after a restart (real clock)', async () => {
  const t = mk();
  fs.mkdirSync(t.cfg.serverDir, { recursive: true });
  fs.writeFileSync(path.join(t.cfg.serverDir, 'limit.json'), JSON.stringify({ until: new Date(Date.now() + 300).toISOString() }));
  const h = mk({ tmp: t.tmp });
  assert.ok(h.engine.health().limitedUntil);
  await h.engine.start();
  const a = h.engine.submit('alpha', { prompt: 'x' });
  await wait(150);
  assert.equal(h.started.length, 0);
  await until(() => h.started.length === 1, 1500);
  assert.equal(h.status('alpha', a.run.id), 'running');
});

test('usage limit: garbage or far-future limit.json is bounded', () => {
  const t = mk({ env: { BOTS_LIMIT_HOLD_MIN: '30' }, now: () => new Date('2026-12-06T10:00:00Z') });
  const f = path.join(t.cfg.serverDir, 'limit.json');
  fs.writeFileSync(f, 'null');
  assert.equal(mk({ tmp: t.tmp, now: () => new Date('2026-12-06T10:00:00Z') }).engine.health().limitedUntil, null);
  fs.writeFileSync(f, JSON.stringify({ until: '2099-01-01T00:00:00Z' }));
  assert.equal(mk({ tmp: t.tmp, now: () => new Date('2026-12-06T10:00:00Z') }).engine.health().limitedUntil, '2026-12-06T10:30:00.000Z');
});

test('usage limit: a failing record save still frees the slot, notifies and holds', async () => {
  const errs = [];
  const t = mk({ env: { BOTS_MAX_PARALLEL: '1' }, onError: (e) => errs.push(e), now: () => new Date('2026-12-06T10:00:00Z') });
  const a = t.engine.submit('alpha', { prompt: 'x' });
  await until(() => t.started.length === 1);
  fs.mkdirSync(path.join(t.cfg.serverDir, 'cooldowns.json')); // the hold file cannot be written
  const seen = [];
  t.engine.subscribe('alpha', a.run.id, (ev) => seen.push(ev.type));
  await t.finish(0, LIMIT);
  await until(() => seen.includes('end'));
  assert.ok(errs.length >= 1);
  assert.ok(t.engine.health().limitedUntil);
  assert.equal(t.engine.notifications().length, 1);
  assert.equal(t.engine.bots().find((x) => x.name === 'alpha').status !== 'running', true);
});

test('usage limit: a retry chain through a gone retry is bounded', async () => {
  let at = new Date('2026-12-06T10:00:00Z');
  const t = mk({ now: () => at });
  const r0 = t.engine.submit('alpha', { prompt: 'x' });
  await until(() => t.started.length === 1);
  await t.finish(0, LIMIT);
  await until(() => t.engine.runView('alpha', r0.run.id).retriedBy);
  const r1 = t.engine.runView('alpha', r0.run.id).retriedBy;
  at = new Date('2026-12-06T10:31:00Z');
  const t2 = mk({ tmp: t.tmp, now: () => at });
  await t2.engine.start();
  await until(() => t2.started.length === 1);
  await t2.finish(0, GONE); // the retry's session is gone: retryGone makes a fresh run
  await until(() => t2.engine.runView('alpha', r1).retriedBy && t2.started.length === 2);
  const r2 = t2.engine.runView('alpha', r1).retriedBy;
  assert.equal(t2.engine.runView('alpha', r2).limitRetry, true);
  await t2.finish(1, LIMIT);
  await until(() => t2.status('alpha', r2) === 'limited');
  await wait(40);
  assert.equal(t2.engine.runView('alpha', r2).retriedBy, undefined);
  assert.equal(t2.started.length, 2);
});

test('usage limit: hold written by a real limited run survives a restart', async () => {
  let at = new Date('2026-12-06T10:00:00Z');
  const t = mk({ now: () => at });
  const a = t.engine.submit('alpha', { prompt: 'x' });
  await until(() => t.started.length === 1);
  await t.finish(0, LIMIT);
  await until(() => t.status('alpha', a.run.id) === 'limited');
  const until1 = t.engine.health().limitedUntil;
  assert.ok(until1);
  at = new Date('2026-12-06T10:10:00Z');
  const t2 = mk({ tmp: t.tmp, now: () => at });
  assert.equal(t2.engine.health().limitedUntil, until1);
  await t2.engine.start();
  t2.engine.submit('beta', { prompt: 'y' });
  await wait(80);
  assert.equal(t2.started.length, 0);
  assert.equal(t2.engine.bots().find((x) => x.name === 'beta').status, 'queued');
  at = new Date('2026-12-06T10:31:00Z');
  const t3 = mk({ tmp: t.tmp, now: () => at });
  await t3.engine.start();
  await until(() => t3.started.length >= 1);
  assert.equal(t3.engine.health().limitedUntil, null);
});

test('an sre bot ignores bot-added schedules already on disk', () => {
  const t = mk({ now: () => new Date('2026-12-05T08:00:00Z'), bots: { alpha: {}, oncall: { preset: 'sre' } } });
  const entry = JSON.stringify([{ id: 's1', ...parseEntry({ freq: 'daily', time: '09:00', prompt: 'x' }) }]);
  for (const n of ['alpha', 'oncall']) fs.writeFileSync(path.join(t.cfg.serverDir, 'schedules', `${n}.json`), entry);
  assert.equal(t.engine.bot('alpha').schedules.length, 1);
  assert.equal(t.engine.bot('oncall').schedules.length, 0);
});

test('routines: pause skips the run, resume and delete; bot.json and bot-added entries; sre refused', async () => {
  const sched = [{ freq: 'daily', time: '10:00', prompt: 'daily job' }, { freq: 'daily', time: '12:00', prompt: 'noon' }];
  const now = () => new Date('2026-12-05T10:00:30Z');
  const t = mk({ bots: { alpha: { schedule: sched }, ops: { preset: 'sre', schedule: sched } }, now });
  const file = path.join(t.cfg.home, 'alpha', 'bot.json');
  const def = () => JSON.parse(fs.readFileSync(file, 'utf8')).schedule;
  assert.deepEqual(t.engine.bot('alpha').schedules.map(s => s['key']), ['d0', 'd1']);
  assert.equal(t.engine.routine('alpha', 'd0', 'pause').status, 200);
  assert.equal(def()[0].paused, true);
  const s0 = t.engine.bot('alpha').schedules[0];
  assert.equal(s0.paused, true); assert.equal(s0.next, null);
  t.engine.tick(); await wait(40);
  assert.equal(t.engine.bot('alpha').runs.length, 0, 'a paused routine does not run');
  assert.equal(t.engine.bot('ops').runs.length, 1, 'the same routine of another bot still runs');
  assert.equal(t.engine.routine('alpha', 'd0', 'resume').status, 200);
  assert.equal(def()[0].paused, undefined);
  assert.equal(t.engine.routine('alpha', 'd1', 'delete').status, 200);
  assert.deepEqual(def().map(e => e.prompt), ['daily job']);
  const dyn = t.engine.ctlContext().dynamic;
  dyn.set('alpha', [{ id: 'ab12', freq: 'hourly', hour: 0, minute: 15, day: null, prompt: 'p' }]);
  assert.equal(t.engine.routine('alpha', 'ab12', 'pause').status, 200);
  assert.equal(dyn.get('alpha')[0].paused, true);
  assert.equal(t.engine.routine('alpha', 'ab12', 'delete').status, 200);
  assert.deepEqual(dyn.get('alpha'), []);
  assert.equal(t.engine.routine('alpha', 'd9', 'pause').status, 404);
  assert.equal(t.engine.routine('alpha', 'nope', 'pause').status, 404);
  assert.equal(t.engine.routine('alpha', 'd0', 'explode').status, 400);
  assert.equal(t.engine.routine('ops', 'd0', 'delete').status, 403);
  assert.equal(t.engine.routine('ghost', 'd0', 'delete').status, 404);
  await t.idleDone();
});

test('seen: starts with everything read, markSeen moves one bot', async () => {
  const t = mk();
  const first = t.engine.bot('alpha').bot.seenAt;
  assert.ok(first && t.engine.bot('beta').bot.seenAt === first);
  await wait(5);
  t.engine.markSeen('alpha');
  assert.ok(t.engine.bot('alpha').bot.seenAt > first);
  assert.equal(t.engine.bot('beta').bot.seenAt, first);
});

test('a bot changes a bot.json routine through ctl: every 3 days, bot.json rewritten, next run 3 days on', async () => {
  const t = mk({ bots: { alpha: { schedule: [{ freq: 'daily', time: '08:30', prompt: 'aso' }] } }, now: () => new Date('2026-12-05T10:00:00Z') });
  const ctx = t.engine.ctlContext();
  assert.equal(handleCtl('alpha', { cmd: 'schedule', args: ['list'], data: {} }, ctx).schedules[0].id, 'd0');
  assert.deepEqual(handleCtl('alpha', { cmd: 'schedule', args: ['update', 'd0'], data: { every: 3 } }, ctx), { ok: true });
  const file = path.join(t.cfg.home, 'alpha', 'bot.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).schedule, [{ freq: 'daily', time: '08:30', prompt: 'aso', every: 3, from: '2026-12-05' }]);
  const s = t.engine.bot('alpha').schedules[0];
  assert.equal(s.next, '2026-12-08T08:30:00.000Z'); // test tz is UTC
  assert.deepEqual(handleCtl('alpha', { cmd: 'schedule', args: ['remove', 'd0'], data: {} }, ctx), { ok: true });
  assert.deepEqual(t.engine.bot('alpha').schedules, []);
});

test('runs persist the resolved Claude selection and reject disabled providers for new runs', async () => {
  const t = mk({ bots: { alpha: { model: 'claude-sonnet-4-5', effort: 'low', fallbackModel: 'haiku' } } });
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'hi' });
  assert.ok(a.ok);
  assert.deepEqual(a.run.selection, { providerId: 'claude', model: 'claude-sonnet-4-5', options: { effort: 'low', fallbackModel: 'haiku' } });
  assert.deepEqual(t.engine.bot('alpha').runs[0].selection, a.run.selection);
  await until(() => t.started.length === 1);
  await t.finish(0);
  await until(() => t.status('alpha', a.run.id) === 'done');

  const file = path.join(t.cfg.home, 'alpha', 'bot.json');
  fs.writeFileSync(file, JSON.stringify({ description: 'alpha', primary: { providerId: 'codex', model: 'gpt-5-codex' } }));
  fs.writeFileSync(t.cfg.providersFile, JSON.stringify({
    codex: { vendor: 'openai', driver: 'codex', quotaPoolId: 'openai-codex', enabled: true, models: ['gpt-5-codex'] },
  }));
  t.engine.reload();
  const refused = t.engine.submit('alpha', { trigger: 'chat', prompt: 'blocked' });
  assert.deepEqual(refused, { ok: false, reason: 'provider_disabled' });
  assert.equal(t.engine.bot('alpha').runs.length, 1);
  await t.idleDone();
});

test('@mention context goes to claude, not to the bubble; a gone retry keeps it', async () => {
  const t = mk();
  const b = t.engine.submit('beta', { trigger: 'chat', prompt: 'beta question' });
  await until(() => t.started.length === 1);
  await t.finish(0);
  await until(() => t.status('beta', b.run.id) === 'done');
  const context = t.engine.mentionContext('alpha', 'what did @beta say? @alpha @ghost');
  assert.match(context, /^Context from bot @beta/);
  assert.ok(context.includes('beta question') && context.includes('ok') && !context.includes('@ghost'));
  assert.equal(t.engine.mentionContext('alpha', 'no mention'), '');
  const a = t.engine.submit('alpha', { trigger: 'chat', prompt: 'what did @beta say?', context });
  assert.equal(a.run.prompt, 'what did @beta say?');
  const file = id => fs.readFileSync(path.join(t.cfg.serverDir, 'runs', 'alpha', id + '.prompt'), 'utf8');
  assert.equal(file(a.run.id), context + '\n\nwhat did @beta say?');
  await until(() => t.started.length === 2);
  await t.finish(1, GONE);
  await until(() => t.started.length === 3);
  const retry = t.engine.bot('alpha').runs.find(r => r.parentId === a.run.id);
  assert.equal(retry.prompt, 'what did @beta say?');
  assert.equal(file(retry.id), file(a.run.id));
  await t.idleDone();
});

test('ChatGPT plan can continue an SRE chat with a dynamic identity and no bot mounts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-sre-'));
  const t = mk({ tmp, cfgOverrides: { current: path.join(tmp, 'opt') }, bots: { alpha: { preset: 'sre' } } });
  fs.writeFileSync(path.join(t.cfg.home, 'alpha', 'CLAUDE.md'), 'SRE instructions');
  fs.mkdirSync(t.cfg.current);
  fs.writeFileSync(path.join(t.cfg.current, 'inference-worker.mjs'), '');
  const dir = path.join(t.cfg.serverDir, 'chatgpt-plan');
  fs.mkdirSync(dir);
  const server = net.createServer();
  server.listen(path.join(dir, 'inference.sock'));
  await once(server, 'listening');
  try {
    fs.writeFileSync(t.cfg.providersFile, JSON.stringify({
      codex: { vendor: 'openai', driver: 'inference-broker', quotaPoolId: 'codex-chatgpt',
        enabled: true, models: ['gpt-fixture'], launch: { transport: 'chatgpt-plan' } },
    }));
    t.engine.reload();
    const selection = { providerId: 'codex', model: 'gpt-fixture' };
    assert.deepEqual(t.engine.providers().find(p => p.id === 'codex').presets, ['draft', 'ops', 'sre']);
    assert.equal(t.engine.submit('alpha', { prompt: 'automated', selection }).reason, 'provider_unavailable');
    const original = t.engine.submit('alpha', { prompt: 'A prior SRE question', manualChat: true });
    await until(() => t.started.length === 1);
    await t.finish(0);
    await until(() => t.status('alpha', original.run.id) === 'done');
    const switched = t.engine.submit('alpha', { prompt: 'Continue on GPT', manualChat: true, selection });
    assert.ok(switched.ok);
    assert.equal(switched.run.conversationId, original.run.conversationId);
    await until(() => t.started.length === 2);
    const args = t.started[1].args;
    for (const arg of ['DynamicUser=yes', 'WorkingDirectory=/', 'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX']) {
      assert.ok(args.includes(arg), arg);
    }
    assert.ok(!args.some(arg => /^(?:--uid|--gid|BindPaths|ReadWritePaths)=/.test(arg)));
    const credentials = args.filter(arg => arg.startsWith('LoadCredential='));
    assert.deepEqual(credentials, [`LoadCredential=system.md:${t.cfg.ctlDir}/alpha/chatgpt.md`]);
    const prompt = args.find(arg => arg.startsWith('StandardInput=file:')).slice('StandardInput=file:'.length);
    assert.match(fs.readFileSync(prompt, 'utf8'), /A prior SRE question/);
    await t.finish(1);
    await until(() => t.status('alpha', switched.run.id) === 'done');
    assert.equal(t.engine.submit('alpha', { prompt: 'automated' }).run.selection.providerId, 'claude');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
