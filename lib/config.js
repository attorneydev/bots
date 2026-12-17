import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NAME_RE = /^[a-z][a-z0-9-]{0,22}[a-z0-9]$/;
export const RUN_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
// a known alias or a full claude-* id (a typo like "opes" must fail at load, not at 08:00)
export const MODEL_RE = /^(?:opus|sonnet|haiku|fable|opusplan|default|claude-[a-z0-9][a-z0-9.-]{0,60})(?:\[1m\])?$/;

function num(v, def, name, min = 0) {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(min ? `${name} must be an integer >= ${min}` : `${name} must be a non-negative integer`);
  }
  return n;
}

function validTz(tz) {
  // glibc reads TZ from /usr/share/zoneinfo (case-sensitive, modern names only), so Intl alone is not enough
  const ok = !tz.startsWith('/') && !tz.includes('..') && fs.existsSync(path.join('/usr/share/zoneinfo', tz));
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error(`BOTS_TZ is not a valid IANA time zone: ${tz}`); }
  if (!ok) throw new Error(`BOTS_TZ is not a valid IANA time zone: ${tz}`);
  return tz;
}

export function loadConfig(env = process.env) {
  const home = env.BOTS_HOME || '/srv/apps/bots-home';
  const data = env.BOTS_DATA || '/srv/apps/bots-data';
  const secrets = env.BOTS_SECRETS || '/srv/apps/bots-secrets';
  const opt = env.BOTS_OPT || '/opt/bots';
  const port = num(env.PORT, 8787, 'PORT');
  const current = path.join(opt, 'current');
  return Object.freeze({
    home, data, secrets, opt, port,
    tz: validTz(env.BOTS_TZ || 'Europe/Amsterdam'),
    publicUrl: env.BOTS_PUBLIC_URL?.trim() || null,
    maxParallel: num(env.BOTS_MAX_PARALLEL, 2, 'BOTS_MAX_PARALLEL', 1),
    limitHoldMin: num(env.BOTS_LIMIT_HOLD_MIN, 30, 'BOTS_LIMIT_HOLD_MIN', 1),
    hosts: env.BOTS_HOSTS ? env.BOTS_HOSTS.split(',').map(s => s.trim()).filter(Boolean) : [`127.0.0.1:${port}`, `localhost:${port}`],
    tsUser: env.BOTS_TS_USER || null,
    whisperBin: env.BOTS_WHISPER_BIN || null,
    whisperModel: env.BOTS_WHISPER_MODEL || null,
    whisperVad: env.BOTS_WHISPER_VAD || null,
    dictationLang: env.BOTS_DICTATION_LANG || 'en', // fixed on purpose: 'auto' costs an extra full-window encode (5x slower on a laptop CPU)
    sudo: env.BOTS_SUDO || 'sudo',
    serverUser: os.userInfo().username,
    serverHome: os.userInfo().homedir,
    appDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), // holds server.js
    serverDir: path.join(data, '_server'),
    ctlDir: path.join(data, '_ctl'),
    providersFile: path.join(home, '_providers.json'),
    tokenPath: path.join(secrets, '_shared', 'claude-token'),
    claudeBinDir: path.join(opt, 'claude', 'bin'),
    current,
    wrap: path.join(current, 'claude-wrap.sh'),
    guard: path.join(current, 'guard.mjs'),
    binDir: path.join(current, 'bin'),
    operatorClaudeMd: path.join(path.dirname(data), 'CLAUDE.md'),
  });
}
