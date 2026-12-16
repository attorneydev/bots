import fs from 'node:fs';
import path from 'node:path';
import { createNotifyLimiter } from './ctl.js';
import { hiddenRoot, IP_PROPS, sandboxProps } from './unit.js';
import { createBotTools } from './bottools.js';

const NAME_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const ENV_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const OUT_MAX = 64 * 1024;
const STDIN_MAX = 64 * 1024;
const MAX_CONCURRENT = 4;
const plain = v => v && typeof v === 'object' && !Array.isArray(v);

// Returns a normalized entry or null (invalid entries disable only themselves).
export function parseEntry(e) {
  if (!plain(e) || !Array.isArray(e.argv) || !e.argv.length || !e.argv.every(a => typeof a === 'string')) return null;
  if (!path.isAbsolute(e.argv[0]) || /\{[^{}]*\}/.test(e.argv[0])) return null; // a placeholder in the program path would let a bot pick the program
  const secrets = e.secrets ?? {};
  const specs = e.args ?? {};
  if (!plain(secrets) || !plain(specs)) return null;
  for (const [env, ref] of Object.entries(secrets)) {
    if (!ENV_RE.test(env) || typeof ref !== 'string') return null;
    const m = /^(shared|bot):(.+)$/.exec(ref);
    if (!m || !NAME_RE.test(m[2])) return null;
  }
  const rules = {};
  for (const [k, s] of Object.entries(specs)) {
    if (!plain(s)) return null;
    if (Array.isArray(s.enum) && s.enum.length && s.enum.every(x => typeof x === 'string')) rules[k] = { enum: s.enum };
    else if (typeof s.pattern === 'string') {
      // anchored: an owner's unanchored pattern must not admit extra text
      try { new RegExp(s.pattern); rules[k] = { re: new RegExp(`^(?:${s.pattern})$`) }; } catch { return null; } // the raw pattern must compile alone: `a)|(b` must not
    } else return null;
  }
  for (const a of e.argv) for (const m of a.matchAll(/\{([^{}]*)\}/g)) if (!Object.hasOwn(rules, m[1])) return null;
  // literal non-secret values fixed by the operator (a bot cannot change them)
  const env = e.env ?? {};
  if (!plain(env) || !Object.entries(env).every(([k, v]) => ENV_RE.test(k) && k !== 'BOTS_BOT' && !Object.hasOwn(secrets, k) && typeof v === 'string' && v.length <= 200 && !/[\0-\x1f\x7f]/.test(v))) return null;
  const description = e.description ?? '';
  if (typeof description !== 'string' || description.length > 200 || /[\0-\x1f\x7f]/.test(description)) return null;
  if (e.selfEnable !== undefined && typeof e.selfEnable !== 'boolean') return null; // the operator lets bots enable this command for themselves
  const t = e.timeoutSec ?? 60;
  if (!Number.isInteger(t) || t < 1 || t > 120) return null;
  if (e.stdin !== undefined && typeof e.stdin !== 'boolean') return null;
  return { argv: e.argv, secrets, env, rules, timeoutSec: t, stdin: e.stdin === true, description, selfEnable: e.selfEnable === true };
}

