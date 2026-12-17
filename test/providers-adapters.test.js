import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { parseBot } from '../lib/botdef.js';
import { defaultProviderCatalog, loadProviderCatalog, SUPPORTED_DRIVERS } from '../lib/providers.js';
import { adapterForDriver, executableAdapter, prototypeForDriver, availability, catalogView } from '../lib/providers/index.js';
import * as claude from '../lib/providers/claude.js';
import * as codex from '../lib/providers/codex.js';

const fixture = name => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const cfg = loadConfig({});

test('only the Claude adapter is executable; the Codex prototype is fixture-only', () => {
  const cat = defaultProviderCatalog(cfg);
  assert.equal(executableAdapter({ providerId: 'claude', model: 'opus' }, cat), claude);
  assert.equal(adapterForDriver('claude'), claude);
  assert.equal(adapterForDriver('codex'), null);
  assert.equal(SUPPORTED_DRIVERS.has('codex'), false);
  assert.equal(prototypeForDriver('codex'), codex);
  assert.equal(codex.executable, false);
  assert.equal(codex.pinnedCli, null);
  assert.throws(() => codex.launch(), /not executable/);
  assert.throws(() => codex.sessionArgs(), /not implemented/);
  assert.equal(executableAdapter({ providerId: 'codex', model: 'gpt-5-codex' }, cat), null);
  for (const preset of ['ops', 'draft', 'sre']) {
    assert.equal(claude.supportsPreset(preset), true);
    assert.equal(codex.supportsPreset(preset), false);
  }
  assert.equal(claude.supportsPreset('browser'), false);
});

test('a catalog entry for an alternate driver stays disabled and cannot resolve an executable adapter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapters-'));
  try {
    const c = loadConfig({ BOTS_HOME: dir, BOTS_DATA: path.join(dir, 'data'), BOTS_SECRETS: path.join(dir, 'sec') });
    fs.writeFileSync(c.providersFile, JSON.stringify({
      codex: { vendor: 'openai', driver: 'codex', quotaPoolId: 'openai-codex', enabled: true, models: ['gpt-5-codex'], launch: { bin: '/x' } },
    }));
    const cat = loadProviderCatalog(c);
    assert.equal(cat.get('codex').enabled, false);
    assert.equal(executableAdapter({ providerId: 'codex', model: 'gpt-5-codex' }, cat), null);
    assert.deepEqual(availability(cat.get('codex'), c), { status: 'disabled' });
    // even if an admin-edited record were enabled, the unsupported driver status wins
    assert.deepEqual(availability({ ...cat.get('codex'), enabled: true }, c), { status: 'unsupported_driver' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Claude control files: policy, prompt, mcp and agents, with agents removed for draft', () => {
  const bot = parseBot('news', { description: 'x' });
  const files = claude.controlFiles({ bot, common: 'common <name>', project: null, cfg });
  assert.deepEqual(files.map(f => f.name), ['policy.json', 'system.md', 'mcp.json', 'agents.json']);
  assert.match(files[1].content, /news/);
  const draft = parseBot('builder', { description: 'x', preset: 'draft' });
  assert.deepEqual(claude.controlFiles({ bot: draft, common: 'c', cfg }).find(f => f.name === 'agents.json'), { name: 'agents.json', remove: true });
});

test('catalog availability reports a missing local Claude binary clearly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avail-'));
  try {
    const c = loadConfig({ BOTS_HOME: dir, BOTS_DATA: path.join(dir, 'data'), BOTS_SECRETS: path.join(dir, 'sec'), BOTS_OPT: path.join(dir, 'opt') });
    const cat = defaultProviderCatalog(c);
    assert.deepEqual(availability(cat.get('claude'), c), { status: 'missing_binary', detail: 'claude CLI is not installed' });
    fs.mkdirSync(c.claudeBinDir, { recursive: true });
    const bin = path.join(c.claudeBinDir, 'claude');
    fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(availability(cat.get('claude'), c).status, 'missing_binary');
    fs.mkdirSync(path.dirname(c.wrap), { recursive: true });
    fs.writeFileSync(c.wrap, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(availability(cat.get('claude'), c), { status: 'ready' });
    const view = catalogView(cat, c);
    assert.equal(view[0].id, 'claude');
    assert.equal(view[0].status, 'ready');
    assert.ok(!JSON.stringify(view).includes(c.opt) && !JSON.stringify(view).includes(c.wrap));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex fixture: startup and completion normalize without raw vendor payloads', () => {
  const events = codex.parseAll(fixture('codex-startup.jsonl'));
  assert.deepEqual(events.map(e => e.type), ['init', 'text', 'result']);
  assert.equal(events[0].sessionId, '0199f0c8-aaaa-bbbb-cccc-0123456789ab');
  assert.equal(events[1].text, 'Done: the file is updated.');
  assert.equal(events[2].sessionId, events[0].sessionId);
  assert.equal(events[2].isError, false);
  const o = codex.outcome(events);
  assert.equal(o.status, 'done');
  assert.equal(o.result.text, 'Done: the file is updated.');
  assert.equal(o.authFailed, false);
  assert.equal(o.limited, false);
  assert.equal(o.quota, null);
  const json = JSON.stringify(events);
  assert.ok(!json.includes('input_tokens') && !json.includes('cached_input_tokens') && !json.includes('"item"'));
  // chunked reads normalize identically
  const p = codex.createParser();
  const out = [];
  const raw = fixture('codex-startup.jsonl');
  for (let i = 0; i < raw.length; i += 11) out.push(...p.push(raw.slice(i, i + 11)));
  out.push(...p.end());
  assert.deepEqual(out, events);
});

test('Codex fixture: streamed command and MCP tool events map to normalized tool events', () => {
  const events = codex.parseAll(fixture('codex-tools.jsonl'));
  assert.deepEqual(events.map(e => e.type), ['init', 'tool', 'tool_result', 'tool', 'tool_result', 'text', 'result']);
  assert.equal(events[1].name, 'Bash');
  assert.equal(events[1].summary, 'Running a command');
  assert.match(events[1].input, /npm test/);
  assert.equal(events[1].id, 'item_1');
  assert.deepEqual([events[2].isError, events[2].text], [false, 'ok 12\n']);
  assert.equal(events[3].name, 'mcp__gmail__search');
  assert.equal(events[3].summary, 'gmail: search');
  assert.equal(events[4].isError, false);
  assert.equal(codex.outcome(events).status, 'done');
});

test('Codex fixture: quota failure carries the structured reset time', () => {
  const o = codex.outcome(codex.parseAll(fixture('codex-quota.jsonl')));
  assert.equal(o.status, 'error');
  assert.equal(o.limited, true);
  assert.equal(o.authFailed, false);
  assert.deepEqual(o.quota, { limited: true, resetAt: '2026-12-17T18:00:00.000Z' });
});

test('Codex fixture: provider authentication failure is distinguished from quota', () => {
  const o = codex.outcome(codex.parseAll(fixture('codex-auth.jsonl')));
  assert.equal(o.status, 'error');
  assert.equal(o.authFailed, true);
  assert.equal(o.limited, false);
  assert.equal(o.quota, null);
});

test('Codex fixture: interruption without a terminal turn is classified interrupted', () => {
  const events = codex.parseAll(fixture('codex-interrupted.jsonl'));
  assert.ok(events.some(e => e.type === 'text'));
  const o = codex.outcome(events);
  assert.equal(o.status, 'interrupted');
  assert.equal(o.result, null);
  assert.equal(o.limited, false);
  assert.equal(o.quota, null);
});
