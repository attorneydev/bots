// Provider catalog and selections. Task 1 only wires the default Claude driver;
// other configured drivers stay disabled until an execution adapter exists.
import fs from 'node:fs';
import { MODEL_RE } from './config.js';

export const DEFAULT_PROVIDER_ID = 'claude';
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const GPT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
export const CLAUDE_MODELS = ['opus', 'sonnet', 'haiku', 'fable', 'opusplan', 'default'];
// Drivers cleared to execute. The adapter registry (lib/providers/index.js) enforces this too.
export const SUPPORTED_DRIVERS = new Set(['claude', 'inference-broker']);

const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const MODEL_ID_RE = /^(?:[a-z][a-z0-9-]{0,30}\/)?[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,80}$/;
const BLOCKED_REASONS = new Set(['region_restricted', 'tool_isolation_unavailable']);
const OPTION_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const SELECTION_KEYS = ['providerId', 'model', 'options'];
const CLAUDE_OPTIONS = ['effort', 'fallbackModel'];

export class ProviderError extends Error {
  constructor(message, code = 'invalid_selection', field = 'selection') {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.field = field;
  }
}

const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
function cloneOptions(options) {
  return Object.fromEntries(Object.entries(options));
}

function parseOptions(options) {
  if (options === undefined) return undefined;
  if (!plain(options)) throw new ProviderError('options must be an object', 'invalid_selection', 'options');
  const entries = Object.entries(options);
  if (entries.length > 20) throw new ProviderError('too many options', 'invalid_selection', 'options');
  const out = {};
  for (const [k, v] of entries) {
    if (!OPTION_KEY_RE.test(k)) throw new ProviderError(`invalid option: ${k}`, 'invalid_selection', 'options');
    if (typeof v === 'string') {
      if (v.length > 200 || /[\x00-\x1f\x7f]/.test(v)) throw new ProviderError(`invalid option value: ${k}`, 'invalid_selection', 'options');
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new ProviderError(`invalid option value: ${k}`, 'invalid_selection', 'options');
    } else if (typeof v !== 'boolean') {
      throw new ProviderError(`invalid option value: ${k}`, 'invalid_selection', 'options');
    }
    out[k] = v;
  }
  return out;
}

function validateClaudeOptions(options) {
  if (!options) return undefined;
  for (const k of Object.keys(options)) {
    if (!CLAUDE_OPTIONS.includes(k)) throw new ProviderError(`unknown Claude option: ${k}`, 'invalid_option', 'options');
  }
  if (options.effort !== undefined && (typeof options.effort !== 'string' || !EFFORTS.includes(options.effort))) {
    throw new ProviderError(`invalid effort: ${String(options.effort)}`, 'invalid_option', 'options.effort');
  }
  if (options.fallbackModel !== undefined) {
    if (typeof options.fallbackModel !== 'string' || !options.fallbackModel.split(',').every(m => MODEL_RE.test(m))) {
      throw new ProviderError('invalid fallbackModel', 'invalid_option', 'options.fallbackModel');
    }
  }
  return cloneOptions(options);
}

function parseModel(providerId, model) {
  if (typeof model !== 'string' || !MODEL_ID_RE.test(model)) throw new ProviderError('invalid model', 'invalid_model', 'model');
  if (providerId === DEFAULT_PROVIDER_ID && !MODEL_RE.test(model)) throw new ProviderError('invalid model', 'invalid_model', 'model');
  return model;
}

// Structural selection validation shared by bot definitions before a catalog is available.
export function parseSelection(selection) {
  if (!plain(selection)) throw new ProviderError('selection must be an object');
  for (const k of Object.keys(selection)) {
    if (!SELECTION_KEYS.includes(k)) throw new ProviderError(`unknown selection key: ${k}`);
  }
  if (typeof selection.providerId !== 'string' || !PROVIDER_ID_RE.test(selection.providerId)) {
    throw new ProviderError('invalid providerId', 'invalid_selection', 'providerId');
  }
  const model = parseModel(selection.providerId, selection.model);
  let options = parseOptions(selection.options);
  if (selection.providerId === DEFAULT_PROVIDER_ID) options = validateClaudeOptions(options);
  const out = { providerId: selection.providerId, model };
  if (options && Object.keys(options).length) out.options = options;
  return out;
}

