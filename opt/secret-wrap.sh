#!/bin/sh
# Usage: secret-wrap.sh ENV1,ENV2 -- cmd args...
# Exports each name from the systemd credential of the same name, then execs the command; never prints a value.
usage() { echo "usage: secret-wrap.sh ENV1,ENV2 -- cmd args..." >&2; exit 2; }
[ $# -ge 3 ] && [ "$2" = "--" ] || usage
names="$1"; shift 2
set -f # names are split below: no glob expansion
for n in $(echo "$names" | tr ',' ' '); do
  case "$n" in [A-Z]*) ;; *) usage ;; esac
  case "$n" in *[!A-Z0-9_]*) usage ;; esac
  v="$(cat "$CREDENTIALS_DIRECTORY/$n")" || exit 1
  export "$n=$v"
done
set +f
exec "$@"
