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
bin/bots-admin init                     # users, directories, shared _common.md, builder bot (safe to re-run)
                                        # note: _common.md is copied only when missing; on an existing install edit <BOTS_HOME>/_common.md by hand (see templates/_common.md: `bots night`, `bots secret-run`, and the tools/secret-ask section: copy it over after each update that changes it)
bin/bots-admin install                  # copy guard, wrapper and bin helpers to /opt/bots/current
bin/bots-admin create mybot --description "what it does"
bin/bots-admin list
```

Other commands: `claude-update`, `trash`, `restore`, `purge`; add `--dry-run` to see the sudo calls without running them.

Run it as a service: `deploy/systemd/44-bots.sh` (as root, with `BOTS_OPERATOR_USER`, `BOTS_TAILNET_HOST`, `BOTS_TS_USER` set) writes `/etc/default/bots` and `bots.service`
(`User=` the server user, `WorkingDirectory=/srv/apps/bots`, `Restart=always`). Config names and defaults are in
`deploy/bots.env.example` (`PORT`, `BOTS_TZ`, `BOTS_MAX_PARALLEL`, `BOTS_HOME`, `BOTS_DATA`, `BOTS_SECRETS`, `BOTS_OPT`,
`BOTS_HOSTS`, `BOTS_TS_USER`, `BOTS_LIMIT_HOLD_MIN`, `BOTS_SUDO`). `PORT` and `BOTS_TZ` have real effect only via the environment file; keep
secrets out of it.

## Bot format

`<BOTS_HOME>/<name>/bot.json` (name: lowercase letters, digits, `-`, 2-24 chars) plus an optional `CLAUDE.md` with the
bot's instructions. Fields:

| field | default | notes |
|---|---|---|
| `description` | required | 1-200 chars |
| `preset` | `ops` | `ops` (the one normal kind; legacy `research` loads as `ops`); `draft` is valid but meant for `builder` only; `sre` is operator-only (see The SRE preset) |
| `model` | `sonnet` | model alias or id |
| `fallbackModel` | none | comma-separated list |
| `effort` | `medium` | `low`, `medium`, `high`, `xhigh`, `max` |
| `timeoutMin` | 30 | 1-120 |
| `priority` | false | boolean |
| `maxRunsPerHour` | 6 | 1-60 |
| `schedule` | `[]` | up to 20 entries (see `lib/schedule.js`) |
| `commands` | `[]` | up to 20 ids of `secret-run` commands the bot may call (see Secrets) |

Every normal bot (`ops`) searches the web, reads and writes files and runs commands or code in its own sandbox, with Bash filtered by the guard hook and the `bots` helper (schedules, notifications).
Edit `bot.json`, then `systemctl kill -s HUP --kill-whom=main bots.service` to reload.

## Projects

Bots can be grouped into projects (the app lists them under a header with the project's icon). The operator writes
`<BOTS_HOME>/_projects.json`; the web API never writes it. It is reloaded with the bots:

```json
{ "my-app": { "name": "My App", "icon": "my-app.png", "paths": ["/home/operator/projects/my-app"] } }
```

`id` follows the bot name rules; `icon` (optional) is a plain png/jpg/webp file name in `<BOTS_HOME>/_projects/`; `paths`
(optional) are absolute source directories. A bot joins a project with `"project": "<id>"` in `bot.json` (an unknown id
counts as no project). A missing or broken file means no projects (a broken one is logged). Icons are served at
`GET /api/projects/<id>/icon`.

**Code mirror.** Sandboxed bots cannot see `/home`, so a project with `paths` gets a sanitized read-only copy in
`<BOTS_DATA>/_mirror/<id>/<basename of each path>/`, made by the server through sudo with `rsync` (system group
`botsp-<id>`, directories `root:botsp-<id>` 750, files 640, files over 2 MB skipped, links that leave the tree dropped).
Never copied: `.git`, `node_modules`, env files, keys and certificates, `*credentials*`, `secrets/`, build output, databases
and media (the list is `EXCLUDES` in `lib/projects.js`). A source is refused if it is not an absolute existing directory, is `/`,
`/home`, the server user's home or a hidden directory in it, or overlaps `BOTS_DATA`, `BOTS_HOME` or `BOTS_SECRETS`. Each path
that is a git repo also gets a `GIT-LOG.txt` (last 50 commits). The mirror is synced before a run when the last successful sync
is more than 10 minutes old; a failed sync is logged and the run starts with the old copy (or none). A project bot's run unit
mounts it at `<BOTS_DATA>/<bot>/project` (`BindReadOnlyPaths=`, plus `SupplementaryGroups=botsp-<id>`) and its system prompt
says so. `sre` bots run as the operator and get no mirror. A removed path's old copy stays in the mirror until deleted by hand.

## Web app features

### Push notifications

The server sends Web Push to subscribed devices (`GET /api/push/key`, `POST /api/push/subscribe`, `/unsubscribe`,
`/test`; at most 20 subscriptions). A push goes out for every bot notification (`bots notify`, and the platform's own: usage-limit hold, night job end,
failed auto purge, interrupted run), when a run ends in `error`, and when a scheduled or webhook run ends `done` (also when it was resumed after a usage-limit hold or a reboot; the original trigger counts); plain chat runs
that finish normally do not push. The endpoint must be `https:` on a known
push service (Apple, FCM, Mozilla, Windows), otherwise 400. In the app: menu, "Bildirimler", "Bildirimleri aç". On
iPhone the app must first be added to the Home Screen. Network errors, 5xx, 408 and 429 are retried every 60 s and dropped after 24 h; any other 4xx drops the message at once; a
subscription the push service reports gone (404/410) is removed. `/health` carries `pushOk` (false when the latest
attempt to every subscription failed); alert BotsPushFailing fires after 30 minutes.

### Live monitor

`GET /api/monitor` is a server-sent-events stream with one frame every 3 s:
`{ cpu, mem, disk, rxBps, txBps, tempC }` (percent, bytes per second, degrees C; `tempC` is null when unreadable). The
sampling timer runs only while a client is connected. The app shows a chip in the bottom-right corner
(`CPU 12% · RAM 41% · 54°C`); tap it for disk and network. The stream is open only while the page is visible.

### Secrets (vault) and `secret-run`

Menu, "Sırlar": write or replace a secret per scope, either shared (`_shared`) or one bot's own. Names match
`^[a-z][a-z0-9-]{0,30}[a-z0-9]$`; a value is 1-8192 bytes, no NUL. Values are stored as `<BOTS_SECRETS>/<scope>/<name>`
(file 600, dir 700) and are never returned by the API, logged or shown again: the list has names and update times only.
The shared `claude-token` can be replaced but not deleted.

Bots never read secret files. A bot calls a command the operator pre-defined, and the server runs it with the secrets
injected: `bots secret-run <id> [--name value ...]`. Commands live in `<BOTS_HOME>/_commands.json` (owner-only, read on each
call; a missing file means no commands) and the bot's `bot.json` must list the id in `commands`. Example, one command
that calls a report script with two secrets and one validated argument:

```json
{
  "daily-report": {
    "argv": ["/opt/tools/report", "--period", "{period}"],
    "secrets": { "API_KEY": "shared:report-api-key", "DB_PASSWORD": "bot:report-db" },
    "args": { "period": { "enum": ["day", "week"] } },
    "timeoutSec": 60
  }
}
```

and in the bot's `bot.json`:

```json
"commands": ["daily-report"]
```

Then the bot runs `bots secret-run daily-report --period week`. Rules: `argv[0]` is an absolute path and contains no placeholder; each `{x}` in
`argv` needs an `args.x` rule, either `{ "enum": [...] }` or `{ "pattern": "<regex>" }` (a pattern must match the whole
value; it is anchored for you); env names match
`^[A-Z][A-Z0-9_]{0,63}$`; `timeoutSec` is 1-120 (default 60); `shared:<name>` is read from `_shared`, `bot:<name>` from
the calling bot's own scope. An optional `"env": { "NAME": "literal" }` sets fixed, non-secret environment variables on the unit (names as above, not `BOTS_BOT` and not also a secret; values are plain strings of at most 200 characters without control characters). Only the operator writes them; a bot cannot change them. An optional `"description"` (at most 200 characters) is shown in `bots tools`, and `"selfEnable": true` lets a bot add the command for itself with `bots command enable ID` (`disable` undoes it; the list is kept server-side, and the flag is checked on every run). An invalid entry disables only that id. Args are strings of at most 200 characters without control characters; an
unknown, missing or extra arg, a secret that does not exist, or an id the bot does not list is refused before anything
runs. The command runs in its own transient unit (dynamic user, no home, same network restrictions as bot runs), without a
shell, with the secrets passed as systemd credentials. systemd's variable expansion is off, so `$VAR` in an argument
reaches the program literally. stdout and stderr are cut to 64 KB each and any secret value of 8
or more characters in them is replaced with `[redacted]`. A command defined with `"stdin": true` also receives text piped to the bot's call (`bots secret-run <id> --flag v < file`, at most 64 KB, read only when stdin is not a terminal and not empty); it reaches the program as its standard input. For any other command a call with stdin is refused, and without stdin the program gets an empty one. The unit also gets `BOTS_BOT=<bot>` in its environment. Limits: 30 calls per bot per hour; one `secret-run` per bot at a time and 4 on the machine (otherwise the reply is `busy`, which does not count against the hourly limit).

### Bots that build their own tools

A bot can make the tools its job needs without the operator writing them. `bots tools` is the catalog (JSON, names only):
`operator` (every valid `_commands.json` entry: id, description, enabled, selfEnable), `library` (published tools: id,
description, `by`, secret names, allowHosts) and `mine`. The bot prefers an enabled operator command, then a `selfEnable`
one, then a library tool, and writes its own only after that (see `templates/_common.md`; the live `<BOTS_HOME>/_common.md` must be updated by hand).

- **Secret requests**: `bots secret-ask NAME --label "..." [--why "..."]` stores a pending request in `_server/secret-requests.json` (at most 10 per bot, label 80, why 300 characters, 30 asks/hour), pushes "secret needed: <label>" and answers `requested` (or `exists` if the secret is already in the bot's scope). `--list` shows the names of the bot's secrets and its pending requests. The chat shows one card per pending request with a password field; Save writes the value to the vault (`scope` = the bot) and the bot is not messaged. A request disappears once the secret exists. The bot never gets the value.
- **Own commands**: `bots command set ID < manifest.json` (also `list`, `remove ID`), stored in `_server/botcommands/<bot>.json`, at most 20, an id of an operator command is refused. The manifest is an operator entry (argv with `{x}` and `args` rules, `timeoutSec`, `stdin`, `env`, `description`) with these differences: secrets only `bot:<name>`; `argv[0]` is `/usr/bin/{node,python3,bash,curl,jq}`, `/bin/sh`, or a path inside the bot's data dir or `<BOTS_DATA>/_tools`; optional `allowHosts` (at most 10) are private addresses or CIDRs (10/8, 172.16/12, 192.168/16, fc00::/7; at least /24 for IPv4, /120 for IPv6) and may not include loopback, link-local, the tailnet (100.64/10), any address of this machine or the subnet of a docker/tailscale interface (checked again on every run); `files` lists helper files for publishing. `bots secret-run ID` tries the operator's command first (it needs `commands` in `bot.json` or self-enable), then the bot's own. A bot command runs as `bot-<name>` with the bot run's sandbox (data dir writable, working directory there, hidden `/srv`, same IP denies) plus `IPAddressAllow=` per host, secrets as credentials, and the same limits and redaction. The profile page lists them under "Tools".
- **Library**: `bots tool publish ID [--description "..."]` copies the files of one of the bot's own commands (each `argv` element inside its data dir, plus `files`; at most 50 regular files, 2 MB, UTF-8 text, no symlinks, read as the bot) to `<BOTS_DATA>/_tools/<ID>/` as root-owned files (dirs 755, files 644) with a rewritten `manifest.json` that keeps secrets as names. Only the publishing bot may republish an id. `<BOTS_DATA>/_tools` is bound read-only into every bot run, night job and bot command. `bots command use LIBID [--as ID]` creates the caller's own command from it (secret names become the caller's `bot:` secrets; the reply lists the missing ones, which the bot then asks for).

### Connectors (remote MCP servers)

A bot can use a remote MCP server (streamable HTTP) without ever holding its credentials. The owner defines connectors in
`<BOTS_HOME>/_connectors.json` (mode 600, read on each call; example in `examples/connectors.json`, Mixpanel EU) and lists
the ids in the bot's `bot.json`: `"connectors": ["mixpanel"]`. Each entry has an `https` `url`, `auth`
(`scheme`, `user`, `secret`; the last two are vault refs `shared:<name>` or `bot:<name>`; the header is
`<scheme> base64(user:secret)`) and `allowTools`.

The run's `mcp.json` points Claude Code at `bots mcp <id>`, a stdio bridge that only talks to the bot's ctl socket. The
server checks that the bot lists the connector, reads the vault, calls the upstream and returns the reply; credentials never
reach the bot's files, argv or env. Tools are allowlisted: `tools/call` of an unlisted tool is refused without contacting
the upstream, `tools/list` is filtered, and hidden tool names are logged once per process (`connector <id>: hiding tool X`)
so the owner can extend `allowTools`. Allowed tools appear to the bot as `mcp__<id>__<tool>`.

### Bundled data tools

Four tools are installed with each release at `<BOTS_OPT>/current/tools/` and are meant to be wired up through `secret-run`;
ready-made entries are in `examples/commands.json` (copy what you need into `_commands.json`).

- `asc.mjs` (App Store Connect): `apps`, `keywords --app`, `ranks --app --locale --country` (public iTunes Search ranks per keyword, rate limited, needs `timeoutSec` 120), `sales --date` (daily downloads, updates, in-app units, proceeds per currency). Vault entries: `asc-key-id`, `asc-issuer-id`, `asc-private-key` (the `.p8` may be pasted on one line), and `asc-vendor-number` for `sales` (all `shared:`).
- `mixpanel.mjs`: `projects` (ids and names the service account can read), `events --project`, `count --project --event --from --to [--type unique|general]` (daily counts, at most 92 days; `--region eu|us|in`, default `eu`). Vault entries: `mixpanel-user`, `mixpanel-secret` (a service account; `shared:`).

- `gh-issue.mjs`: `list --repo owner/name [--state open|closed|all] [--search text]` (up to 50 issues, no pull requests), `create --repo --title [--labels a,b]` and `comment --repo --number` (the body comes from stdin, 1-60000 chars, so those commands need `"stdin": true`; `create` appends an "Opened by the bots platform (<bot>)" footer and retries once without labels if GitHub rejects them). Vault entry: `github-issues-token` (`shared:`, exposed as `GITHUB_TOKEN`). The token is broad, so the tool is the limit: give each project its own command ids whose `repo` is an `enum` of that project's repos (see `gh-issues-*`, `gh-issue-new-*`, `gh-issue-comment-*` in `examples/commands.json`).

- `gmail.mjs` (Gmail over IMAP, `imap.gmail.com:993`, no dependencies): `list --max 1..100 [--unread-only yes|no]` (INBOX, unread first then newest first: `{ total, unread, messages: [{ uid, date, from, subject, unread, starred, snippet }] }`, read with `BODY.PEEK` so nothing is marked read), and `trash`, `archive` (marks read, removes the Inbox label), `important` (read + starred) and `read`, which take 1-300 UIDs (digits, separated by commas, spaces or newlines) on stdin, so they need `"stdin": true`, and answer `{ ok: true, count }`. Trash moves to the account's `\Trash` mailbox with `UID MOVE`; nothing is ever expunged or deleted for good. Vault entry: `gmail-password` (`shared:`, a Gmail app password, exposed as `GMAIL_PASSWORD`); the account comes from `GMAIL_USER`, set with the entry's `env` key (see Secrets). `GMAIL_IMAP_TEST=host:port` makes the tool use plain TCP to a fake server; it exists for the tests only and is never set in a unit. Entries: `gmail-*` in `examples/commands.json`.

All print one JSON document; on an API error, an unexpected response or a result that cannot be trusted they print `{ error, status, detail }` and exit 1. A bad or unknown argument or a missing vault entry exits 2 with one line on stderr. Every request has a timeout (10 s iTunes, 20 s Apple and Mixpanel).

- `ranks` ranks at most as many keywords as fit in about 105 s (lookups start 3 s apart; the iTunes Search API allows about 20 a minute). Pass `--skip <n>` (required in the example command, `0` for the first call): the output carries `next`, the skip value for the remaining keywords, or `null` when all are done; `skipped` lists them. A locale the app does not have exits 1 and lists the available ones.
- `sales`: proceeds of a row are `Units x |Developer Proceeds|` (a refund subtracts). In-app rows whose app has no row that day become one `{ kind: 'iap', parentSku, iapUnits, proceeds }` entry per parent SKU. A 404 with "no sales" gives `available: true` with empty `apps`; any other 404 gives `available: false` and `detail` (usually: not published yet).
- `count` with `--type unique` has `total: null` and `dailySum`: daily uniques are not additive, so do not read the sum as unique users in the range. `events` lists at most the 255 most common events of the last 31 days.

### Creating and removing bots in the app

`POST /api/bots` creates a bot without the shell; in the app the builder's draft card calls it (see below). Body: name,
description, optional model, effort, timeoutMin and schedule, and the instructions (up to
20000 characters; they become `CLAUDE.md`). The name is validated like `bots-admin create`; `builder`, existing names,
trashed bots and existing Linux users are refused with 409 and nothing is changed. `priority`, `commands`,
`fallbackModel` and `maxRunsPerHour` cannot be set this way; edit `bot.json` for those. A create whose step fails is
rolled back. If the server is restarted in the middle of a create, the name stays blocked (the Linux user and data folder
exist, there is no definition). Recover by hand:
`sudo rm -rf --one-file-system <BOTS_DATA>/<name>` (default `/srv/apps/bots-data/<name>`), then
`bin/bots-admin purge <name> --yes`.

**New bot builder.** `bots-admin init` creates a special bot called `builder` (preset `draft`: an empty tool allow list, so it can use no tools that need permission; `draft` is
for the builder only). `init` is safe to re-run: it rewrites the builder's `bot.json` and `CLAUDE.md` from
`templates/builder/` every time (change the templates, not the copies), completes a half-made builder, and restores a
builder that is in the trash instead of creating a second one. An existing install runs `init` once to get it. `deploy/ship.sh` does not run `bots-admin init`, so a change to `templates/builder/` reaches production only when `init` is run by hand. Menu,
"Yeni bot", opens its chat: it asks for the name, the purpose and the details, then replies with a summary and a draft.
The app turns the draft into a card where you can edit name, description, model, effort, timeout and
instructions, and "Botu oluştur" creates the bot. The builder never creates anything itself and explains `ops` before
suggesting it.

**Trash.** Menu, "Botları yönet": "Çöpe at" moves a bot to the trash (its user and definition are kept aside, `builder`
cannot be trashed). The trash list shows when each bot will be purged: 7 days after trashing; a trashed bot whose marker
is missing or unreadable gets a new one and its 7 days count from that moment. "Geri yükle" brings it back; "Kalıcı sil"
(type the name to confirm) purges it now, as does the hourly automatic purge once the 7 days have passed; the automatic
purge skips a name that exists both live and in the trash (one notification). A purge deletes the bot's data and vault dir
and its Linux user; if files owned by that user remain elsewhere, the user is kept and the API reply lists the paths. A
failed automatic purge sends a notification. Trashing also stops the bot's running night job and drops its waiting runs; a purge deletes its night queue file. These actions run one at a time.

### Night queue

An `ops` bot can queue a heavy shell command for the night: `bots night COMMAND...` (1-2000 characters) and
`bots night list`. At most 5 jobs per bot are pending. Jobs start between 01:00 and 06:00 in `BOTS_TZ`, one at a time
on the whole machine, as the bot's own user in its own sandbox with `Nice=15`, `CPUWeight=20` and a 4 hour limit. `$VAR` and `$$` in the command reach the shell unchanged (systemd expansion is off). The
output goes to `night/<id>.log` in the bot's data dir, and a notification arrives when the job ends. After a server
restart a job whose unit is gone is marked finished with no exit code and notified. A paused bot's pending jobs (and all jobs while everything is paused) are skipped and stay pending until it is resumed. Night jobs cannot be cancelled yet.

### Usage limit

When Claude reports a usage or rate limit, the run is marked `limited` and all bots, priority ones too, stop starting new
runs for `BOTS_LIMIT_HOLD_MIN` minutes (default 30). One notification per hold ("Usage limit reached; bots wait until
HH:MM"), shown as a banner in the app and as `limitedUntil` in `/health`. The hold survives a restart. When it ends,
queued runs start and the limited run is retried once, resuming its session; a run chain gets at most one usage-limit retry and at most one
"gone" retry (a lost session; both can happen in the same chain), and a retry that hits the limit again is not retried.

## Security model

Guardrails, not a sandbox: a determined bot with Bash may find ways around them. What is in place:

- one Linux user per bot (`bot-<name>`), its own home and memory; the server user is not reachable from the bot
- each run unit hides `/srv` (only the bot's own directory and what it needs are bound back) and other processes
  (`/proc` is `ProtectProc=invisible`)
- IPv4-only network properties: the bot cannot reach the server's API on loopback
- a PreToolUse guard hook blocks risky commands ("blocked by platform policy")
- settings the bot writes itself (`.claude/settings*.json`) cannot loosen permissions
- no public surface yet: the server listens on 127.0.0.1 and checks the Host header (optionally the Tailscale user).
  Webhooks come later.
- secrets live in a vault the bots cannot read; they only reach a command through `secret-run` (see above)

### The SRE preset

`sre` is the on-call site reliability bot of this machine. Unlike every other preset it is not sandboxed: it runs as the
operator (the user the server runs as), with sudo available and Claude's `bypassPermissions` mode, so that a permission
prompt never stops it in an incident. Its protection is guardrails, not a sandbox:

- the guard hook (`guard.mjs --sre`) blocks commands that touch the network stack (ufw, tailscale, ssh and similar), destroy
  data (volume, database, backup or disk deletes, force pushes), read secrets or tokens, change CPU power limits, or write
  to the bots policy files. It answers `blocked by platform policy: <category>`. `sudo sh -c` and similar tricks can get
  around patterns, so treat it as a seatbelt
- deny rules in its policy block reading the operator's SSH keys, secrets, config and Claude settings directories, `.env`
  files and keys, and editing the bot definitions and policy files
- the run unit makes the vault inaccessible and mounts `BOTS_HOME`, the `_ctl` directory, the `_server` directory, the
  operator's Claude settings, the installed platform (`BOTS_OPT`) and the server's own directory read-only. The bot may
  restart the platform but not change or redeploy it
- the OAuth token is passed by file descriptor, not in the environment, so Bash children never see it (this run does not use
  scrub mode, which would cancel `bypassPermissions` and take `sudo` away)
- it cannot add, change or remove its own schedules (`bots schedule` refuses); the operator sets schedules in `bot.json`

Create it only on the machine, with `bots-admin create <name> --preset sre --description "..."`, and edit `bot.json` and
`CLAUDE.md` on disk. A new sre bot starts with the generic template instructions, so `create` does not reload the server: it prints
`write <BOTS_HOME>/<name>/CLAUDE.md, then run: kill -HUP $(cat <BOTS_DATA>/_server/server.pid)`, and you do that after
writing the instructions. Bot-made schedule files for an sre bot are never run. The web API answers 400 when asked to create an sre bot and 403 `operator-managed bot` for trash, restore and
purge (also for a definition it cannot parse when no `bot-<name>` user exists). `bots-admin create --preset sre` refuses a
name that already has a definition, trash entry or data directory, and `bots-admin trash` and `purge` refuse it too. To remove one by hand: stop its units, delete `<BOTS_HOME>/<name>`,
`<BOTS_DATA>/<name>`, `<BOTS_DATA>/_ctl/<name>`, `<BOTS_DATA>/_server/schedules/<name>.json`, `<BOTS_DATA>/_server/runs/<name>` and `<BOTS_DATA>/_server/night/<name>.json`, then reload the server (`kill -HUP`, or restart it).

For Google Cloud incidents the release also installs `tools/gcp-alerts <project-id>`: it lists a project's alert incidents (newest first, JSON) with the operator's own `gcloud` login and never shows the access token.

## Operations

Deploy from the source checkout on `main` (clean tree, tests green): `deploy/ship.sh`. It fast-forwards
`/srv/apps/bots`, runs `bots-admin install`, restarts `bots.service` and polls `/health`. Runs in progress survive the
restart (they are adopted). Env: `BOTS_LIVE_DIR` (default `/srv/apps/bots`), `BOTS_URL` (default `http://127.0.0.1:8787`).

