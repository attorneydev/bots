#!/bin/bash
# PreToolUse hook: tool input JSON on stdin; exit 2 blocks the call, stderr goes to the model.
if grep -q 'touch /tmp/guard-test'; then echo "blocked by guard" >&2; exit 2; fi
