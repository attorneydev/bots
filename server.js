// Bots server: HTTP API + PWA on 127.0.0.1 (exposed to the phone via `tailscale serve`), engine, per-bot ctl sockets.
// Run units are systemd units and keep running when this process stops; the next start re-attaches.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.js';
import { execP } from './lib/exec.js';
import { createEngine } from './lib/engine.js';
import { createCtlServer, handleCtl } from './lib/ctl.js';
import { createHttpServer } from './lib/http.js';

const DIR = path.dirname(new URL(import.meta.url).pathname);

async function main() {
  const cfg = loadConfig();
  fs.mkdirSync(cfg.serverDir, { recursive: true, mode: 0o700 });
  let ctl = null;
  const engine = createEngine({ cfg, exec: execP, onReload: names => ctl?.sync(names) });
  ctl = createCtlServer({ cfg, names: engine.names(), handle: (bot, req) => handleCtl(bot, req, engine.ctlContext()) });
  await engine.start(); // reload() inside calls onReload -> ctl.sync
  const srv = createHttpServer({ engine, cfg, publicDir: path.join(DIR, 'public') });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(cfg.port, '127.0.0.1', resolve); });

  const pidFile = path.join(cfg.serverDir, 'server.pid');
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o644 });
  console.log(`bots on 127.0.0.1:${cfg.port} tz=${cfg.tz}`);

  process.on('SIGHUP', () => { try { engine.reload(); } catch (e) { console.error(`reload failed: ${e.message}`); } });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    engine.close();
    srv.closeAllConnections();
    srv.close();
    await ctl.close().catch(() => {});
    fs.rmSync(pidFile, { force: true });
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch(e => { console.error(`bots: fatal: ${e.stack || e}`); process.exit(1); });
