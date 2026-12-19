import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecretRunFeature } from '../lib/secretrun.js';
import { execP } from '../lib/exec.js';
import { sandboxProps } from '../lib/unit.js';

const IFACES = () => ({
  lo: [{ address: '127.0.0.1', cidr: '127.0.0.1/8' }],
  eth0: [{ address: '10.9.9.50', cidr: '10.9.9.50/24' }, { address: 'fe80::1', cidr: 'fe80::1/64' }],
  docker0: [{ address: '172.17.0.1', cidr: '172.17.0.1/16' }],
});

function setup({ ops = {}, listed = [], real = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-')));
  const sudo = path.join(root, 'fakesudo'); // `sudo [-u user] cmd...` without the privilege: enough to exercise the copy steps
  fs.writeFileSync(sudo, '#!/bin/sh\nif [ "$1" = -u ]; then shift 2; fi\nexec "$@"\n', { mode: 0o755 });
  const cfg = { home: path.join(root, 'srv/home'), secrets: path.join(root, 'srv/secrets'), data: path.join(root, 'srv/data'), serverDir: path.join(root, 'srv/data/_server'), opt: '/opt/bots', current: '/opt/bots/current', sudo, operatorClaudeMd: path.join(root, 'srv/home/CLAUDE.md') };
  for (const d of [cfg.home, path.join(cfg.secrets, 'mybot'), path.join(cfg.secrets, 'other'), path.join(cfg.data, 'mybot'), path.join(cfg.data, 'other')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfg.home, '_commands.json'), JSON.stringify(ops));
  const notes = [], calls = [];
  const engine = { botDef: n => ({ commands: listed, n }), notify: (b, t) => notes.push([b, t]), bot: n => (n === 'mybot' ? { bot: { name: n } } : null) };
  const exec = real ? execP : async (c, a, o) => { calls.push([c, a, o]); return { code: 0, stdout: 'ok', stderr: '' }; };
  let t = 0;
  const f = createSecretRunFeature({ cfg, engine, exec, now: () => (t += 1000), ifaces: IFACES });
  const c = f.ctl;
  const ask = (bot, name, data) => c['secret-ask'](bot, [name], data);
  const cmd = (bot, ...a) => (typeof a.at(-1) === 'object' ? c.command(bot, a.slice(0, -1), a.at(-1)) : c.command(bot, a, {}));
  return { cfg, root, notes, calls, f, c, ask, cmd, bot: p => path.join(cfg.data, 'mybot', p) };
}
const man = (t, over = {}) => ({ argv: ['/usr/bin/curl', '-s', 'http://10.9.9.20:8123/api/'], secrets: { HA_TOKEN: 'bot:ha-token' }, timeoutSec: 30, ...over });

test('secret-ask: stores, pushes, lists names only, prunes once the secret exists', async () => {
  const t = setup();
  assert.deepEqual(await t.ask('mybot', 'daikin-token', { label: 'Daikin Onecta token', why: 'to read the climate state' }), { ok: true, requested: true });
  assert.deepEqual(t.notes, [['mybot', 'secret needed: Daikin Onecta token']]);
  const stored = JSON.parse(fs.readFileSync(path.join(t.cfg.serverDir, 'secret-requests.json'), 'utf8'));
  assert.equal(stored.mybot[0].name, 'daikin-token');
  const v = await t.c['secret-ask']('mybot', ['--list'], {});
  assert.deepEqual(v.secrets, []);
  assert.equal(v.requests[0].label, 'Daikin Onecta token');
  const ctx = { seg: ['bots', 'mybot'], method: 'GET', send: (code, body) => { ctx.out = [code, body]; } };
  assert.equal(t.f.route(ctx), true);
  assert.equal(ctx.out[1].secretRequests.length, 1);
  assert.deepEqual(ctx.out[1].commands, []);
  assert.equal(t.f.route({ seg: ['bots', 'nobody'], method: 'GET' }), false);
  assert.equal(t.f.route({ seg: ['bots', 'mybot'], method: 'POST' }), false);
  fs.writeFileSync(path.join(t.cfg.secrets, 'mybot/daikin-token'), 'v');
  assert.deepEqual((await t.c['secret-ask']('mybot', ['--list'], {})).requests, []);
  assert.deepEqual(await t.ask('mybot', 'daikin-token', { label: 'x' }), { ok: true, exists: true });
  assert.equal(t.notes.length, 1);
  assert.deepEqual((await t.c['secret-ask']('mybot', ['--list'], {})).secrets, ['daikin-token']);
});

test('secret-ask: decline removes only the current request', async () => {
  const t = setup();
  await t.ask('mybot', 'service-key', { label: 'First request' });
  const list = async () => (await t.c['secret-ask']('mybot', ['--list'], {})).requests;
  const first = (await list())[0];
  await t.ask('mybot', 'another-key', { label: 'Keep this request' });
  await t.ask('mybot', 'service-key', { label: 'Updated request' });
  const decline = at => {
    let response;
    assert.equal(t.f.route({ method: 'POST', seg: ['bots', 'mybot', 'secret-requests', 'service-key', 'decline'],
      body: { at }, send: code => { response = code; } }), true);
    return response;
  };
  assert.equal(decline(first.at), 409);
  assert.equal(decline((await list()).find(r => r.name === 'service-key').at), 200);
  assert.deepEqual((await list()).map(r => r.name), ['another-key']);
});

test('secret-ask: limits and bad input', async () => {
  const t = setup();
  for (const [name, data] of [['Bad', { label: 'x' }], ['ok-name', {}], ['ok-name', { label: 'x'.repeat(81) }], ['ok-name', { label: 'a\nb' }], ['ok-name', { label: 'x', why: 'y'.repeat(301) }], ['ok-name', { label: 'x', why: 'a\x07' }]]) {
    assert.equal((await t.ask('mybot', name, data)).ok, false, name);
  }
  for (let i = 0; i < 10; i++) assert.equal((await t.ask('mybot', `s${i}x`, { label: `L${i}` })).requested, true);
  assert.match((await t.ask('mybot', 'extra', { label: 'x' })).error, /too many pending/);
  assert.equal((await t.ask('mybot', 's1x', { label: 'renamed' })).requested, true); // the same name replaces, not adds
});

test('ask: stores, replaces, validates, limits, notifies; owner message and DELETE clear it', async () => {
  const t = setup(), q = JSON.parse(JSON.stringify({ question: ' Ship it? ', options: ['Now', ' Later '] }));
  const r = await t.c.ask('mybot', [], q);
  assert.equal(r.ok, true);
  assert.deepEqual(t.notes, [['mybot', 'question: Ship it?']]);
  const get = () => { const ctx = { seg: ['bots', 'mybot'], method: 'GET', send: (c, b) => { ctx.out = b; } }; t.f.route(ctx); return ctx.out.question; };
  const first = get();
  assert.deepEqual([first.question, first.options, first.id.length > 3], ['Ship it?', ['Now', 'Later'], true]);
  await t.c.ask('mybot', [], { question: 'Second?', options: ['x', 'y', 'z', 'w'] });
  assert.equal(get().question, 'Second?'); // a newer ask replaces
  assert.equal(t.notes.length, 2);
  for (const d of [{ options: ['a', 'b'] }, { question: 'q'.repeat(301), options: ['a', 'b'] }, { question: 'q', options: ['a'] }, { question: 'q', options: ['a', 'b', 'c', 'd', 'e'] }, { question: 'q', options: ['a', 'a'] }, { question: 'q', options: ['a', 'x'.repeat(81)] }, { question: 'q', options: ['a', 'b\n'] }, { question: 'q\x07', options: ['a', 'b'] }]) {
    assert.equal((await t.c.ask('mybot', [], d)).ok, false, JSON.stringify(d).slice(0, 60));
  }
  const body = { text: 'hi' };
  assert.equal(t.f.route({ seg: ['bots', 'mybot', 'messages'], method: 'POST', body: { text: '  ' } }), false);
  assert.equal(get().question, 'Second?'); // an empty message does not count
  assert.equal(t.f.route({ seg: ['bots', 'mybot', 'messages'], method: 'POST', body }), false); // falls through to the built-in send
  assert.equal(get(), null);
  await t.c.ask('mybot', [], q);
  const del = { seg: ['bots', 'mybot', 'question'], method: 'DELETE', send: (c, b) => { del.out = [c, b]; } };
  assert.equal(t.f.route(del), true);
  assert.deepEqual(del.out, [200, { ok: true }]);
  assert.equal(get(), null);
  assert.equal(t.f.route({ seg: ['bots', 'nobody', 'question'], method: 'DELETE' }), false);
});

test('ask: shares the hourly rate limit', async () => {
  const t = setup();
  for (let i = 0; i < 30; i++) assert.equal((await t.c.ask('mybot', [], { question: `q${i}`, options: ['a', 'b'] })).ok, true);
  assert.match((await t.c.ask('mybot', [], { question: 'x', options: ['a', 'b'] })).error, /rate limited/);
  assert.match((await t.ask('mybot', 'tok-x', { label: 'x' })).error, /rate limited/);
});

test('command set: accepted manifest, refusals', async () => {
  const t = setup({ ops: { 'op-cmd': { argv: ['/b'] } } });
  assert.deepEqual(t.cmd('mybot', 'set', 'ha-state', man(t, { allowHosts: ['10.9.9.20', '10.0.0.0/24', 'fd00::5'] })), { ok: true });
  assert.equal(t.cmd('mybot', 'set', 'in-data', man(t, { argv: [t.bot('t/run.mjs')] })).ok, true);
  const no = (id, m, re) => { const r = t.cmd('mybot', 'set', id, m); assert.equal(r.ok, false, JSON.stringify(m)); if (re) assert.match(r.error, re); };
  no('a-b', man(t, { secrets: { K: 'shared:tok' } }), /only bot:/);
  no('a-b', man(t, { argv: ['/usr/bin/evil'] }), /argv\[0\]/);
  no('a-b', man(t, { argv: [`${t.cfg.data}/other/x.sh`] }), /argv\[0\]/);
  no('a-b', man(t, { argv: [t.bot('../other/x.sh')] }), /argv\[0\]/);
  no('a-b', man(t, { argv: ['relative'] }));
  no('a-b', man(t, { surprise: 1 }), /invalid manifest/);
  no('op-cmd', man(t), /operator command/);
  no('Bad_ID', man(t), /bad command id/);
  for (const h of ['127.0.0.1', '127.0.0.0/24', '100.64.0.5', '100.100.100.100', '169.254.1.1', '8.8.8.8', '::1', 'fe80::2', '10.9.8.0/23', '192.168.0.0/16', '10.0.0.0/8',
    '10.9.9.50', '10.9.9.0/24', '172.17.0.0/24', '172.17.0.1', 'nope', '10.0.0.1/33', '192.168.1.1%eth0']) no('a-b', man(t, { allowHosts: [h] }), /allowHosts/);
  no('a-b', man(t, { allowHosts: Array.from({ length: 11 }, (_, i) => `10.0.0.${i + 1}`) }), /at most 10/);
  for (let i = 0; i < 18; i++) assert.equal(t.cmd('mybot', 'set', `c-${String.fromCharCode(97 + i)}`, man(t)).ok, true);
  no('c-z', man(t), /too many/);
  assert.equal(t.cmd('mybot', 'set', 'c-a', man(t)).ok, true); // replacing is not adding
  assert.deepEqual(t.cmd('mybot', 'remove', 'c-a'), { ok: true });
  assert.equal(t.cmd('mybot', 'remove', 'c-a').ok, false);
});

test('bot command run: resolution order and unit argv as the bot with its sandbox', async () => {
  const t = setup({ ops: { 'op-cmd': { argv: ['/usr/bin/true'] } }, listed: [] });
  fs.writeFileSync(path.join(t.cfg.secrets, 'mybot/ha-token'), 'secretvalue-1');
  t.cmd('mybot', 'set', 'ha-state', man(t, { allowHosts: ['10.9.9.20', '10.1.0.0/24'], env: { HA_URL: 'http://10.9.9.20:8123' } }));
  assert.equal((await t.c['secret-run']('mybot', ['op-cmd'], {})).error, 'command not allowed'); // operator command the bot does not have
  const r = await t.c['secret-run']('mybot', ['ha-state'], {});
  assert.equal(r.ok, true);
  const a = t.calls[0][1];
  assert.ok(a.includes('--uid=bot-mybot') && a.includes('--gid=bot-mybot'));
  assert.ok(!a.includes('DynamicUser=yes'));
  const props = a.flatMap((x, i) => (a[i - 1] === '-p' ? [x] : []));
  for (const p of sandboxProps({ bot: { name: 'mybot' }, cfg: t.cfg })) assert.ok(props.includes(p), p);
  assert.ok(props.includes(`BindPaths=${t.cfg.data}/mybot`) && props.includes(`BindReadOnlyPaths=-${t.cfg.data}/_tools`));
  assert.ok(props.includes(`WorkingDirectory=${t.cfg.data}/mybot`));
  assert.ok(props.includes('IPAddressAllow=10.9.9.20') && props.includes('IPAddressAllow=10.1.0.0/24'));
  assert.ok(props.includes(`LoadCredential=HA_TOKEN:${t.cfg.secrets}/mybot/ha-token`));
  assert.ok(a.includes('HA_URL=http://10.9.9.20:8123'));
  assert.deepEqual(a.slice(a.indexOf('--') + 1, a.indexOf('--') + 3), [path.join(t.cfg.current, 'secret-wrap.sh'), 'HA_TOKEN']);
  assert.equal(a.slice(-3)[0], '/usr/bin/curl');
  // the operator adds the same id later: the operator command wins, the bot's own is not run
  fs.writeFileSync(path.join(t.cfg.home, '_commands.json'), JSON.stringify({ 'ha-state': { argv: ['/usr/bin/true'] } }));
  assert.equal((await t.c['secret-run']('mybot', ['ha-state'], {})).error, 'command not allowed');
  // an address of this machine added after the fact disables the command
  const t2 = setup();
  t2.cmd('mybot', 'set', 'x-cmd', man(t2, { allowHosts: ['10.9.9.20'] }));
  const f2 = createSecretRunFeature({ cfg: t2.cfg, engine: { botDef: () => ({ commands: [] }) }, exec: async () => ({ code: 0, stdout: '', stderr: '' }), ifaces: () => ({ eth0: [{ address: '10.9.9.20', cidr: '10.9.9.20/24' }] }) });
  fs.writeFileSync(path.join(t2.cfg.secrets, 'mybot/ha-token'), 'secretvalue-1');
  assert.equal((await f2.ctl['secret-run']('mybot', ['x-cmd'], {})).ok, false);
});

test('tools catalog and selfEnable', async () => {
  const ops = { 'asc-apps': { argv: ['/usr/bin/true'], description: 'List apps', selfEnable: true }, locked: { argv: ['/usr/bin/true'] }, listed: { argv: ['/usr/bin/true'], description: 'D' }, broken: { argv: ['rel'] }, 'bad-desc': { argv: ['/b'], description: 5 } };
  const t = setup({ ops, listed: ['listed'] });
  let cat = t.c.tools('mybot', [], {});
  assert.deepEqual(cat.operator, [
    { id: 'asc-apps', description: 'List apps', enabled: false, selfEnable: true },
    { id: 'locked', description: '', enabled: false, selfEnable: false },
    { id: 'listed', description: 'D', enabled: true, selfEnable: false }]);
  assert.deepEqual([cat.library, cat.mine], [[], []]);
  assert.equal((await t.c['secret-run']('mybot', ['asc-apps'], {})).error, 'command not allowed');
  assert.match(t.cmd('mybot', 'enable', 'locked').error, /ask the owner/);
  assert.equal(t.cmd('mybot', 'enable', 'ghost').ok, false);
  assert.deepEqual(t.cmd('mybot', 'enable', 'asc-apps'), { ok: true });
  assert.equal(t.c.tools('mybot', [], {}).operator[0].enabled, true);
  assert.equal((await t.c['secret-run']('mybot', ['asc-apps'], {})).ok, true);
  assert.equal(t.c.tools('other', [], {}).operator[0].enabled, false); // per bot
  // the operator withdraws selfEnable: no longer runnable
  fs.writeFileSync(path.join(t.cfg.home, '_commands.json'), JSON.stringify({ ...ops, 'asc-apps': { argv: ['/usr/bin/true'] } }));
  assert.equal((await t.c['secret-run']('mybot', ['asc-apps'], {})).error, 'command not allowed');
  assert.deepEqual(t.cmd('mybot', 'disable', 'asc-apps'), { ok: true });
  assert.equal(t.cmd('mybot', 'disable', 'asc-apps').ok, false);
  t.cmd('mybot', 'set', 'mine-one', man(t, { description: 'my tool' }));
  cat = t.c.tools('mybot', [], {});
  assert.deepEqual(cat.mine, [{ id: 'mine-one', description: 'my tool', argv0: '/usr/bin/curl', secrets: ['ha-token'], allowHosts: [] }]);
  assert.ok(!JSON.stringify(cat).includes('secretvalue'));
});

test('tool publish copies, rewrites and keeps ownership; use maps secrets', async () => {
  const t = setup({ real: true });
  fs.mkdirSync(t.bot('tool'), { recursive: true });
  fs.writeFileSync(t.bot('tool/run.mjs'), "import './lib.mjs';\n");
  fs.writeFileSync(t.bot('tool/lib.mjs'), 'export {};\n');
  fs.writeFileSync(t.bot('tool/real.txt'), 'x');
  fs.symlinkSync('/etc/hostname', t.bot('tool/link.txt'));
  const m = { argv: ['/usr/bin/node', t.bot('tool/run.mjs'), '{x}'], args: { x: { enum: ['a'] } }, secrets: { DK_TOKEN: 'bot:daikin-token' }, allowHosts: ['10.9.9.20'], files: ['tool/lib.mjs'] };
  assert.equal(t.cmd('mybot', 'set', 'daikin', m).ok, true);
  const r = await t.c.tool('mybot', ['publish', 'daikin'], { description: 'Daikin Onecta state' });
  assert.deepEqual(r, { ok: true, id: 'daikin', files: 2 });
  const lib = path.join(t.cfg.data, '_tools/daikin');
  assert.equal(fs.readFileSync(path.join(lib, 'tool/lib.mjs'), 'utf8'), 'export {};\n');
  assert.equal(fs.statSync(path.join(lib, 'tool/run.mjs')).mode & 0o777, 0o644);
  assert.equal(fs.statSync(path.join(lib, 'tool')).mode & 0o777, 0o755);
  assert.ok(!fs.existsSync(path.join(lib, 'tool/real.txt')));
  const pub = JSON.parse(fs.readFileSync(path.join(lib, 'manifest.json'), 'utf8'));
  assert.deepEqual(pub.argv, ['/usr/bin/node', path.join(lib, 'tool/run.mjs'), '{x}']);
  assert.deepEqual(pub.secrets, { DK_TOKEN: 'daikin-token' });
  assert.equal(pub.by, 'mybot');
  assert.equal(pub.files, undefined);
  assert.deepEqual(t.c.tools('other', [], {}).library, [{ id: 'daikin', description: 'Daikin Onecta state', by: 'mybot', secrets: ['daikin-token'], allowHosts: ['10.9.9.20'] }]);
  // refusals: symlink in files, escape, other bot's id, unknown id, no manifest
  t.cmd('mybot', 'set', 'sym', { argv: ['/usr/bin/node', t.bot('tool/link.txt')] });
  assert.match((await t.c.tool('mybot', ['publish', 'sym'], {})).error, /regular file/);
  t.cmd('mybot', 'set', 'esc', { argv: ['/usr/bin/node', t.bot('x.mjs')], files: ['../other/y'] });
  assert.equal((await t.c.tool('mybot', ['publish', 'esc'], {})).ok, false);
  assert.equal(t.cmd('mybot', 'set', 'esc2', { argv: ['/usr/bin/node', t.bot('x.mjs')], files: ['/etc/passwd'] }).ok, false);
  assert.equal((await t.c.tool('mybot', ['publish', 'ghost'], {})).error, 'not found');
  const g = JSON.parse(fs.readFileSync(path.join(lib, 'manifest.json'), 'utf8'));
  fs.writeFileSync(path.join(lib, 'manifest.json'), JSON.stringify({ ...g, by: 'other' }));
  assert.match((await t.c.tool('mybot', ['publish', 'daikin'], {})).error, /another bot/);
  fs.writeFileSync(path.join(lib, 'manifest.json'), JSON.stringify(g));
  assert.equal((await t.c.tool('mybot', ['publish', 'daikin'], {})).ok, true); // same bot may republish
  // use: the secret NAME maps to the caller's own scope; missing ones are listed
  const u = t.c.command('mybot', ['use', 'daikin'], { as: 'my-daikin' });
  assert.deepEqual(u, { ok: true, id: 'my-daikin', missing: ['daikin-token'] });
  const used = t.c.tools('mybot', [], {}).mine.find(x => x.id === 'my-daikin');
  assert.deepEqual([used.secrets, used.argv0, used.allowHosts], [['daikin-token'], '/usr/bin/node', ['10.9.9.20']]);
  fs.writeFileSync(path.join(t.cfg.secrets, 'mybot/daikin-token'), 'v');
  assert.deepEqual(t.c.command('mybot', ['use', 'daikin'], {}).missing, []);
  assert.equal(t.c.command('mybot', ['use', 'nope'], {}).ok, false);
  const stored = JSON.parse(fs.readFileSync(path.join(t.cfg.serverDir, 'botcommands/mybot.json'), 'utf8')).commands['my-daikin'];
  assert.deepEqual(stored.secrets, { DK_TOKEN: 'bot:daikin-token' });
  assert.equal(stored.argv[1], path.join(lib, 'tool/run.mjs')); // runs from the library copy
});

test('command set explains an invalid manifest', async () => {
  const { createBotTools } = await import('../lib/bottools.js');
  const { parseEntry } = await import('../lib/secretrun.js');
  const os = await import('node:os'), fsm = await import('node:fs'), pth = await import('node:path');
  const root = fsm.mkdtempSync(pth.join(os.tmpdir(), 'bt-'));
  const cfg = { home: root, data: root, serverDir: root, secrets: root };
  const t = createBotTools({ cfg, engine: { names: () => ['a1'], botDef: () => ({ name: 'a1' }) }, exec: async () => ({ code: 0 }), parseEntry, ifaces: {} });
  const set = m => t.ctl.command('a1', ['set', 'x1'], m);
  const r = await set({ argv: ['/usr/bin/bash', '-c', 'echo ${#X}'] });
  assert.match(JSON.stringify(r), /placeholder without an args rule.*\$VAR/);
  assert.match(JSON.stringify(await set({ argv: ['/usr/bin/bash'], foo: 1 })), /unknown keys foo/);
});