function catalogEntries(catalog) {
  if (catalog instanceof Map) return [...catalog.values()];
  if (Array.isArray(catalog)) return catalog;
  if (plain(catalog) && 'providers' in catalog) return catalogEntries(catalog.providers);
  if (plain(catalog)) return Object.entries(catalog).map(([id, v]) => plain(v) && v.id === undefined ? { ...v, id } : v);
  return [];
}

export function providerInstance(catalog, id) {
  for (const inst of catalogEntries(catalog)) {
    if (inst && inst.id === id) return inst;
  }
  return null;
}

export function defaultProviderCatalog(cfg = {}) {
  return new Map([[
    DEFAULT_PROVIDER_ID,
    {
      id: DEFAULT_PROVIDER_ID,
      vendor: 'anthropic',
      driver: 'claude',
      quotaPoolId: 'claude',
      enabled: true,
      models: [...CLAUDE_MODELS],
      launch: {
        binDir: cfg.claudeBinDir ?? null,
        wrap: cfg.wrap ?? null,
        tokenPath: cfg.tokenPath ?? null,
      },
    },
  ]]);
}

function validInstance(id, v) {
  if (!PROVIDER_ID_RE.test(id) || !plain(v)) return false;
  if (typeof v.vendor !== 'string' || !PROVIDER_ID_RE.test(v.vendor)) return false;
  if (typeof v.driver !== 'string' || !PROVIDER_ID_RE.test(v.driver)) return false;
  if (typeof v.quotaPoolId !== 'string' || !PROVIDER_ID_RE.test(v.quotaPoolId)) return false;
  if (typeof v.enabled !== 'boolean') return false;
  if (v.blockedReason !== undefined && (v.enabled || !BLOCKED_REASONS.has(v.blockedReason))) return false;
  if (!Array.isArray(v.models) || !v.models.length || v.models.length > 100 || !v.models.every(m => typeof m === 'string' && MODEL_ID_RE.test(m))) return false;
  if (new Set(v.models).size !== v.models.length) return false;
  if (v.launch !== undefined && !plain(v.launch)) return false;
  try {
    if (v.launch !== undefined && JSON.stringify(v.launch).length > 20_000) return false;
  } catch { return false; }
  return true;
}

// Missing _providers.json means the default Claude instance only. Invalid entries are
// skipped, and unsupported drivers can never be enabled in this task.
export function loadProviderCatalog(cfg = {}, { onError } = {}) {
  const providers = defaultProviderCatalog(cfg);
  const file = cfg.providersFile;
  if (!file) return providers;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') onError?.(new Error(`_providers.json: ${e.message}`));
    return providers;
  }
  if (!plain(raw)) { onError?.(new Error('_providers.json: must be an object')); return providers; }
  for (const [id, v] of Object.entries(raw)) {
    if (!validInstance(id, v)) { onError?.(new Error(`_providers.json: invalid provider ${id}`)); continue; }
    const launch = v.launch === undefined ? {} : JSON.parse(JSON.stringify(v.launch));
    providers.set(id, {
      id, vendor: v.vendor, driver: v.driver, quotaPoolId: v.quotaPoolId,
      enabled: v.enabled === true && (id === DEFAULT_PROVIDER_ID ? v.driver === 'claude'
        : v.driver === 'inference-broker' && (['eu', 'us'].includes(v.launch?.region)
          || (id === 'codex' && v.vendor === 'openai' && v.launch?.transport === 'chatgpt-plan'))),
      ...(v.blockedReason ? { blockedReason: v.blockedReason } : {}),
      models: [...v.models], launch,
    });
  }
  return providers;
}

