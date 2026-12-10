import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecretRunFeature } from '../lib/secretrun.js';
import { IP_PROPS, hiddenRoot } from '../lib/unit.js';

function setup(cmds, { out = { code: 0, stdout: 'ok', stderr: '' }, commands = ['rep'], now } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-'));
  const cfg = { home: path.join(root, 'srv/home'), secrets: path.join(root, 'srv/secrets'), data: path.join(root, 'srv/data'), serverDir: path.join(root, 'srv/data/_server'), opt: '/opt/bots', current: '/opt/bots/current', sudo: '/usr/bin/sudo', operatorClaudeMd: path.join(root, 'srv/home/CLAUDE.md') };
  fs.mkdirSync(cfg.home, { recursive: true });
  for (const s of ['_shared', 'mybot']) fs.mkdirSync(path.join(cfg.secrets, s), { recursive: true });
  fs.writeFileSync(path.join(cfg.secrets, '_shared/tok'), 'sharedvalue-123\n');
  fs.writeFileSync(path.join(cfg.secrets, 'mybot/key'), 'botvalue-456');
  fs.writeFileSync(path.join(cfg.home, '_commands.json'), JSON.stringify(cmds));
  const calls = [];
  const exec = async (c, a, o) => { calls.push([c, a, o]); return typeof out === 'function' ? out() : out; };
  const f = createSecretRunFeature({ cfg, engine: { botDef: n => (n === 'mybot' ? { commands } : null) }, exec, now });
  return { cfg, calls, run: (args, data, bot = 'mybot', stdin) => f.ctl['secret-run'](bot, args, data, stdin) };
}
const good = { argv: ['/usr/bin/tool', 'p={period}x{period}', '--f'], secrets: { A_TOK: 'shared:tok', B_KEY: 'bot:key' }, args: { period: { enum: ['day', 'week'] } }, timeoutSec: 30 };

test('exact argv for two secrets, placeholder stays one element', async () => {
  const t = setup({ rep: good });
  const r = await t.run(['rep'], { period: 'day' });
  assert.deepEqual(r, { ok: true, code: 0, stdout: 'ok', stderr: '' });
  const [cmd, a] = t.calls[0];
  assert.equal(cmd, '/usr/bin/sudo');
  assert.deepEqual(t.calls[0][2], { input: '' });
  assert.deepEqual(a, ['systemd-run', '--pipe', '--wait', '--collect', '--quiet', '--slice=agents.slice', '--expand-environment=no', '--setenv', 'BOTS_BOT=mybot', '-p', 'DynamicUser=yes', '-p', 'RuntimeMaxSec=30', '-p', 'TimeoutStopSec=5',
    '-p', `LoadCredential=A_TOK:${t.cfg.secrets}/_shared/tok`, '-p', `LoadCredential=B_KEY:${t.cfg.secrets}/mybot/key`,
    '-p', 'NoNewPrivileges=yes', '-p', 'PrivateTmp=yes', '-p', 'ProtectSystem=strict', '-p', 'ProtectHome=yes',
    '-p', `TemporaryFileSystem=${hiddenRoot(t.cfg)}:ro`, '-p', 'ProtectProc=invisible', ...IP_PROPS.flatMap(p => ['-p', p]),
    '--', '/opt/bots/current/secret-wrap.sh', 'A_TOK,B_KEY', '--', '/usr/bin/tool', 'p=dayxday', '--f']);
});

test('refusals', async () => {
  const t = setup({ rep: good, other: good, bad: { ...good, argv: ['rel'] } }, { commands: ['rep', 'bad', 'ghost'] });
  const no = async (args, data, bot) => { const r = await t.run(args, data, bot); assert.equal(r.ok, false); return r; };
  await no(['other'], { period: 'day' });          // not in bot's commands
  await no(['ghost'], { period: 'day' });          // unknown in file
  await no(['bad'], { period: 'day' });            // invalid entry
  await no(['rep'], {});                           // missing arg
  await no(['rep'], { period: 'day', x: 'y' });    // extra arg
  await no(['rep'], { period: 'month' });          // enum
  await no(['rep'], { period: 5 });                // type
  await no(['rep'], ['day']);                      // array data
  await no(['rep', 'x'], { period: 'day' });
  await no(['rep'], { period: 'day' }, 'nobody');
  assert.equal(t.calls.length, 0);
  fs.rmSync(path.join(t.cfg.secrets, 'mybot/key'));
  assert.equal((await no(['rep'], { period: 'day' })).error, 'secret missing');
  assert.equal(t.calls.length, 0);
});

