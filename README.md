# bots

File-defined Claude bots. Each bot is a directory with a `bot.json` and a `CLAUDE.md`; the server runs it as `claude -p`
under its own Linux user in a transient systemd unit, on a schedule or on demand, with a small web UI (PWA) and an API.
Zero dependencies, Node >= 22, ESM.

Why: unattended Claude agents on a home server, each isolated from the others and from the rest of the machine, with
one place to see runs, notifications and schedules.

Using Claude this way is subject to Anthropic's usage policy for automated use; read
<https://support.claude.com/en/articles/15036540> and make sure your setup complies. This README does not interpret it.

## Requirements

- Linux with systemd (transient units, `systemd-run`), root via **passwordless sudo for the server user**
- Node >= 22
- Claude Code CLI (installed into `/opt/bots/claude` by `bots-admin claude-update`)

## Install

```
bin/bots-admin init                     # users, directories, shared _common.md (run once)
bin/bots-admin install                  # copy guard, wrapper and bin helpers to /opt/bots/current
bin/bots-admin create mybot --description "what it does" --preset research
bin/bots-admin list
```

Other commands: `claude-update`, `trash`, `restore`, `purge`; add `--dry-run` to see the sudo calls without running them.

Run it as a service: `deploy/myserver/44-bots.sh` (as root) writes `/etc/default/bots` and `bots.service`
(`User=` the server user, `WorkingDirectory=/srv/apps/bots`, `Restart=always`). Config names and defaults are in
`deploy/bots.env.example` (`PORT`, `BOTS_TZ`, `BOTS_MAX_PARALLEL`, `BOTS_HOME`, `BOTS_DATA`, `BOTS_SECRETS`, `BOTS_OPT`,
`BOTS_HOSTS`, `BOTS_TS_USER`, `BOTS_SUDO`). `PORT` and `BOTS_TZ` have real effect only via the environment file; keep
secrets out of it.

## Bot format

`<BOTS_HOME>/<name>/bot.json` (name: lowercase letters, digits, `-`, 2-24 chars) plus an optional `CLAUDE.md` with the
bot's instructions. Fields:

| field | default | notes |
|---|---|---|
| `description` | required | 1-200 chars |
| `preset` | `research` | `research` or `ops` |
| `model` | `sonnet` | model alias or id |
| `fallbackModel` | none | comma-separated list |
| `effort` | `medium` | `low`, `medium`, `high`, `xhigh`, `max` |
| `timeoutMin` | 30 | 1-120 |
| `priority` | false | boolean |
| `maxRunsPerHour` | 6 | 1-60 |
| `schedule` | `[]` | up to 20 entries (see `lib/schedule.js`) |

Presets: **research** reads and searches (Read/Grep/WebSearch-style tools) and can use the `bots` helper (schedules,
notifications); it gets Bash limited to the `bots` helper and cannot edit dotfiles. **ops** adds Bash, still filtered by the guard hook.
Edit `bot.json`, then `systemctl kill -s HUP --kill-whom=main bots.service` to reload.

## Security model

Guardrails, not a sandbox: a determined bot with Bash may find ways around them. What is in place:

- one Linux user per bot (`bot-<name>`), its own home and memory; the server user is not reachable from the bot
- each run unit hides `/srv` (only the bot's own directory and what it needs are bound back) and other processes
  (`/proc` is `ProtectProc=invisible`)
- IPv4-only network properties: the bot cannot reach the server's API on loopback
- a PreToolUse guard hook blocks risky commands ("blocked by platform policy"); research bots also lose `ls` and similar
- settings the bot writes itself (`.claude/settings*.json`) cannot loosen permissions
- no public surface yet: the server listens on 127.0.0.1 and checks the Host header (optionally the Tailscale user).
  Webhooks come later.

## Operations

Deploy from the source checkout on `main` (clean tree, tests green): `deploy/ship.sh`. It fast-forwards
`/srv/apps/bots`, runs `bots-admin install`, restarts `bots.service` and polls `/health`. Runs in progress survive the
restart (they are adopted). Env: `BOTS_LIVE_DIR` (default `/srv/apps/bots`), `BOTS_URL` (default `http://127.0.0.1:8787`).

Rollback: `deploy/ship.sh` does it itself when the health check fails (reset to the previous commit, install, restart,
`ROLLED BACK to <sha>`). Manual: `git -C /srv/apps/bots reset --hard <sha>`, `bin/bots-admin install`, restart.

`GET /health` (503 when not ok): `ok`, `uptimeSec`, `running` (active runs), `lastTick` (scheduler), `authOk`
(Claude token valid).

Monitoring (`deploy/myserver/45-bots-ops.sh` installs the timers): `deploy/bots-metrics.sh` writes
`bots_up`, `bots_auth_ok`, `bots_running`, `bots_backup_last_success_timestamp_seconds`; alert rules are in
`deploy/monitoring/bots-alerts.json` (BotsDown, BotAuthExpired, BotsBackupStale).

Backup: `deploy/backup.sh` (daily, to `/srv/backup/bots/daily/<date>.tar.gz`) holds `bots-home` (definitions,
`_common.md`), each bot's `memory` dir, and `_server/schedules` + `paused.json`. Never the secrets, `claude/` or
`chrome/` dirs. `deploy/verify-backup.sh` checks an archive.

Restore:

1. Extract into a temp dir: `T=$(mktemp -d) && sudo tar -xzf <archive> -C "$T"`
2. Copy `bots-home` back (extracted files are root-owned): `sudo cp -a "$T/srv/apps/bots-home/." /srv/apps/bots-home/ && sudo chown -R <server-user>: /srv/apps/bots-home`
3. On a fresh machine first create each bot's user and data dir: `bin/bots-admin create <name> ...` (once per bot). Then, for each bot, copy its `memory` dir back and fix ownership:
   `sudo cp -a "$T/srv/apps/bots-data/<name>/memory/." /srv/apps/bots-data/<name>/memory/`
   `sudo chown -R bot-<name>:bot-<name> /srv/apps/bots-data/<name>/memory`
4. Optionally restore `$T/srv/apps/bots-data/_server/schedules` and `paused.json` the same way (server user), then clean up: `sudo rm -rf "$T"`
5. Reload: `sudo systemctl kill -s HUP --kill-whom=main bots.service`

(Adjust paths if `BOTS_HOME`/`BOTS_DATA` differ.)

## Tests

`node --test 'test/*.test.js'`. The live end-to-end test uses real Claude: `BOTS_LIVE=1 test/live.sh` (dev server on a
separate port; refuses if a server is already running) or `BOTS_LIVE=1 SERVICE=1 test/live.sh` against `bots.service`.
