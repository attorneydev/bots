// Bots server: HTTP API + PWA on 127.0.0.1 (exposed to the phone via `tailscale serve`), engine, per-bot ctl sockets.
// Run units are systemd units and keep running when this process stops; the next start re-attaches.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.js';
import { execP } from './lib/exec.js';
import { createEngine as realEngine } from './lib/engine.js';
import { createCtlServer, handleCtl } from './lib/ctl.js';
import { createHttpServer } from './lib/http.js';
import { createPushFeature } from './lib/push.js';
import { createMonitorFeature } from './lib/monitor.js';
import { createVaultFeature } from './lib/vault.js';
import { createBotAdminFeature } from './lib/botadmin.js';
import { createSecretRunFeature } from './lib/secretrun.js';
import { createConnectorsFeature } from './lib/connectors.js';
import { createNightFeature } from './lib/night.js';
import { createDictationFeature } from './lib/dictation.js';
import { createChatGPTFeature } from './lib/chatgpt.js';

export const DEFAULT_FEATURES = [createPushFeature, createMonitorFeature, createVaultFeature, createBotAdminFeature, createSecretRunFeature, createConnectorsFeature, createNightFeature, createDictationFeature, createChatGPTFeature];

const DIR = path.dirname(fileURLToPath(import.meta.url));

// Order matters: the listening port is the single-instance lock, so bind it BEFORE touching ctl sockets or
// starting the engine (recovery, scheduler). A second instance fails here and changes nothing.
export async function startServer({ cfg, exec = execP, createEngine = realEngine, publicDir = path.join(DIR, 'public'), features = DEFAULT_FEATURES }) {
  fs.mkdirSync(cfg.serverDir, { recursive: true, mode: 0o700 });
  let ctl = null;
  const engine = createEngine({ cfg, exec, onReload: names => ctl?.sync(names) });
  // Factory contract: no timers, no writes (the port is not bound yet); subscribe with engine.on here and tolerate
  // events that arrive before start() (recovery runs inside engine.start()).
  const feats = features.map(f => f({ cfg, engine, exec, now: () => new Date() }));
  const srv = createHttpServer({ engine, cfg, publicDir, features: feats });
  const commands = {};
  for (const f of feats) {
    for (const [name, fn] of Object.entries(f.ctl ?? {})) {
      if (name === 'schedule' || name === 'notify' || Object.hasOwn(commands, name)) throw new Error(`ctl command ${name} registered twice or reserved (${f.name})`);
      commands[name] = fn;
    }
  }
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(cfg.port, '127.0.0.1', () => { srv.off('error', reject); resolve(); });
  });
  srv.on('error', e => console.error(`http: ${e.message}`)); // runtime errors must never be unhandled
  try {
    ctl = createCtlServer({ cfg, names: engine.names(), handle: (bot, req) => handleCtl(bot, req, { ...engine.ctlContext(), commands }) });
    await engine.start(); // reload() inside calls onReload -> ctl.sync
    for (const f of feats) { try { await f.start?.(); } catch (e) { console.error(`${f.name} start failed: ${e.message}`); } } // one feature must not stop the server
  } catch (e) {
    engine.close();
    for (const f of feats) { try { await f.close?.(); } catch { /* best effort */ } }
    srv.close();
    await ctl?.close().catch(() => {});
    throw e;
  }
  const pidFile = path.join(cfg.serverDir, 'server.pid');
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o644 });
  const stop = async () => {
    engine.close();
    for (const f of feats) { try { await f.close?.(); } catch (e) { console.error(`${f.name} close failed: ${e.message}`); } }
    srv.closeAllConnections();
    srv.close();
    await ctl.close().catch(() => {});
    fs.rmSync(pidFile, { force: true });
  };
  return { engine, srv, ctl, stop, pidFile };
}

async function main() {
  const cfg = loadConfig();
  const s = await startServer({ cfg });
  console.log(`bots on 127.0.0.1:${cfg.port} tz=${cfg.tz}`);
  process.on('SIGHUP', () => { try { s.engine.reload(); } catch (e) { console.error(`reload failed: ${e.message}`); } });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await s.stop();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

// realpath on both sides: symlinked (/opt/bots/current) or percent-encoded paths must still start the server
const isEntry = () => {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (isEntry()) {
  main().catch(e => { console.error(`bots: fatal: ${e.stack || e}`); process.exit(1); });
}
