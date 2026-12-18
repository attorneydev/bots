import fs from 'node:fs';
import path from 'node:path';
import { systemPromptFor } from '../policy.js';
export { createParser, parseAll } from './claude.js';
import { outcome as claudeOutcome } from './claude.js';

export const driver = 'inference-broker';
export const executable = true;
export const supportsResume = false;
export const presets = new Set(['draft']);
const unitSocket = '/run/bots-inference.sock';

export const isChatGPTPlan = provider => provider?.launch?.transport === 'chatgpt-plan';
export const presetsFor = provider => isChatGPTPlan(provider) ? ['draft', 'ops', 'sre'] : [...presets];
export const supportsPreset = (preset, provider) => presetsFor(provider).includes(preset);
const worker = cfg => path.join(cfg.current, 'inference-worker.mjs');
const socket = (cfg, provider) => provider.launch?.transport === 'chatgpt-plan'
  ? path.join(cfg.serverDir, 'chatgpt-plan', 'inference.sock')
  : path.join(cfg.serverDir, 'provider-brokers', provider.id + '.sock');

export function probe({ cfg, provider }) {
  if (!cfg || !provider) return { status: 'broker_not_configured' };
  try { fs.accessSync(worker(cfg), fs.constants.R_OK); } catch { return { status: 'missing_binary' }; }
  try {
    if (fs.lstatSync(socket(cfg, provider)).isSocket()) return { status: 'ready' };
  } catch { /* the operator has not provisioned the socket */ }
  return { status: 'broker_not_configured' };
}

export function controlFiles({ bot, common, provider }) {
  if (isChatGPTPlan(provider)) return [{
    name: 'chatgpt.md',
    content: 'This turn is text-only. You have no tools, workspace, connectors, or shell.\n\n' + systemPromptFor(bot, common),
  }];
  return [
    { name: 'system.md', content: systemPromptFor(bot, common) },
    ...['policy.json', 'mcp.json', 'agents.json'].map(name => ({ name, remove: true })),
  ];
}

export function launch({ bot, cfg, selection, provider }) {
  const isolated = isChatGPTPlan(provider);
  if (!supportsPreset(bot.preset, provider) || (!isolated && bot.connectors?.length)) throw new Error('inference broker does not support this bot');
  if (probe({ cfg, provider }).status !== 'ready') throw new Error('inference broker unavailable');
  const system = path.join(cfg.ctlDir, bot.name, isolated ? 'chatgpt.md' : 'system.md');
  return {
    isolated,
    props: [
      'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX',
      `BindReadOnlyPaths=${socket(cfg, provider)}:${unitSocket}`,
      ...(isolated ? [`LoadCredential=system.md:${system}`] : []),
    ],
    env: ['LANG=C.UTF-8'],
    argv: [process.execPath, worker(cfg), unitSocket, isolated ? '-' : system, selection.model,
      ...(isolated && selection.options?.effort ? [selection.options.effort] : [])],
  };
}

export function outcome(events) {
  const result = claudeOutcome(events);
  if (events.some(event => event.type === 'api_error' && event.error === 'authentication_failed')) {
    return { ...result, authFailed: true };
  }
  return result;
}
