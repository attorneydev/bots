import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecretRunFeature, parseEntry } from '../lib/secretrun.js';
import { purgeLocal } from '../lib/admin.js';

const IFACES = () => ({ lo: [{ address: '127.0.0.1', cidr: '127.0.0.1/8' }] });
const good = {
  argv: ['/usr/bin/tool', '--period', '{period}'],
  secrets: { API_KEY: 'shared:tok', BOT_KEY: 'bot:key' },
  args: { period: { enum: ['day', 'week'] } },
  env: { GMAIL_USER: 'me@example.com' },
  description: 'Daily report',
  timeoutSec: 45,
  stdin: true,
};
const rev = raw => crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex');

function setup({ ops = { report: good }, listed = [], maint = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cq-')));
  const cfg = {
    home: path.join(root, 'srv/home'), secrets: path.join(root, 'srv/secrets'), data: path.join(root, 'srv/data'),
    serverDir: path.join(root, 'srv/data/_server'), ctlDir: path.join(root, 'ctl'), opt: '/opt/bots', current: '/opt/bots/current',
    sudo: '/usr/bin/sudo', operatorClaudeMd: path.join(root, 'srv/home/CLAUDE.md'),
  };
  for (const d of [cfg.home, cfg.serverDir, path.join(cfg.secrets, '_shared'), path.join(cfg.secrets, 'mybot'), path.join(cfg.data, 'mybot'), cfg.ctlDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfg.secrets, '_shared/tok'), 'sharedvalue-123');
  fs.writeFileSync(path.join(cfg.secrets, 'mybot/key'), 'botvalue-456');
  fs.writeFileSync(path.join(cfg.home, '_commands.json'), JSON.stringify(ops));
  const notes = [], calls = [], subs = [];
  const engine = {
    botDef: n => (n === 'mybot' ? { commands: listed } : null),
    notify: (b, t) => notes.push([b, t]),
    bot: n => (n === 'mybot' || (maint && n === 'maintainer') ? { bot: { name: n }, runs: [], schedules: [] } : null),
    submit: (n, o) => { subs.push([n, o]); return { ok: true }; },
  };
  const exec = async (c, a, o) => { calls.push([c, a, o]); return { code: 0, stdout: 'ok', stderr: '' }; };
  let t = 0;
  const f = createSecretRunFeature({ cfg, engine, exec, now: () => (t += 1000), ifaces: IFACES });
  const c = f.ctl;
  const request = (id, data = {}, bot = 'mybot') => c.command(bot, ['request', id], data);
  const state = bot => JSON.parse(fs.readFileSync(path.join(cfg.serverDir, 'botcommands', `${bot}.json`), 'utf8'));
  const route = (method, seg, body, bot = 'mybot') => {
    const ctx = { seg: ['bots', bot, ...seg], method, body, send: (code, b) => { ctx.out = [code, b]; } };
    const handled = f.route(ctx);
    return { handled, out: ctx.out };
  };
  const getBot = () => { const r = route('GET', []); assert.equal(r.handled, true); return r.out[1]; };
  const setOps = o => fs.writeFileSync(path.join(cfg.home, '_commands.json'), JSON.stringify(o));
  return { root, cfg, notes, calls, subs, setOps, f, c, request, state, route, getBot, setListed: v => listed = v };
}

test('command request: validation, storage, payload, catalog and command list', () => {
  const t = setup({ ops: { report: good, broken: { argv: ['relative'] } } });
  assert.match(t.request('ghost').error, /needs --why/);
  assert.match(t.request('broken', { why: 'x' }).error, /invalid/);
  assert.equal(t.request('report', { why: 'x'.repeat(301) }).ok, false);
  assert.match(t.request('report', { why: 'x'.repeat(301) }).error, /why must be/);
  assert.match(t.request('report', { why: 'a\x07b' }).error, /why must be/);
  assert.equal(t.request('report', { why: 5 }).ok, false);

  const why = 'to send the weekly report';
  const r = t.request('report', { why });
  assert.equal(r.ok, true);
  assert.equal(r.requested, true);
  assert.match(r.note, /owner sees a card/);
  assert.deepEqual(t.notes, [['mybot', 'command request: report']]);
  const stored = JSON.parse(fs.readFileSync(path.join(t.cfg.serverDir, 'command-requests.json'), 'utf8'));
  assert.equal(stored.mybot.report.why, why);
  assert.equal(stored.mybot.report.rev, rev(good));
  assert.ok(stored.mybot.report.at.endsWith('Z'));
  assert.equal(stored.mybot.report.argv, undefined);

  const d = t.getBot();
  assert.deepEqual(d.granted, []);
  assert.equal(d.commandRequests.length, 1);
  const p = d.commandRequests[0];
  assert.equal(p.id, 'report');
  assert.equal(p.why, why);
  assert.equal(p.rev, rev(good));
  assert.equal(p.at, stored.mybot.report.at);
  assert.equal(p.description, 'Daily report');
  assert.deepEqual(p.argv, good.argv);
  assert.deepEqual(p.args, good.args);
  assert.deepEqual(p.env, good.env);
  assert.equal(p.stdin, true);
  assert.equal(p.timeoutSec, 45);
  assert.deepEqual(p.secrets, [{ env: 'API_KEY', ref: 'shared:tok' }, { env: 'BOT_KEY', ref: 'bot:key' }]);
  assert.ok(!JSON.stringify(d).includes('sharedvalue'));

  const tools = t.c.tools('mybot', [], {});
  assert.equal(tools.operator[0].enabled, false);
  assert.equal(tools.operator[0].requested, true);
  assert.equal(tools.requests[0].id, 'report');
  const list = t.c.command('mybot', ['list'], {});
  assert.deepEqual(list.requests.map(x => x.id), ['report']);
  assert.deepEqual(list.granted, []);
  // replacing the same pending id does not add a second one
  assert.equal(t.request('report', { why: 'updated' }).requested, true);
  assert.equal(t.getBot().commandRequests.length, 1);
  assert.equal(t.getBot().commandRequests[0].why, 'updated');
});

test('command request: at most 5 pending per bot, shared 30/hour limiter', async () => {
  const ops = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`cmd-${i}x`, { argv: ['/usr/bin/tool'] }]));
  const t = setup({ ops });
  for (let i = 0; i < 5; i++) assert.equal(t.request(`cmd-${i}x`, { why: 'x' }).requested, true);
  assert.match(t.request('cmd-5x', { why: 'x' }).error, /too many pending requests/);
  assert.equal(t.request('cmd-0x', { why: 'again' }).requested, true); // replace does not add
  const u = setup({ ops: { report: good } });
  for (let i = 0; i < 30; i++) assert.equal((await u.c.ask('mybot', [], { question: `q${i}`, options: ['a', 'b'] })).ok, true);
  assert.match(u.request('report', { why: 'x' }).error, /rate limited/);
});

