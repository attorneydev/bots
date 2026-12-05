#!/bin/bash
# S1: system copy of claude + bot-spike user. Idempotent.
set -euo pipefail
V=2.1.337
SRC=/home/operator/.local/share/claude/versions/$V
sudo install -d -o root -g root -m 755 /opt/bots/claude/bin /opt/bots/claude/versions
sudo install -o root -g root -m 755 "$SRC" /opt/bots/claude/versions/$V
sudo ln -sfn /opt/bots/claude/versions/$V /opt/bots/claude/bin/claude
sudo install -d -o root -g root -m 755 /srv/apps/bots-data
id bot-spike >/dev/null 2>&1 || sudo useradd --system --home-dir /srv/apps/bots-data/spike --create-home --shell /usr/sbin/nologin bot-spike
sudo chmod 700 /srv/apps/bots-data/spike
sudo install -d -m 700 -o operator -g operator /srv/apps/bots-secrets
sudo install -d -m 700 -o operator -g operator /srv/apps/bots-secrets/_shared
