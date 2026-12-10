#!/usr/bin/env bash
# Unpacks the newest bots backup into a temp dir and checks that the bot definitions load (bots-verify.timer, operator user).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${BOTS_HOME:-/srv/apps/bots-home}"
DEST="${BOTS_BACKUP_DIR:-/srv/backup/bots}"
DATA="${BOTS_DATA:-/srv/apps/bots-data}"
SECRETS="${BOTS_SECRETS:-/srv/apps/bots-secrets}"
BAD="^${SECRETS#/}(/|\$)|^${DATA#/}/[^/]+/(claude|chrome)/"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if [[ ${1:-} == --offsite ]]; then
  : "${BOTS_OFFSITE_REMOTE:?BOTS_OFFSITE_REMOTE is not set}" "${BOTS_BACKUP_PASSFILE:?BOTS_BACKUP_PASSFILE is not set}"
  git clone -q --depth 1 -b main "$BOTS_OFFSITE_REMOTE" "$tmp/off" || { echo "offsite clone failed" >&2; exit 1; }
  enc="$(ls -1 "$tmp"/off/backups/*.gpg 2>/dev/null | sort | tail -1 || true)"
  [[ -n $enc ]] || { echo "no offsite backup found" >&2; exit 1; }
  gpg --batch --no-symkey-cache --quiet --pinentry-mode loopback --passphrase-file "$BOTS_BACKUP_PASSFILE" -d -o "$tmp/offsite.tar.gz" "$enc" \
    || { echo "offsite decrypt failed" >&2; exit 1; }
  arc="$tmp/offsite.tar.gz"
else
  arc="${1:-$(ls -1 "$DEST"/daily/*.tar.gz 2>/dev/null | sort | tail -1 || true)}"
fi
[[ -n $arc && -f $arc ]] || { echo "no backup found" >&2; exit 1; }
mkdir "$tmp/x"

tar -xzf "$arc" -C "$tmp/x" || { echo "unpack failed: $arc" >&2; exit 1; }
list="$(tar -tzf "$arc")" || { echo "listing failed: $arc" >&2; exit 1; }
if grep -Eq "$BAD" <<<"$list"; then echo "forbidden path in backup: $arc"; exit 1; fi

out="$(node --input-type=module - "$REPO" "$tmp/x${HOME_DIR}" "$HOME_DIR" <<'JS'
const [repo, restored, live] = process.argv.slice(2);
const { loadBots } = await import(`${repo}/lib/botdef.js`);
const a = loadBots(restored), b = loadBots(live);
const na = [...a.bots.keys()].sort(), nb = [...b.bots.keys()].sort();
// bots created/deleted after the backup are expected: info only
if (JSON.stringify(na) !== JSON.stringify(nb)) console.log(`info: bot list differs (may have changed since the backup): backup=[${na}] live=[${nb}]`);
if (a.errors.length) { console.log('broken bot in backup:', JSON.stringify(a.errors)); process.exit(1); }
console.log(`RESTORE VERIFIED (${na.length} bots)`);
JS
)" || { echo "$out"; exit 1; }
echo "$out"
# freshness marker for bots-metrics.sh: --offsite writes a separate marker; an archive given by hand writes none
marker=verify.ok
[[ ${1:-} == --offsite ]] && marker=offsite-verify.ok
if [[ $# -eq 0 || ${1:-} == --offsite ]]; then
  touch "$DEST/$marker.$$" && mv "$DEST/$marker.$$" "$DEST/$marker"
fi
