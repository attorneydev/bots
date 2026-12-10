# Spikes

Throwaway scripts proving assumptions before platform code. `. spikes/lib.sh`, then `spike_install` (copies this tree
to `/opt/bots/spike/`) and `spike_run <name> -- <cmd>` (runs as `bot-spike` in a systemd unit).
Results are written to `spikes/out/` (git-ignored).
