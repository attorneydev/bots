#!/usr/bin/env bash
# bots installer: idempotent, run as root (sudo ./install.sh [flags]); --dry-run prints what it would do.
# It never asks for or handles the Claude token: the human stores it with `sudo bin/bots-secrets claude-token`.
set -euo pipefail
export PATH="$PATH:/usr/sbin:/sbin"

SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

usage() {
  cat <<'EOF'
Usage: sudo ./install.sh [flags]          (flags may also be given as the env names in brackets)

  --operator USER        Linux user the server runs as (default: $SUDO_USER)            [BOTS_OPERATOR_USER]
  --dir DIR              install dir, a git checkout (default: /srv/apps/bots)           [BOTS_INSTALL_DIR]
  --tz ZONE              IANA time zone for schedules (default: system time zone)       [BOTS_TZ]
  --port N               HTTP port on 127.0.0.1 (default: 8787)                          [PORT]
  --ts-user LOGIN        Tailscale login allowed to use the API                          [BOTS_TS_USER]
  --tailnet-host HOST    this machine's MagicDNS name (default: detected)                [BOTS_TAILNET_HOST]
  --tailscale-serve      publish the app on your tailnet with `tailscale serve` (needs a Tailscale login)
  --slice NAME           put the service in this systemd slice (default: none)          [BOTS_SLICE]
  --with-backup          install the daily backup + weekly restore-test timers
  --with-metrics         install the 30 s Prometheus textfile metrics timer
  --offsite-remote URL   with --with-backup: also push encrypted backups to this git remote [BOTS_OFFSITE_REMOTE]
  --backup-passfile F    passphrase file for the offsite archives                        [BOTS_BACKUP_PASSFILE]
  --grant-sudo           write /etc/sudoers.d/90-bots-operator (NOPASSWD for the operator) if sudo needs a password
  --install-node         install Node 22 from NodeSource (Debian/Ubuntu only) if Node >= 22 is missing
  --no-claude-install    do not run Anthropic's installer for the Claude CLI
  --force-config         overwrite an existing /etc/default/bots
  --dry-run              print the actions, change nothing
  -h, --help
EOF
}

OP=${BOTS_OPERATOR_USER:-${SUDO_USER:-}}
DIR=${BOTS_INSTALL_DIR:-/srv/apps/bots}
TZ_NAME=${BOTS_TZ:-}
PORT=${PORT:-8787}
TS_USER=${BOTS_TS_USER:-}
TS_HOST=${BOTS_TAILNET_HOST:-}
SLICE=${BOTS_SLICE:-}
OFFSITE_REMOTE=${BOTS_OFFSITE_REMOTE:-}
PASSFILE=${BOTS_BACKUP_PASSFILE:-}
TS_SERVE=0 WITH_BACKUP=0 WITH_METRICS=0 GRANT_SUDO=0 INSTALL_NODE=0 NO_CLAUDE=0 FORCE_CONFIG=0 DRY=0

