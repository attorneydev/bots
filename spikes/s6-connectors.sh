#!/bin/bash
# S6: claude.ai connectors under setup-token auth. Prints only names/status/counts and the unread number.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
spike_install

W=$(claude_wrap)

# stdin: stream-json. Prints init MCP servers + mcp__ tool counts per server, result text, permission denials (tool names only).
summ() { python3 -I -c '
import sys,json,collections
for l in sys.stdin:
    try: e=json.loads(l)
    except Exception: continue
    if e.get("type")=="system" and e.get("subtype")=="init":
        print("mcp_servers:",[(s["name"],s["status"]) for s in e.get("mcp_servers",[])])
        c=collections.Counter(t.split("__")[1] for t in e.get("tools",[]) if t.startswith("mcp__"))
        print("mcp_tools_per_server:",dict(c))
    if e.get("type")=="result":
        print("result:",str(e.get("result"))[:200],"| is_error:",e.get("is_error"))
        print("permission_denials:",[d.get("tool_name") for d in e.get("permission_denials",[])])
'; }
CL=(--model haiku --output-format stream-json --verbose)
{
echo "== Step1 (bot-spike, setup-token): Reply ok"
spike_run s6a -- "$W" -p "Reply ok" "${CL[@]}" < /dev/null | summ
echo "== Step2: unread count via Gmail (default permissions)"
spike_run s6b -- "$W" -p "Using Gmail, tell me only the number of unread messages in the inbox. Reply with just the number." "${CL[@]}" < /dev/null | summ
echo "== Step2b: same with --allowedTools 'mcp__claude_ai_Gmail__*'"
spike_run s6c -- "$W" -p "Using Gmail, tell me only the number of unread messages in the inbox. Reply with just the number." --allowedTools 'mcp__claude_ai_Gmail__*' "${CL[@]}" < /dev/null | summ
echo "== Step3a: allow Gmail + disallow other claude.ai connectors (no --strict-mcp-config)"
spike_run s6d -- "$W" -p "Reply ok" --allowedTools 'mcp__claude_ai_Gmail__*' \
  --disallowedTools 'mcp__claude_ai_Google_Calendar__*' 'mcp__claude_ai_Mixpanel__*' 'mcp__claude_ai_Google_Drive__*' 'mcp__claude_ai_Supabase__*' 'mcp__claude_ai_Microsoft_365__*' 'mcp__claude_ai_runway-ml__*' 'mcp__claude_ai_Claude_Docs__*' "${CL[@]}" < /dev/null | summ
echo "== Control: owner's normal login (operator, scratch dir)"
(D=$(mktemp -d); cd "$D" && /opt/bots/claude/bin/claude -p "Reply ok" "${CL[@]}" < /dev/null | summ; cd /; rm -rf "$D")
echo "== Step3b (control, operator): one local stdio server alone via --strict-mcp-config --mcp-config"
(D=$(mktemp -d); cd "$D"; echo '{"mcpServers":{"cg":{"command":"codegraph","args":["serve","--mcp"]}}}' > mcp.json
 /opt/bots/claude/bin/claude -p "Reply ok" "${CL[@]}" --strict-mcp-config --mcp-config mcp.json < /dev/null | summ; cd /; rm -rf "$D")
}

