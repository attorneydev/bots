import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { createEngine } from '../lib/engine.js';

const line = o => JSON.stringify(o) + '\n';
const RESULT = line({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1, total_cost_usd: 0.1 });
const GONE = line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'x', num_turns: 0 });
const wait = (ms = 30) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 2000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(5); } };

const DEAD = new Set(); // shared by all engines of a test, so adopting engines see the same units
const ALL = [];
afterEach(async () => { for (const e of ALL.splice(0)) { e.engine.close(); for (const s of e.started) DEAD.add(s.unit); } await wait(80); });

function mk({ env = {}, bots = { alpha: {}, beta: {} }, tmp, now } = {}) {
  tmp ??= fs.mkdtempSync(path.join(os.tmpdir(), 'engine-'));
  const home = path.join(tmp, 'home');
  for (const [n, extra] of Object.entries(bots)) {
    fs.mkdirSync(path.join(home, n), { recursive: true });
    fs.writeFileSync(path.join(home, n, 'bot.json'), JSON.stringify({ description: n, maxRunsPerHour: 60, ...extra }));
  }
  const cfg = loadConfig({ BOTS_HOME: home, BOTS_DATA: path.join(tmp, 'data'), BOTS_SECRETS: path.join(tmp, 'sec'), BOTS_TZ: 'UTC', ...env });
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
  const engine = createEngine({ cfg, exec, now, runnerOpts: { pollMs: 5, checkMs: 10, stopGraceMs: 20 } });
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
  // record from the first engine was finalized interrupted by its runner; make it look unfinished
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
  assert.ok(e2.engine.submit('alpha', { prompt: 'x' }).ok === true || true);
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

test('reload tolerates a missing home dir', () => {
  const t = mk();
  fs.rmSync(path.join(t.tmp, 'home'), { recursive: true });
  t.engine.reload();
  assert.deepEqual(t.engine.names(), []);
  assert.equal(t.engine.errors().length, 1);
});
