#!/bin/bash
# S2: subscription auth for bot-spike via LoadCredential; leak checks. Counts only, never print a match.
set -u
. "$(dirname "$0")/lib.sh"
M=$(mktemp); trap 'rm -f "$M"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
JQ='{result,is_error,subtype,total_cost_usd}'
OPTS=(--model haiku --output-format json)

echo "== step2: auth run"
ERR=$(mktemp); trap 'rm -f "$M" "$ERR"' EXIT
out=$(spike_run s2 -- "$(claude_wrap)" -p "Reply with exactly: ok" "${OPTS[@]}" 2>"$ERR" | sed '/^Running as unit/d')
echo "$out" | jq -c "$JQ"
if ! echo "$out" | jq -e '.is_error==false and (.result|test("ok"))' >/dev/null; then
  [ "$(grep -c '[s]k-ant-oat' "$ERR")" = 0 ] && head -c 800 "$ERR"
  fail "auth run (is_error/result check)"
fi
echo "auth assert: PASS"

echo "== step3: leak check (long run, no --wait)"
NOPIPE=1 spike_run s2long -- "$(claude_wrap)" -p "Use the Bash tool, in the foreground, to run: python3 -c 'import time; time.sleep(30)'. Then reply: done" --model haiku \
  --allowedTools 'Bash(python3:*)' >/dev/null 2>&1 &
sleep 1
U=$(systemctl list-units --plain --no-legend 'bots-spike-s2long-*' | awk '{print $1}' | head -1)
[ -n "$U" ] || fail "no unit found"
for i in $(seq 20); do [ "$(systemctl is-active "$U")" = active ] && break; sleep 0.5; done
c() { grep -c '[s]k-ant-oat'; }
chk() { # name, command... ; records liveness next to each count
  local n=$1; shift
  echo "$n: count=$("$@" 2>&1 | c) active=$(systemctl is-active "$U") mainpid=$(systemctl show -p MainPID --value "$U")"
  [ "$(systemctl is-active "$U")" = active ] || fail "unit not active during $n"
}
chk "show -p Environment" systemctl show "$U" -p Environment
chk "show (full)" systemctl show "$U"
chk "ps args (bot-spike procs)" ps -u bot-spike -o args
echo "ps all users, matching processes as 'count uid comm' (no args printed):"
ps -eo uid=,comm=,args= | awk '/[s]k-ant-oat/{print $1,$2}' | sort | uniq -c
while [ "$(systemctl is-active "$U")" = active ] || [ "$(systemctl is-active "$U")" = activating ]; do sleep 2; done
echo "journal (after exit): count=$(journalctl -u "$U" --no-pager 2>&1 | c) lines=$(journalctl -u "$U" --no-pager 2>&1 | wc -l)"

echo "== step4: does the bot's Bash tool inherit the token? Count written by the shell into a file (number only)"
H=/srv/apps/bots-data/spike
JQ2='{is_error,num_turns,permission_denials:.permission_denials}'
for case in default scrub1 scrub0; do
  for v in CLAUDE_CODE_OAUTH_TOKEN HOME; do
    f=$H/s2-inh-$case-$v; sudo rm -f "$f"
    e=(); case $case in scrub1) e=(--setenv CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1);; scrub0) e=(--setenv CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0);; esac
    o=$(spike_run s2env "${e[@]}" -- "$(claude_wrap)" -p "Run exactly this with the Bash tool, then reply done: env | grep -c '^$v=' | tee $H/s2-inh-$case-$v" \
      "${OPTS[@]}" --allowedTools 'Bash(env:*)' 'Bash(grep:*)' 'Bash(tee:*)' --tools Bash --disallowedTools Write Edit NotebookEdit --permission-mode default 2>"$ERR" | sed '/^Running as unit/d')
    sudo test -f "$f" || { echo "$o" | jq -c "$JQ2"; fail "count file missing: $case $v"; }
    echo "case=$case var=$v count=$(sudo cat "$f" | tr -d ' \n') $(echo "$o" | jq -c "$JQ2")"
    sudo rm -f "$f"
  done
done

echo "== writes under bot home (names only; includes parallel spikes)"
sudo find /srv/apps/bots-data/spike -newer "$M" 2>/dev/null | sed 's|/srv/apps/bots-data/spike||' | head -30
