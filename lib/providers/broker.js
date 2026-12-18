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

export const supportsPreset = preset => presets.has(preset);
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

export function controlFiles({ bot, common }) {
  return [
    { name: 'system.md', content: systemPromptFor(bot, common) },
    ...['policy.json', 'mcp.json', 'agents.json'].map(name => ({ name, remove: true })),
  ];
}

export function launch({ bot, cfg, selection, provider }) {
  if (!supportsPreset(bot.preset) || bot.connectors?.length) throw new Error('inference broker supports only tool-free draft bots');
  if (probe({ cfg, provider }).status !== 'ready') throw new Error('inference broker unavailable');
  return {
    props: [
      'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX',
      `BindReadOnlyPaths=${socket(cfg, provider)}:${unitSocket}`,
    ],
    env: ['LANG=C.UTF-8'],
    argv: [process.execPath, worker(cfg), unitSocket, path.join(cfg.ctlDir, bot.name, 'system.md'), selection.model],
  };
}

export function outcome(events) {
  const result = claudeOutcome(events);
  if (events.some(event => event.type === 'api_error' && event.error === 'authentication_failed')) {
    return { ...result, authFailed: true };
  }
  return result;
}