Rollback: `deploy/ship.sh` does it itself when the health check fails (reset to the previous commit, install, restart,
`ROLLED BACK to <sha>`). Manual: `git -C /srv/apps/bots reset --hard <sha>`, `bin/bots-admin install`, restart.

`GET /health` (503 when not ok): `ok`, `uptimeSec`, `running` (active runs), `lastTick` (scheduler), `authOk`
(Claude token valid), `pushOk` (push delivery healthy), `limitedUntil` (usage-limit hold end or null).

Monitoring (`deploy/systemd/45-bots-ops.sh` installs the timers): `deploy/bots-metrics.sh` writes
`bots_up`, `bots_auth_ok`, `bots_running`, `bots_push_ok`, `bots_backup_last_success_timestamp_seconds` and the
offsite, verify and offsite-verify timestamps; the output file is `BOTS_METRICS_OUT` (read from `/etc/default/bots`; default `/var/lib/bots-metrics/bots.prom`, point it at your node_exporter textfile dir); alert rules are in `deploy/monitoring/bots-alerts.json` (replace the `instance="my-server"` label with yours when pushing) (BotsDown,
BotAuthExpired, BotsBackupStale, BotsOffsiteStale, BotsVerifyStale, BotsOffsiteVerifyStale, BotsPushFailing). The two offsite rules arm only after the first successful run of their
timer: after the first `ship.sh` with this version, start `bots-offsite-verify.service` once and check that
`bots_offsite_verify_last_success_timestamp_seconds` in `bots.prom` is non-zero.