export function createSecretRunFeature({ cfg, engine, exec, now = Date.now, ifaces }) {
  const tools = createBotTools({ cfg, engine, exec, parseEntry, now, ifaces });
  const limiter = createNotifyLimiter({ max: 30, windowMs: 3600_000, now: () => Number(now()) });
  let running = 0;
  const busyBots = new Set();
  const secretPath = (scope, name) => path.join(cfg.secrets, scope, name);

  async function secretRun(bot, args, data, stdin) {
    const id = args[0];
    if (args.length !== 1 || typeof id !== 'string') return { ok: false, error: 'command not allowed' };
    const listed = (engine.botDef(bot)?.commands ?? []).includes(id);
    const op = tools.opRaw();
    let entry;
    if (Object.hasOwn(op, id)) { // the operator's command wins over a bot's own of the same id
      const raw = op[id];
      entry = parseEntry(raw);
      if (!listed && !(entry?.selfEnable && tools.enabled(bot).includes(id)) && !tools.granted(bot, id, raw)) return { ok: false, error: 'command not allowed' };
    } else entry = tools.own(bot, id);
    if (!entry) return { ok: false, error: listed ? 'unknown command' : 'command not allowed' };
    if (stdin !== undefined && (!entry.stdin || typeof stdin !== 'string' || Buffer.byteLength(stdin) > STDIN_MAX)) return { ok: false, error: entry.stdin ? 'stdin must be a string of at most 64 KB' : 'stdin not allowed' };
    if (!plain(data)) return { ok: false, error: 'data must be an object' };
    const keys = Object.keys(data);
    const want = Object.keys(entry.rules);
    if (keys.length !== want.length || !want.every(k => Object.hasOwn(data, k))) return { ok: false, error: 'arguments do not match the command' };
    for (const k of want) {
      const v = data[k];
      const r = entry.rules[k];
      if (typeof v !== 'string' || v.length > 200 || /[\0-\x1f\x7f]/.test(v) || (r.enum ? !r.enum.includes(v) : !r.re.test(v))) return { ok: false, error: `invalid argument: ${k}` };
    }
    const envs = Object.keys(entry.secrets);
    const paths = envs.map(env => {
      const [scope, name] = entry.secrets[env].split(':');
      return secretPath(scope === 'shared' ? '_shared' : bot, name);
    });
    if (!paths.every(p => fs.existsSync(p))) return { ok: false, error: 'secret missing' };
    if (running >= MAX_CONCURRENT || busyBots.has(bot)) return { ok: false, error: 'busy' };
    if (!limiter.allow(bot)) return { ok: false, error: 'rate limited' };

    const argv = entry.argv.map(a => a.replace(/\{([^{}]*)\}/g, (_, k) => data[k]));
    const unitArgs = ['systemd-run', '--pipe', '--wait', '--collect', '--quiet', '--slice=agents.slice',
      '--expand-environment=no', // else systemd expands $VAR inside our argv elements
      '--setenv', `BOTS_BOT=${bot}`, // tools may name the calling bot
      ...Object.entries(entry.env).flatMap(([k, v]) => ['--setenv', `${k}=${v}`]),
      ...(entry.own ? [`--uid=bot-${bot}`, `--gid=bot-${bot}`] : ['-p', 'DynamicUser=yes']), '-p', `RuntimeMaxSec=${entry.timeoutSec}`, '-p', 'TimeoutStopSec=5',
      ...paths.flatMap((p, i) => ['-p', `LoadCredential=${envs[i]}:${p}`]),
      // a bot's own command runs as the bot with the bot's sandbox (its data dir stays writable) plus the LAN hosts it declared
      ...(entry.own ? [...sandboxProps({ bot: { name: bot }, cfg }), `WorkingDirectory=${cfg.data}/${bot}`, ...entry.hosts.map(h => `IPAddressAllow=${h}`)]
        : ['NoNewPrivileges=yes', 'PrivateTmp=yes', 'ProtectSystem=strict', 'ProtectHome=yes', `TemporaryFileSystem=${hiddenRoot(cfg)}:ro`, 'ProtectProc=invisible', ...IP_PROPS]).flatMap(p => ['-p', p]),
      '--', path.join(cfg.current, 'secret-wrap.sh'), envs.join(','), '--', ...argv];
    // Read just before exec, for redaction only; a vanished file means the run cannot be trusted either.
    let values;
    try { values = paths.map(p => fs.readFileSync(p, 'utf8').replace(/\n+$/, '')).filter(v => v.length >= 8).sort((a, b) => b.length - a.length); } catch { return { ok: false, error: 'secret missing' }; }
    running++; busyBots.add(bot);
    let r;
    try { r = await exec(cfg.sudo, unitArgs, { input: stdin ?? '' }); } finally { running--; busyBots.delete(bot); }
    // Redact before cutting so a secret straddling the cut cannot leak a prefix.
    const clean = s => {
      const b = Buffer.from(values.reduce((t, v) => t.split(v).join('[redacted]'), String(s ?? '')));
      if (b.length <= OUT_MAX) return b.toString();
      let end = OUT_MAX;
      while (end > 0 && (b[end] & 0xC0) === 0x80) end--; // do not split a UTF-8 character
      return b.subarray(0, end).toString();
    };
    return { ok: r.code === 0, code: r.code, stdout: clean(r.stdout), stderr: clean(r.stderr) };
  }

  return { name: 'secretrun', ctl: { 'secret-run': secretRun, ...tools.ctl }, route: tools.route };
}
