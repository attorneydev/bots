#!/usr/bin/env bash
# bots /health -> node_exporter textfile metrikleri (bots-metrics.timer, 30 sn, root).
set -euo pipefail
URL="${BOTS_HEALTH_URL:-http://127.0.0.1:8787/health}"
# the unit has no EnvironmentFile: pick BOTS_METRICS_OUT up from /etc/default/bots (root-only) unless already set
[[ -z ${BOTS_METRICS_OUT:-} ]] && BOTS_METRICS_OUT="$(grep -oP '^BOTS_METRICS_OUT=\K.*' /etc/default/bots 2>/dev/null || true)"
OUT="${BOTS_METRICS_OUT:-/var/lib/bots-metrics/bots.prom}"
BK="${BOTS_BACKUP_DIR:-/srv/backup/bots}"

body="$(curl -s --max-time 5 -w '\n%{http_code}' "$URL" 2>/dev/null)" || body=""
code="${body##*$'\n'}"
json="${body%$'\n'*}"
up=0; [[ $code == 200 ]] && up=1
auth=1; running=0; push=1
if jq -e 'type == "object"' >/dev/null 2>&1 <<<"$json"; then
  [[ "$(jq -r '.authOk' <<<"$json")" == false ]] && auth=0
  # no pushOk (feature missing / old version): count as 1
  [[ "$(jq -r '.pushOk' <<<"$json")" == false ]] && push=0
  running="$(jq -r '(.running // 0) | tostring' <<<"$json")"
fi
[[ $running =~ ^[0-9]+$ ]] || running=0
# mtime of the newest backup; 0 if none
last=0
newest="$(ls -1t "$BK"/daily/*.tar.gz 2>/dev/null | head -1 || true)"
[[ -n $newest ]] && last="$(stat -c %Y "$newest")"
# offsite/verify success markers (written by offsite.sh / verify-backup.sh); 0 if none
off=0; [[ -f $BK/offsite.ok ]] && off="$(stat -c %Y "$BK/offsite.ok")"
ver=0; [[ -f $BK/verify.ok ]] && ver="$(stat -c %Y "$BK/verify.ok")"
overf=0; [[ -f $BK/offsite-verify.ok ]] && overf="$(stat -c %Y "$BK/offsite-verify.ok")"

tmp="$(mktemp "$OUT.XXXXXX")"
cat >"$tmp" <<EOF
# TYPE bots_up gauge
bots_up $up
# TYPE bots_auth_ok gauge
bots_auth_ok $auth
# TYPE bots_running gauge
bots_running $running
# TYPE bots_backup_last_success_timestamp_seconds gauge
bots_backup_last_success_timestamp_seconds $last
# TYPE bots_offsite_last_success_timestamp_seconds gauge
bots_offsite_last_success_timestamp_seconds $off
# TYPE bots_verify_last_success_timestamp_seconds gauge
bots_verify_last_success_timestamp_seconds $ver
# TYPE bots_offsite_verify_last_success_timestamp_seconds gauge
bots_offsite_verify_last_success_timestamp_seconds $overf
# TYPE bots_push_ok gauge
bots_push_ok $push
EOF
chmod 644 "$tmp"
mv "$tmp" "$OUT"
