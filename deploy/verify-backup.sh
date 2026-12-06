#!/usr/bin/env bash
# En yeni bots yedeğini geçici dizine açıp bot tanımlarının yüklenebildiğini doğrular (bots-verify.timer, operator).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${BOTS_HOME:-/srv/apps/bots-home}"
DEST="${BOTS_BACKUP_DIR:-/srv/backup/bots}"
DATA="${BOTS_DATA:-/srv/apps/bots-data}"
BAD="bots-secrets|^${DATA#/}/[^/]+/(claude|chrome)/"

arc="${1:-$(ls -1 "$DEST"/daily/*.tar.gz 2>/dev/null | sort | tail -1 || true)}"
[[ -n $arc && -f $arc ]] || { echo "yedek bulunamadı" >&2; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

tar -xzf "$arc" -C "$tmp" || { echo "açma başarısız: $arc" >&2; exit 1; }
if tar -tzf "$arc" | grep -Eq "$BAD"; then echo "yedekte yasaklı yol var: $arc" >&2; exit 1; fi

node --input-type=module - "$REPO" "$tmp${HOME_DIR}" "$HOME_DIR" <<'JS'
const [repo, restored, live] = process.argv.slice(2);
const { loadBots } = await import(`${repo}/lib/botdef.js`);
const a = loadBots(restored), b = loadBots(live);
const na = [...a.bots.keys()].sort(), nb = [...b.bots.keys()].sort();
if (JSON.stringify(na) !== JSON.stringify(nb)) { console.log(`bot listesi farklı: yedek=[${na}] canlı=[${nb}]`); process.exit(1); }
if (a.errors.length) { console.log('yedekte hatalı bot:', JSON.stringify(a.errors)); process.exit(1); }
console.log(`RESTORE VERIFIED (${na.length} bots)`);
JS