export function validateSelection(selection, catalog, { allowDisabled = false } = {}) {
  const sel = parseSelection(selection);
  const inst = providerInstance(catalog, sel.providerId);
  if (!inst) throw new ProviderError(`unknown provider: ${sel.providerId}`, 'unknown_provider', 'providerId');
  if (!inst.enabled && !allowDisabled) throw new ProviderError(`provider ${sel.providerId} is disabled`, 'provider_disabled', 'providerId');
  if (inst.driver === 'claude') {
    if (!MODEL_RE.test(sel.model)) throw new ProviderError(`invalid model for ${sel.providerId}: ${sel.model}`, 'invalid_model', 'model');
    const fullId = /^claude-[a-z0-9]/.test(sel.model);
    if (!fullId && !inst.models.includes(sel.model)) {
      throw new ProviderError(`model ${sel.model} is not available on ${sel.providerId}`, 'invalid_model', 'model');
    }
    const opts = validateClaudeOptions(sel.options);
    if (opts && Object.keys(opts).length) sel.options = opts; else delete sel.options;
  } else {
    if (inst.driver === 'inference-broker' && sel.options) {
      const { effort, ...rest } = sel.options;
      // Only ChatGPT plan turns take a reasoning effort; other broker routes take no options.
      if (inst.launch?.transport !== 'chatgpt-plan' || Object.keys(rest).length || !GPT_EFFORTS.includes(effort)) {
        throw new ProviderError('the inference broker does not support these model options', 'invalid_option', 'options');
      }
    }
    if (!inst.models.includes(sel.model)) {
      throw new ProviderError(`model ${sel.model} is not available on ${sel.providerId}`, 'invalid_model', 'model');
    }
    if (inst.enabled && !SUPPORTED_DRIVERS.has(inst.driver)) {
      throw new ProviderError(`unsupported provider driver: ${inst.driver}`, 'unsupported_driver', 'providerId');
    }
  }
  return sel;
}

// Effective primary selection for a bot: explicit `primary`, else legacy Claude fields.
export function resolveSelection(bot, catalog, opts = {}) {
  if (!plain(bot)) throw new ProviderError('bot must be an object');
  if (bot.primary) return validateSelection(bot.primary, catalog, opts);
  const options = { effort: bot.effort ?? 'medium' };
  if (bot.fallbackModel) options.fallbackModel = bot.fallbackModel;
  return validateSelection({ providerId: DEFAULT_PROVIDER_ID, model: bot.model ?? 'opus', options }, catalog, opts);
}

// Effective selection to launch a run with. A run submitted after Task 1 carries its own
// persisted selection; older runs without one keep the bot's legacy Claude fields.
export function selectionForRun(bot, run) {
  if (run?.selection) return run.selection;
  const options = { effort: bot.effort ?? 'medium' };
  if (bot.fallbackModel) options.fallbackModel = bot.fallbackModel;
  return { providerId: DEFAULT_PROVIDER_ID, model: bot.model ?? 'opus', options };
}

// Cross-vendor fallback selection (distinct from Claude CLI's `fallbackModel` option).
export function resolveFallbackSelection(bot, catalog, opts = {}) {
  if (!plain(bot)) throw new ProviderError('bot must be an object');
  return bot.fallback ? validateSelection(bot.fallback, catalog, opts) : null;
}

// Browser-safe metadata: no launch configuration or credential paths.
export function publicCatalog(catalog) {
  return catalogEntries(catalog).filter(inst => plain(inst)).map(inst => ({
    id: inst.id,
    vendor: inst.vendor,
    driver: inst.driver,
    quotaPoolId: inst.quotaPoolId,
    enabled: inst.enabled === true,
    ...(inst.launch?.transport === 'chatgpt-plan' ? { login: 'chatgpt' } : {}),
    models: Array.isArray(inst.models) ? [...inst.models] : [],
  }));
}