test('command request: already when listed, self-enabled or granted with current revision', () => {
  const t = setup({ listed: ['report'] });
  assert.deepEqual(t.request('report', { why: 'x' }), { ok: true, already: true });
  assert.equal(t.notes.length, 0);
  assert.equal(t.getBot().commandRequests.length, 0);

  const u = setup({ ops: { report: { ...good, selfEnable: true } } });
  assert.equal(u.request('report', { why: 'x' }).requested, true);
  assert.deepEqual(u.c.command('mybot', ['enable', 'report'], {}), { ok: true });
  assert.deepEqual(u.request('report', { why: 'x' }), { ok: true, already: true });

  const v = setup();
  assert.equal(v.request('report', { why: 'x' }).requested, true);
  assert.deepEqual(v.route('POST', ['command-requests', 'report'], { rev: rev(good) }).out, [200, { ok: true }]);
  assert.deepEqual(v.request('report', { why: 'x' }), { ok: true, already: true });
  assert.equal(v.notes.length, 2);
});

test('approve with right rev; 404 without pending; stale rev refreshes the stored rev', () => {
  const t = setup();
  assert.deepEqual(t.route('POST', ['command-requests', 'report'], { rev: rev(good) }).out, [404, { error: 'not found' }]);
  // keep existing own state (commands/enabled) untouched by the grant
  fs.mkdirSync(path.join(t.cfg.serverDir, 'botcommands'), { recursive: true });
  fs.writeFileSync(path.join(t.cfg.serverDir, 'botcommands/mybot.json'), JSON.stringify({ commands: { own1: { argv: ['/usr/bin/jq'] } }, enabled: [] }));

  t.request('report', { why: 'x' });
  assert.deepEqual(t.route('POST', ['command-requests', 'report'], { rev: rev(good) }).out, [200, { ok: true }]);
  assert.deepEqual(t.notes.at(-1), ['mybot', 'command granted: report']);
  const st = t.state('mybot');
  assert.deepEqual(st.granted, { report: rev(good) });
  assert.deepEqual(st.enabled, []);
  assert.deepEqual(Object.keys(st.commands), ['own1']);
  let d = t.getBot();
  assert.deepEqual(d.commandRequests, []);
  assert.deepEqual(d.granted, ['report']);
  assert.equal(t.c.tools('mybot', [], {}).operator[0].enabled, true);
  assert.deepEqual(t.c.command('mybot', ['list'], {}).granted, ['report']);

  // stale: manifest changes after request; old rev is refused and the stored rev is refreshed
  const u = setup();
  u.request('report', { why: 'again' });
  const changed = { ...good, description: 'Changed report' };
  fs.writeFileSync(path.join(u.cfg.home, '_commands.json'), JSON.stringify({ report: changed }));
  d = u.getBot();
  assert.equal(d.commandRequests[0].rev, rev(changed)); // payload revision matches the manifest it displays
  assert.equal(d.commandRequests[0].description, 'Changed report');
  assert.deepEqual(u.route('POST', ['command-requests', 'report'], { rev: rev(good) }).out, [409, { error: 'stale' }]);
  assert.equal(u.getBot().commandRequests[0].rev, rev(changed));
  assert.deepEqual(u.route('POST', ['command-requests', 'report'], { rev: rev(changed) }).out, [200, { ok: true }]);
  assert.deepEqual(u.state('mybot').granted, { report: rev(changed) });
});