while [ $# -gt 0 ]; do
  case $1 in
    --operator) OP=${2:?}; shift 2 ;;
    --dir) DIR=${2:?}; shift 2 ;;
    --tz) TZ_NAME=${2:?}; shift 2 ;;
    --port) PORT=${2:?}; shift 2 ;;
    --ts-user) TS_USER=${2:?}; shift 2 ;;
    --tailnet-host) TS_HOST=${2:?}; shift 2 ;;
    --slice) SLICE=${2:?}; shift 2 ;;
    --offsite-remote) OFFSITE_REMOTE=${2:?}; shift 2 ;;
    --backup-passfile) PASSFILE=${2:?}; shift 2 ;;
    --tailscale-serve) TS_SERVE=1; shift ;;
    --with-backup) WITH_BACKUP=1; shift ;;
    --with-metrics) WITH_METRICS=1; shift ;;
    --grant-sudo) GRANT_SUDO=1; shift ;;
    --install-node) INSTALL_NODE=1; shift ;;
    --no-claude-install) NO_CLAUDE=1; shift ;;
    --force-config) FORCE_CONFIG=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown flag: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say()  { printf '==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
run()  { if [ $DRY = 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi; }
# put_file PATH MODE (content on stdin): writes only when the content changed; returns 10 when it did
put_file() {
  local path=$1 mode=$2 tmp; tmp=$(mktemp); cat >"$tmp"
  if [ -f "$path" ] && cmp -s "$tmp" "$path"; then rm -f "$tmp"; echo "unchanged: $path"; return 0; fi
  if [ $DRY = 1 ]; then echo "+ would write $path (mode $mode):"; sed 's/^/    /' "$tmp"; rm -f "$tmp"; return 10; fi
  install -m "$mode" "$tmp" "$path"; rm -f "$tmp"; echo "wrote: $path"; return 10
}
# as_op CMD...: run a shell command as the operator with the service environment loaded
as_op() { if [ $DRY = 1 ]; then printf '+ (as %s) %s\n' "$OP" "$*"; else runuser -u "$OP" -- bash -c 'set -a; [ -r /etc/default/bots ] && . /etc/default/bots; set +a; cd "$1"; shift; exec "$@"' _ "$DIR" "$@"; fi; }

# ---------------------------------------------------------------- 1. preflight
say "1/8 preflight"
fail=0
bad() { printf 'ERROR: %s\n' "$*" >&2; fail=1; }

[ "$(uname -s)" = Linux ] || bad "Linux is required (found $(uname -s))."
if [ "$(id -u)" != 0 ] && [ $DRY = 0 ]; then bad "run as root: sudo ./install.sh"; fi
command -v systemctl >/dev/null || bad "systemd is required (systemctl not found)."
if command -v systemctl >/dev/null; then
  sv=$(systemctl --version | awk 'NR==1{print $2}')
  [ "${sv:-0}" -ge 250 ] 2>/dev/null || bad "systemd >= 250 is required (found ${sv:-unknown})."
  [ -d /run/systemd/system ] || bad "systemd is not the running init (PID 1); transient units need it."
fi
[ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null)" = cgroup2fs ] || bad "cgroup v2 is required (boot with systemd.unified_cgroup_hierarchy=1)."
for c in curl git sudo runuser tar; do command -v "$c" >/dev/null || bad "missing command: $c (apt install curl git sudo util-linux tar)."; done
for c in rsync jq gpg pdftotext; do command -v "$c" >/dev/null || warn "optional: $c not found (rsync = project mirrors, jq = metrics, gpg = offsite backups, pdftotext = Gmail PDF text; apt install poppler-utils)."; done
[ -e /usr/share/zoneinfo/UTC ] || bad "no time zone database: install tzdata."

if [ -z "$OP" ] || [ "$OP" = root ]; then bad "need a non-root operator user: run via sudo from that user, or pass --operator USER."
elif ! id "$OP" >/dev/null 2>&1; then bad "operator user '$OP' does not exist."; fi

node_ok() { command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] 2>/dev/null; }
if ! node_ok; then
  if [ $INSTALL_NODE = 1 ] && command -v apt-get >/dev/null; then
    say "installing Node 22 from NodeSource"
    run bash -c 'curl -fsSL https://deb.nodesource.com/setup_22.x | bash -'
    run apt-get install -y nodejs
  else
    bad "Node >= 22 is required. Install it (Debian/Ubuntu: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs) or re-run with --install-node."
  fi
fi
NODE=$(command -v node || true)
case "${NODE:-}" in /usr/bin/node|/usr/local/bin/node|"") ;; *) bad "node is at $NODE; bots need it in /usr/bin or /usr/local/bin (bot units use a minimal PATH). Symlink it there.";; esac

if [ -n "$TZ_NAME" ]; then :; else
  TZ_NAME=$(timedatectl show -p Timezone --value 2>/dev/null || true)
  [ -n "$TZ_NAME" ] && [ -e "/usr/share/zoneinfo/$TZ_NAME" ] || TZ_NAME=UTC
fi
[ -e "/usr/share/zoneinfo/$TZ_NAME" ] || bad "unknown time zone: $TZ_NAME"
case $PORT in ''|*[!0-9]*) bad "invalid port: $PORT";; esac

