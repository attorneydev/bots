# Reference

Details of the bot format and the web app. See the [README](../README.md) for the overview.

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
| `maintainer` | false | boolean, only with preset `sre`: the run may write `BOTS_OPT` and the live checkout (see The SRE preset) |
| `maxRunsPerHour` | 6 | 1-60; counts scheduled and resumed runs, not the owner's chat messages |
| `schedule` | `[]` | up to 20 entries (see `lib/schedule.js`) |
| `commands` | `[]` | up to 20 ids of `secret-run` commands the bot may call (see Secrets) |

Every normal bot (`ops`) searches the web, reads and writes files and runs commands or code in its own sandbox, with Bash filtered by the guard hook and the `bots` helper (schedules, notifications).
Edit `bot.json`, then `systemctl kill -s HUP --kill-whom=main bots.service` to reload.

## Projects

Bots can be grouped into projects (the app lists them under a header with the project's icon). The operator manages them with `bin/bots-admin project add <id> --name "My App" [--path /abs/dir]... [--icon file.png] [--update]`,
`project list`, `project remove <id>`, `project assign <bot> <id|none>` and `project order <id> <number|none>` (lower numbers are listed first; unordered projects follow in file order) (each reloads the running server; `--dry-run` shows the plan).
The CLI edits `<BOTS_HOME>/_projects.json`; the web API never writes it. The file is reloaded with the bots:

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
`/test`; at most 20 subscriptions). A bot whose chat is open and visible on any device does not push (the app reports it with `POST /api/push/presence`; it expires after 45 s without a heartbeat; `/test` always sends). A push goes out for every bot notification (`bots notify`, and the platform's own: usage-limit hold, night job end,
failed auto purge, interrupted run), and when any run ends `done` or `error`. The push is one line, "New message from <bot>". The endpoint must be `https:` on a known
push service (Apple, FCM, Mozilla, Windows), otherwise 400. In the app: menu, "Notifications", "Notifications on this device". On
iPhone the app must first be added to the Home Screen. Network errors, 5xx, 408 and 429 are retried every 60 s and dropped after 24 h; any other 4xx drops the message at once; a
subscription the push service reports gone (404/410) is removed. `/health` carries `pushOk` (false when the latest
attempt to every subscription failed); alert BotsPushFailing fires after 30 minutes.

### @mention in the chat

Typing `@` (at the start or after a space) in the message field lists the other bots. When a sent message contains `@name` of up to 3 existing bots other than the receiving one, the server prepends, for each, a block with that bot's last 5 finished runs of any kind, chat or scheduled (the prompt, labelled `Owner:` or `Task (<trigger>):`, and the reply, oldest first, each part cut at 2,500 characters, 12,000 per bot, newest kept), labelled as data. The block is part of the run's prompt file (so a retry in a new session carries it) but not of `run.prompt`, so the chat bubble shows only what you typed. Only the owner's message triggers it; bots get no access to each other's files or runs.

### Live monitor

`GET /api/monitor` is a server-sent-events stream with one frame every 3 s:
`{ cpu, mem, disk, rxBps, txBps, tempC }` (percent, bytes per second, degrees C; `tempC` is null when unreadable). The
sampling timer runs only while a client is connected. The app shows a chip in the bottom-right corner
(`CPU 12% · RAM 41% · 54°C`); tap it for disk and network. The stream is open only while the page is visible.

### Run events and sub-agents

