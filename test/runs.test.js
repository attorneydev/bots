import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRunStore } from '../lib/runs.js';
import { RUN_ID_RE } from '../lib/config.js';

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-'));
  return { dir: path.join(d, 'runs'), done: () => fs.rmSync(d, { recursive: true, force: true }) };
}
const mk = (s, bot = 'news', extra = {}) =>
  s.create({ bot, trigger: 'chat', prompt: 'hi', sessionId: 'sid', resume: false, ...extra });

test('create -> get round trip, prompt cut, files 0600', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    assert.equal(fs.statSync(t.dir).mode & 0o777, 0o700);
    const long = 'x'.repeat(5000);
    const r = s.create({ bot: 'news', trigger: 'chat', prompt: long, sessionId: 'sid', resume: false });
    assert.match(r.id, RUN_ID_RE);
    assert.equal(r.status, 'queued');
    assert.equal(r.prompt.length, 2000);
    assert.equal(r.parentId, null);
    assert.equal(r.resumes, 0);
    assert.equal(r.selection, null);
    assert.deepEqual(s.get('news', r.id), r);
    const p = s.paths('news', r.id);
    assert.equal(fs.statSync(p.record).mode & 0o777, 0o600);
    assert.equal(fs.statSync(p.prompt).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(p.prompt, 'utf8'), long);
    assert.ok(p.stream.endsWith(`${r.id}.jsonl`) && p.err.endsWith(`${r.id}.err`));
    r.status = 'done';
    s.save(r);
    assert.equal(s.get('news', r.id).status, 'done');
    assert.equal(fs.statSync(p.record).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(p.record + '.tmp'));
  } finally { t.done(); }
});

test('get rejects traversal and unknown', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    const r = mk(s);
    assert.equal(s.get('../x', r.id), null);
    assert.equal(s.get('news', '../../etc'), null);
    assert.equal(s.get('news', '20200101-000000-abcd'), null);
    assert.deepEqual(s.list('../x'), []);
  } finally { t.done(); }
});

test('list newest first with before paging', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    const ids = [];
    for (let i = 1; i <= 4; i++) {
      const r = mk(s);
      // force distinct ordered ids
      const id = `20260101-00000${i}-000${i}`;
      fs.renameSync(s.paths('news', r.id).record, s.paths('news', id).record);
      fs.renameSync(s.paths('news', r.id).prompt, s.paths('news', id).prompt);
      const rec = JSON.parse(fs.readFileSync(s.paths('news', id).record, 'utf8'));
      s.save({ ...rec, id });
      ids.push(id);
    }
    assert.deepEqual(s.list('news').map(r => r.id), [...ids].reverse());
    assert.deepEqual(s.list('news', { limit: 2 }).map(r => r.id), [ids[3], ids[2]]);
    assert.deepEqual(s.list('news', { limit: 2, before: ids[2] }).map(r => r.id), [ids[1], ids[0]]);
    assert.deepEqual(s.list('nobody'), []);
  } finally { t.done(); }
});

test('unfinished spans bots', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    const a = mk(s, 'news');
    const b = mk(s, 'mail');
    const c = mk(s, 'mail');
    b.status = 'running'; s.save(b);
    c.status = 'done'; s.save(c);
    assert.deepEqual(s.unfinished().map(r => r.id).sort(), [a.id, b.id].sort());
  } finally { t.done(); }
});

test('prune removes old finished runs, keeps old running, removeBot', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    const old = mk(s); old.status = 'done'; s.save(old);
    const run = mk(s); run.status = 'running'; s.save(run);
    const later = new Date(Date.now() + 100 * 86400e3);
    s.prune({ days: 90, now: later });
    assert.equal(s.get('news', old.id), null);
    assert.ok(!fs.existsSync(s.paths('news', old.id).prompt));
    assert.ok(s.get('news', run.id));
    s.prune({ days: 90 }); // fresh finished run stays
    const fresh = mk(s); fresh.status = 'done'; s.save(fresh);
    s.prune({ days: 90 });
    assert.ok(s.get('news', fresh.id));
    s.removeBot('news');
    assert.deepEqual(s.list('news'), []);
    s.removeBot('../x'); // no throw, no effect
  } finally { t.done(); }
});

test('persisted selection round-trips and old records retain unknown selections', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    const selection = { providerId: 'claude', model: 'claude-opus-4-5[1m]', options: { effort: 'high', fallbackModel: 'haiku' } };
    const r = mk(s, 'news', { selection });
    assert.deepEqual(s.get('news', r.id).selection, selection);
    const p = s.paths('news', r.id).record;
    const old = JSON.parse(fs.readFileSync(p, 'utf8'));
    delete old.selection;
    fs.writeFileSync(p, JSON.stringify(old));
    assert.equal(s.get('news', r.id).selection, null);
    assert.equal(s.list('news')[0].selection, null);
  } finally { t.done(); }
});

test('prune keeps runs with an unparseable date', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    const r = mk(s); r.status = 'done'; r.endedAt = 'garbage'; r.createdAt = 'garbage'; s.save(r);
    s.prune({ days: 90, now: new Date(Date.now() + 100 * 86400e3) });
    assert.ok(s.get('news', r.id));
    s.prune({ maxBytes: 0 }); // but it is not exempt from the size cap
    assert.equal(s.get('news', r.id), null);
  } finally { t.done(); }
});

test('prune enforces the size cap, oldest finished first, never running runs', () => {
  const t = tmp();
  try {
    const s = createRunStore(t.dir);
    const mkRun = (id, status) => {
      const r = mk(s); // real files, then re-id so ordering is deterministic
      for (const e of ['json', 'prompt']) fs.rmSync(`${s.paths('news', r.id)[e === 'json' ? 'record' : e]}`, { force: true });
      s.save({ ...r, id, status });
      fs.writeFileSync(s.paths('news', id).stream, 'x'.repeat(1000));
    };
    mkRun('20260101-000001-aaaa', 'done');
    mkRun('20260101-000002-bbbb', 'running'); // oldest-but-one, but running: never pruned
    mkRun('20260101-000003-cccc', 'done');
    mkRun('20260101-000004-dddd', 'done');
    const keep = 1000 + fs.statSync(s.paths('news', '20260101-000003-cccc').record).size;
    s.prune({ maxBytes: 2 * keep });
    assert.equal(s.get('news', '20260101-000001-aaaa'), null);
    assert.ok(!fs.existsSync(s.paths('news', '20260101-000001-aaaa').stream));
    for (const id of ['20260101-000002-bbbb', '20260101-000003-cccc', '20260101-000004-dddd']) assert.ok(s.get('news', id));
  } finally { t.done(); }
});
