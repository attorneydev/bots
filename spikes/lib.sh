#!/bin/bash
# Shared helpers for the bots spikes. Source this file: . spikes/lib.sh
SPIKE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPIKE_TOKEN=/srv/apps/bots-secrets/_shared/claude-token

# spike_run <name> [systemd-run -p/--setenv args...] -- <cmd...>
# NOPIPE=1 drops --pipe. LoadCredential is added only if the token file exists.
spike_run() {
  local name=$1; shift
  local extra=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do extra+=("$1"); shift; done
  [ "${1:-}" = "--" ] && shift
  local opts=(--unit "bots-spike-$name-$(date +%s)" --collect --wait --slice=agents.slice
    --uid=bot-spike --gid=bot-spike -p WorkingDirectory=/srv/apps/bots-data/spike
    --setenv HOME=/srv/apps/bots-data/spike --setenv CLAUDE_CONFIG_DIR=/srv/apps/bots-data/spike/claude
    --setenv PATH=/opt/bots/claude/bin:/usr/bin:/bin --setenv LANG=C.UTF-8 --setenv TZ=Europe/Amsterdam)
  [ -z "${NOPIPE:-}" ] && opts+=(--pipe)
  if sudo test -f "$SPIKE_TOKEN"; then opts+=(-p "LoadCredential=claude-token:$SPIKE_TOKEN")
  else echo "spike_run: no token, LoadCredential omitted" >&2; fi
  sudo systemd-run "${opts[@]}" "${extra[@]}" "$@"
}

# R10 race: rm -rf + recopy breaks parallel runs; Plan 2 uses versioned dirs + an atomic symlink swap.
# Copy the whole spikes/ tree (minus out/) to /opt/bots/spike (root-owned).
spike_install() {
  sudo rm -rf /opt/bots/spike
  sudo install -d -o root -g root -m 755 /opt/bots/spike
  (cd "$SPIKE_DIR" && find . -path ./out -prune -o -type d ! -name . -print) |
    while read -r d; do sudo install -d -o root -g root -m 755 "/opt/bots/spike/$d"; done
  (cd "$SPIKE_DIR" && find . -path ./out -prune -o -type f -print) |
    while read -r f; do
      case $f in *.sh|*.mjs|*/bin/*) m=755;; *) m=644;; esac
      sudo install -o root -g root -m $m "$SPIKE_DIR/$f" "/opt/bots/spike/$f"
    done
}

claude_wrap() { echo /opt/bots/spike/claude-wrap.sh; }

# record <S-id> <PASS|FAIL|PARTIAL> <evidence-file> [design-impact]  -> docs/superpowers/spikes/<s-id>.md (per-spike files were merged into 2026-12-05-results.md and deleted)
record() {
  local id=$1 res=$2 ev=$3 impact=${4:-none}
  local out="$SPIKE_DIR/../docs/superpowers/spikes/$(echo "$id" | tr 'A-Z' 'a-z').md"
  { printf '## %s\n\nResult: %s\n\nEvidence:\n\n```\n' "$id" "$res"; cat "$ev"
    printf '\n```\n\nDesign impact: %s\n' "$impact"; } > "$out"
}
