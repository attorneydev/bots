# The SRE preset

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
- `"maintainer": true` in `bot.json` (only valid with preset `sre`, set on disk by the operator) lifts just the two read-only
  mounts of the installed platform (`BOTS_OPT`) and the live checkout, so the bot can develop and deploy the platform with
  `deploy/ship.sh`. Everything else stays: the vault, `BOTS_HOME`, `_ctl`, `_server` and the Claude settings are still
  inaccessible or read-only, so it cannot edit any bot definition, its own included. No web, builder, profile or `bots` path can set it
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

