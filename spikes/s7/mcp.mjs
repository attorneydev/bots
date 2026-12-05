// Step 4: attach MCP candidates to the running Chrome (loopback --remote-debugging-port=9222, CHROME_EXTRA set by caller)
// and read the CDP-leak verdict from deviceandbrowserinfo.com. Minimal newline-JSON stdio MCP client.
import { spawn } from 'node:child_process';
const BIN = '/srv/apps/bots-data/spike/mcp/node_modules/.bin';
const URL_ = 'https://deviceandbrowserinfo.com/are_you_a_bot';
const rd = 'document.body.innerText.replace(/\\s+/g," ").match(/"isAutomatedWithCDP[^,]*,[^,]*,|You are human|You are a bot|Are you a bot\\? .{0,20}/g)';

function client(cmd, args) {
  const pr = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] }); let buf = '', id = 0; const pend = new Map();
  pr.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1);
    try { const m = JSON.parse(l); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } } catch {} } });
  const call = (method, params) => new Promise((res) => { const i = ++id; pend.set(i, res); pr.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); setTimeout(() => res({ error: 'timeout' }), 60000); });
  return { pr, call, init: async () => { await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    pr.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); } };
}
const txt = (m) => JSON.stringify(m.result?.content?.map((c) => c.text).join(' ') ?? m.error).slice(0, 900);

export default async (p, { sleep }) => {
  const out = {};
  for (const [name, cmd, args, nav, ev] of [
    ['playwright-mcp', `${BIN}/playwright-mcp`, ['--cdp-endpoint', 'http://127.0.0.1:9222'], 'browser_navigate', 'browser_evaluate'],
    ['chrome-devtools-mcp', `${BIN}/chrome-devtools-mcp`, ['--browserUrl', 'http://127.0.0.1:9222'], 'navigate_page', 'evaluate_script']]) {
    const c = client(cmd, args);
    try {
      await c.init();
      let extra = {};
      if (name.startsWith('chrome-devtools')) { const lp = txt(await c.call('tools/call', { name: 'list_pages', arguments: {} })); out.pages = lp.slice(0, 200);
        extra = { pageId: +(lp.match(/(\d+):/) || [0, 1])[1] }; }
      out[name + ':nav'] = txt(await c.call('tools/call', { name: nav, arguments: { url: URL_, ...extra } })).slice(0, 200);
      await sleep(12000);
      out[name] = txt(await c.call('tools/call', { name: ev, arguments: { function: `() => (${rd})`, ...extra } }));
    } catch (e) { out[name] = 'ERR ' + e; }
    c.pr.kill(); await sleep(6000);
  }
  return out;
};
