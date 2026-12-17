import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { parseBot } from '../lib/botdef.js';
import { IP_PROPS, unitName, runArgv, hiddenRoot, sandboxProps } from '../lib/unit.js';

const cfg = loadConfig({});
const bot = parseBot('news', { description: 'x', fallbackModel: 'haiku' });
const files = { prompt: '/d/p', stream: '/d/s', err: '/d/e' };
const mk = run => runArgv({ bot, run: { unit: 'bots-news-20261205080910-ab12', sessionId: 'sid-1', resume: false, files, prompt: 'PROMPT TEXT', text: 'PROMPT TEXT', ...run }, cfg });

test('unitName format', () => {
  assert.equal(unitName('news', new Date('2026-12-05T08:09:10Z'), 'ab12'), 'bots-news-20261205080910-ab12');
});

test('runArgv carries the exact network props and never the prompt or token', () => {
  const a = mk({});
  assert.equal(IP_PROPS.length, 9);
  for (const p of IP_PROPS) assert.equal(a[a.indexOf(p) - 1], '-p', p);
  assert.ok(a.includes('IPAddressAllow=127.0.0.53/32'));
  assert.ok(!a.some(x => x.includes('127.0.0.1')));
  assert.ok(!a.some(x => x.includes('PROMPT TEXT')));
  assert.ok(a.includes('LoadCredential=claude-token:/srv/apps/bots-secrets/_shared/claude-token'));
  assert.ok(!a.some(x => x.startsWith('CLAUDE_CODE_OAUTH_TOKEN')));
  assert.ok(a.includes('RuntimeMaxSec=1800'));
  assert.ok(a.includes('BOTS_SOCK=/srv/apps/bots-data/_ctl/news/bots.sock'));
});

test('runArgv loads only the flag settings', () => {
  const a = mk({});
  const i = a.indexOf('--setting-sources');
  assert.equal(a[i + 1], '');
  assert.ok(i < a.indexOf('--settings'));
  assert.equal(a[a.indexOf('--fallback-model') + 1], 'haiku');
});

test('runArgv launches the recorded selection and rejects an unsupported provider', () => {
  const a = mk({ selection: { providerId: 'claude', model: 'sonnet', options: { effort: 'low' } } });
  assert.equal(a[a.indexOf('--model') + 1], 'sonnet');
  assert.equal(a[a.indexOf('--effort') + 1], 'low');
  assert.ok(!a.includes('--fallback-model'));
  assert.throws(() => mk({ selection: { providerId: 'codex', model: 'gpt-5-codex' } }), /provider is not supported/);
});

const head = ['systemd-run', '--unit', 'bots-news-20261205080910-ab12', '--collect', '--quiet', '--expand-environment=no', '--slice=agents.slice', '--uid=bot-news', '--gid=bot-news'];
const D = '/srv/apps/bots-data';
const props = [
  `WorkingDirectory=${D}/news`, 'RuntimeMaxSec=1800', 'StandardInput=file:/d/p', 'StandardOutput=file:/d/s', 'StandardError=file:/d/e',
  'LoadCredential=claude-token:/srv/apps/bots-secrets/_shared/claude-token', 'UMask=0077', 'NoNewPrivileges=yes', 'PrivateTmp=yes',
  'ProtectSystem=strict', 'ProtectHome=yes',
  'TemporaryFileSystem=/srv:ro', `BindPaths=${D}/news`, 'BindReadOnlyPaths=/srv/apps/bots-data/_ctl/news', 'BindReadOnlyPaths=-/srv/apps/bots-data/_tools', `ReadWritePaths=${D}/news`,
  'ProtectProc=invisible',
  'IPAddressDeny=127.0.0.0/8', 'IPAddressDeny=::/0', 'IPAddressDeny=link-local', 'IPAddressDeny=multicast', 'IPAddressDeny=10.0.0.0/8',
  'IPAddressDeny=172.16.0.0/12', 'IPAddressDeny=192.168.0.0/16', 'IPAddressDeny=100.64.0.0/10', 'IPAddressAllow=127.0.0.53/32',
].flatMap(p => ['-p', p]);
const env = [
  `HOME=${D}/news`, 'PATH=/opt/bots/claude/bin:/opt/bots/current/bin:/usr/bin:/bin', 'LANG=C.UTF-8', 'TZ=Europe/Amsterdam',
  `CLAUDE_CONFIG_DIR=${D}/news/claude`, 'DISABLE_AUTOUPDATER=1', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1', 'BOTS_BOT=news', `BOTS_SOCK=${D}/_ctl/news/bots.sock`,
].flatMap(e => ['--setenv', e]);
const wrap = ['--', '/opt/bots/current/claude-wrap.sh', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk',
  '--setting-sources', '', '--settings', `${D}/_ctl/news/policy.json`, '--append-system-prompt-file', `${D}/_ctl/news/system.md`,
  '--strict-mcp-config', '--mcp-config', `${D}/_ctl/news/mcp.json`, '--agents', `${D}/_ctl/news/agents.json`, '--model', 'opus', '--fallback-model', 'haiku', '--effort', 'medium'];