# passwordless sudo for the operator: the server and bots-admin call `sudo` for users, units and files
if [ -n "$OP" ] && id "$OP" >/dev/null 2>&1 && [ "$(id -u)" = 0 ]; then
  if ! runuser -u "$OP" -- sudo -n true 2>/dev/null; then
    if [ $GRANT_SUDO = 1 ]; then
      say "granting $OP passwordless sudo (/etc/sudoers.d/90-bots-operator)"
      if [ $DRY = 1 ]; then echo "+ would write /etc/sudoers.d/90-bots-operator: $OP ALL=(ALL) NOPASSWD:ALL"
      else
        t=$(mktemp); echo "$OP ALL=(ALL) NOPASSWD:ALL" >"$t"; visudo -cf "$t" >/dev/null || { rm -f "$t"; die "sudoers check failed"; }
        install -m 0440 "$t" /etc/sudoers.d/90-bots-operator; rm -f "$t"
      fi
    else
      bad "user '$OP' has no passwordless sudo, which bots needs (it creates a Linux user per bot and runs transient units). Grant it yourself, or re-run with --grant-sudo."
    fi
  fi
fi

# Tailscale is optional
HAVE_TS=0; command -v tailscale >/dev/null && HAVE_TS=1
if [ $HAVE_TS = 1 ] && tailscale status >/dev/null 2>&1; then
  tsj=$(tailscale status --json 2>/dev/null || true)
  [ -n "$TS_HOST" ] || TS_HOST=$(node -e 'try{const s=JSON.parse(process.argv[1]);process.stdout.write((s.Self.DNSName||"").replace(/\.$/,""))}catch{}' "$tsj" 2>/dev/null || true)
  [ -n "$TS_USER" ] || TS_USER=$(node -e 'try{const s=JSON.parse(process.argv[1]);process.stdout.write(s.User[s.Self.UserID].LoginName||"")}catch{}' "$tsj" 2>/dev/null || true)
elif [ $TS_SERVE = 1 ]; then
  bad "--tailscale-serve needs Tailscale installed and logged in (curl -fsSL https://tailscale.com/install.sh | sh; sudo tailscale up)."
else
  echo "Tailscale not available: the server will listen on 127.0.0.1:$PORT only."
  echo "  To reach it from other devices later: install Tailscale, run 'sudo tailscale up', then re-run this script with --tailscale-serve --ts-user <your-login>."
fi
if [ $TS_SERVE = 1 ] && [ -z "$TS_USER" ]; then bad "--tailscale-serve needs --ts-user <tailscale login>: without it every tailnet member could use the app."; fi
if [ $WITH_BACKUP = 1 ] && [ -n "$OFFSITE_REMOTE" ] && [ -z "$PASSFILE" ]; then bad "--offsite-remote needs --backup-passfile."; fi

[ $fail = 0 ] || die "preflight failed; fix the errors above and re-run."
echo "operator=$OP dir=$DIR tz=$TZ_NAME port=$PORT node=$NODE tailscale-user=${TS_USER:-none}"

# ---------------------------------------------------------------- 2. checkout
say "2/8 install dir $DIR"
if [ "$SRC" = "$(readlink -f "$DIR" 2>/dev/null || echo "$DIR")" ]; then
  echo "running from the install dir; nothing to copy"
else
  run install -d -o "$OP" -g "$(id -gn "$OP")" -m 755 "$DIR"
  if [ -d "$DIR/.git" ]; then
    run runuser -u "$OP" -- git -c safe.directory='*' -C "$DIR" fetch -q "$SRC" HEAD
    run runuser -u "$OP" -- git -c safe.directory='*' -C "$DIR" merge -q --ff-only FETCH_HEAD
  elif [ -d "$SRC/.git" ]; then
    [ -z "$(ls -A "$DIR" 2>/dev/null)" ] || die "$DIR exists, is not empty and is not a git checkout; move it away or pass --dir."
    run runuser -u "$OP" -- git -c safe.directory='*' clone -q "$SRC" "$DIR"
  else
    [ -z "$(ls -A "$DIR" 2>/dev/null)" ] || die "$DIR is not empty and is not a git checkout."
    run bash -c "tar -C '$SRC' -cf - . | tar -C '$DIR' -xf - && chown -R '$OP': '$DIR'"
  fi
