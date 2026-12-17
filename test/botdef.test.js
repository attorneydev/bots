import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseBot, loadBots, BotDefError } from '../lib/botdef.js';

test('parseBot defaults', () => {
  const b = parseBot('news', { description: 'x' });
  assert.equal(b.preset, 'ops');
  assert.equal(b.model, 'opus');
  assert.equal(b.effort, 'medium');
  assert.equal(b.timeoutMin, 30);
  assert.equal(b.maxRunsPerHour, 6);
  assert.deepEqual(b.schedule, []);
  assert.equal(b.fallbackModel, null);
  assert.equal(b.primary, null);
  assert.equal(b.fallback, null);
  assert.equal(b.priority, false);
});

test('parseBot accepts draft preset and commands, defaults commands to []', () => {
  assert.equal(parseBot('news', { description: 'x', preset: 'draft' }).preset, 'draft');
  assert.deepEqual(parseBot('news', { description: 'x' }).commands, []);
  assert.deepEqual(parseBot('news', { description: 'x', commands: ['ab', 'daily-report'] }).commands, ['ab', 'daily-report']);
  for (const commands of [['A'], ['a'], ['a-'], ['1a'], 'x', Array(21).fill('ab'), [5]]) {
    assert.throws(() => parseBot('news', { description: 'x', commands }), e => e instanceof BotDefError && e.field === 'commands');
  }
  assert.equal(parseBot('news', { description: 'x', commands: Array(20).fill('ab') }).commands.length, 20);
});

test('parseBot project: optional NAME_RE id', () => {
  assert.equal(parseBot('news', { description: 'x' }).project, null);
  assert.equal(parseBot('news', { description: 'x', project: 'merge' }).project, 'merge');
  for (const project of ['Merge', 'a', '../x', 5, '']) assert.throws(() => parseBot('news', { description: 'x', project }), e => e instanceof BotDefError && e.field === 'project');
});

test('maintainer: boolean, sre only', () => {
  assert.equal(parseBot('mt', { description: 'x', preset: 'sre', maintainer: true }).maintainer, true);
  assert.equal(parseBot('mt', { description: 'x' }).maintainer, false);
  for (const o of [{ maintainer: true }, { preset: 'draft', maintainer: true }, { preset: 'sre', maintainer: 'yes' }])
    assert.throws(() => parseBot('mt', { description: 'x', ...o }), e => e.field === 'maintainer');
});

test('parseBot rejects', () => {
  const ok = { description: 'x' };
  const bad = [
    ['news', {}],
    ['news', { ...ok, preset: 'browser' }],
    ['news', { ...ok, preset: 'assistant' }],
    ['news', { ...ok, model: '--x' }],
    ['news', { ...ok, fallbackModel: 'haiku,--x' }],
    ['news', { ...ok, timeoutMin: 0 }],
    ['news', { ...ok, timeoutMin: 121 }],
    ['news', { ...ok, schedule: Array(21).fill({ freq: 'hourly', time: '00:05', prompt: 'p' }) }],
    ['Bad', ok], ['a', ok], ['-x', ok], ['x-', ok], ['_x', ok], ['a'.repeat(25), ok],
  ];
  bad.push(['news', { ...ok, description: '   ' }], ['news', { ...ok, effort: 'huge' }], ['news', { ...ok, priority: 'yes' }],
    ['news', { ...ok, maxRunsPerHour: 0 }], ['news', { ...ok, maxRunsPerHour: 61 }],
    ['news', { ...ok, schedule: [{ freq: 'hourly', time: '00:05', prompt: 'p' }, { freq: 'daily', time: '25:00', prompt: 'p' }] }]);
  for (const [n, o] of bad) assert.throws(() => parseBot(n, o), BotDefError, JSON.stringify([n, o]).slice(0, 80));
  assert.throws(() => parseBot('news', { description: 'x', schedule: [{ freq: 'hourly', time: '00:05', prompt: 'p' }, { freq: 'daily', time: '25:00', prompt: 'p' }] }), e => e.field === 'schedule[1].time');
  assert.throws(() => parseBot('news', {}), e => e.field === 'description');
});

test('loadBots skips non-bot dirs and reports invalid bots', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'botdef-'));
  fs.mkdirSync(path.join(d, 'ok'));
  fs.writeFileSync(path.join(d, 'ok', 'bot.json'), JSON.stringify({ description: 'fine' }));
  fs.writeFileSync(path.join(d, 'ok', 'CLAUDE.md'), 'be nice');
  fs.mkdirSync(path.join(d, 'bad'));
  fs.writeFileSync(path.join(d, 'bad', 'bot.json'), '{}');
  fs.mkdirSync(path.join(d, '_trash'));
  fs.mkdirSync(path.join(d, '.git'));
  fs.writeFileSync(path.join(d, '_common.md'), 'x');
  const { bots, errors } = loadBots(d);
  assert.deepEqual([...bots.keys()], ['ok']);
  assert.equal(bots.get('ok').instructions, 'be nice');
  assert.deepEqual(errors.map(e => e.name), ['bad']);
});

test('parseBot accepts sre, still rejects unknown presets', () => {
  assert.equal(parseBot('oncall', { description: 'x', preset: 'sre' }).preset, 'sre');
  assert.throws(() => parseBot('oncall', { description: 'x', preset: 'root' }), /preset/);
});

test('legacy research preset loads as ops', () => {
  assert.equal(parseBot('old', { description: 'x', preset: 'research' }).preset, 'ops');
});

test('parseBot displayName: optional, trimmed, 1-40 chars string', () => {
  assert.equal(parseBot('news', { description: 'x' }).displayName, null);
  assert.equal(parseBot('news', { description: 'x', displayName: '  Mail Asistanı ' }).displayName, 'Mail Asistanı');
  for (const v of ['x'.repeat(41), '  ', 5]) assert.throws(() => parseBot('news', { description: 'x', displayName: v }), BotDefError);
});

test('parseBot primary/fallback selections and legacy Claude fields', () => {
  const b = parseBot('news', {
    description: 'x',
    primary: { providerId: 'claude', model: 'claude-opus-4-5[1m]', options: { effort: 'high', fallbackModel: 'haiku' } },
    fallback: { providerId: 'codex', model: 'gpt-5-codex', options: { reasoningEffort: 'high' } },
  });
  assert.deepEqual(b.primary, { providerId: 'claude', model: 'claude-opus-4-5[1m]', options: { effort: 'high', fallbackModel: 'haiku' } });
  assert.deepEqual(b.fallback, { providerId: 'codex', model: 'gpt-5-codex', options: { reasoningEffort: 'high' } });
  assert.equal(b.model, 'claude-opus-4-5[1m]');
  assert.equal(b.effort, 'high');
  assert.equal(b.fallbackModel, 'haiku');

  const legacy = parseBot('old', { description: 'x', model: 'claude-sonnet-4-5', effort: 'low', fallbackModel: 'haiku' });
  assert.equal(legacy.model, 'claude-sonnet-4-5');
  assert.equal(legacy.primary, null);
  assert.equal(legacy.fallbackModel, 'haiku');

  for (const [field, value] of [
    ['primary', 'claude'], ['primary', { providerId: 'claude', model: 'opes' }],
    ['primary', { providerId: 'claude', model: 'sonnet', options: { effort: 'huge' } }],
    ['fallback', { providerId: 'codex', model: 'bad model' }],
    ['fallback', { providerId: 'claude', model: 'sonnet', extra: 1 }],
  ]) {
    assert.throws(() => parseBot('news', { description: 'x', [field]: value }), e => e instanceof BotDefError && e.field === field);
  }
});
