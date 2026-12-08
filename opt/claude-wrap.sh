#!/bin/sh
# Runs claude with the OAuth token from the systemd credential; never prints it.
if [ -n "$BOTS_TOKEN_FD" ]; then
  # without scrub mode an exported token would be inherited by every Bash child
  exec 3< "$CREDENTIALS_DIRECTORY/claude-token" || exit 1
  export CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3
  unset BOTS_TOKEN_FD
  exec claude "$@"
fi
CLAUDE_CODE_OAUTH_TOKEN="$(cat "$CREDENTIALS_DIRECTORY/claude-token")" || exit 1
export CLAUDE_CODE_OAUTH_TOKEN
exec claude "$@"