fi

# ---------------------------------------------------------------- 3. config
say "3/8 /etc/default/bots"
cfgfile=/etc/default/bots
hosts="127.0.0.1:$PORT,localhost:$PORT"
[ -n "$TS_HOST" ] && hosts="$hosts,$TS_HOST"
if [ -f $cfgfile ] && [ $FORCE_CONFIG = 0 ]; then
  echo "kept existing $cfgfile (use --force-config to rewrite)"
else
  put_file $cfgfile 0600 <<ENV || true
# bots.service settings (no secret values here; names: lib/config.js, deploy/bots.env.example)
PORT=$PORT
BOTS_TZ=$TZ_NAME
BOTS_MAX_PARALLEL=2
BOTS_HOSTS=$hosts
${TS_USER:+BOTS_TS_USER=$TS_USER}
${BOTS_HOME:+BOTS_HOME=$BOTS_HOME}
${BOTS_DATA:+BOTS_DATA=$BOTS_DATA}
${BOTS_SECRETS:+BOTS_SECRETS=$BOTS_SECRETS}
${BOTS_OPT:+BOTS_OPT=$BOTS_OPT}
ENV
fi

# ---------------------------------------------------------------- 4. users, dirs, helpers
say "4/8 bots-admin init + install"
# the vault belongs to the operator (the server reads it); the human fills it in with bin/bots-secrets
VAULT=$(grep -oP '^BOTS_SECRETS=\K.*' /etc/default/bots 2>/dev/null || true); VAULT=${VAULT:-${BOTS_SECRETS:-/srv/apps/bots-secrets}}
run install -d -o "$OP" -g "$(id -gn "$OP")" -m 700 "$VAULT" "$VAULT/_shared"
as_op bin/bots-admin init
as_op bin/bots-admin install

say "5/8 Claude CLI"
cl_dir=$(getent passwd "$OP" | cut -d: -f6)/.local/share/claude/versions
if ! { [ -d "$cl_dir" ] && [ -n "$(ls -A "$cl_dir" 2>/dev/null)" ]; }; then
  if [ $NO_CLAUDE = 1 ]; then
    warn "no Claude CLI for $OP; install it (curl -fsSL https://claude.ai/install.sh | bash, as $OP) and run: $DIR/bin/bots-admin claude-update"
  else
    echo "installing the Claude CLI for $OP with Anthropic's installer"
    run runuser -u "$OP" -- bash -c 'curl -fsSL https://claude.ai/install.sh | bash' || warn "Claude CLI install failed; install it as $OP, then run: $DIR/bin/bots-admin claude-update"
  fi
fi
if [ $DRY = 1 ] || { [ -d "$cl_dir" ] && [ -n "$(ls -A "$cl_dir" 2>/dev/null)" ]; }; then
  as_op bin/bots-admin claude-update
fi

# ---------------------------------------------------------------- 6. service
say "6/8 bots.service"
if [ -z "$SLICE" ] && [ -e /etc/systemd/system/agents.slice ]; then SLICE=agents.slice; fi
changed=0
put_file /etc/systemd/system/bots.service 0644 <<UNIT || changed=1
[Unit]
Description=Bots platform ($DIR)
After=network-online.target
Wants=network-online.target

[Service]
User=$OP
${SLICE:+Slice=$SLICE}
WorkingDirectory=$DIR
EnvironmentFile=/etc/default/bots
ExecStart=$NODE server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

