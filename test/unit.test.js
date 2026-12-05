import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { parseBot } from '../lib/botdef.js';
import { IP_PROPS, unitName, runArgv } from '../lib/unit.js';

const cfg = loadConfig({});
const bot = parseBot('news', { description: 'x', fallbackModel: 'haiku' });
const files = { prompt: '/d/p', stream: '/d/s', err: '/d/e' };
const mk = run => runArgv({ bot, run: { unit: 'bots-news-20261205080910-ab12', sessionId: 'sid-1', resume: false, files, ...run }, cfg });

test('unitName format', () => {
  assert.equal(unitName('news', new Date('2026-12-05T08:09:10Z'), 'ab12'), 'bots-news-20261205080910-ab12');
});

test('runArgv carries the exact network props and never the prompt or token', () => {
  const a = mk({});
  assert.equal(IP_PROPS.length, 9);
  for (const p of IP_PROPS) assert.equal(a[a.indexOf(p) - 1], '-p', p);
  assert.ok(a.includes('IPAddressAllow=127.0.0.53/32'));
  assert.ok(!a.some(x => x.includes('127.0.0.1')));
  assert.ok(!a.includes('PROMPT TEXT'));
  assert.ok(a.includes('LoadCredential=claude-token:/srv/apps/bots-secrets/_shared/claude-token'));
  assert.ok(!a.some(x => x.startsWith('CLAUDE_CODE_OAUTH_TOKEN')));
  assert.deepEqual(a.slice(0, 9), ['systemd-run', '--unit', 'bots-news-20261205080910-ab12', '--collect', '--quiet', '--slice=agents.slice', '--uid=bot-news', '--gid=bot-news', '-p']);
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
