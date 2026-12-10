#!/usr/bin/env bash
# bots uninstaller: sudo ./uninstall.sh [--purge --yes] [--dry-run]
# Default: stop and remove the systemd units, /etc/default/bots and the installed runtime (BOTS_OPT, default /opt/bots).
# Data (bot definitions, bot data, vault, backups, bot-* users) and the checkout are KEPT unless --purge --yes.
set -euo pipefail
export PATH="$PATH:/usr/sbin:/sbin"
PURGE=0 YES=0 DRY=0
for a in "$@"; do case $a in
  --purge) PURGE=1 ;; --yes) YES=1 ;; --dry-run) DRY=1 ;;
  -h|--help) sed -n 2,5p "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "unknown flag: $a" >&2; exit 2 ;; esac; done
[ $PURGE = 0 ] || [ $YES = 1 ] || { echo "ERROR: --purge deletes all bots, their data and the vault; add --yes to confirm." >&2; exit 1; }
[ $DRY = 1 ] || [ "$(id -u)" = 0 ] || { echo "ERROR: run as root: sudo ./uninstall.sh" >&2; exit 1; }
run() { if [ $DRY = 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi; }

# paths come from /etc/default/bots when present (same names and defaults as lib/config.js)
getv() { grep -oP "^$1=\\K.*" /etc/default/bots 2>/dev/null || true; }
HOME_D=$(getv BOTS_HOME); HOME_D=${HOME_D:-${BOTS_HOME:-/srv/apps/bots-home}}
DATA=$(getv BOTS_DATA);   DATA=${DATA:-${BOTS_DATA:-/srv/apps/bots-data}}
SECR=$(getv BOTS_SECRETS); SECR=${SECR:-${BOTS_SECRETS:-/srv/apps/bots-secrets}}
OPT=$(getv BOTS_OPT);     OPT=${OPT:-${BOTS_OPT:-/opt/bots}}
BK=${BOTS_BACKUP_DIR:-/srv/backup/bots}
for p in "$HOME_D" "$DATA" "$SECR" "$OPT" "$BK"; do
  case $p in /|/srv|/opt|/home|/usr|/etc|/var|"") echo "ERROR: refusing unsafe path '$p'" >&2; exit 1 ;; esac
done

units=(bots.service bots-metrics bots-backup bots-verify bots-offsite bots-offsite-verify)
echo "Will stop and remove: systemd units ${units[*]} (+ .timer where present), running bots-* run units,"
echo "  /etc/default/bots, $OPT (installed runtime and Claude CLI copy)"
if [ $PURGE = 1 ]; then
  echo "AND (--purge): $HOME_D $DATA $SECR $BK, and the Linux users bot-* whose home is under $DATA"
else
  echo "Kept: $HOME_D $DATA $SECR $BK, bot-* users, the checkout. (Use --purge --yes to delete the data.)"
fi

for u in bots-metrics bots-backup bots-verify bots-offsite bots-offsite-verify; do
  run systemctl disable --now "$u.timer" 2>/dev/null || true
done
run systemctl disable --now bots.service 2>/dev/null || true
# transient run units of bots (bots-<name>-..., bots-night-...)
for t in $(systemctl list-units --plain --no-legend --all 'bots-*' 2>/dev/null | awk '{print $1}' | grep -vE '^bots-(metrics|backup|verify|offsite|offsite-verify)\.' || true); do
  run systemctl stop "$t" 2>/dev/null || true
done
for u in "${units[@]}"; do
  n=${u%.service}
  run rm -f "/etc/systemd/system/$n.service" "/etc/systemd/system/$n.timer"
done
run systemctl daemon-reload
run rm -f /etc/default/bots /etc/sudoers.d/90-bots-operator
run rm -rf --one-file-system "$OPT"

if [ $PURGE = 1 ]; then
  if [ -d "$DATA" ]; then
    for d in "$DATA"/*/; do
      n=$(basename "$d"); id "bot-$n" >/dev/null 2>&1 || continue
      [ "$(getent passwd "bot-$n" | cut -d: -f6)" = "$DATA/$n" ] || continue
      run pkill -u "bot-$n" 2>/dev/null || true
      run userdel "bot-$n" 2>/dev/null || true
      run groupdel "bot-$n" 2>/dev/null || true
    done
  fi
  for p in "$HOME_D" "$DATA" "$SECR" "$BK"; do run rm -rf --one-file-system "$p"; done
fi
echo "done."
