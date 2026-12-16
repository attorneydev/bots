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
  description: 'Daily report',
  timeoutSec: 45,
  stdin: true,
};
const rev = raw => crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex');

function setup({ ops = { report: good }, listed = [] } = {}) {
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
  const notes = [], calls = [];
  const engine = {
    botDef: n => (n === 'mybot' ? { commands: listed } : null),
    notify: (b, t) => notes.push([b, t]),
    bot: n => (n === 'mybot' ? { bot: { name: n }, runs: [], schedules: [] } : null),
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
  return { root, cfg, notes, calls, f, c, request, state, route, getBot, setListed: v => listed = v };
}

test('command request: validation, storage, payload, catalog and command list', () => {
  const t = setup({ ops: { report: good, broken: { argv: ['relative'] } } });
  assert.equal(t.request('ghost').error, 'unknown command');
  assert.equal(t.request('broken').error, 'unknown command');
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
  assert.equal(d.commandRequests[0].rev, rev(good)); // payload still shows the stored rev
  assert.equal(d.commandRequests[0].description, 'Changed report');
  assert.deepEqual(u.route('POST', ['command-requests', 'report'], { rev: rev(good) }).out, [409, { error: 'stale' }]);
  assert.equal(u.getBot().commandRequests[0].rev, rev(changed));
  assert.deepEqual(u.route('POST', ['command-requests', 'report'], { rev: rev(changed) }).out, [200, { ok: true }]);
  assert.deepEqual(u.state('mybot').granted, { report: rev(changed) });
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
