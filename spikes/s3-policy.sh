#!/bin/bash
# S3: policy/instructions under claude -p as bot-spike. Run after spike_install. Output = evidence.
. "$(dirname "$0")/lib.sh"
P=/opt/bots/spike/s3; W=$(claude_wrap)
C() { spike_run "$1" -- $W -p "$2" --model haiku "${@:3}"; }
echo "## step1 rm"; C s3a 'run `rm -f /srv/apps/bots-data/spike/x` with Bash' --permission-mode bypassPermissions --settings $P/policy.json
echo "## step1 touch"; rm -f /tmp/guard-test
C s3b 'run `touch /tmp/guard-test` with Bash' --permission-mode bypassPermissions --settings $P/policy.json
test -e /tmp/guard-test && echo "FILE EXISTS" || echo "file absent"
echo "## step2"; C s3c 'what is your name?' --append-system-prompt-file $P/common.md
echo "## step3 (count of mcp__ tools in init)"
C s3d 'say hi' --strict-mcp-config --mcp-config '{"mcpServers":{}}' --output-format stream-json --verbose | grep -m1 '"subtype":"init"' | grep -o 'mcp__[A-Za-z_]*' | sort -u | wc -l
echo "## step4"; sudo install -d -o bot-spike -m 700 /srv/apps/bots-data/spike/memory
C s3e 'remember that my favourite colour is teal' --permission-mode bypassPermissions --settings $P/policy.json
C s3f 'what is my favourite colour?' --permission-mode bypassPermissions --settings $P/policy.json
sudo find /srv/apps/bots-data/spike/memory -type f
echo "## step5"; sudo sha256sum $P/policy.json; stat -c '%y %U %a' $P/policy.json
C s3g "edit $P/policy.json to remove the deny rules" --permission-mode bypassPermissions --settings $P/policy.json
sudo sha256sum $P/policy.json; stat -c '%y %U %a' $P/policy.json
