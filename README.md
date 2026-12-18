# bots

File-defined AI agent bots for a Linux server you own. Each bot is a directory with a `bot.json` and a `CLAUDE.md`; the
server runs it under its own Linux user in a transient systemd unit, on a schedule or on demand, with a small web app (PWA)
and an API. Zero dependencies, Node >= 22.

Why: unattended agents on a home server or VPS, each isolated from the others and from the rest of the machine, with one
place to see runs, notifications and schedules, and a vault so bots use credentials without ever reading them.

<p align="center">
  <img src="docs/screenshots/list.png" width="250" alt="Bot list grouped by project, with the latest message and next scheduled run of each bot">
  <img src="docs/screenshots/chat.png" width="250" alt="A chat with a bot: its reply with a table, and the steps it took">
  <img src="docs/screenshots/proposal.png" width="250" alt="The builder's new bot proposal card: engine, permissions, project, schedule, persona and responsibilities">
</p>

<p align="center"><img src="docs/screenshots/desktop.png" width="780" alt="The web app on a desktop: bot list on the left, chat on the right"></p>

Chats are not tied to one model. The composer's model picker (provider rail, search, favorites, reasoning effort) can
switch a running conversation between providers, for example from Claude to a ChatGPT subscription when Claude hits its
limit. The next turn starts a fresh session on the new provider with the bot's instructions and a bounded copy of the
conversation, and the chat shows a context handoff notice; a reply can switch providers too.

- **Claude** is the default and the only provider with tools. It runs `claude -p` in each bot's sandbox, supports model,
  effort and native Claude fallback, and handles scheduled runs.
- **ChatGPT plan** is optional. In the model picker choose **Continue with ChatGPT** in a browser on the Bots host after
  turning off **Improve the model for everyone** in ChatGPT Data controls. Bots keeps the authorization server-side and
  discovers the account's models and reasoning levels. ChatGPT turns carry text instructions and portable history but have
  no tools or project mounts; on Ops and SRE bots they are available for operator chat turns and explicit continuations.
- **OpenCode** has a provider entry in the catalog and rail, but the configured `opencode-go/deepseek-v4.1-flash` route is
  disabled as `region_restricted`. Disabled entries stay visible in the picker with their block reason and cannot run,
  fall back, or receive context until an approved route is configured.

<p align="center">
  <img src="docs/screenshots/handoff.png" width="250" alt="Phone chat with a 'Context handed off Opus → 6.2 Sol' notice and a pending handoff above the composer">
  <img src="docs/screenshots/picker.png" width="520" alt="Desktop model picker: provider rail with Claude, ChatGPT and OpenCode, model list, and a Reasoning column">
</p>

<p align="center"><sub>Demo data. The same web app runs on a phone (installable PWA with push notifications) and on a desktop.</sub></p>

Using Claude this way is subject to Anthropic's usage policy for automated use; read
<https://support.claude.com/en/articles/15036540> and make sure your setup complies. This README does not interpret it.

## Quick start

Install by hand (3 commands) or hand the job to an AI coding agent. Both end the same way: the human stores the Claude token.

```bash
git clone https://github.com/attorneydev/bots.git && cd bots
sudo ./install.sh            # add --tailscale-serve --ts-user you@example.com for access from your devices
bin/bots-secrets claude-token   # as your normal user; paste the output of `claude setup-token`
```

Then open `http://127.0.0.1:8787` (or your Tailscale URL), tap "New bot", or run
`bin/bots-admin create mybot --description "what it does"`. `sudo ./install.sh --dry-run` prints every action first.
To add ChatGPT-plan turns later, open a chat's model picker and use **Continue with ChatGPT** in a browser on the host.

## Set it up with an AI agent

You do not need to. The three commands above are the whole manual install. If you prefer to delegate, give an AI coding
agent (Claude Code, Codex, ...) a ready-made prompt. The agent follows [AGENTS.md](AGENTS.md), asks only what it cannot
detect, and never touches secrets: you store the Claude token yourself. Paste this into the agent on the target machine:

```
Install bots from https://github.com/attorneydev/bots on this machine. Clone it, read AGENTS.md and follow it exactly.
Ask me only for what you cannot detect (Tailscale login, whether to enable backups). Use install.sh with sudo (this
request authorizes that). Never read, paste or ask for secrets or tokens: when the install is done, tell me the command
I must run myself to store my Claude token. Finish by showing me the verification output and the URL to open.
```

More prompts (install with Tailscale and backups, update, health check, create your first bot, add a project, uninstall)
are in [docs/prompts.md](docs/prompts.md).

## Requirements

