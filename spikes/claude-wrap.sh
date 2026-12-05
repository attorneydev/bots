#!/bin/sh
# Runs claude with the OAuth token from the systemd credential; never prints it.
CLAUDE_CODE_OAUTH_TOKEN="$(cat "$CREDENTIALS_DIRECTORY/claude-token")" || exit 1
export CLAUDE_CODE_OAUTH_TOKEN
exec claude "$@"
