#!/bin/sh
# Usage: secret-wrap.sh ENV1,ENV2 -- cmd args...
# Exports each name from the systemd credential of the same name, then execs the command; never prints a value.
names="$1"; shift
[ "$1" = "--" ] && shift || { echo "usage: secret-wrap.sh ENV1,ENV2 -- cmd args..." >&2; exit 2; }
for n in $(echo "$names" | tr ',' ' '); do
  v="$(cat "$CREDENTIALS_DIRECTORY/$n")" || exit 1
  export "$n=$v"
done
exec "$@"