test('approve uses the displayed manifest revision; A→B→A cannot approve A with B rev', () => {
  const t = setup();
  const A = good, B = { ...good, description: 'Manifest B' };
  t.request('report', { why: 'x' });
  fs.writeFileSync(path.join(t.cfg.home, '_commands.json'), JSON.stringify({ report: B }));
  let p = t.getBot().commandRequests[0];
  assert.equal(p.rev, rev(B));
  assert.equal(p.description, 'Manifest B');
  fs.writeFileSync(path.join(t.cfg.home, '_commands.json'), JSON.stringify({ report: A }));
  assert.deepEqual(t.route('POST', ['command-requests', 'report'], { rev: rev(B) }).out, [409, { error: 'stale' }]);
  assert.equal(fs.existsSync(path.join(t.cfg.serverDir, 'botcommands/mybot.json')), false);
  p = t.getBot().commandRequests[0];
  assert.equal(p.rev, rev(A));
  assert.equal(p.description, 'Daily report');
  assert.deepEqual(t.route('POST', ['command-requests', 'report'], { rev: rev(A) }).out, [200, { ok: true }]);
  assert.deepEqual(t.state('mybot').granted, { report: rev(A) });
});

test('requests for removed or invalid commands are pruned before the limit and in the payload', () => {
  const ops = {
    report: good, 'valid-a': { argv: ['/usr/bin/tool'] }, 'valid-b': { argv: ['/usr/bin/tool'] },
    'valid-c': { argv: ['/usr/bin/tool'] }, broken: { argv: ['relative'] },
  };
  const t = setup({ ops });
  const reqFile = path.join(t.cfg.serverDir, 'command-requests.json');
  const ent = { why: 'x', rev: 'old', at: '2026-01-01T00:00:00.000Z' };
  fs.writeFileSync(reqFile, JSON.stringify({ mybot: { gone: ent, broken: ent, 'valid-a': ent, 'valid-b': ent, 'valid-c': ent } }));
  assert.equal(t.request('report', { why: 'new' }).requested, true); // two invalid entries do not count
  const stored = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  assert.deepEqual(Object.keys(stored.mybot).sort(), ['report', 'valid-a', 'valid-b', 'valid-c']);

  fs.writeFileSync(reqFile, JSON.stringify({ mybot: { gone: ent, broken: ent, 'valid-a': ent } }));
  const d = t.getBot();
  assert.deepEqual(d.commandRequests.map(x => x.id), ['valid-a']);
  assert.equal(d.commandRequests[0].rev, rev(ops['valid-a']));
  const after = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  assert.deepEqual(Object.keys(after.mybot), ['valid-a']);
});

test('command card shows env, JSON-quoted argv and the grant lifetime hint', async () => {
  const app = await fs.promises.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('Grant stays until you revoke it or the command changes'));
  assert.ok(app.includes('Object.entries(r.env ?? {})'));
  assert.ok(app.includes('(r.argv ?? []).map(a => JSON.stringify(a))'));
});