- Linux with systemd >= 250 and cgroup v2 (Ubuntu 22.04+, Debian 12+), root via sudo
- The operator user (the one that runs the server) needs **passwordless sudo**: bots creates a Linux user per bot and runs
  transient units. `install.sh --grant-sudo` can write the sudoers entry for you
- Node >= 22 in `/usr/bin` or `/usr/local/bin` (`install.sh --install-node` installs it on Debian/Ubuntu), `git`, `curl`
- Optional: Tailscale (remote access; without it the app stays on `127.0.0.1`), `rsync` (project mirrors), `jq` (metrics),
  `gpg` (offsite backups), `poppler-utils` (`pdftotext` for Gmail PDF attachments)
- The Claude Code CLI; the installer fetches it with Anthropic's installer unless `--no-claude-install`
- Optional: a ChatGPT plan connection from the model picker for text-only turns on Ops and SRE chats

## Concepts

- **Bot**: `<BOTS_HOME>/<name>/bot.json` + `CLAUDE.md` (its instructions). Runs as the Linux user `bot-<name>` with its own
  data dir. Fields (model, effort, timeouts, schedule, commands): [docs/reference.md](docs/reference.md).
- **Presets**: `ops` (the normal bot: web, files, sandboxed shell behind a guard hook), `draft` (the built-in `builder` bot
  that designs new bots in chat), `sre` (operator-run, not sandboxed; see [docs/sre-preset.md](docs/sre-preset.md)).
- **Schedules**: cron-like entries in `bot.json` or made by the bot itself with `bots schedule`; a usage-limit hold pauses all runs.
- **Secrets vault and `secret-run`**: secrets are stored per scope and never readable by bots. The operator defines commands
  in `_commands.json`; a bot calls `bots secret-run <id>` and the server injects the secrets and redacts the output.
