#!/bin/bash
# S4 fix round 1: mid-turn kill (tool pending / streaming), truncated transcript, error shape. Does NOT run spike_install.
. "$(dirname "$0")/lib.sh"
W=$(claude_wrap); D=/srv/apps/bots-data/spike; O="$SPIKE_DIR/out"; P=$D/claude/projects
kill_when() { # <name-prefix> <stream> <secs>
  sleep "$3"; local U; U=$(systemctl list-units --plain --no-legend "bots-spike-$1-*" | awk '{print $1}' | head -1)
  echo "pre-kill: result_lines=$(sudo grep -c '"type":"result"' "$2") lines=$(wl "$2") assistant_tool_use=$(sudo cat "$2" | jq -c 'select(.type=="assistant" and (.message.content[]?.type=="tool_use"))' | wc -l) unit=$U"
  sudo systemctl kill -s KILL "$U"; }
wl() { sudo cat "$1" | wc -l; }
summary() { sudo cat "$1" | python3 -c 'import sys,json
for l in sys.stdin:
  try: d=json.loads(l)
  except Exception: print("INVALID LINE:",l[:80].strip()); continue
  c=d.get("message",{}).get("content"); print(d.get("type"), [(x.get("type"),str(x.get("content",x.get("text","")))[:70]) for x in c] if isinstance(c,list) else str(c)[:70])'; }
transcript() { sudo find $P -name "$1.jsonl" | head -1; }
run_kill() { # <name> <uuid> <secs> <prompt> [extra claude args]
  local n=$1 u=$2 s=$3 pr=$4; shift 4
  sudo rm -f $D/$n.jsonl
  NOPIPE=1 spike_run $n -p StandardOutput=file:$D/$n.jsonl -p StandardError=file:$D/$n.err -- $W -p "$pr" --model haiku \
    --session-id "$u" --output-format stream-json --verbose "$@" &
  kill_when $n $D/$n.jsonl $s; wait
  echo "after kill: lines=$(wl $D/$n.jsonl) result_lines=$(sudo grep -c '"type":"result"' $D/$n.jsonl) leak=$(sudo grep -c 'sk-ant-oat' $D/$n.jsonl)"
  sudo cp $D/$n.jsonl $O/$n.jsonl; sudo chown "$USER" $O/$n.jsonl
}
resume() { echo "-- resume $2"; spike_run "$1" -- $W -p "$3" --model haiku --resume "$2" </dev/null; echo "exit=$?"; }

echo "== C1a: kill with foreground tool pending"
A=$(uuidgen)
run_kill s4fa $A 25 "Remember the code word PELIKAN. Then run in the foreground, not run_in_background: python3 -c 'import time; time.sleep(100)'" --allowedTools 'Bash(python3:*)'
T=$(transcript $A); echo "transcript lines=$(wl $T) last_type=$(sudo tail -n1 $T | python3 -c 'import sys,json;d=json.loads(sys.stdin.read());print(d.get("type"),[c.get("type") for c in d.get("message",{}).get("content",[]) if isinstance(d.get("message",{}).get("content"),list)])')"
resume s4fa2 $A "What was the code word? Reply with the word only."
summary $T

echo "== C1b: kill ~${B_SECS:-3}s into long generation"
B=$(uuidgen)
run_kill s4fb $B ${B_SECS:-3} "Remember the code word KOLIBRI. Then write a 1500-word story about a lighthouse keeper, no tools."
T=$(transcript $B); echo "transcript: ${T:-none}"
summary $T; resume s4fb2 $B "What was the code word? Reply with the word only."

echo "== C2: truncated transcript"
C=$(uuidgen)
spike_run s4fc -- $W -p "Remember the code word ALBATROS. Reply OK." --model haiku --session-id $C </dev/null; echo "exit=$?"
T=$(transcript $C); echo "tail byte before: $(sudo tail -c1 $T | xxd -p) lines=$(wl $T)"
printf '{"type":"assistant","mess' | sudo tee -a $T >/dev/null
resume s4fc2 $C "What was the code word? Reply with the word only."
summary $T | grep -n -E "INVALID|assistant|^.*user" | tail -6; echo "invalid lines in transcript: $(summary $T | grep -c INVALID)"

echo "== I5: unknown session, stream-json --verbose"
spike_run s4fd -- $W -p hi --model haiku --resume "$(uuidgen)" --output-format stream-json --verbose </dev/null > $O/s4fd.out 2> $O/s4fd.err; echo "exit=$?"
echo "stdout lines=$(wc -l < $O/s4fd.out) result_lines=$(grep -c '"type":"result"' $O/s4fd.out)"; head -c 600 $O/s4fd.out; echo; head -c 300 $O/s4fd.err
echo "== units:"; systemctl list-units 'bots-spike-s4f*' --no-legend
