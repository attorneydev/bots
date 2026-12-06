#!/usr/bin/env bash
# 44-bots.sh -- bots platformu (claude -p botları, bot başına Linux kullanıcısı + PWA): /srv/apps/bots, 127.0.0.1:8787.
# Sistem servisi (User=operator, agents.slice). Erişim: tailnet (tailscale serve ayrıca, kullanıcı onayıyla).
# Bu dosya repoda (deploy/myserver/) tutulur; ~/myserver/scripts/44-bots.sh kopyasını değiştirir.
# root gerektirir:  sudo ./44-bots.sh
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
require_root

step "1/3 /etc/default/bots"
put_file /etc/default/bots 0600 <<'ENV'
# bots.service ayarları (gizli değer YOK; adlar: lib/config.js)
PORT=8787
BOTS_TZ=Europe/Amsterdam
BOTS_MAX_PARALLEL=2
BOTS_HOSTS=127.0.0.1:8787,localhost:8787,myserver.example-tailnet.ts.net
BOTS_TS_USER=you@example.com
ENV

step "2/3 bots.service"
put_file /etc/systemd/system/bots.service 0644 <<'UNIT'
[Unit]
Description=Bots platform (/srv/apps/bots)
After=network-online.target
Wants=network-online.target

[Service]
User=operator
Slice=agents.slice
WorkingDirectory=/srv/apps/bots
EnvironmentFile=/etc/default/bots
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

step "3/3 etkinleştir"
systemctl daemon-reload
systemctl enable bots.service
systemctl restart bots.service
for _ in $(seq 20); do curl -fsS -m 3 -o /dev/null http://127.0.0.1:8787/health && break; sleep 1; done

echo
echo "===== DOĞRULAMA ====="
check "bots.service aktif" systemctl is-active bots.service
check "/health 200" curl -fsS -m 3 -o /dev/null http://127.0.0.1:8787/health
check "Slice=agents.slice" test "$(systemctl show bots.service -p Slice --value)" = agents.slice
finish