BK=${BOTS_BACKUP_DIR:-/srv/backup/bots}
timers=()
timer_unit() { # name user command calendar [extra Service lines]
  local n=$1 u=$2 cmd=$3 cal=$4 extra=${5:-} net=""
  [ -n "$extra" ] && net=$'After=network-online.target\nWants=network-online.target'
  put_file "/etc/systemd/system/$n.service" 0644 <<UNIT || changed=1
[Unit]
Description=$n
$net

[Service]
Type=oneshot
${u:+User=$u}
${SLICE:+Slice=$SLICE}
$extra
ExecStart=$cmd
$([ "$n" = bots-metrics ] || printf 'StandardOutput=append:%s/%s.log\nStandardError=append:%s/%s.log' "$BK" "${n#bots-}" "$BK" "${n#bots-}")
UNIT
  if [ "$n" = bots-metrics ]; then
    put_file "/etc/systemd/system/$n.timer" 0644 <<UNIT || changed=1
[Unit]
Description=$n timer

[Timer]
OnBootSec=30s
OnUnitActiveSec=30s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
  else
    put_file "/etc/systemd/system/$n.timer" 0644 <<UNIT || changed=1
[Unit]
Description=$n timer

[Timer]
OnCalendar=$cal
Persistent=true
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
UNIT
  fi
  timers+=("$n.timer")
}
if [ $WITH_BACKUP = 1 ]; then
  say "backup timers"
  run install -d -o "$OP" -g "$(id -gn "$OP")" -m 700 "$BK" "$BK/daily"
  timer_unit bots-backup "" "$DIR/deploy/backup.sh" "*-*-* 05:15"
  timer_unit bots-verify "$OP" "$DIR/deploy/verify-backup.sh" "Sun 07:45"
  if [ -n "$OFFSITE_REMOTE" ]; then
    oe="Environment=BOTS_OFFSITE_REMOTE=$OFFSITE_REMOTE
Environment=BOTS_BACKUP_PASSFILE=$PASSFILE"
    timer_unit bots-offsite "$OP" "$DIR/deploy/offsite.sh" "*-*-* 06:45" "$oe"
    timer_unit bots-offsite-verify "$OP" "$DIR/deploy/verify-backup.sh --offsite" "Mon 07:15" "$oe"
  fi
fi
if [ $WITH_METRICS = 1 ]; then
  say "metrics timer"
  command -v jq >/dev/null || warn "jq is required by bots-metrics.sh: apt install jq"
  run install -d -m 755 /var/lib/bots-metrics
  timer_unit bots-metrics "" "$DIR/deploy/bots-metrics.sh" ""
fi

# ---------------------------------------------------------------- 7. start
say "7/8 enable + start"
run systemctl daemon-reload
run systemctl enable bots.service "${timers[@]}"
if [ $DRY = 1 ]; then echo "+ systemctl restart bots.service (or start, if unchanged and running)"
elif [ $changed = 1 ] || ! systemctl is-active --quiet bots.service; then systemctl restart bots.service
else systemctl reload-or-restart bots.service; fi
[ ${#timers[@]} -eq 0 ] || run systemctl start "${timers[@]}"

if [ $TS_SERVE = 1 ]; then
  say "tailscale serve"
  run tailscale serve --bg "$PORT"
fi

say "8/8 waiting for /health"
if [ $DRY = 1 ]; then echo "+ curl http://127.0.0.1:$PORT/health"; else
  ok=0
  for _ in $(seq 40); do
    if out=$(curl -fsS -m 3 "http://127.0.0.1:$PORT/health" 2>/dev/null); then ok=1; break; fi
    sleep 1
  done
  if [ $ok = 1 ]; then echo "$out"; else
    systemctl status bots.service --no-pager -l | tail -15 || true
    die "/health did not answer; see: journalctl -u bots.service -n 50"
  fi
fi

cat <<EOF

bots is installed.
  service : systemctl status bots.service      (config: /etc/default/bots)
  app     : http://127.0.0.1:$PORT${TS_HOST:+   and   https://$TS_HOST (if 'tailscale serve' is on)}
  bots    : $DIR/bin/bots-admin list

Next steps (the human does these; never paste a token into a chat or a script):
  1. Create a Claude token on a machine where you are logged in to Claude:  claude setup-token
  2. Store it here, as $OP (not root):   $DIR/bin/bots-secrets claude-token     (or the app's Secrets screen)
  3. Open the app, tap "New bot" and describe what you want, or run:
       $DIR/bin/bots-admin create mybot --description "what it does"
  4. Optional: enable push notifications in the app (menu, Notifications).
EOF
