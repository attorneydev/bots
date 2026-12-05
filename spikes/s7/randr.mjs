import { execFileSync } from 'node:child_process';
export default async () => { const o = [];
  for (const d of ['wayland-0', 'wayland-1']) { const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || '/srv/apps/bots-data/spike/run', WAYLAND_DISPLAY: d };
    try { o.push(execFileSync('/opt/bots/spike/s7/bin/wlr-randr', [], { env }).toString().slice(0, 300)); } catch (e) { o.push(d + ' ' + String(e.stderr || e).slice(0, 150)); } }
  return o; };
