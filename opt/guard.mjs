#!/usr/bin/env node
// PreToolUse hook: blocks risky Bash commands. Fails open on bad input (the OS user is the real wall).
// --sre: the operator's on-call bot may use sudo/systemctl/docker, but not touch network, data, secrets, power limits or its own policy.
// Rules run per simple command (split on ; & | newline). A guardrail, not a sandbox: `sudo sh -c '...'` gets around it.
const NET_UNITS = 'ssh|sshd|tailscaled|NetworkManager|ufw|systemd-networkd';
const NET_UNIT = new RegExp(`(^|[\\s'"])(${NET_UNITS})(\\.service|\\.socket)?(?=$|[\\s'"*)<>])`);
const READ_ONLY = ['status', 'is-active', 'is-enabled', 'is-failed', 'show', 'cat', 'list-units', 'list-unit-files', 'list-dependencies', 'list-timers', 'list-sockets'];
const PROT = '/\\.claude/|bots-home|/_ctl/|/opt/bots';
const WRITE_CMD = /\b(tee|rm|mv|cp|chmod|chown|ln|install|truncate)\b|\bdd\b[^;&|\n]*\bof=|\bsed\b[^;&|\n]*\s(-[a-zA-Z]*i|--in-place)/;

const segs = c => c.split(/[;&|\n]+/).map(s => s.trim()).filter(Boolean);
// command word (after ( { shell keywords, sudo/timeout/xargs with their flags, and VAR=x) and its arguments
const WRAP = /^(sudo|time|nohup|timeout|xargs|exec|command|if|then|else|elif|do|while|until|!)$/;
const FLAG_VALUE = { sudo: /^-[ug]$/, timeout: /^-[ks]$/, xargs: /^-[INPdLEsa]$/ };
function parse(seg) {
  const w = seg.replace(/^[\s({]+/, '').replace(/[)}]+$/, '').split(/\s+/);
  let i = 0;
  while (i < w.length) {
    if (WRAP.test(w[i])) { const k = w[i++]; while (w[i]?.startsWith('-')) i += FLAG_VALUE[k]?.test(w[i]) ? 2 : 1; if (k === 'timeout') i++; } else if (/^\w+=/.test(w[i])) i++; else break;
  }
  return { c: (w[i] || '').replace(/^.*\//, ''), a: w.slice(i + 1) };
}
const sub = a => a.find(x => !x.startsWith('-'));
const verbOf = rest => rest.split(/\s+/).find(w => w && !w.startsWith('-') && !/^\d+$/.test(w));
const sysctlChanges = s => { const m = /\bsystemctl\b(.*)/.exec(s); return !!m && !READ_ONLY.includes(verbOf(m[1])); };
const writes = s => /(^|[^<])>/.test(s.replace(/\d*>&\d+/g, '').replace(/\d*>\s*\/dev\/null/g, '')) || WRITE_CMD.test(s);

function network(s) {
  const { c, a } = parse(s);
  const m = /\bsystemctl\b(.*)/.exec(s);
  if (m && !READ_ONLY.includes(verbOf(m[1])) && NET_UNIT.test(m[1])) return true;
  if (c === 'service' && NET_UNIT.test(a[0] || '') && a[1] !== 'status') return true;
  if (c === 'ip' && /\s(l|link|a|addr|address|r|ro|route|rule)\s/.test(` ${a.join(' ')} `) && /\s(set|add|del|delete|flush|replace|change)(\s|$)/.test(` ${a.join(' ')}`)) return true;
  if (/^(ifdown|ifup|netplan)$/.test(c)) return true;
  if (c === 'ufw') return sub(a) !== 'status';
  if (c === 'tailscale') return !['status', 'ip', 'ping', 'netcheck', 'version'].includes(sub(a));
  if (c === 'nft') return sub(a) !== 'list';
  if (c === 'nmcli') return a.some(x => /^(up|down|modify|delete|add|connect|disconnect|reload|off|on)$/.test(x));
  if (/^ip6?tables$/.test(c)) return !(a.some(x => /^(-L|-S|--list|--list-rules)$/.test(x)) && !a.some(x => /^-[ADIRFXPNZE]$|^--(append|delete|insert|replace|flush|delete-chain|policy|new-chain|zero|rename-chain)$/.test(x)));
  return /\/etc\/ssh|sshd_config|\/etc\/netplan|\/etc\/NetworkManager/.test(s);
}

const rmTarget = t => { t = t.replace(/^['"]|['"]$/g, ''); const n = t.replace(/\/+$/, ''); return n === '' || n === '/*' || n === '/srv' || n === '/home' || /^\/srv\/(apps\/)?[^/]+$/.test(n) || /^\/srv\/docker(\/|$)/.test(n) || /^\/home\/[^/]+$/.test(n); };

function data(s) {
  const { c, a } = parse(s);
  if (/\b(neon|neonctl)\b/.test(s) && /\b(delete|reset|restore)\b/.test(s)) return true;
  if (/\b(docker|podman|docker-compose)\b/.test(s) && (/\bvolume\s+(rm|remove|prune)\b|\bsystem\s+prune\b/.test(s) || /\bdown\b.*\s(-[a-zA-Z]*v[a-zA-Z]*|--volumes)(?=\s|$)/.test(s))) return true;
  if (c === 'rm' && (/backup/i.test(a.join(' ')) || a.some(x => !x.startsWith('-') && rmTarget(x)))) return true;
  if (c === 'find' && /\s(-delete|-exec\s+rm)\b/.test(s) && /backup/i.test(s)) return true;
  if (c === 'dropdb') return true;
  if (c === 'git' && /\bpush\b/.test(s) && /\s(--force\S*|-[a-zA-Z]*f[a-zA-Z]*)(?=\s|$)/.test(s)) return true;
  if (/\bdrop\s+(database|table|schema)\b/i.test(s) || /\btruncate\s+[^-\s]/i.test(s)) return true;
  if (/^mkfs(\.|$)|^wipefs$/.test(c)) return true;
  if (/^(fdisk|parted)$/.test(c)) return !a.includes('-l');
  if (c === 'sgdisk') return !a.includes('-p');
  if (c === 'dd') return /\bof=\/dev\/(?!null\b|zero\b)/.test(s);
  if (/\b(gsutil|gcloud)\b/.test(s) && /(?<=\s)(rm|delete)(?=\s|$)/.test(s)) return true;
  return false;
}

// whole command: deleting or moving backups through a pipe, xargs or after cd (same-segment cases are in data())
function backupDelete(c) {
  if (!/backup/i.test(c)) return false;
  let inDir = false;
  return segs(c).some(s => {
    const { c: w } = parse(s);
    const here = /backup/i.test(s);
    if (w === 'cd') { inDir = inDir || here; return false; }
    if (w === 'rm') return here || inDir || /\bxargs\b/.test(s);
    if (w === 'find') return /\s(-delete|-exec\s+rm)\b/.test(s) && (here || inDir);
    return (w === 'mv' || (w === 'rsync' && /--delete/.test(s))) && here;
  });
}

// `compose [flags] config` prints the resolved settings of the project
function composeConfig(s) {
  const { c, a } = parse(s);
  const all = s.split(/\s+/);
  const w = c === 'docker-compose' ? a : all.includes('compose') ? all.slice(all.indexOf('compose') + 1) : null;
  if (!w) return false;
  let i = 0;
  while (i < w.length && w[i].startsWith('-')) i += /^(-p|-f|--project-name|--file|--env-file|--profile|--project-directory|--ansi|--parallel)$/.test(w[i]) ? 2 : 1;
  return w[i] === 'config' && !/--services|--volumes|--images|\s-q\b|--quiet/.test(s);
}

function secrets(s) {
  const noRedir = s.replace(/\s*\d*>>?\s*\S+/g, '');
  if (s.includes('bots-secrets') || /\/proc\/.*environ/.test(s) || /\.ssh(?![\w-])|\.secrets|\.credentials\.json/.test(s)) return true;
  if (/\.env(?![A-Za-z0-9_])(?!\.(example|sample|template))/.test(s) || /\.(p8|pem)\b/.test(s) || /id_rsa|id_ed25519/.test(s)) return true;
  if (/print-(access|identity)-token|gh auth token|--show-token|secrets\s+versions\s+access/.test(s)) return true;
  if (/CREDENTIALS_DIRECTORY|\/run\/credentials|CLAUDE_CODE_OAUTH_TOKEN|\/etc\/default\/bots|\bexport\s+-p\b/.test(s)) return true;
  const p = parse(noRedir);
  if (!p.a.length && /^(env|set|export)$/.test(p.c)) return true;
  if (p.c === 'printenv' && !(p.a.length === 1 && /^(PATH|HOME|USER|LANG|TZ)$/.test(p.a[0]))) return true;
  if (/\b(docker|podman)\b/.test(s)) {
    if (/\bexec\b/.test(s) && /\benv$/.test(noRedir.trim())) return true;
    if (/\binspect\b/.test(s) && !/\b(network|volume|image|node|plugin)\s+inspect\b/.test(s) && (!/--format|\s-f(\s|=)/.test(s) || /\.Config\.Env|\.Env\b|json\s+\.\s*\}\}/.test(s))) return true;
  }
  if (composeConfig(s)) return true;
  return /\bgcloud\b/.test(s) && /\bdescribe\b/.test(s) && !/--format/.test(s);
}

const power = s => /cpu-guc-siniri|powercap|intel[-_]rapl|\/sys\/devices\/system\/cpu\/intel_pstate/.test(s) && (writes(s) || sysctlChanges(s));
const policy = s => new RegExp(`\\d*>>?\\s*\\S*(${PROT})`).test(s) || (new RegExp(PROT).test(s) && WRITE_CMD.test(s));

const SRE = [['network', network], ['data', data, backupDelete], ['secrets', secrets], ['power', power], ['policy', policy]]
  .map(([cat, f, whole]) => [cat, c => segs(c).some(f) || !!whole?.(c)]);

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { raw += c; });
process.stdin.on('end', () => {
  let cmd;
  try { cmd = JSON.parse(raw)?.tool_input?.command; } catch { process.exit(0); }
  if (typeof cmd !== 'string') process.exit(0); // both modes fail open on a missing command; the CLI allow list still applies
  if (process.argv.includes('--research') && !(/^\s*bots(\s|$)/.test(cmd) && !/[;&|`$()<>\n]/.test(cmd))) {
    process.stderr.write('blocked by platform policy\n'); process.exit(2);
  }
  if (process.argv.includes('--sre')) {
    const hit = SRE.find(([, test]) => test(cmd));
    if (hit) { process.stderr.write(`blocked by platform policy: ${hit[0]}\n`); process.exit(2); }
    process.exit(0);
  }
  const bad = /\b(crontab|systemctl|systemd-run|loginctl|docker|podman|sudo|su|ssh|scp|ufw|iptables|nft|tailscale|nmcli)\b/.test(cmd)
    || cmd.includes('bots-secrets') || /\/proc\/[^\s]*\/environ/.test(cmd);
  if (bad) { process.stderr.write('blocked by platform policy\n'); process.exit(2); }
  process.exit(0);
});