test('pattern rule, length cap, bad entries disable only themselves', async () => {
  const p = { argv: ['/b', '{m}'], args: { m: { pattern: '^[0-9]{4}-[0-9]{2}$' } } };
  const t = setup({ rep: p, broken: { ...p, args: { m: { pattern: '(' } } }, nofile: { ...p, secrets: { lower: 'bot:key' } }, noarg: { argv: ['/b', '{z}'] }, split: { ...p, args: { m: { pattern: 'a)|(b' } } }, slow: { ...p, timeoutSec: 121 } }, { commands: ['rep', 'broken', 'nofile', 'noarg', 'slow', 'split'] });
  assert.equal((await t.run(['rep'], { m: '2026-12' })).ok, true);
  assert.equal((await t.run(['rep'], { m: '2026-1' })).ok, false);
  assert.equal((await t.run(['rep'], { m: '2026-12'.padEnd(201, '0') })).ok, false);
  for (const id of ['broken', 'nofile', 'noarg', 'slow', 'split']) assert.equal((await t.run([id], { m: '2026-12' })).ok, false, id);
});

test('missing _commands.json means no commands', async () => {
  const t = setup({});
  fs.rmSync(path.join(t.cfg.home, '_commands.json'));
  assert.equal((await t.run(['rep'], {})).ok, false);
});

test('30 calls per hour per bot', async () => {
  let ms = 0;
  const t = setup({ rep: { argv: ['/b'] } }, { now: () => ms });
  for (let i = 0; i < 30; i++) assert.equal((await t.run(['rep'], {})).ok, true);
  assert.equal((await t.run(['rep'], {})).error, 'rate limited');
  ms += 3600_001;
  assert.equal((await t.run(['rep'], {})).ok, true);
});

test('output redacted then cut at 64 KB', async () => {
  const out = { code: 3, stdout: 'a sharedvalue-123 b botvalue-456 sharedvalue-123', stderr: 'x'.repeat(70000) };
  const t = setup({ rep: good }, { out });
  const r = await t.run(['rep'], { period: 'day' });
  assert.equal(r.ok, false); assert.equal(r.code, 3);
  assert.equal(r.stdout, 'a [redacted] b [redacted] [redacted]');
  assert.equal(r.stderr.length, 65536);
});

const tail = c => { const a = c[1]; return a.slice(a.indexOf('/opt/bots/current/secret-wrap.sh') + 3); };
const loose = { argv: ['/b', '--name', '{n}', '--last'], args: { n: { pattern: '.+' } } };

test('metacharacters stay one unchanged argv element; enum/pattern refuse them', async () => {
  const t = setup({ rep: loose, en: good }, { commands: ['rep', 'en'] });
  for (const v of ['$HOME', 'a;b', '`id`', '$(id)', 'x y', `it's "q"`, '${LANG}', '$$']) {
    assert.equal((await t.run(['rep'], { n: v })).ok, true, v);
    assert.deepEqual(tail(t.calls.at(-1)), ['/b', '--name', v, '--last']);
  }
  const n = t.calls.length;
  for (const v of ['day; id', '$(id)', '`id`']) assert.equal((await t.run(['en'], { period: v })).ok, false);
  assert.equal(t.calls.length, n);
});

test('control characters refused; unanchored pattern is anchored', async () => {
  const t = setup({ rep: loose, num: { argv: ['/b', '{n}'], args: { n: { pattern: '[0-9]+' } } } }, { commands: ['rep', 'num'] });
  for (const v of ['a\0b', 'a\nb', 'a\x7fb', 'a\x1fb']) assert.equal((await t.run(['rep'], { n: v })).ok, false);
  assert.equal((await t.run(['num'], { n: '12' })).ok, true);
  assert.equal((await t.run(['num'], { n: '--delete-all 1' })).ok, false);
  assert.equal((await t.run(['num'], { n: '1x' })).ok, false);
  assert.equal(t.calls.length, 1);
});

