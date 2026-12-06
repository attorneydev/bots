#!/usr/bin/env bash
# bots /health -> node_exporter textfile metrikleri (bots-metrics.timer, 30 sn, root).
set -u
URL="${BOTS_HEALTH_URL:-http://127.0.0.1:8787/health}"
OUT="${BOTS_METRICS_OUT:-/var/lib/myserver-metrics/bots.prom}"

body="$(curl -s --max-time 5 -w '\n%{http_code}' "$URL" 2>/dev/null)" || body=""
code="${body##*$'\n'}"
json="${body%$'\n'*}"
up=0; [[ $code == 200 ]] && up=1
auth=1; running=0
if jq -e . >/dev/null 2>&1 <<<"$json"; then
  [[ "$(jq -r '.authOk' <<<"$json")" == false ]] && auth=0
  running="$(jq -r '(.running // 0) | tostring' <<<"$json")"
fi
[[ $running =~ ^[0-9]+$ ]] || running=0

tmp="$(mktemp "$OUT.XXXXXX")"
cat >"$tmp" <<EOF
# TYPE bots_up gauge
bots_up $up
# TYPE bots_auth_ok gauge
bots_auth_ok $auth
# TYPE bots_running gauge
bots_running $running
EOF
chmod 644 "$tmp"
mv "$tmp" "$OUT"
