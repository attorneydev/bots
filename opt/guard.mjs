#!/usr/bin/env node
// PreToolUse hook: blocks risky Bash commands. Fails open on bad input (the OS user is the real wall).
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
  const bad = /\b(crontab|systemctl|systemd-run|loginctl|docker|podman|sudo|su|ssh|scp|ufw|iptables|nft|tailscale|nmcli)\b/.test(cmd)
    || cmd.includes('bots-secrets') || /\/proc\/[^\s]*\/environ/.test(cmd);
  if (bad) { process.stderr.write('blocked by platform policy\n'); process.exit(2); }
  process.exit(0);
});