test('placeholder rules: argv[0] placeholder, unknown placeholder, timeoutSec bounds/default', async () => {
  const a = { p: { pattern: '.+' } };
  const t = setup({
    p0: { argv: ['/usr/bin/{p}'], args: a }, noarg: { argv: ['/b', '{z}'], args: a }, t0: { argv: ['/b'], timeoutSec: 0 },
    tf: { argv: ['/b'], timeoutSec: 1.5 }, t1: { argv: ['/b'], timeoutSec: 1 }, dflt: { argv: ['/b'] },
  }, { commands: ['p0', 'noarg', 't0', 'tf', 't1', 'dflt'] });
  assert.equal((await t.run(['p0'], { p: '../x' })).ok, false);
  assert.equal((await t.run(['noarg'], { p: 'x' })).error, 'unknown command'); // {z} has no args.z; the call itself is well-formed
  assert.equal((await t.run(['t0'], {})).ok, false);
  assert.equal((await t.run(['tf'], {})).ok, false);
  assert.equal(t.calls.length, 0);
  await t.run(['t1'], {}); await t.run(['dflt'], {});
  assert.ok(t.calls[0][1].includes('RuntimeMaxSec=1'));
  assert.ok(t.calls[1][1].includes('RuntimeMaxSec=60'));
});

test('200-char cap applies on its own', async () => {
  const t = setup({ rep: loose });
  assert.equal((await t.run(['rep'], { n: 'a'.repeat(200) })).ok, true);
  assert.equal((await t.run(['rep'], { n: 'a'.repeat(201) })).ok, false);
});

test('bot: scope per caller, limit per bot', async () => {
  const t = setup({ rep: { argv: ['/b'], secrets: { K: 'bot:key' } } }, { commands: ['rep'] });
  const f = createSecretRunFeature({ cfg: t.cfg, engine: { botDef: () => ({ commands: ['rep'] }) }, exec: async (c, a) => { t.calls.push([c, a]); return { code: 0, stdout: '', stderr: '' }; } });
  fs.mkdirSync(path.join(t.cfg.secrets, 'other'));
  fs.writeFileSync(path.join(t.cfg.secrets, 'other/key'), 'otherval-12345');
  await f.ctl['secret-run']('other', ['rep'], {});
  assert.ok(t.calls[0][1].includes(`LoadCredential=K:${t.cfg.secrets}/other/key`));
  for (let i = 0; i < 30; i++) await f.ctl['secret-run']('mybot', ['rep'], {});
  assert.equal((await f.ctl['secret-run']('mybot', ['rep'], {})).error, 'rate limited');
  assert.equal((await f.ctl['secret-run']('other', ['rep'], {})).ok, true);
});

test('redaction: multiple trailing newlines, short secrets kept, longest first, boundary', async () => {
  const mk = out => setup({ rep: { argv: ['/b'], secrets: { A: 'shared:tok', B: 'bot:key' } } }, { out });
  let t = mk({ code: 0, stdout: 'token="sharedvalue-123" end', stderr: '' });
  fs.writeFileSync(path.join(t.cfg.secrets, '_shared/tok'), 'sharedvalue-123\n\n');
  assert.equal((await t.run(['rep'], {})).stdout, 'token="[redacted]" end');
  t = mk({ code: 0, stdout: 'a short12 b', stderr: '' });
  fs.writeFileSync(path.join(t.cfg.secrets, '_shared/tok'), 'short12');
  assert.equal((await t.run(['rep'], {})).stdout, 'a short12 b');
  t = mk({ code: 0, stdout: 'x FAKEVALUE-LONGER-TAIL y', stderr: '' });
  fs.writeFileSync(path.join(t.cfg.secrets, '_shared/tok'), 'FAKEVALUE');
  fs.writeFileSync(path.join(t.cfg.secrets, 'mybot/key'), 'FAKEVALUE-LONGER-TAIL');
  assert.equal((await t.run(['rep'], {})).stdout, 'x [redacted] y');
  t = mk({ code: 0, stdout: 'a'.repeat(65530) + 'sharedvalue-123', stderr: '' });
  assert.equal((await t.run(['rep'], {})).stdout, 'a'.repeat(65530) + '[redacted]'.slice(0, 6));
});