Backup: `deploy/backup.sh` (daily, to `/srv/backup/bots/daily/<date>.tar.gz`) holds `bots-home` (definitions,
`_common.md`), each bot's `memory` dir, and `_server/schedules` + `paused.json`. Never the secrets, `claude/` or
`chrome/` dirs. `deploy/verify-backup.sh` checks an archive: without arguments it checks the newest local one and writes
`verify.ok`; `--offsite` decrypts the newest offsite archive and writes `offsite-verify.ok`; with an archive path it
writes no marker.

Restore:

1. Extract into a temp dir: `T=$(mktemp -d) && sudo tar -xzf <archive> -C "$T"`
2. Copy `bots-home` back (extracted files are root-owned): `sudo cp -a "$T/srv/apps/bots-home/." /srv/apps/bots-home/ && sudo chown -R <server-user>: /srv/apps/bots-home`
3. On a fresh machine first create each bot's user and data dir: `bin/bots-admin create <name> ...` (once per bot). Then, for each bot, copy its `memory` dir back and fix ownership:
   `sudo cp -a "$T/srv/apps/bots-data/<name>/memory/." /srv/apps/bots-data/<name>/memory/`
   `sudo chown -R bot-<name>:bot-<name> /srv/apps/bots-data/<name>/memory`
4. Optionally restore `$T/srv/apps/bots-data/_server/schedules` and `paused.json` the same way (server user), then clean up: `sudo rm -rf "$T"`
5. Reload: `sudo systemctl kill -s HUP --kill-whom=main bots.service`

(Adjust paths if `BOTS_HOME`/`BOTS_DATA` differ.)

The backup does not hold the vault values, the push state (`_server/push/`: VAPID key and subscriptions), the night queue
or the usage-limit hold. After a restore, re-enter the vault secrets in the app (until then every `secret-run` answers
`secret missing`) and turn notifications on again on every device. `_commands.json` and the trash are in the backup.

## Tests

`node --test 'test/*.test.js'`. The live end-to-end test uses real Claude: `BOTS_LIVE=1 test/live.sh` (dev server on a
separate port; refuses if a server is already running) or `BOTS_LIVE=1 SERVICE=1 test/live.sh` against `bots.service` (set `BOTS_TS_USER` when the service requires a Tailscale login).
