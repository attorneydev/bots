import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { parseBot } from '../lib/botdef.js';
import { IP_PROPS, unitName, runArgv } from '../lib/unit.js';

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

const head = ['systemd-run', '--unit', 'bots-news-20261205080910-ab12', '--collect', '--quiet', '--slice=agents.slice', '--uid=bot-news', '--gid=bot-news'];
const D = '/srv/apps/bots-data';
const props = [
  `WorkingDirectory=${D}/news`, 'RuntimeMaxSec=1800', 'StandardInput=file:/d/p', 'StandardOutput=file:/d/s', 'StandardError=file:/d/e',
  'LoadCredential=claude-token:/srv/apps/bots-secrets/_shared/claude-token', 'UMask=0077', 'NoNewPrivileges=yes', 'PrivateTmp=yes',
  'ProtectSystem=strict', 'ProtectHome=yes', `ReadWritePaths=${D}/news`, ...IP_PROPS,
].flatMap(p => ['-p', p]);
const env = [
  `HOME=${D}/news`, 'PATH=/opt/bots/claude/bin:/opt/bots/current/bin:/usr/bin:/bin', 'LANG=C.UTF-8', 'TZ=Europe/Amsterdam',
  `CLAUDE_CONFIG_DIR=${D}/news/claude`, 'DISABLE_AUTOUPDATER=1', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1', 'BOTS_BOT=news', `BOTS_SOCK=${D}/_ctl/news/bots.sock`,
].flatMap(e => ['--setenv', e]);
const wrap = ['--', '/opt/bots/current/claude-wrap.sh', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk',
  '--setting-sources', '', '--settings', `${D}/_ctl/news/policy.json`, '--append-system-prompt-file', `${D}/_ctl/news/system.md`,
  '--strict-mcp-config', '--mcp-config', `${D}/_ctl/news/mcp.json`, '--model', 'sonnet', '--fallback-model', 'haiku', '--effort', 'medium'];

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