test('output cut by bytes without splitting a character', async () => {
  const t = setup({ rep: { argv: ['/b'] } }, { out: { code: 0, stdout: 'é'.repeat(40000), stderr: 'a'.repeat(65537) } });
  const r = await t.run(['rep'], {});
  assert.equal(Buffer.byteLength(r.stdout), 65536);
  assert.ok(!r.stdout.includes('\ufffd'));
  assert.equal(r.stderr.length, 65536);
});

test('busy: global cap 4, per-bot cap 1, rejected exec frees the slot, busy spends no quota', async () => {
  const gates = [];
  const t = setup({ rep: { argv: ['/b'] } }, { out: () => new Promise(res => gates.push(res)) });
  const first = t.run(['rep'], {});
  assert.equal((await t.run(['rep'], {})).error, 'busy');   // per-bot cap
  gates[0]({ code: 0, stdout: '', stderr: '' }); await first;
  // global cap with four other bots
  const f = createSecretRunFeature({ cfg: t.cfg, engine: { botDef: () => ({ commands: ['rep'] }) }, exec: () => new Promise(res => gates.push(res)) });
  const held = ['b1', 'b2', 'b3', 'b4'].map(b => f.ctl['secret-run'](b, ['rep'], {}));
  assert.equal((await f.ctl['secret-run']('b5', ['rep'], {})).error, 'busy');
  gates.slice(1).forEach(g => g({ code: 0, stdout: '', stderr: '' })); await Promise.all(held);
  // rejecting exec frees the slot
  const g = createSecretRunFeature({ cfg: t.cfg, engine: { botDef: () => ({ commands: ['rep'] }) }, exec: async () => { throw new Error('x'); } });
  await assert.rejects(g.ctl['secret-run']('b1', ['rep'], {}), /^Error: x$/);
  await assert.rejects(g.ctl['secret-run']('b1', ['rep'], {}), /^Error: x$/); // not 'busy'
});

test('stdin: refused without "stdin": true, passed as the unit input with it, capped at 64 KB', async () => {
  const t = setup({ rep: good, inp: { ...good, stdin: true }, odd: { ...good, stdin: 'yes' } }, { commands: ['rep', 'inp', 'odd'] });
  const d = { period: 'day' };
  assert.deepEqual(await t.run(['rep'], d, 'mybot', 'text'), { ok: false, error: 'stdin not allowed' });
  assert.equal((await t.run(['odd'], d)).ok, false); // invalid entry
  assert.equal(t.calls.length, 0);
  const r = await t.run(['inp'], d, 'mybot', 'line1\nline2');
  assert.equal(r.ok, true);
  assert.deepEqual(t.calls[0][2], { input: 'line1\nline2' });
  assert.equal((await t.run(['inp'], d)).ok, true); // none given: empty stdin
  assert.deepEqual(t.calls[1][2], { input: '' });
  assert.equal((await t.run(['inp'], d, 'mybot', 'x'.repeat(65536))).ok, true);
  assert.deepEqual(await t.run(['inp'], d, 'mybot', 'x'.repeat(65537)), { ok: false, error: 'stdin must be a string of at most 64 KB' });
  assert.deepEqual(await t.run(['inp'], d, 'mybot', 5), { ok: false, error: 'stdin must be a string of at most 64 KB' });
  assert.equal(t.calls.length, 3);
});

test('env: fixed literals become --setenv, invalid ones disable the entry', async () => {
  const bad = { b1: { lower: 'x' }, b2: { BOTS_BOT: 'x' }, b3: { A_TOK: 'x' }, b4: { X: 'a'.repeat(201) }, b5: { X: 'a\nb' }, b6: { X: 5 }, b7: [] };
  const t = setup({ e: { ...good, env: { GMAIL_USER: 'me@example.com' } }, ...Object.fromEntries(Object.entries(bad).map(([k, env]) => [k, { ...good, env }])) }, { commands: ['e', ...Object.keys(bad)] });
  assert.equal((await t.run(['e'], { period: 'day' })).ok, true);
  const a = t.calls[0][1];
  const i = a.indexOf('BOTS_BOT=mybot');
  assert.deepEqual(a.slice(i - 1, i + 3), ['--setenv', 'BOTS_BOT=mybot', '--setenv', 'GMAIL_USER=me@example.com']);
  for (const id of Object.keys(bad)) assert.equal((await t.run([id], { period: 'day' })).ok, false, id);
  assert.equal(t.calls.length, 1);
});
