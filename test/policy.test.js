import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { parseBot } from '../lib/botdef.js';
import { policyFor, systemPromptFor, MCP_EMPTY } from '../lib/policy.js';

const cfg = loadConfig({});

test('policy has the S3 excludes and no secrets read', () => {
  const r = policyFor(parseBot('news', { description: 'x' }), cfg);
  assert.deepEqual(r.claudeMdExcludes, ['/srv/apps/CLAUDE.md', '**/CLAUDE.md']);
  assert.ok(!r.permissions.allow.includes('Bash'));
  assert.ok(r.permissions.allow.includes('Bash(bots:*)'));
  assert.ok(r.permissions.deny.includes('Read(//srv/apps/bots-secrets/**)'));
  assert.ok(r.permissions.deny.includes('Read(//srv/apps/bots-data/_server/**)'));
  assert.equal(r.permissions.defaultMode, 'dontAsk');
  assert.equal(r.autoMemoryDirectory, '/srv/apps/bots-data/news/memory');
  assert.equal(r.hooks.PreToolUse[0].hooks[0].command, cfg.guard + ' --research');
  const o = policyFor(parseBot('ops1', { description: 'x', preset: 'ops' }), cfg);
  assert.equal(o.hooks.PreToolUse[0].hooks[0].command, cfg.guard);
  assert.ok(r.permissions.deny.includes('Monitor') && o.permissions.deny.includes('Monitor'));
  assert.ok(r.permissions.deny.includes('Edit(~/.*)'));
  assert.ok(!o.permissions.deny.includes('Edit(~/.*)'));
  assert.ok(o.permissions.allow.includes('Bash'));
});

test('systemPromptFor substitutes <name>', () => {
  const b = parseBot('news', { description: 'x' }, 'do it');
  assert.equal(systemPromptFor(b, 'I am <name>, bots <name>'), 'I am news, bots news\n\ndo it');
  assert.deepEqual(MCP_EMPTY, { mcpServers: {} });
});

test('draft preset: no tools, research guard and denies', () => {
  const d = policyFor(parseBot('builder', { description: 'x', preset: 'draft' }), cfg);
  assert.deepEqual(d.permissions.allow, []);
  assert.equal(d.hooks.PreToolUse[0].hooks[0].command, cfg.guard + ' --research');
  assert.ok(d.permissions.deny.includes('Monitor') && d.permissions.deny.includes('Edit(~/.*)'));
});
