#!/usr/bin/env bash
# 45-bots-ops.sh -- bots platformu: metrik, yedek ve restore-testi timer'ları.
#   bots-metrics  her 30 sn   /health -> /var/lib/myserver-metrics/bots.prom (root)
#   bots-backup   her gün 05:15  deploy/backup.sh (root)
#   bots-verify   Pazar 07:45    deploy/verify-backup.sh (operator)
# Persistent=true: kaçan iş açılışta çalışır. root gerektirir:  sudo ./45-bots-ops.sh
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
require_root

APP=/srv/apps/bots
BK=/srv/backup/bots

step "1/3 yedek dizini"
install -d -o operator -g operator -m 700 "$BK" "$BK/daily"

unit() { # ad kullanıcı komut zaman -- log: $BK/<ad>.log (ad = birim adı, "bots-" olmadan)
  local n="${1#bots-}" log=""
  [[ $1 != bots-metrics ]] && log="StandardOutput=append:$BK/$n.log
StandardError=append:$BK/$n.log"
  put_file "/etc/systemd/system/$1.service" 0644 <<UNIT
[Unit]
Description=$1
After=network-online.target

[Service]
Type=oneshot
${2:+User=$2}
Slice=agents.slice
ExecStart=$3
$log
UNIT
  if [[ $1 == bots-metrics ]]; then
    put_file "/etc/systemd/system/$1.timer" 0644 <<UNIT
[Unit]
Description=$1 zamanlayıcı

[Timer]
OnBootSec=30s
OnUnitActiveSec=30s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
  else
    put_file "/etc/systemd/system/$1.timer" 0644 <<UNIT
[Unit]
Description=$1 zamanlayıcı

[Timer]
OnCalendar=$4
Persistent=true
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
UNIT
  fi
}

step "2/3 servis + timer dosyaları"
unit bots-metrics ""    "$APP/deploy/bots-metrics.sh"
unit bots-backup  ""    "$APP/deploy/backup.sh"        "*-*-* 05:15"
unit bots-verify  operator "$APP/deploy/verify-backup.sh" "Sun 07:45"

step "3/3 etkinleştir"
systemctl daemon-reload
systemctl enable --now bots-metrics.timer bots-backup.timer bots-verify.timer
systemctl start bots-metrics.service

echo
echo "===== DOĞRULAMA ====="
for t in metrics backup verify; do check "bots-$t.timer aktif" systemctl is-active "bots-$t.timer"; done
check "bots.prom bots_up içeriyor" grep -q '^bots_up ' /var/lib/myserver-metrics/bots.prom
systemctl list-timers 'bots-*' --no-pager | sed 's/^/    /'
finish
