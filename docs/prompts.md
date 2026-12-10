# Ready-made prompts for an AI coding agent

Paste one into Claude Code, Codex or a similar agent running on the server. Replace `attorneydev` with the GitHub owner of the
repository. Every prompt points the agent at [AGENTS.md](../AGENTS.md), which holds the exact commands and rules. Doing
these steps by hand works too; see the README.

All prompts end with the same safety reminder: the agent never reads or pastes secrets, and **you** store the Claude token
(`bin/bots-secrets claude-token`, after `claude setup-token`).

## 1. Install on this machine

Use when: a fresh server, local access only (add Tailscale later with prompt 2).

```
Install bots from https://github.com/attorneydev/bots on this machine. Clone it, read AGENTS.md and follow it exactly.
Run the preflight checks, then `sudo ./install.sh --dry-run`, then the real install. Ask me only for what you cannot
detect. This request authorizes running install.sh with sudo. Never read, paste or ask for secrets or tokens; when done,
tell me the command I must run myself to store my Claude token, and show me the verification output and the URL.
```

## 2. Install with Tailscale access and backups

Use when: you want to reach the app from your phone and laptop, and daily backups.

```
Install bots from https://github.com/attorneydev/bots on this machine, with Tailscale access and daily backups. Clone it,
read AGENTS.md and follow it exactly. Tailscale must already be installed and logged in; if it is not, tell me how and stop.
Ask me for my Tailscale login e-mail only if `tailscale status` does not show it, then run install.sh with
`--tailscale-serve --ts-user <login> --with-backup` (use --dry-run first). Do not open any port; Tailscale is the only
remote access. Offsite backups need a private git remote and a passphrase file that I create: ask whether I want them
and do not create the passphrase yourself. Never read, paste or ask for secrets; I store the Claude token myself.
Finish by showing the verification output and my Tailscale URL.
```

## 3. Update an existing install

Use when: a newer version of bots is available.

```
Update the bots installation on this machine to the latest version. Read AGENTS.md in my checkout of
https://github.com/attorneydev/bots, then: git pull, `sudo ./install.sh --dry-run`, `sudo ./install.sh`, and run the Verify
section. Tell me what changed (git log since the old version). If /health fails, show me the logs and propose a fix; do
not roll back or delete anything without asking. Never read, paste or ask for secrets; my Claude token stays as it is.
```

## 4. Health check and troubleshooting

Use when: bots does not respond, runs fail, or the app shows an auth warning.

```
Diagnose my bots installation (https://github.com/attorneydev/bots, see AGENTS.md, section Troubleshooting). Start read-only:
systemctl status bots.service, journalctl -u bots.service -n 100, curl http://127.0.0.1:8787/health,
`bin/bots-admin list`, disk space and the backup timers if any. Summarize what is wrong, then propose fixes and wait for
my approval before changing anything. Never read, paste or ask for secrets or tokens; if the Claude token is expired
(authOk false), tell me to run `claude setup-token` and `bin/bots-secrets claude-token` myself.
```

## 5. Create my first bot

Use when: bots is installed and the token is stored.

```
Create my first bot on this bots installation (https://github.com/attorneydev/bots, see AGENTS.md). First ask me what the
bot should do, how often it should run and what it may use. Then run `bin/bots-admin create <name> --description "..."`,
write a clear CLAUDE.md for it in <BOTS_HOME>/<name>/, add a `schedule` to its bot.json if I asked for one, and reload with
`systemctl kill -s HUP --kill-whom=main bots.service`. Explain how I test it: open the app, open the bot, send a message,
look at the run. If the bot needs a credential, do not ask me for it: tell me to add it in the app's Secrets screen or let
the bot request it with `bots secret-ask`. Never read, paste or ask for secrets or tokens.
```

## 6. Uninstall

Use when: you want bots gone but your data kept (or not).

```
Uninstall bots from this machine (https://github.com/attorneydev/bots, see AGENTS.md, section Uninstall). Run
`sudo ./uninstall.sh` WITHOUT --purge so bots, data, the vault and backups are kept, and tell me exactly what was removed
and what remains. Only if I explicitly say "purge" do you run `sudo ./uninstall.sh --purge --yes`. Never read, paste or
ask for secrets or tokens.
```

## 7. Add a project

Use when: you want bots grouped under an app and able to read its source code.

```
Add a project to my bots installation (https://github.com/attorneydev/bots, see AGENTS.md, section Projects). Ask me for the
project's name, the source folder(s) (absolute paths) and an optional icon file (for example the app icon in the repo).
Run `bin/bots-admin project add <id> --name "<name>" --path <dir> [--path <dir2>] [--icon <file>]` as the operator user,
then `bin/bots-admin project assign <bot> <id>` for each bot I name, and check with `bin/bots-admin project list`.
Explain that those bots see a sanitized, read-only copy of the folders (secrets, .git, node_modules, keys and build
output are excluded) that refreshes before runs. Never read, paste or ask for secrets or tokens.
```
