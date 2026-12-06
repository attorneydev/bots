#!/usr/bin/env bash
# Deploy: run by operator from ~/projects/bots. Tests the source, fast-forwards the live checkout, installs, restarts,
# checks /health; rolls back to the previous commit if the health check fails.
set -euo pipefail
SRC=$(cd "$(dirname "$0")/.." && pwd -P)
LIVE=${BOTS_LIVE_DIR:-/srv/apps/bots}
URL=${BOTS_URL:-http://127.0.0.1:8787}
refuse() { echo "REFUSING TO DEPLOY: $1" >&2; exit 1; }

[ "$(cd "$LIVE" 2>/dev/null && pwd -P)" != "$SRC" ] || refuse "source and live are the same ($SRC)"
[ -z "$(git -C "$SRC" status --porcelain)" ] || refuse "working tree is not clean ($SRC)"
[ "$(git -C "$SRC" rev-parse --abbrev-ref HEAD)" = main ] || refuse "source is not on main"
[ -z "$(git -C "$LIVE" status --porcelain)" ] || refuse "working tree is not clean ($LIVE)"
(cd "$SRC" && node --test 'test/*.test.js' >/dev/null 2>&1) || refuse "tests fail in $SRC (run: node --test 'test/*.test.js')"

health() { for _ in $(seq 30); do curl -fsS -m 3 "$URL/health" 2>/dev/null && return 0; sleep 1; done; return 1; }
apply() { (cd "$LIVE" && bin/bots-admin install) && sudo systemctl restart bots.service; }

PREV=$(git -C "$LIVE" rev-parse HEAD)
git -C "$LIVE" pull -q --ff-only "$SRC" main
if apply && OUT=$(health); then
  echo "$OUT"; echo "deployed $(git -C "$LIVE" rev-parse --short HEAD)"; exit 0
fi
git -C "$LIVE" reset -q --hard "$PREV"
apply || true
health >/dev/null || echo "health still failing after rollback" >&2
echo "ROLLED BACK to $PREV"; exit 1
