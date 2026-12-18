import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { catalogView } from '../lib/providers/index.js';
import {
  defaultProviderCatalog, loadProviderCatalog, validateSelection, resolveSelection,
  resolveFallbackSelection, publicCatalog, ProviderError,
} from '../lib/providers.js';

const catalog = () => defaultProviderCatalog({
  claudeBinDir: '/opt/private/claude/bin',
  wrap: '/opt/private/claude-wrap.sh',
  tokenPath: '/srv/private-secrets/claude-token',
});

const disabledCatalog = () => {
  const c = catalog();
  c.set('codex', {
    id: 'codex', vendor: 'openai', driver: 'codex', quotaPoolId: 'openai-codex',
    enabled: false, models: ['gpt-5-codex'], launch: { bin: '/opt/private/codex' },
  });
  return c;
};

test('default catalog exposes claude metadata without private launch config', () => {
  const c = catalog();
  const pub = publicCatalog(c);
  assert.deepEqual(pub, [{
    id: 'claude', vendor: 'anthropic', driver: 'claude', quotaPoolId: 'claude',
    enabled: true, models: ['opus', 'sonnet', 'haiku', 'fable', 'opusplan', 'default'],
  }]);
  const json = JSON.stringify(pub);
  assert.ok(!json.includes('/opt/private'));
  assert.ok(!json.includes('claude-token'));
  assert.ok(!('launch' in pub[0]));
});

test('loadProviderCatalog defaults to claude and keeps unsupported drivers disabled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'providers-'));
  try {
    const cfg = loadConfig({ BOTS_HOME: dir, BOTS_DATA: path.join(dir, 'data'), BOTS_SECRETS: path.join(dir, 'sec') });
    const missing = loadProviderCatalog(cfg);
    assert.deepEqual([...missing.keys()], ['claude']);
    assert.equal(missing.get('claude').enabled, true);

    fs.writeFileSync(cfg.providersFile, JSON.stringify({
      codex: { vendor: 'openai', driver: 'codex', quotaPoolId: 'openai-codex', enabled: true, models: ['gpt-5-codex'], launch: { bin: '/x' } },
      broken: { vendor: 'x' },
    }));
    const errors = [];
    const loaded = loadProviderCatalog(cfg, { onError: e => errors.push(e.message) });
    assert.equal(loaded.get('codex').enabled, false);
    assert.equal(loaded.get('codex').launch.bin, '/x');
    assert.ok(!loaded.has('broken'));
    assert.ok(errors.some(e => /broken/.test(e)));
    assert.ok(!JSON.stringify(publicCatalog(loaded)).includes('/x'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('legacy bot fields resolve as Claude settings and preserve full model ids', () => {
  const c = catalog();
  assert.deepEqual(resolveSelection({ model: 'sonnet', effort: 'low', fallbackModel: 'haiku,claude-opus-4-5[1m]' }, c), {
    providerId: 'claude', model: 'sonnet',
    options: { effort: 'low', fallbackModel: 'haiku,claude-opus-4-5[1m]' },
  });
  const full = resolveSelection({ model: 'claude-opus-4-5[1m]', effort: 'xhigh', fallbackModel: null }, c);
  assert.equal(full.providerId, 'claude');
  assert.equal(full.model, 'claude-opus-4-5[1m]');
  assert.equal(full.options.fallbackModel, undefined);

  const explicit = resolveSelection({
    primary: { providerId: 'claude', model: 'claude-sonnet-4-5', options: { effort: 'high' } },
    fallback: { providerId: 'claude', model: 'haiku', options: { effort: 'low' } },
  }, c);
  assert.deepEqual(explicit, { providerId: 'claude', model: 'claude-sonnet-4-5', options: { effort: 'high' } });
  assert.deepEqual(resolveFallbackSelection({
    fallback: { providerId: 'claude', model: 'haiku', options: { effort: 'low' } },
  }, c), { providerId: 'claude', model: 'haiku', options: { effort: 'low' } });
  assert.equal(resolveFallbackSelection({ model: 'opus' }, c), null);
});

test('invalid models and options are rejected', () => {
  const c = catalog();
  for (const bad of ['--x', 'opes', 'a b', '']) {
    assert.throws(() => validateSelection({ providerId: 'claude', model: bad }, c), e => e instanceof ProviderError && e.code === 'invalid_model');
  }
  for (const options of [
    { effort: 'huge' }, { bogus: true }, { fallbackModel: 'haiku,--x' },
    { fallbackModel: 5 }, [], { effort: ['low'] },
  ]) {
    assert.throws(() => validateSelection({ providerId: 'claude', model: 'sonnet', options }, c), ProviderError, JSON.stringify(options));
  }
  assert.throws(() => validateSelection({ providerId: 'claude', model: 'sonnet', extra: 1 }, c), ProviderError);
  assert.throws(() => validateSelection({ providerId: 'unknown', model: 'x' }, c), e => e.code === 'unknown_provider');
});

test('disabled providers are rejected for new runs but preserved for history labels', () => {
  const c = disabledCatalog();
  const sel = { providerId: 'codex', model: 'gpt-5-codex', options: { reasoningEffort: 'high' } };
  assert.throws(() => validateSelection(sel, c), e => e instanceof ProviderError && e.code === 'provider_disabled');
  assert.throws(() => resolveSelection({ primary: sel }, c), e => e.code === 'provider_disabled');
  assert.deepEqual(validateSelection(sel, c, { allowDisabled: true }), sel);
  assert.throws(() => validateSelection({ providerId: 'codex', model: 'not-a-model' }, c, { allowDisabled: true }), e => e.code === 'invalid_model');
  assert.deepEqual(publicCatalog(c).find(p => p.id === 'codex'), {
    id: 'codex', vendor: 'openai', driver: 'codex', quotaPoolId: 'openai-codex', enabled: false, models: ['gpt-5-codex'],
  });
});

test('configured provider blocks are visible without enabling their models', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'providers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = loadConfig({ BOTS_HOME: dir });
  const go = {
    vendor: 'opencode', driver: 'opencode', quotaPoolId: 'opencode-go',
    enabled: false, models: ['opencode-go/deepseek-v4.1-flash'], blockedReason: 'region_restricted',
  };
  fs.writeFileSync(cfg.providersFile, JSON.stringify({
    opencode: go,
    codex: { vendor: 'openai', driver: 'codex', quotaPoolId: 'codex-chatgpt',
      enabled: false, models: ['gpt-6.2-sol'], blockedReason: 'tool_isolation_unavailable' },
    invalid: { ...go, enabled: true },
  }));
  const configured = loadProviderCatalog(cfg);
  const view = catalogView(configured, cfg);
  assert.equal(view.find(provider => provider.id === 'opencode').status, 'region_restricted');
  assert.equal(view.find(provider => provider.id === 'codex').status, 'tool_isolation_unavailable');
  assert.equal(configured.has('invalid'), false);
  const selection = { providerId: 'opencode', model: go.models[0] };
  assert.deepEqual(validateSelection(selection, configured, { allowDisabled: true }), selection);
  assert.throws(() => validateSelection(selection, configured), e => e.code === 'provider_disabled');
});