Stream events (`lib/stream.js`): `tool` has `input` (200 chars) and, when longer, `inputFull` (2000); `tool_result` has `text` (500) and, when longer, `resultFull` (4000). `task` events (`subtype` started|progress|notification, `id` = the lead's Agent/Task tool_use_id, `taskId`, `status`, `summary` <= 4000, `toolUses`, `lastTool`, `background`) come from Claude Code's `task_*` system frames.

A sub-agent started with `run_in_background` gets an immediate ACK as tool_result; it stays `running` until its `task_notification` (`completed` = done, anything else = failed). A foreground one ends with the lead's tool_result.

`subagents(events)` items: `{id, type, description, status, steps, lastStep, startedAt, endedAt, result, stepList}`; `result` is the final text (<= 4000), `stepList` its last 50 own tool calls `[{tool, summary, at, ok}]` (`ok` null until the result arrives).

`toolCounts(events)` gives the lead's tool calls by category `{read, edit, command, search, web, other, failed}` (sub-agent launches and their own calls excluded; `failed` = lead tool_results with `isError`); it is saved as `run.tools` and drives the chip text ("Read 3 files, ran 2 commands · 1 min 4 s"). In the chat, tapping a step shows its input and output (`inputFull`/`resultFull`); Settings > View > "Steps under replies" (per device, localStorage `bots.stepView`: `all` | `failed` | `answer`, default `all`; an old `bots.answerOnly`=`1` migrates to `answer`) controls the chip and sub-agent row under finished replies: `all` shows them, `failed` shows the chip only when a step failed (listing just the failed steps) and the sub-agent row only when a sub-agent failed, `answer` hides both.

Where it goes: the live SSE `/api/runs/:bot/:id/events` strips `inputFull`/`resultFull`/`task.summary` and sends `{type:'subagents', list}` with `result` but no `stepList`. `GET /api/runs/:bot/:id` returns `{run, events, subagents}` with everything (full fields and `stepList`). The saved `run.subagents` has neither `result` nor `stepList`. The app loads them lazily from the run detail when a sub-agent row is opened (steps list plus the full report with a Copy button; finished ones are cached, running ones re-fetched on each open).

### Secrets (vault) and `secret-run`

Menu, "Secrets": write or replace a secret per scope, either shared (`_shared`) or one bot's own. Names match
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
or more characters in them is replaced with `[redacted]`. A command defined with `"stdin": true` also receives text piped to the bot's call (`bots secret-run <id> --flag v < file`, at most 64 KB, read only when stdin is not a terminal and not empty); it reaches the program as its standard input. For any other command a call with stdin is refused, and without stdin the program gets an empty one. The unit also gets `BOTS_BOT=<bot>` in its environment. Limits: no hourly cap; one `secret-run` per bot at a time and 4 on the machine (otherwise the reply is `busy`, which does not count against the hourly limit).

### Bots that build their own tools

A bot can make the tools its job needs without the operator writing them. `bots tools` is the catalog (JSON, names only):
`operator` (every valid `_commands.json` entry: id, description, enabled, selfEnable), `library` (published tools: id,
description, `by`, secret names, allowHosts) and `mine`. The bot prefers an enabled operator command, then a `selfEnable`
one, then a library tool, and writes its own only after that (see `templates/_common.md`; the live `<BOTS_HOME>/_common.md` must be updated by hand).

- **Secret requests**: `bots secret-ask NAME --label "..." [--why "..."]` stores a pending request in `_server/secret-requests.json` (at most 10 per bot, label 80, why 300 characters, 30 asks/hour), pushes "secret needed: <label>" and answers `requested` (or `exists` if the secret is already in the bot's scope). `--list` shows the names of the bot's secrets and its pending requests. The chat shows a masked field for each pending request. **Save securely** writes the value to that bot’s vault. **Decline** removes the pending request without saving a value. Neither action sends a chat message to the bot. A request disappears once the secret exists. The bot never gets the value.
- **Questions**: `bots ask "QUESTION" --option A --option B [--option C] [--option D]` (question 1-300, options 1-80 chars, 2-4, unique) stores one pending question per bot in `_server/questions.json` (a newer ask replaces it; shares the 30/hour limit) and pushes "question: <text>". The chat payload has `question` (or `null`); the chat shows a card with one button per option, a tap sends the option as the owner's next message. Any new owner message, or `DELETE /api/bots/<name>/question` (Dismiss), clears it.
- **Own commands**: `bots command set ID < manifest.json` (also `list`, `remove ID`), stored in `_server/botcommands/<bot>.json`, at most 20, an id of an operator command is refused. The manifest is an operator entry (argv with `{x}` and `args` rules, `timeoutSec`, `stdin`, `env`, `description`) with these differences: secrets only `bot:<name>`; `argv[0]` is `/usr/bin/{node,python3,bash,curl,jq}`, `/bin/sh`, or a path inside the bot's data dir or `<BOTS_DATA>/_tools`; optional `allowHosts` (at most 10) are private addresses or CIDRs (10/8, 172.16/12, 192.168/16, fc00::/7; at least /24 for IPv4, /120 for IPv6) and may not include loopback, link-local, the tailnet (100.64/10), any address of this machine or the subnet of a docker/tailscale interface (checked again on every run); `files` lists helper files for publishing. `bots secret-run ID` tries the operator's command first (it needs `commands` in `bot.json` or self-enable), then the bot's own. A bot command runs as `bot-<name>` with the bot run's sandbox (data dir writable, working directory there, hidden `/srv`, same IP denies) plus `IPAddressAllow=` per host, secrets as credentials, and the same limits and redaction. The profile page lists them under "Tools".
- **Command requests and grants**: a bot that needs an operator command it cannot run asks with `bots command request ID [--why "..."]` (why at most 300 characters without control characters; at most 5 pending per bot; shares the 30/hour limit). An ID with no operator command yet is a **new command request** (`--why` required, stored with `new: true`, pushes "new command request: <id>"): its card has "Have it built", which sends the maintainer bot (`maintainer`) an owner chat message to build the operator command (409 `no_maintainer` if there is none, `already_sent` the second time, then the request is marked `sent`); building grants nothing, and once a valid operator manifest with that id exists the request turns into the normal approval card below. The server stores `{ why, rev, at }` in `_server/command-requests.json`, where `rev` is the sha256 hex of `JSON.stringify` of the operator's raw manifest, and pushes "command request: <id>". Requests (other than new command requests) for commands that no longer have a valid operator manifest are pruned before the pending limit is checked and when the payload is built. The chat payload has `commandRequests` (each with the server's trusted description, argv, args rules, env, stdin, timeoutSec, secrets and the bot's untrusted why, and `rev` of the manifest it displays) and `granted` (ids with a matching current revision). The chat shows a card with fixed env values and JSON-quoted argv elements; Approve sends `POST /api/bots/<name>/command-requests/<id>` with `{ rev }` (404 if no pending request, 409 `stale` if the manifest changed, refreshing the stored rev) and succeeds only when the submitted rev equals the current manifest's rev, then writes `granted: { [id]: rev }` into `_server/botcommands/<bot>.json` (leaving `commands` and `enabled` alone), drops the request and pushes "command granted: <id>". Reject is `DELETE /api/bots/<name>/command-requests/<id>`; `DELETE /api/bots/<name>/grants/<id>` revokes a grant. `bots secret-run ID` also allows an operator command when `granted[id]` equals the current manifest rev; a changed manifest silently voids the grant and the bot can request again. `bots command list` and `bots tools` mark granted commands enabled and show pending requests; the profile page lists granted commands with a Revoke button.
- **Library**: `bots tool publish ID [--description "..."]` copies the files of one of the bot's own commands (each `argv` element inside its data dir, plus `files`; at most 50 regular files, 2 MB, UTF-8 text, no symlinks, read as the bot) to `<BOTS_DATA>/_tools/<ID>/` as root-owned files (dirs 755, files 644) with a rewritten `manifest.json` that keeps secrets as names. Only the publishing bot may republish an id. `<BOTS_DATA>/_tools` is bound read-only into every bot run, night job and bot command. `bots command use LIBID [--as ID]` creates the caller's own command from it (secret names become the caller's `bot:` secrets; the reply lists the missing ones, which the bot then asks for).

### Connectors (remote MCP servers)

A bot can use a remote MCP server (streamable HTTP) without ever holding its credentials. The owner defines connectors in
`<BOTS_HOME>/_connectors.json` (mode 600, read on each call; example in `examples/connectors.json`, Mixpanel EU) and lists
the ids in the bot's `bot.json`: `"connectors": ["mixpanel"]`. Each entry has an `https` `url`,
`auth` and `allowTools`. Basic auth uses `scheme`, `user` and `secret` (the last two are vault refs
`shared:<name>` or `bot:<name>`; optionally `"type": "basic"`; the header is `<scheme> base64(user:secret)`).
OAuth MCP servers use `"auth": {"type": "oauth"}`; credentials are kept server-side in
`<BOTS_SECRETS>/_oauth/<id>.json` (never in bot secrets), and OAuth requires `BOTS_PUBLIC_URL` to be set to the
public HTTPS origin of this server (its host and port must be in `BOTS_HOSTS`).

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

- `gmail.mjs` (Gmail over IMAP, `imap.gmail.com:993`, no dependencies): `list --max 1..100 [--unread-only yes|no]` (INBOX, unread first then newest first: `{ total, unread, messages: [{ uid, date, from, subject, unread, starred, snippet }] }`, read with `BODY.PEEK` so nothing is marked read), `search --query Q --max 1..50` (Gmail search syntax over All Mail, so archived mail too, newest first: `{ matches, messages: [same fields, uid as "a<uid>"] }`; non-ASCII queries go as a UTF-8 literal), and `trash`, `archive` (marks read, removes the Inbox label), `important` (read + starred), `read` and `inbox` (puts archived mail back in the Inbox: adds the `\Inbox` label), which take 1-300 UIDs (digits from `list`, or `a`+digits from `search` for All Mail, separated by commas, spaces or newlines) on stdin, so they need `"stdin": true`, and answer `{ ok: true, count }`. Trash moves to the account's `\Trash` mailbox with `UID MOVE`; nothing is ever expunged or deleted for good. Vault entry: `gmail-password` (`shared:`, a Gmail app password, exposed as `GMAIL_PASSWORD`); the account comes from `GMAIL_USER`, set with the entry's `env` key (see Secrets). `GMAIL_IMAP_TEST=host:port` makes the tool use plain TCP to a fake server; it exists for the tests only and is never set in a unit. `get --uid N` fetches one INBOX message with `BODY.PEEK[]` and returns `{ uid, date, from, to, cc, subject, text, textTruncated, attachments: [{ index, filename, type, size, text?, textTruncated?, note? }] }` (body text or HTML converted to text, at most 20000 characters; PDF and `text/plain`/`text/csv` attachments get text within the 60000-byte output, PDFs up to 10 MB via `pdftotext` from `poppler-utils`), and `attachment --uid N --index K [--offset C]` returns one attachment's full extracted text from offset C in 40000-character pages as `{ uid, index, filename, type, offset, text, nextOffset }`. Entries: `gmail-*` in `examples/commands.json`.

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
the "New bot" button, opens its chat: it asks for the name, the purpose and the details, then replies with a summary and a draft.
The app turns the draft into a "New bot proposal" card (identity, engine, schedule, persona, responsibilities, instructions); "Edit" changes name, description, model, effort, timeout, project and
instructions, and "Approve" creates the bot. The builder never creates anything itself and explains `ops` before
suggesting it.

**Trash.** Menu, "Delete bots": deleting moves a bot to the trash (its user and definition are kept aside, `builder`
cannot be trashed). The trash list shows when each bot will be purged: 7 days after trashing; a trashed bot whose marker
is missing or unreadable gets a new one and its 7 days count from that moment. "Restore" brings it back; "Delete permanently"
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

### Dictation

The chat's mic records 16 kHz mono PCM in the browser (an AudioWorklet in `public/pcm-worklet.js`; ScriptProcessor
fallback when AudioWorklet is missing) and sends pieces cut at pauses. The first piece cuts at a 300 ms pause after 1.5 s;
later pieces at a 250 ms pause after 4 s (6 s while a request is busy), always before 12 s; silent pieces are skipped.
Server settings in `/etc/default/bots` (read by `lib/config.js`):

| Name | Default | Purpose |
|---|---|---|
| `BOTS_WHISPER_BIN` | unset | whisper.cpp `whisper-cli`; with the model, turns on dictation |
| `BOTS_WHISPER_MODEL` | unset | whisper.cpp model file, e.g. `ggml-large-v3-turbo-q5_0.bin` |
| `BOTS_WHISPER_VAD` | unset | optional Silero VAD model (`ggml-silero-v5.1.2.bin`) passed to whisper-cli as `--vad -vm <path> -vsd 300 -vp 200`; unset or missing = off |
| `BOTS_DICTATION_LANG` | `en` | spoken language (`tr`, `de`, ...); `auto` works but is ~5x slower on a CPU |

### Usage limit

When Claude reports a usage or rate limit, the run is marked `limited` and all bots, priority ones too, stop starting new
runs for `BOTS_LIMIT_HOLD_MIN` minutes (default 30). One notification per hold ("Usage limit reached; bots wait until
HH:MM"), shown as a banner in the app and as `limitedUntil` in `/health`. The hold survives a restart. When it ends,
queued runs start and the limited run is retried once, resuming its session; a run chain gets at most one usage-limit retry and at most one
"gone" retry (a lost session; both can happen in the same chain), and a retry that hits the limit again is not retried.


## Model vendors and usage limits

Bot settings accept a primary selection and an optional fallback, each with a provider ID and model. Existing bots keep their Claude model, effort, and native Claude fallback. The chat composer uses the same provider-rail and searchable model picker as bot settings; it can override the selection for the conversation. A run records its provider and model so queued messages and history remain understandable after a settings change.

Switching to another provider mid-conversation starts a fresh provider session with the bot's normal system instructions and a bounded copy of the visible user and assistant history. Raw tool output, mention context, attachments, and credentials are not copied. Selecting **New chat** starts a new conversation without replaying history.

Usage limits hold only the affected quota pool. A configured fallback can accept a fresh request while the primary is held. A limited tool-free draft request can restart once on its configured fallback if it started with a fresh session and recorded no tool activity. The operator can also explicitly continue a limited or failed run with a fresh session. That sends the original user message without previous tool output or @mention context.

### Regional inference broker

The `inference-broker` driver supports text-only draft bots without connectors. Ops and SRE bots use Claude for execution with tools. The broker processes each draft request independently and does not resume a native conversation.

A separate trusted service owns the provider credential. The installed `inference-broker.mjs` takes arguments `<eu|us> <absolute-socket-path> <allowed-model> [allowed-model ...]`. Run it as a trusted service identity with the `openai-api-key` systemd credential supplied by the operator. Use an OpenAI project and model approved for regional inference. The service connects only to the OpenAI API endpoint for the chosen region. The [OpenAI data residency documentation](https://developers.openai.com/api/docs/guides/data-residency) lists project and model requirements.

Put the Unix socket at `<BOTS_DATA>/_server/provider-brokers/<provider-id>.sock`. Keep the parent directory private and make the socket writable only by the trusted service and the intended draft bot group. For the built-in draft bot that group is `bot-builder`. The transient draft worker gets a private mount of the socket, Unix-domain networking, and no provider credential. The broker starts with an owner-only socket, so set its group and mode after bind as part of service startup. Use a distinct socket and allowlisted model set for each configured provider instance.

Example operator-owned `<BOTS_HOME>/_providers.json` entry for an EU broker with an approved model:

```json
{
  "openai-eu": {
    "vendor": "openai",
    "driver": "inference-broker",
    "quotaPoolId": "openai-eu",
    "enabled": true,
    "models": ["gpt-6.1-terra"],
    "launch": { "region": "eu" }
  }
}
```

Set `launch.region` to `eu` or `us` to match the trusted broker. A missing socket or worker marks the provider unavailable. No provider key belongs in the bot definition or provider catalog. Global and China-hosted routes are excluded.

For a disabled catalog entry, `blockedReason` can be `region_restricted` or `tool_isolation_unavailable`. The picker displays the reason when that vendor has no eligible models. Disabled entries cannot execute and do not participate in fallback.

### ChatGPT plan

Open the ChatGPT tab in the chat composer’s model picker and choose **Continue with ChatGPT** in a browser running on the Bots host. Turn off **Improve the model for everyone** in [ChatGPT Data controls](https://help.openai.com/en/articles/7730893-data-controls-in-chatgpt) before authorizing Bots to use your plan. The opt-out is managed in the provider account. For Claude, turn off **Model Improvement** in the [Claude account’s privacy settings](https://claude.ai/settings/privacy).

Bots uses the [ChatGPT plan Responses API](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) with response storage disabled. It keeps the authorization in a server-only credential record and discovers the models available for the connected account. The same listener on `127.0.0.1` receives the sign-in callback. ChatGPT turns use text instructions and portable conversation history. On Ops and SRE bots, the connection is available only for operator chat turns and explicit continuations. These turns have no tools or project mounts. The OpenCode dispatch guard applies to OpenCode routes.

### OpenCode

OpenCode entries can appear in the provider catalog and picker, but this release has no executable OpenCode adapter. A catalog entry with `blockedReason: "region_restricted"` (the configured `opencode-go/deepseek-v4.1-flash` entry) stays disabled: it is shown with its block reason and cannot run, participate in fallback, or receive conversation context. The OpenCode dispatch guard applies to OpenCode routes: use Global or China-hosted routes only for tasks where the guard confirms only nonsensitive data can reach the provider; keep sensitive work on an authorized route outside China.
