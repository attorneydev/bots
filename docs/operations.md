# Operations

Update an installed machine: `git pull && sudo ./install.sh` (idempotent: keeps `/etc/default/bots`, re-runs `bots-admin init`
and `install`, restarts the service). `bots-admin init` copies `_common.md` only when it is missing; after an update that
changes `templates/_common.md` (it documents `bots night`, `bots secret-run`, the secret-ask section), copy it over
`<BOTS_HOME>/_common.md` by hand.

Deploy from a separate source checkout (for development; the install dir is then a live checkout) on `main` (clean tree, tests green): `deploy/ship.sh`. It fast-forwards
`/srv/apps/bots`, runs `bots-admin install`, restarts `bots.service` and polls `/health`. Runs in progress survive the
restart (they are adopted). Env: `BOTS_LIVE_DIR` (default `/srv/apps/bots`), `BOTS_URL` (default `http://127.0.0.1:8787`).

Rollback: `deploy/ship.sh` does it itself when the health check fails (reset to the previous commit, install, restart,
`ROLLED BACK to <sha>`). Manual: `git -C /srv/apps/bots reset --hard <sha>`, `bin/bots-admin install`, restart.

`GET /health` (503 when not ok): `ok`, `uptimeSec`, `running` (active runs), `lastTick` (scheduler), `authOk`
(Claude token valid), `pushOk` (push delivery healthy), `limitedUntil` (usage-limit hold end or null).

Monitoring (optional; `install.sh --with-metrics` installs the timer): `deploy/bots-metrics.sh` writes
`bots_up`, `bots_auth_ok`, `bots_running`, `bots_push_ok`, `bots_backup_last_success_timestamp_seconds` and the
offsite, verify and offsite-verify timestamps; the output file is `BOTS_METRICS_OUT` (read from `/etc/default/bots`; default `/var/lib/bots-metrics/bots.prom`, point it at your node_exporter textfile dir); alert rules are in `deploy/monitoring/bots-alerts.json`, an optional Grafana alert-rule example (replace the `instance="my-server"` label with yours when pushing) (BotsDown,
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