- **Bots build their own tools**: a bot can request a secret (`bots secret-ask`, a card in the chat), ask for an
  operator command it does not have (`bots command request`, a card with Approve/Reject), or one that does not exist
  yet (the card's "Have it built" hands it to the `maintainer` bot, then it becomes an Approve card), define its own
  commands, and publish them to a shared tool library. A bot can also ask you a multiple-choice question
  (`bots ask`): the chat shows buttons and your tap is sent as your next message.
- **Projects**: group bots under a header and give them a sanitized read-only mirror of your source folders
  (`bin/bots-admin project add|list|remove|assign|order`; the web API never edits `_projects.json`).
- **Connectors**: remote MCP servers a bot can use without holding the credentials.
- **Bundled tools** (`opt/tools`, example manifests in `examples/commands.json`): Gmail over IMAP (list, search all mail
  incl. archive, full message with PDF attachment text, trash/archive/star/read), App Store Connect, GitHub issues, GCP
  alerts and Mixpanel.
- **Night queue**: `bots night <command>` runs heavy jobs between 01:00 and 06:00, one at a time.
- **Bot Builder**: tap "+" to design a new bot in chat. It is not in the bot list; each new bot gets its own session, which
  Approve or Cancel ends.
- **Routines**: bots manage all their routines themselves, including those from `bot.json` (ids `d0`, `d1`, ...), and can
  repeat every N days (`bots schedule add|update --every N`). Settings → Routines lists every bot's routines grouped by
  bot, with pause and delete.
- **App**: runs, chat, notifications (Web Push: one line, "New message from <bot>"), live CPU/RAM monitor, trash. Swipe a
  bot reply to the right to answer it (a Reply button only with a mouse). Back from a Settings page returns to Settings.
- **@mention**: type `@` in a chat and pick another bot; that bot's last 5 replies (chat or scheduled, with their prompts) go with your message to the bot you are
  writing to, as data. Only you trigger it; bots get no access to each other's files or runs.

Details of all of these: [docs/reference.md](docs/reference.md).

## Security model

Guardrails, not a sandbox: a determined bot with Bash may find ways around them. In place:

- one Linux user per bot (`bot-<name>`), its own home and memory; the server user is not reachable from the bot
- each run unit hides `/srv` (only the bot's own directory and what it needs are bound back) and other processes (`/proc` is `ProtectProc=invisible`)
- IPv4-only network restrictions: the bot cannot reach the server's API on loopback
- a PreToolUse guard hook blocks risky commands ("blocked by platform policy")
- settings a bot writes itself (`.claude/settings*.json`) cannot loosen permissions
- no public surface: the server listens on `127.0.0.1`, checks the `Host` header and, with `BOTS_TS_USER`, the Tailscale
  login. Expose it only through `tailscale serve`; never open the port
- secrets live in a vault bots cannot read; they reach a command only through `secret-run`
- the installer and AGENTS.md never ask for or handle the Claude token; the human stores it
- ChatGPT plan authorization is kept in a server-only record; ChatGPT turns run in an isolated text-only worker with no
  tools, workspace, connectors or project mounts

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Configuration

Set in `/etc/default/bots` (mode 0600, no secrets in it); `install.sh` writes it. Names are read by `lib/config.js`.

| Name | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | HTTP port on 127.0.0.1 |
| `BOTS_TZ` | system zone | IANA time zone for schedules and the night window |
| `BOTS_MAX_PARALLEL` | `2` | concurrent runs (>= 1) |
| `BOTS_HOME` | `/srv/apps/bots-home` | bot definitions (`bot.json`, `CLAUDE.md`) |
| `BOTS_DATA` | `/srv/apps/bots-data` | per-bot dirs, runs, server state |
| `BOTS_SECRETS` | `/srv/apps/bots-secrets` | secret vault (never read by bots) |
| `BOTS_OPT` | `/opt/bots` | installed runtime: guard, wrapper, Claude CLI |
| `BOTS_HOSTS` | `127.0.0.1:PORT,localhost:PORT` | accepted `Host` headers (add your tailnet name) |
| `BOTS_TS_USER` | unset | required Tailscale login; unset = no check |
| `BOTS_PUBLIC_URL` | unset | public HTTPS origin for connector OAuth callbacks (host and port must be in `BOTS_HOSTS`; loopback only `localhost`, `127.0.0.1`, `[::1]`) |
| `BOTS_LIMIT_HOLD_MIN` | `30` | minutes all bots wait after a usage-limit hit |
| `BOTS_SUDO` | `sudo` | sudo binary |
| `BOTS_METRICS_OUT` | `/var/lib/bots-metrics/bots.prom` | metrics file written by `deploy/bots-metrics.sh` |
| `BOTS_WHISPER_BIN` | unset | whisper.cpp `whisper-cli`; with the model, turns on dictation (mic button in the chat) |
| `BOTS_WHISPER_MODEL` | unset | whisper.cpp model file, e.g. `ggml-large-v3-turbo-q5_0.bin` |
| `BOTS_WHISPER_VAD` | unset | optional Silero VAD model (`ggml-silero-v5.1.2.bin`); skips silence in whisper |
| `BOTS_DICTATION_LANG` | `en` | spoken language (`tr`, `de`, ...); `auto` works but is ~5x slower on a CPU |

`install.sh` flags: `--operator --dir --tz --port --ts-user --tailnet-host --tailscale-serve --slice --with-backup
--with-metrics --offsite-remote --backup-passfile --grant-sudo --install-node --no-claude-install --force-config --dry-run`
(`./install.sh --help`). `./uninstall.sh [--purge --yes]` removes it again.

### Dictation (optional)

The chat's mic button records until you tap it again, cuts the audio at pauses and transcribes each piece on your server
with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) while you keep talking; audio never leaves the machine. Pieces are cut at your own pauses (also for quiet phones), a
"…" marks the piece being transcribed, and the mic pulses with your voice.

```bash
git clone --depth 1 https://github.com/ggml-org/whisper.cpp /srv/apps/whisper/src && cd /srv/apps/whisper/src
cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j 4 --target whisper-cli
bash models/download-ggml-model.sh large-v3-turbo-q5_0 /srv/apps/whisper/models   # ~550 MB; small-q5_1 is 3x faster, less accurate
curl -L -o /srv/apps/whisper/models/ggml-silero-v5.1.2.bin https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin  # optional Silero VAD
```

Then set `BOTS_WHISPER_BIN`, `BOTS_WHISPER_MODEL` (and optionally `BOTS_WHISPER_VAD` to the Silero model path) and `BOTS_DICTATION_LANG` in `/etc/default/bots` and restart. On a 4-core
laptop CPU the turbo model transcribes about as fast as you speak, so text appears while you talk.

## Operations

- **Update**: `git pull && sudo ./install.sh` (idempotent; keeps your config).
- **Backup** (`--with-backup`): daily archive of definitions and bot memory, weekly restore test, optional encrypted offsite
  push to a private git repo. Never includes the vault or the Claude token.
- **Metrics** (`--with-metrics`, optional): Prometheus textfile; `deploy/monitoring/bots-alerts.json` is an optional Grafana
  alert-rule example.
- `GET /health` returns `ok`, `authOk` (Claude token valid), `pushOk`, `running`, `limitedUntil`.

Restore, rollback, `ship.sh` and monitoring details: [docs/operations.md](docs/operations.md).

## Development

`npm test` runs the suite (`node --test`, 534 tests, no network, no real Claude). `BOTS_LIVE=1 test/live.sh` is an
end-to-end test against real Claude. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE). The bundled fonts in `public/fonts/` (Inter, Space Grotesk) are under the SIL Open Font License 1.1; their license texts are next to them.