test('runArgv full argv, new and resume', () => {
  assert.deepEqual(mk({}), [...head, ...props, ...env, ...wrap, '--session-id', 'sid-1', '-n', 'news 20261205080910-ab12']);
  assert.deepEqual(mk({ resume: true }), [...head, ...props, ...env, ...wrap, '--resume', 'sid-1']);
});

test('runArgv new vs resume', () => {
  const n = mk({});
  assert.equal(n[n.indexOf('--session-id') + 1], 'sid-1');
  assert.ok(n.includes('-n'));
  assert.ok(!n.includes('--resume'));
  const r = mk({ resume: true });
  assert.equal(r[r.indexOf('--resume') + 1], 'sid-1');
  assert.ok(!r.includes('--session-id'));
  assert.ok(!r.includes('-n'));
});

test('runArgv hides /srv and /proc', () => {
  const a = mk({});
  for (const p of ['TemporaryFileSystem=/srv:ro', 'ProtectProc=invisible']) assert.ok(a.includes(p), p);
  const pr = a.filter((x, i) => a[i - 1] === '-p' && !/^(StandardInput|StandardOutput|StandardError|LoadCredential)=/.test(x));
  assert.ok(!pr.some(x => /bots-home|bots-secrets|_server/.test(x)));
});

test('hiddenRoot', () => {
  assert.equal(hiddenRoot(loadConfig({})), '/srv');
  assert.equal(hiddenRoot(loadConfig({ BOTS_DATA: '/var/lib/bots/data', BOTS_HOME: '/var/h', BOTS_SECRETS: '/var/s' })), '/var');
  assert.equal(hiddenRoot(loadConfig({ BOTS_DATA: '/tmp/x', BOTS_HOME: '/tmp/h', BOTS_SECRETS: '/tmp/s' })), '/tmp');
  for (const e of [{ BOTS_DATA: '/opt/x' }, { BOTS_DATA: '/home/u/x' }, { BOTS_DATA: '/srv/d', BOTS_OPT: '/srv/opt' }, { BOTS_OPT: '/srv/' }])
    assert.throws(() => hiddenRoot(loadConfig(e)), /must not live under/);
  assert.throws(() => hiddenRoot(loadConfig({ BOTS_DATA: '/var/d' })), /must live under \/var/);
});

test('sandboxProps pins the isolation props and their order', () => {
  assert.deepEqual(sandboxProps({ bot, cfg }), [
    'UMask=0077', 'NoNewPrivileges=yes', 'PrivateTmp=yes', 'ProtectSystem=strict', 'ProtectHome=yes',
    'TemporaryFileSystem=/srv:ro', `BindPaths=${D}/news`, `BindReadOnlyPaths=${D}/_ctl/news`, `BindReadOnlyPaths=-${D}/_tools`, `ReadWritePaths=${D}/news`,
    'ProtectProc=invisible', ...IP_PROPS,
  ]);
});

