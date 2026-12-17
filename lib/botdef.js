import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE, MODEL_RE } from './config.js';
import { EFFORTS, parseSelection } from './providers.js';
import { parseEntry } from './schedule.js';

export { NAME_RE };

export class BotDefError extends Error {
  constructor(field, msg) { super(msg); this.name = 'BotDefError'; this.field = field; }
}

const PRESETS = ['ops', 'draft', 'sre'];
const COMMAND_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

function intIn(v, def, lo, hi, field) {
  if (v === undefined) return def;
  if (!Number.isInteger(v) || v < lo || v > hi) throw new BotDefError(field, `${field} must be an integer ${lo}-${hi}`);
  return v;
}

export function parseBot(name, obj, instructions = '') {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new BotDefError('name', 'invalid bot name');
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new BotDefError('bot', 'bot.json must be an object');
  const dn = obj.displayName;
  if (dn !== undefined && (typeof dn !== 'string' || !dn.trim() || dn.trim().length > 40)) throw new BotDefError('displayName', 'displayName must be 1-40 chars');
  const d = obj.description;
  if (typeof d !== 'string' || !d.trim() || d.length > 200) throw new BotDefError('description', 'description must be 1-200 chars');
  let preset = obj.preset ?? 'ops';
  if (preset === 'research') preset = 'ops'; // legacy
  if (preset === 'browser' || preset === 'assistant') throw new BotDefError('preset', `preset ${preset} is not available yet`);
  if (!PRESETS.includes(preset)) throw new BotDefError('preset', `preset must be one of ${PRESETS.join(', ')}`);
  if (obj.maintainer !== undefined && typeof obj.maintainer !== 'boolean') throw new BotDefError('maintainer', 'maintainer must be boolean');
  if (obj.maintainer && preset !== 'sre') throw new BotDefError('maintainer', 'maintainer is only allowed with preset sre');
  const primary = obj.primary == null ? null : (() => {
    try { return parseSelection(obj.primary); } catch (e) { throw new BotDefError('primary', e.message); }
  })();
  const fallback = obj.fallback == null ? null : (() => {
    try { return parseSelection(obj.fallback); } catch (e) { throw new BotDefError('fallback', e.message); }
  })();
  const model = obj.model ?? (primary?.providerId === 'claude' ? primary.model : 'opus');
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new BotDefError('model', 'invalid model');
  const fb = obj.fallbackModel ?? (primary?.providerId === 'claude' ? primary.options?.fallbackModel ?? null : null);
  if (fb !== null && (typeof fb !== 'string' || !fb.split(',').every(m => MODEL_RE.test(m)))) throw new BotDefError('fallbackModel', 'invalid fallbackModel');
  const effort = obj.effort ?? (primary?.providerId === 'claude' ? primary.options?.effort ?? 'medium' : 'medium');
  if (!EFFORTS.includes(effort)) throw new BotDefError('effort', `effort must be one of ${EFFORTS.join(', ')}`);
  if (obj.priority !== undefined && typeof obj.priority !== 'boolean') throw new BotDefError('priority', 'priority must be boolean');
  const sched = obj.schedule ?? [];
  if (!Array.isArray(sched) || sched.length > 20) throw new BotDefError('schedule', 'schedule must be an array of at most 20 entries');
  const schedule = sched.map((s, i) => {
    try { return parseEntry(s); } catch (e) { throw new BotDefError(`schedule[${i}].${e.field}`, `schedule[${i}].${e.field}: ${e.message}`); }
  });
  const cmds = obj.commands ?? [];
  if (!Array.isArray(cmds) || cmds.length > 20 || !cmds.every(c => typeof c === 'string' && COMMAND_RE.test(c))) throw new BotDefError('commands', 'commands must be an array of at most 20 ids (a-z, 0-9, -)');
  const conns = obj.connectors ?? [];
  if (!Array.isArray(conns) || conns.length > 10 || !conns.every(c => typeof c === 'string' && COMMAND_RE.test(c))) throw new BotDefError('connectors', 'connectors must be an array of at most 10 ids (a-z, 0-9, -)');
  const project = obj.project ?? null;
  if (project !== null && (typeof project !== 'string' || !NAME_RE.test(project))) throw new BotDefError('project', 'project must be a project id');
  return {
    name, project, displayName: dn?.trim() ?? null, description: d, preset, model, fallbackModel: fb, effort,
    primary, fallback,
    timeoutMin: intIn(obj.timeoutMin, 30, 1, 120, 'timeoutMin'),
    priority: obj.priority ?? false, maintainer: obj.maintainer ?? false,
    maxRunsPerHour: intIn(obj.maxRunsPerHour, 6, 1, 60, 'maxRunsPerHour'),
    schedule, commands: cmds, connectors: conns, instructions,
  };
}

export function loadBots(homeDir) {
  const bots = new Map();
  const errors = [];
  for (const e of fs.readdirSync(homeDir, { withFileTypes: true })) {
    if (!e.isDirectory() || !NAME_RE.test(e.name)) continue;
    try {
      const dir = path.join(homeDir, e.name);
      const obj = JSON.parse(fs.readFileSync(path.join(dir, 'bot.json'), 'utf8'));
      let ins = '';
      try { ins = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      bots.set(e.name, parseBot(e.name, obj, ins));
    } catch (err) { errors.push({ name: e.name, error: err.message }); }
  }
  return { bots, errors };
}
