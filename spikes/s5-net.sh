#!/bin/bash
# S5: network isolation of bot units via IPAddressDeny/Allow. Usage: spikes/s5-net.sh [docker-ip] > spikes/out/s5.txt 2>&1
. "$(dirname "$0")/lib.sh"
DOCKER_IP=${1:-172.18.0.2}
P=(-p IPAddressDeny=127.0.0.0/8 -p IPAddressDeny=::/0 -p IPAddressDeny=link-local -p IPAddressDeny=multicast
   -p IPAddressDeny=10.0.0.0/8 -p IPAddressDeny=172.16.0.0/12 -p IPAddressDeny=192.168.0.0/16 -p IPAddressDeny=100.64.0.0/10
   -p IPAddressAllow=127.0.0.53/32)
CHECKS=(
 "/usr/bin/curl -sS -m 5 -o /dev/null -w %{http_code} http://127.0.0.1:8787/"
 "/usr/bin/curl -sS -m 5 -o /dev/null -w %{http_code} http://192.0.2.1:80/"
 "/usr/bin/curl -sS -m 5 -o /dev/null -w %{http_code} http://100.64.0.1:8787/"
 "/usr/bin/curl -sS -m 5 -o /dev/null -w %{http_code} http://$DOCKER_IP/"
 "/usr/bin/curl -6 -sS -m 5 -o /dev/null -w %{http_code} https://example.com"
 "/usr/bin/curl -4 -sS -m 10 -o /dev/null -w %{http_code} https://example.com"
 "/usr/bin/getent hosts example.com"
)
echo "### props: ${P[*]}"
echo "##### CONTROLS (no IP filter)"
for c in "${CHECKS[@]}"; do echo "\$ $c"; spike_run s5c -- $c 2>&1 | cat; rc=${PIPESTATUS[0]}; echo; echo "-- exit $rc"; done
echo "##### FILTERED"
for c in "${CHECKS[@]}"; do echo "\$ $c"; spike_run s5f "${P[@]}" -- $c 2>&1 | cat; rc=${PIPESTATUS[0]}; echo; echo "-- exit $rc"; done
echo "##### CLAUDE (filtered)"
echo "\$ claude-wrap.sh -p 'Reply with exactly: ok' --model haiku"
spike_run s5g "${P[@]}" -- "$(claude_wrap)" -p "Reply with exactly: ok" --model haiku 2>&1 | cat; echo "-- exit ${PIPESTATUS[0]}"