test('maintainer sre bot loses only the opt and appDir read-only mounts', () => {
  const r = b => runArgv({ bot: parseBot('mt', { description: 'x', preset: 'sre', ...b }), run: { unit: 'bots-mt-20261205080910-ab12', sessionId: 's', resume: false, files }, cfg });
  const m = r({ maintainer: true });
  for (const p of [`ReadOnlyPaths=${cfg.opt}`, `ReadOnlyPaths=${cfg.appDir}`]) { assert.ok(!m.includes(p), p); assert.ok(r({}).includes(p), p); }
  for (const p of [`InaccessiblePaths=${cfg.secrets}`, `ReadOnlyPaths=${cfg.home}`, `ReadOnlyPaths=${cfg.ctlDir}`, `ReadOnlyPaths=${cfg.serverDir}`]) assert.ok(m.includes(p), p);
});

test('sre argv runs as the server user without sandbox props; ops is unchanged', () => {
  const sre = parseBot('oncall', { description: 'x', preset: 'sre' });
  const a = runArgv({ bot: sre, run: { unit: 'bots-oncall-20261205080910-ab12', sessionId: 's', resume: false, files }, cfg });
  assert.ok(a.includes(`--uid=${cfg.serverUser}`));
  assert.ok(!a.some(x => x.startsWith('--gid')));
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'bypassPermissions');
  for (const p of [`InaccessiblePaths=${cfg.secrets}`, `ReadOnlyPaths=${cfg.home}`, `ReadOnlyPaths=${cfg.ctlDir}`, `ReadOnlyPaths=${cfg.serverDir}`, `ReadOnlyPaths=-${cfg.serverHome}/.claude`]) assert.ok(a.includes(p), p);
  assert.ok(a.includes(`HOME=${cfg.serverHome}`));
  assert.ok(a.includes(`CLAUDE_CONFIG_DIR=${cfg.data}/oncall/claude`));
  for (const p of [`ReadOnlyPaths=${cfg.opt}`, `ReadOnlyPaths=${cfg.appDir}`]) assert.ok(a.includes(p), p);
  assert.ok(!a.some(x => x.startsWith('UMask') || x.startsWith('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')) && a.includes('BOTS_TOKEN_FD=1'));
  assert.ok(!a.includes('NoNewPrivileges=yes') &&!a.includes('ProtectHome=yes') && !a.some(x => x.startsWith('IPAddressDeny')));
  const ops = runArgv({ bot: parseBot('o1', { description: 'x', preset: 'ops' }), run: { unit: 'bots-o1-20261205080910-ab12', sessionId: 's', resume: false, files }, cfg });
  assert.ok(ops.includes('--uid=bot-o1') && ops.includes('NoNewPrivileges=yes') && ops.includes('IPAddressDeny=::/0'));
  assert.equal(ops[ops.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(ops.includes('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1') && !ops.some(x => x.startsWith('BOTS_TOKEN_FD')));
});

test('runArgv passes --agents except for draft', () => {
  assert.ok(mk({}).includes('--agents'));
  const d = runArgv({ bot: parseBot('b1', { description: 'x', preset: 'draft' }), run: { unit: 'bots-b1-20261205080910-ab12', sessionId: 's', resume: false, files }, cfg });
  assert.ok(!d.includes('--agents'));
});

test('runArgv mounts the project mirror read-only only for a project bot that has one', () => {
  const m = { id: 'merge', name: 'Merge', mirrored: true };
  const run = { unit: 'bots-news-20261205080910-ab12', sessionId: 's', resume: false, files };
  const a = runArgv({ bot, run, cfg, project: m });
  assert.ok(a.includes(`BindReadOnlyPaths=${D}/_mirror/merge:${D}/news/project`));
  assert.ok(a.includes('SupplementaryGroups=botsp-merge'));
  for (const project of [null, { ...m, mirrored: false }]) {
    assert.ok(!runArgv({ bot, run, cfg, project }).some(x => x.includes('_mirror') || x.startsWith('SupplementaryGroups')));
  }
  assert.ok(!runArgv({ bot: { ...bot, preset: 'sre' }, run, cfg, project: m }).some(x => x.includes('_mirror')));
});
