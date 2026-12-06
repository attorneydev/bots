#!/usr/bin/env bash
# bots günlük yedek (bots-backup.timer, root): bot tanımları, memory, schedules. Secret/claude/chrome YOK.
set -euo pipefail
umask 077
shopt -s nullglob
HOME_DIR="${BOTS_HOME:-/srv/apps/bots-home}"
DATA="${BOTS_DATA:-/srv/apps/bots-data}"
DEST="${BOTS_BACKUP_DIR:-/srv/backup/bots}"
RE='^[a-z][a-z0-9-]{0,22}[a-z0-9]$'   # lib/config.js NAME_RE ile aynı
SECRETS="${BOTS_SECRETS:-/srv/apps/bots-secrets}"
BAD="^${SECRETS#/}(/|\$)|^${DATA#/}/[^/]+/(claude|chrome)/"

mkdir -p "$DEST/daily"
paths=("${HOME_DIR#/}")
n=0
for d in "$DATA"/*/; do
  name="$(basename "$d")"
  [[ $name =~ $RE && -d $d/memory ]] || continue
  paths+=("${DATA#/}/$name/memory"); n=$((n + 1))
done
for p in "$DATA/_server/schedules" "$DATA/_server/paused.json"; do
  [[ -e $p ]] && paths+=("${p#/}")
done

out="$DEST/daily/$(date -u +%F).tar.gz"
tmp="$out.tmp.$$"
trap 'rm -f "$tmp"' EXIT
# tar çıkış 1 = "dosya okunurken değişti": yedek yine geçerli, içerik kapısı aşağıda
tar -czf "$tmp" -C / "${paths[@]}" || [[ $? -eq 1 ]]
list="$(tar -tzf "$tmp")"
if ! grep -qxF "${HOME_DIR#/}/_common.md" <<<"$list" || grep -Eq "$BAD" <<<"$list"; then
  echo "backup doğrulaması başarısız: $tmp" >&2; exit 1
fi
mv "$tmp" "$out"
chown --reference="$DEST" "$out"
find "$DEST/daily" -name '*.tar.gz' -mtime +35 -delete
echo "$(date -u +%FT%TZ) ok $out ($(stat -c %s "$out") bytes, $n bots)"