test('reject deletes pending; revoke deletes the grant', () => {
  const t = setup();
  t.request('report', { why: 'x' });
  assert.deepEqual(t.route('DELETE', ['command-requests', 'report']).out, [200, { ok: true }]);
  assert.deepEqual(t.getBot().commandRequests, []);
  assert.equal(fs.existsSync(path.join(t.cfg.serverDir, 'botcommands/mybot.json')), false);

  t.request('report', { why: 'x' });
  t.route('POST', ['command-requests', 'report'], { rev: rev(good) });
  assert.deepEqual(t.getBot().granted, ['report']);
  assert.deepEqual(t.route('DELETE', ['grants', 'report']).out, [200, { ok: true }]);
  assert.deepEqual(t.state('mybot').granted, {});
  assert.deepEqual(t.getBot().granted, []);
  assert.equal(t.f.route({ seg: ['bots', 'nobody', 'grants', 'report'], method: 'DELETE', send: () => {} }), false);
});

test('secret-run allows an operator command only with a matching grant; manifest change voids it', async () => {
  const t = setup();
  assert.equal((await t.c['secret-run']('mybot', ['report'], { period: 'day' })).error, 'command not allowed');
  assert.equal(t.calls.length, 0);
  t.request('report', { why: 'x' });
  assert.equal((await t.c['secret-run']('mybot', ['report'], { period: 'day' })).error, 'command not allowed');
  t.route('POST', ['command-requests', 'report'], { rev: rev(good) });
  assert.deepEqual((await t.c['secret-run']('mybot', ['report'], { period: 'day' })).ok, true);
  assert.equal(t.calls.length, 1);

  // the grant is stored per manifest rev: a manifest change voids it silently
  const changed = { ...good, timeoutSec: 46 };
  fs.writeFileSync(path.join(t.cfg.home, '_commands.json'), JSON.stringify({ report: changed }));
  assert.equal((await t.c['secret-run']('mybot', ['report'], { period: 'day' })).error, 'command not allowed');
  assert.deepEqual(t.getBot().granted, []);
  assert.equal(t.c.tools('mybot', [], {}).operator[0].enabled, false);
  assert.equal(t.request('report', { why: 'changed' }).requested, true); // can ask again

  // revoke also removes the permission
  fs.writeFileSync(path.join(t.cfg.home, '_commands.json'), JSON.stringify({ report: good }));
  t.route('POST', ['command-requests', 'report'], { rev: rev(good) });
  assert.equal((await t.c['secret-run']('mybot', ['report'], { period: 'day' })).ok, true);
  t.route('DELETE', ['grants', 'report']);
  assert.equal((await t.c['secret-run']('mybot', ['report'], { period: 'day' })).error, 'command not allowed');
});

test('secret-run authorizes against its own commands snapshot, not a later re-read', async () => {
  const t = setup();
  t.request('report', { why: 'x' });
  t.route('POST', ['command-requests', 'report'], { rev: rev(good) });
  const cmds = path.join(t.cfg.home, '_commands.json');
  const orig = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p, ...a) {
    if (String(p) === cmds) {
      reads++;
      return reads === 1 ? JSON.stringify({ report: good }) : JSON.stringify({ report: { ...good, timeoutSec: 46 } });
    }
    return orig.call(this, p, ...a);
  };
  try {
    const r = await t.c['secret-run']('mybot', ['report'], { period: 'day' });
    assert.equal(r.ok, true);
    assert.equal(reads, 1);
  } finally { fs.readFileSync = orig; }
});

test('invalid command ids are refused; pending lookup is own-property only', () => {
  const t = setup();
  assert.equal(t.request('Bad_ID').error, 'unknown command');
  assert.equal(t.request('__proto__').error, 'unknown command');
  fs.writeFileSync(path.join(t.cfg.serverDir, 'command-requests.json'), JSON.stringify({ mybot: {} }));
  assert.deepEqual(t.route('POST', ['command-requests', 'constructor'], { rev: rev(good) }).out, [404, { error: 'not found' }]);
  assert.deepEqual(t.route('POST', ['command-requests', '__proto__'], { rev: rev(good) }).out, [404, { error: 'not found' }]);
  assert.deepEqual(t.route('DELETE', ['command-requests', '__proto__']).out, [404, { error: 'not found' }]);
  assert.deepEqual(t.route('DELETE', ['grants', '__proto__']).out, [404, { error: 'not found' }]);
  assert.deepEqual(t.route('DELETE', ['grants', 'Bad_ID']).out, [404, { error: 'not found' }]);
  assert.equal(fs.existsSync(path.join(t.cfg.serverDir, 'botcommands/mybot.json')), false);
  t.request('report', { why: 'x' });
  assert.deepEqual(t.route('DELETE', ['command-requests', 'report']).out, [200, { ok: true }]);
});

