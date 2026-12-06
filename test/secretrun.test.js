import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecretRunFeature } from '../lib/secretrun.js';
import { IP_PROPS, hiddenRoot } from '../lib/unit.js';

function setup(cmds, { out = { code: 0, stdout: 'ok', stderr: '' }, commands = ['rep'], now } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-'));
  const cfg = { home: path.join(root, 'srv/home'), secrets: path.join(root, 'srv/secrets'), data: path.join(root, 'srv/data'), opt: '/opt/bots', current: '/opt/bots/current', sudo: '/usr/bin/sudo', operatorClaudeMd: path.join(root, 'srv/home/CLAUDE.md') };
  fs.mkdirSync(cfg.home, { recursive: true });
  for (const s of ['_shared', 'mybot']) fs.mkdirSync(path.join(cfg.secrets, s), { recursive: true });
  fs.writeFileSync(path.join(cfg.secrets, '_shared/tok'), 'sharedvalue-123\n');
  fs.writeFileSync(path.join(cfg.secrets, 'mybot/key'), 'botvalue-456');
  fs.writeFileSync(path.join(cfg.home, '_commands.json'), JSON.stringify(cmds));
  const calls = [];
  const exec = async (c, a) => { calls.push([c, a]); return typeof out === 'function' ? out() : out; };
  const f = createSecretRunFeature({ cfg, engine: { botDef: n => (n === 'mybot' ? { commands } : null) }, exec, now });
  return { cfg, calls, run: (args, data, bot = 'mybot') => f.ctl['secret-run'](bot, args, data) };
}
const good = { argv: ['/usr/bin/tool', 'p={period}x{period}', '--f'], secrets: { A_TOK: 'shared:tok', B_KEY: 'bot:key' }, args: { period: { enum: ['day', 'week'] } }, timeoutSec: 30 };

test('exact argv for two secrets, placeholder stays one element', async () => {
  const t = setup({ rep: good });
  const r = await t.run(['rep'], { period: 'day' });
  assert.deepEqual(r, { ok: true, code: 0, stdout: 'ok', stderr: '' });
  const [cmd, a] = t.calls[0];
  assert.equal(cmd, '/usr/bin/sudo');
  assert.deepEqual(a, ['systemd-run', '--pipe', '--wait', '--collect', '--quiet', '--slice=agents.slice', '-p', 'DynamicUser=yes', '-p', 'RuntimeMaxSec=30',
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
  const t = setup({ rep: p, broken: { ...p, args: { m: { pattern: '(' } } }, nofile: { ...p, secrets: { lower: 'bot:key' } }, noarg: { argv: ['/b', '{z}'] }, slow: { ...p, timeoutSec: 121 } }, { commands: ['rep', 'broken', 'nofile', 'noarg', 'slow'] });
  assert.equal((await t.run(['rep'], { m: '2026-12' })).ok, true);
  assert.equal((await t.run(['rep'], { m: '2026-1' })).ok, false);
  assert.equal((await t.run(['rep'], { m: '2026-12'.padEnd(201, '0') })).ok, false);
  for (const id of ['broken', 'nofile', 'noarg', 'slow']) assert.equal((await t.run([id], { m: '2026-12' })).ok, false, id);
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
