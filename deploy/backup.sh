#!/usr/bin/env bash
# bots daily backup (bots-backup.timer, root): bot definitions, each bot's working dir (memory, files, own tools),
# chat history and server state, the shared tool library. NO secrets, claude/chrome dirs, push keys or reinstallable things (node_modules, venv, code copies).
set -euo pipefail
umask 077
shopt -s nullglob
HOME_DIR="${BOTS_HOME:-/srv/apps/bots-home}"
DATA="${BOTS_DATA:-/srv/apps/bots-data}"
DEST="${BOTS_BACKUP_DIR:-/srv/backup/bots}"
RE='^[a-z][a-z0-9-]{0,22}[a-z0-9]$'   # same as NAME_RE in lib/config.js
SECRETS="${BOTS_SECRETS:-/srv/apps/bots-secrets}"
# a bot's dot dirs (tool logins: gh, gcloud, anthropic...) may hold tokens
BAD="^${SECRETS#/}(/|\$)|^${DATA#/}/[^/]+/(claude|chrome)/|^${DATA#/}/_server/push/|^${DATA#/}/[^/]+/\.[^/]+/"

mkdir -p "$DEST/daily"
paths=("${HOME_DIR#/}")
n=0
for d in "$DATA"/*/; do
  name="$(basename "$d")"
  [[ $name =~ $RE ]] || continue
  paths+=("${DATA#/}/$name"); n=$((n + 1))
done
for p in "$DATA/_server" "$DATA/_tools"; do
  [[ -e $p ]] && paths+=("${p#/}")
done
D="${DATA#/}"
excl=(--no-wildcards-match-slash
  "--exclude=$D/*/claude" "--exclude=$D/*/chrome" "--exclude=$D/*/project" "--exclude=$D/_server/push" "--exclude=$D/*/.*"
  --exclude=node_modules --exclude=venv --exclude=.venv --exclude=__pycache__ --exclude=.cache --exclude=.npm)

out="$DEST/daily/$(date -u +%F).tar.gz"
tmp="$out.tmp.$$"
trap 'rm -f "$tmp"' EXIT
# tar exit 1 = "file changed as we read it": the backup is still valid, the content gate is below
tar -czf "$tmp" "${excl[@]}" -C / "${paths[@]}" || [[ $? -eq 1 ]]
list="$(tar -tzf "$tmp")"
if ! grep -qxF "${HOME_DIR#/}/_common.md" <<<"$list" || grep -Eq "$BAD" <<<"$list"; then
  echo "backup verification failed: $tmp" >&2; exit 1
fi
mv "$tmp" "$out"
chown --reference="$DEST" "$out"
find "$DEST/daily" -name '*.tar.gz' -mtime +35 -delete
echo "$(date -u +%FT%TZ) ok $out ($(stat -c %s "$out") bytes, $n bots)"
