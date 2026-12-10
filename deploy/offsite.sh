#!/usr/bin/env bash
# bots daily offsite backup (bots-offsite.timer, operator user): encrypts the newest daily archive with gpg and pushes it to a private git repo.
# Required env: BOTS_OFFSITE_REMOTE (git URL), BOTS_BACKUP_PASSFILE (passphrase file). The passphrase is never printed.
set -euo pipefail
umask 077
HOME_DIR="${BOTS_HOME:-/srv/apps/bots-home}"
DEST="${BOTS_BACKUP_DIR:-/srv/backup/bots}"
WORK="${BOTS_OFFSITE_WORK:-$HOME/.cache/bots-offsite}"
log() { echo "$(date -u +%FT%TZ) $*"; }
fail() { log "OFFSITE FAILED: $*" >&2; exit 1; }

[[ -n ${BOTS_OFFSITE_REMOTE:-} ]] || fail "BOTS_OFFSITE_REMOTE is not set"
[[ -n ${BOTS_BACKUP_PASSFILE:-} ]] || fail "BOTS_BACKUP_PASSFILE is not set"
[[ -s $BOTS_BACKUP_PASSFILE ]] || fail "passphrase file missing or empty"
PASS="$BOTS_BACKUP_PASSFILE"
gpgc=(gpg --batch --no-symkey-cache --quiet --pinentry-mode loopback --passphrase-file "$PASS")

arc="$(ls -1 "$DEST"/daily/*.tar.gz 2>/dev/null | sort | tail -1 || true)"
[[ -n $arc && -f $arc ]] || fail "no backup found"
name="$(basename "$arc" .tar.gz)"; day="$name"
(( $(date +%s) - $(stat -c %Y "$arc") <= 26 * 3600 )) || fail "newest backup is older than 26 hours: $arc"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

"${gpgc[@]}" --yes --symmetric --cipher-algo AES256 -o "$tmp/$name.gpg" "$arc" || fail "encryption"
# capture the list in a variable: a pipe + grep -q under pipefail fails falsely with SIGPIPE (on a big archive)
list="$("${gpgc[@]}" -d "$tmp/$name.gpg" | tar -tz)" || fail "decrypt/list"
grep -qxF "${HOME_DIR#/}/_common.md" <<<"$list" || fail "encrypted archive could not be verified"
sum="$(sha256sum "$tmp/$name.gpg" | cut -d' ' -f1)"; size="$(stat -c %s "$tmp/$name.gpg")"

[[ -d $WORK/.git ]] || git clone -q "$BOTS_OFFSITE_REMOTE" "$WORK" || fail "clone"
cd "$WORK"
git checkout -q -B main
git pull -q --ff-only origin main || true
[[ ! -e backups/$name.gpg ]] || fail "backups/$name.gpg already exists"
mkdir -p backups
cp "$tmp/$name.gpg" "backups/$name.gpg"
echo "$day bytes=$size sha256=$sum" >> manifest.txt
git add -A
git commit -q -m "daily backup $day" || fail "commit"
git push -q origin main || fail "push"
[[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$(git rev-parse HEAD)" ]] || fail "remote head differs after push"
touch "$DEST/offsite.ok.$$" && mv "$DEST/offsite.ok.$$" "$DEST/offsite.ok" || fail "marker"  # read by bots-metrics.sh
log "pushed $name ($size bytes, sha256 ${sum:0:12}) $(git rev-parse --short HEAD)"
