#!/usr/bin/env node
// PreToolUse hook: blocks risky Bash commands. Fails open on bad input (the OS user is the real wall).
// --sre: the operator's on-call bot may use sudo/systemctl/docker, but not touch network, data, secrets, power limits or its own policy.
const READ_ONLY = ['status', 'is-active', 'is-enabled', 'show', 'cat', 'list-units'];
const NET_UNIT = /(^|\s)(ssh|sshd|tailscaled|NetworkManager|ufw|systemd-networkd)(\.service|\.socket)?(?=\s|$)/;
const systemctlNet = c => {
  const m = /\bsystemctl\b(.*)/s.exec(c);
  if (!m) return false;
  const verb = m[1].split(/\s+/).find(w => w && !w.startsWith('-'));
  return !READ_ONLY.includes(verb) && NET_UNIT.test(m[1]);
};
const SRE = [
  ['network', c => /\b(ufw|iptables|ip6tables|nft|tailscale|nmcli|netplan)\b/.test(c) || systemctlNet(c) || /\/etc\/ssh|sshd_config|\/etc\/netplan|\/etc\/NetworkManager/.test(c)],
  ['data', c => (/\b(neon|neonctl)\b/.test(c) && /\b(delete|reset|restore)\b/.test(c))
    || (/\b(docker|podman)\b/.test(c) && (/volume\s+(rm|prune)|system\s+prune/.test(c) || (/\bdown\b/.test(c) && /\s-[a-zA-Z]*v[a-zA-Z]*(\s|$)|--volumes/.test(c))))
    || /\bgcloud\b.*\bdelete\b/s.test(c) || /\b(drop\s+(database|table|schema)|truncate)\b/i.test(c)
    || /\b(mkfs(\.\w+)?|wipefs|fdisk|parted|sgdisk)\b/.test(c) || /\bdd\b.*\bof=\/dev\//s.test(c)
    || (/\brm\b/.test(c) && /\/srv\/backup|\/backups\b/.test(c))
    || (/\bgit\s+push\b/.test(c) && /\s(--force\S*|-f)(\s|$)/.test(c))
    || /\bgsutil\b.*\brm\b/s.test(c) || /\bgcloud\s+storage\b.*\brm\b/s.test(c)],
  ['secrets', c => c.includes('bots-secrets') || /\/proc\/[^\s]*\/environ/.test(c) || /\.ssh\/|\.secrets|\.credentials\.json/.test(c)
    || /\.env(?=$|[\s'".])/.test(c) || /\.(p8|pem)(?=$|[\s'"])/.test(c) || /id_rsa|id_ed25519/.test(c)
    || /print-(access|identity)-token|gh auth token|\bprintenv\b/.test(c) || c.split(/[;&|\n]+/).some(p => /^(sudo\s+)?env$/.test(p.trim()))],
  ['power', c => /cpu-guc-siniri|powercap|intel[-_]rapl|\/sys\/devices\/system\/cpu\/intel_pstate/.test(c)],
  ['policy', c => /\/\.claude\/|bots-home|\/_ctl\//.test(c) && />|\btee\b|\bsed\s+-i|\b(rm|mv|cp|chmod|chown|ln|install|truncate)\b/.test(c)],
];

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
    process.exit(0); // guardrails, not a sandbox: `sudo sh -c` can get around patterns
  }
  const bad = /\b(crontab|systemctl|systemd-run|loginctl|docker|podman|sudo|su|ssh|scp|ufw|iptables|nft|tailscale|nmcli)\b/.test(cmd)
    || cmd.includes('bots-secrets') || /\/proc\/[^\s]*\/environ/.test(cmd);
  if (bad) { process.stderr.write('blocked by platform policy\n'); process.exit(2); }
  process.exit(0);
});
