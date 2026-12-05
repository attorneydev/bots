#!/bin/bash
# run7.sh <script.mjs> : run an s7 script in the bot-spike browser unit, print only RESULT/ERR lines.
# Env passed through: GROUP (sites.json list), ONLY (comma ids). Screenshots land in /srv/apps/bots-data/spike/out.
source "$(dirname "$0")/lib.sh"
spike_run "s7-$(basename "$1" .mjs)" --setenv GROUP="${GROUP:-}" --setenv ONLY="${ONLY:-}" --setenv WHICH="${WHICH:-}" --setenv CHROME_EXTRA="${CHROME_EXTRA:-}" --setenv NOBLINK="${NOBLINK:-}" -- \
  /usr/bin/node /opt/bots/spike/s7/cdp-pipe.mjs "/opt/bots/spike/s7/$1" 2>&1 | grep -E '^RESULT|^ERR'
