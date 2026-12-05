#!/bin/bash
# S4: session id, streaming, resume after hard kill. Run from repo: bash spikes/s4-resume.sh
. "$(dirname "$0")/lib.sh"
spike_install
W=$(claude_wrap); D=/srv/apps/bots-data/spike; O="$SPIKE_DIR/out"
UUID=$(uuidgen)
sudo rm -f $D/s4.jsonl
echo "== step1 (uuid $UUID)"
NOPIPE=1 spike_run s4a -p StandardOutput=file:$D/s4.jsonl -p StandardError=file:$D/s4.err -- $W -p \
  "Remember the code word PELIKAN. Then run this exact bash command: sleep 115 && echo done" --model haiku --session-id "$UUID" -n "spike s4" \
  --output-format stream-json --verbose --allowedTools 'Bash(sleep:*)' &
sleep 20
U=$(systemctl list-units --plain --no-legend 'bots-spike-s4a-*' | awk '{print $1}' | head -1)
echo "unit: $U"; sudo systemctl kill -s KILL "$U"; wait
echo "== step1 jsonl: lines $(sudo wc -l < $D/s4.jsonl), last byte hex: $(sudo tail -c1 $D/s4.jsonl | xxd -p)"
sudo tail -n1 $D/s4.jsonl | python3 -c 'import sys,json;l=sys.stdin.read()
try: json.loads(l);print("last line valid JSON")
except Exception as e: print("last line INCOMPLETE JSON",e)'
echo "== step2"
spike_run s4b -- $W -p "What was the code word? Reply with the word only." --model haiku --resume "$UUID"; echo "exit=$?"
echo "== step3"
spike_run s4c -- $W -p "hi" --model haiku --resume "$(uuidgen)"; echo "exit=$?"
echo "== leak"; sudo grep -c 'sk-ant-oat' $D/s4.jsonl
sudo cp $D/s4.jsonl "$O/s4.jsonl"; sudo chown "$USER" "$O/s4.jsonl"
echo "== units:"; systemctl list-units 'bots-spike-s4*' --no-legend
