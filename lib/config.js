import os from 'node:os';
import path from 'node:path';

export const NAME_RE = /^[a-z][a-z0-9-]{0,22}[a-z0-9]$/;
export const RUN_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9.\-\[\]]{0,63}$/;

function num(v, def, name, min = 0) {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(min ? `${name} must be an integer >= ${min}` : `${name} must be a non-negative integer`);
  }
  return n;
}

function validTz(tz) {
  const bad = () => new Error(`BOTS_TZ is not a valid IANA time zone: ${tz}`);
  let canon;
  try { canon = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone; } catch { throw bad(); }
  // offset strings ("+05:30") are valid for Intl but glibc reads the sign the other way
  if (/^[+-]/.test(canon)) throw bad();
  return canon;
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
    maxParallel: num(env.BOTS_MAX_PARALLEL, 2, 'BOTS_MAX_PARALLEL', 1),
    hosts: env.BOTS_HOSTS ? env.BOTS_HOSTS.split(',').map(s => s.trim()).filter(Boolean) : [`127.0.0.1:${port}`, `localhost:${port}`],
    tsUser: env.BOTS_TS_USER || null,
    sudo: env.BOTS_SUDO || 'sudo',
    serverUser: os.userInfo().username,
    serverDir: path.join(data, '_server'),
    ctlDir: path.join(data, '_ctl'),
    tokenPath: path.join(secrets, '_shared', 'claude-token'),
    claudeBinDir: path.join(opt, 'claude', 'bin'),
    current,
    wrap: path.join(current, 'claude-wrap.sh'),
    guard: path.join(current, 'guard.mjs'),
    binDir: path.join(current, 'bin'),
    operatorClaudeMd: path.join(path.dirname(data), 'CLAUDE.md'),
  });
}
