#!/usr/bin/env bash
# 45-bots-ops.sh -- bots platformu: metrik, yedek ve restore-testi timer'ları.
#   bots-metrics  her 30 sn   /health -> /var/lib/bots-metrics/bots.prom (root)
#   bots-backup   her gün 05:15  deploy/backup.sh (root)
#   bots-verify   Pazar 07:45    deploy/verify-backup.sh (operator user)
#   bots-offsite 06:45 / bots-offsite-verify Pzt 07:15 (operator user): yalnız OFFSITE=1 ile
# Gerekli: BOTS_OPERATOR_USER; offsite için BOTS_OFFSITE_REMOTE (git remote), BOTS_BACKUP_PASSFILE.
# Persistent=true: kaçan iş açılışta çalışır. root gerektirir:  sudo ./45-bots-ops.sh
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
require_root
: "${BOTS_OPERATOR_USER:?set BOTS_OPERATOR_USER}"
OP=$BOTS_OPERATOR_USER

APP=/srv/apps/bots
BK=/srv/backup/bots

step "1/3 yedek dizini"
install -d -o "$OP" -g "$OP" -m 700 "$BK" "$BK/daily"

OFFSITE_ENV=""
if [[ ${OFFSITE:-} == 1 ]]; then
  : "${BOTS_OFFSITE_REMOTE:?set BOTS_OFFSITE_REMOTE}" "${BOTS_BACKUP_PASSFILE:?set BOTS_BACKUP_PASSFILE}"
  OFFSITE_ENV="Environment=BOTS_OFFSITE_REMOTE=$BOTS_OFFSITE_REMOTE
Environment=BOTS_BACKUP_PASSFILE=$BOTS_BACKUP_PASSFILE"
fi

unit() { # ad kullanıcı komut zaman [ek-Service-satırları] -- log: $BK/<ad>.log (ad = birim adı, "bots-" olmadan)
  local n="${1#bots-}" log="" net=""
  # 5. argüman (ek Service satırları) ağ birimi de ekler: ek satır verilen (offsite) birimler GitHub'a ulaşır: ağ hazır olsun
  [[ -n ${5:-} ]] && net="After=network-online.target
Wants=network-online.target"
  [[ $1 != bots-metrics ]] && log="StandardOutput=append:$BK/$n.log
StandardError=append:$BK/$n.log"
  put_file "/etc/systemd/system/$1.service" 0644 <<UNIT
[Unit]
Description=$1
$net

[Service]
Type=oneshot
${2:+User=$2}
Slice=agents.slice
${5:-}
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
unit bots-verify  "$OP" "$APP/deploy/verify-backup.sh" "Sun 07:45"
timers=(bots-metrics.timer bots-backup.timer bots-verify.timer)
if [[ ${OFFSITE:-} == 1 ]]; then
  unit bots-offsite        "$OP" "$APP/deploy/offsite.sh"                  "*-*-* 06:45" "$OFFSITE_ENV"
  unit bots-offsite-verify "$OP" "$APP/deploy/verify-backup.sh --offsite" "Mon 07:15"   "$OFFSITE_ENV"
  timers+=(bots-offsite.timer bots-offsite-verify.timer)
else
  echo "offsite birimlerine dokunulmadı (açmak için OFFSITE=1)"
fi

step "3/3 etkinleştir"
systemctl daemon-reload
systemctl enable --now "${timers[@]}"
systemctl start bots-metrics.service

echo
echo "===== DOĞRULAMA ====="
for t in "${timers[@]}"; do check "$t aktif" systemctl is-active "$t"; done
check "bots.prom bots_up içeriyor" grep -q '^bots_up ' /var/lib/bots-metrics/bots.prom
systemctl list-timers 'bots-*' --no-pager | sed 's/^/    /'
finish
