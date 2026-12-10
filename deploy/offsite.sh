#!/usr/bin/env bash
# bots günlük offsite yedek (bots-offsite.timer, operator user): en yeni daily arşivi gpg ile şifreler, özel git deposuna iter.
# Gerekli env: BOTS_OFFSITE_REMOTE (git URL), BOTS_BACKUP_PASSFILE (parola dosyası). Parola asla yazdırılmaz.
set -euo pipefail
umask 077
HOME_DIR="${BOTS_HOME:-/srv/apps/bots-home}"
DEST="${BOTS_BACKUP_DIR:-/srv/backup/bots}"
WORK="${BOTS_OFFSITE_WORK:-$HOME/.cache/bots-offsite}"
log() { echo "$(date -u +%FT%TZ) $*"; }
fail() { log "OFFSITE FAILED: $*" >&2; exit 1; }

[[ -n ${BOTS_OFFSITE_REMOTE:-} ]] || fail "BOTS_OFFSITE_REMOTE tanımlı değil"
[[ -n ${BOTS_BACKUP_PASSFILE:-} ]] || fail "BOTS_BACKUP_PASSFILE tanımlı değil"
[[ -s $BOTS_BACKUP_PASSFILE ]] || fail "parola dosyası yok veya boş"
PASS="$BOTS_BACKUP_PASSFILE"
gpgc=(gpg --batch --no-symkey-cache --quiet --pinentry-mode loopback --passphrase-file "$PASS")

arc="$(ls -1 "$DEST"/daily/*.tar.gz 2>/dev/null | sort | tail -1 || true)"
[[ -n $arc && -f $arc ]] || fail "yedek bulunamadı"
name="$(basename "$arc" .tar.gz)"; day="$name"
(( $(date +%s) - $(stat -c %Y "$arc") <= 26 * 3600 )) || fail "en yeni yedek 26 saatten eski: $arc"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

"${gpgc[@]}" --yes --symmetric --cipher-algo AES256 -o "$tmp/$name.gpg" "$arc" || fail "şifreleme"
# listeyi değişkene al: boru + grep -q pipefail altında SIGPIPE ile (büyük arşivde) yanlış hata verir
list="$("${gpgc[@]}" -d "$tmp/$name.gpg" | tar -tz)" || fail "çözme/liste"
grep -qxF "${HOME_DIR#/}/_common.md" <<<"$list" || fail "şifreli arşiv doğrulanamadı"
sum="$(sha256sum "$tmp/$name.gpg" | cut -d' ' -f1)"; size="$(stat -c %s "$tmp/$name.gpg")"

[[ -d $WORK/.git ]] || git clone -q "$BOTS_OFFSITE_REMOTE" "$WORK" || fail "clone"
cd "$WORK"
git checkout -q -B main
git pull -q --ff-only origin main || true
[[ ! -e backups/$name.gpg ]] || fail "backups/$name.gpg zaten var"
mkdir -p backups
cp "$tmp/$name.gpg" "backups/$name.gpg"
echo "$day bytes=$size sha256=$sum" >> manifest.txt
git add -A
git commit -q -m "daily backup $day" || fail "commit"
git push -q origin main || fail "push"
[[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$(git rev-parse HEAD)" ]] || fail "push sonrası uzak head farklı"
touch "$DEST/offsite.ok.$$" && mv "$DEST/offsite.ok.$$" "$DEST/offsite.ok" || fail "marker"  # bots-metrics.sh okur
log "pushed $name ($size bytes, sha256 ${sum:0:12}) $(git rev-parse --short HEAD)"