test('purge removes command requests and botcommands state', () => {
  const t = setup();
  const reqFile = path.join(t.cfg.serverDir, 'command-requests.json');
  fs.writeFileSync(reqFile, JSON.stringify({ mybot: { report: { why: 'x', rev: 'r', at: 't' } }, other: { report: { why: 'y', rev: 'r', at: 't' } } }));
  fs.mkdirSync(path.join(t.cfg.serverDir, 'botcommands'), { recursive: true });
  fs.writeFileSync(path.join(t.cfg.serverDir, 'botcommands/mybot.json'), '{}');
  fs.writeFileSync(path.join(t.cfg.serverDir, 'botcommands/other.json'), '{}');
  fs.mkdirSync(path.join(t.cfg.home, '_trash', 'mybot'), { recursive: true });
  purgeLocal(t.cfg, 'mybot');
  const left = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  assert.deepEqual(left, { other: { report: { why: 'y', rev: 'r', at: 't' } } });
  assert.equal(fs.existsSync(path.join(t.cfg.serverDir, 'botcommands/mybot.json')), false);
  assert.equal(fs.existsSync(path.join(t.cfg.serverDir, 'botcommands/other.json')), true);
  // also fine when there is no command-requests file
  fs.rmSync(reqFile);
  assert.doesNotThrow(() => purgeLocal(t.cfg, 'other'));
});

test('parseEntry is available for route validation', () => {
  assert.ok(parseEntry(good));
});

test('new command: request without an operator command, owner hands it to the maintainer, built command becomes a normal card', () => {
  const t = setup();
  const r = t.request('gmail-search', { why: 'search all mail, incl. archive' });
  assert.deepEqual([r.ok, r.new], [true, true]);
  assert.deepEqual(t.notes.at(-1), ['mybot', 'new command request: gmail-search']);
  const { at, ...shown } = t.getBot().commandRequests[0];
  assert.deepEqual(shown, { id: 'gmail-search', why: 'search all mail, incl. archive', new: true, sent: false });
  assert.equal(t.c.command('mybot', ['list'], {}).requests[0].new, true);

  const ok = t.route('POST', ['command-requests', 'gmail-search'], {});
  assert.deepEqual(ok.out, [200, { ok: true, sent: true }]);
  assert.equal(t.subs.length, 1);
  assert.equal(t.subs[0][0], 'maintainer');
  assert.equal(t.subs[0][1].trigger, 'chat');
  assert.match(t.subs[0][1].prompt, /`mybot` asked for a new operator command `gmail-search`.*"search all mail, incl. archive"/);
  assert.equal(t.getBot().commandRequests[0].sent, true);
  assert.deepEqual(t.route('POST', ['command-requests', 'gmail-search'], {}).out, [409, { error: 'already_sent' }]);
  assert.equal(t.subs.length, 1);
  assert.deepEqual(t.getBot().granted, []); // building it grants nothing

  t.setOps({ report: good, 'gmail-search': good }); // the maintainer added it
  const card = t.getBot().commandRequests[0];
  assert.equal(card.new, undefined);
  assert.equal(card.rev, rev(good));
  assert.deepEqual(t.route('POST', ['command-requests', 'gmail-search'], { rev: card.rev }).out, [200, { ok: true }]);
  assert.equal(t.state('mybot').granted['gmail-search'], rev(good));
});

test('new command: no maintainer bot; reject removes it', () => {
  const t = setup({ maint: false });
  t.request('thing', { why: 'w' });
  assert.deepEqual(t.route('POST', ['command-requests', 'thing'], {}).out, [409, { error: 'no_maintainer' }]);
  assert.equal(t.subs.length, 0);
  t.route('DELETE', ['command-requests', 'thing']);
  assert.deepEqual(t.getBot().commandRequests, []);
});
