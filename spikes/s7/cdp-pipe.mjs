// Zero-dep CDP client over --remote-debugging-pipe. cage (parent) -> sh (wlr-randr, then exec) -> Chrome (owns fds 3/4).
// Stealth rules: no Runtime.enable; page code runs in an isolated world (Page.createIsolatedWorld); the page DOM is never
// modified; clicks only via Input.dispatch* (trusted events); no page-side fetch.
// Non-default flags/env: see docs/superpowers/spikes/2026-12-05-results.md "Flags and env".
import { spawn, execFileSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RANDR = '/opt/bots/spike/s7/bin/wlr-randr';

export function launch({ profile = '/srv/apps/bots-data/spike/chrome', extra = [] } = {}) {
  // accept-languages comes from the profile prefs (seeded once); Chrome rewrites the file afterwards
  const pref = `${profile}/Default/Preferences`;
  if (!existsSync(pref)) { mkdirSync(`${profile}/Default`, { recursive: true });
    writeFileSync(pref, JSON.stringify({ intl: { accept_languages: 'nl-NL,nl,en-US,en,tr' } })); }
  const env = { ...process.env, WLR_BACKENDS: 'headless', WLR_RENDERER: 'gles2',
    WLR_RENDER_DRM_DEVICE: '/dev/dri/renderD128', XDG_RUNTIME_DIR: '/srv/apps/bots-data/spike/run', LANGUAGE: 'nl:en' };
  const flags = ['--remote-debugging-pipe', '--window-size=1920,1080', '--lang=nl-NL', '--ozone-platform=wayland',
    ...(process.env.NOBLINK ? [] : ['--disable-blink-features=AutomationControlled']), '--no-first-run', '--no-default-browser-check', ...extra];
  // resize the headless output (default 1280x720) before Chrome starts: deterministic, no race. fds 3/4 survive exec.
  const proc = spawn('cage', ['--', 'sh', '-c', `${RANDR} --output HEADLESS-1 --custom-mode 1920x1080 && exec "$@"`, 'sh',
    'google-chrome', `--user-data-dir=${profile}`, ...flags], { env, stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] });
  const [toChrome, fromChrome] = [proc.stdio[3], proc.stdio[4]];
  let id = 0, buf = ''; const pending = new Map(), listeners = [], dec = new StringDecoder('utf8');
  fromChrome.on('data', (d) => {
    buf += dec.write(d);
    let i; while ((i = buf.indexOf('\0')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
      else listeners.forEach((l) => l(m));
    }
  });
  proc.on('exit', (code) => { for (const p of pending.values()) p.rej(new Error('chrome exited ' + code)); pending.clear(); });
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id; pending.set(i, { res, rej });
    toChrome.write(JSON.stringify({ id: i, method, params, ...(sessionId && { sessionId }) }) + '\0');
  });
  return { proc, send, on: (l) => listeners.push(l), close: () => { try { proc.kill('SIGTERM'); } catch {} } };
}

export async function newPage(c) {
  await sleep(3000);
  const { targetInfos } = await c.send('Target.getTargets');
  const t = targetInfos.find((x) => x.type === 'page');
  const targetId = t ? t.targetId : (await c.send('Target.createTarget', { url: 'about:blank' })).targetId;
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => c.send(m, p, sessionId);
  // Isolated world: page scripts cannot see our globals; no Runtime.enable needed (contextId comes from createIsolatedWorld).
  const ev = async (expr) => {
    const { frameTree } = await s('Page.getFrameTree');
    const { executionContextId } = await s('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'bots' });
    const r = await s('Runtime.evaluate', { expression: expr, contextId: executionContextId, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '')); return r.result.value; };
  // main world, read-only measurements only (fingerprint spike)
  const evMain = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result.value; };
  // Human-ish input via Input.* (isTrusted events): eased mouse path, per-key delays.
  let mx = 200, my = 200;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const move = async (x, y) => { const n = 12 + Math.floor(rnd(0, 8)), x0 = mx, y0 = my;
    for (let i = 1; i <= n; i++) { const t = i / n, e = t * t * (3 - 2 * t);
      await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + (x - x0) * e + rnd(-1, 1), y: y0 + (y - y0) * e + rnd(-1, 1) }); await sleep(rnd(8, 25)); }
    mx = x; my = y; };
  const clickXY = async (x, y) => { await move(x, y); await sleep(rnd(80, 200));
    await s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }); await sleep(rnd(40, 110));
    await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }); };
  // rect of the first visible element matching `pick` (JS expr returning an Element or null), scrolled into view by wheel input only
  const rectOf = (pick) => ev(`(()=>{const e=(${pick});if(!e)return null;const b=e.getBoundingClientRect();return [b.x,b.y,b.width,b.height,innerHeight]})()`);
  const clickBy = async (pick) => { let r = await rectOf(pick); if (!r) throw new Error('no element ' + pick.slice(0, 80));
    for (let i = 0; i < 6 && (r[1] < 0 || r[1] + r[3] > r[4]); i++) { await s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mx, y: my, deltaX: 0, deltaY: r[1] < 0 ? -400 : 400 }); await sleep(500); r = await rectOf(pick); }
    await clickXY(r[0] + r[2] * rnd(0.3, 0.7), r[1] + r[3] * rnd(0.3, 0.7)); };
  const click = (sel) => clickBy(`document.querySelector(${JSON.stringify(sel)})`);
  const clickText = (re, sel = 'button,a') => clickBy(`[...document.querySelectorAll(${JSON.stringify(sel)})].find(b=>(${re}).test(b.innerText)&&b.getBoundingClientRect().width>0)`);
  const type = async (text) => { for (const ch of text) { await s('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch }); await s('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }); await sleep(rnd(60, 180)); } };
  const enter = async () => { for (const t of ['keyDown', 'keyUp']) await s('Input.dispatchKeyEvent', { type: t, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: t === 'keyDown' ? '\r' : undefined }); };
  const scroll = async (dy) => { for (let i = 0; i < 4; i++) { await s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mx, y: my, deltaX: 0, deltaY: dy / 4 }); await sleep(rnd(80, 200)); } };
  return {
    send: s, eval: ev, evalMain: evMain, click, clickBy, clickText, type, enter, scroll, clickXY,
    cookies: async () => (await c.send('Storage.getCookies', {})).cookies,
    goto: async (url, wait = 4000) => { await s('Page.navigate', { url }); await sleep(wait);
      for (let i = 0; i < 30; i++) { try { if (await ev('document.readyState') === 'complete') break; } catch {} await sleep(1000); } },
    shot: async (file) => { const r = await s('Page.captureScreenshot', { format: 'png' }); writeFileSync(file, Buffer.from(r.data, 'base64')); return file; },
  };
}

// CLI: node cdp-pipe.mjs <script.mjs>  -> script default-exports async (page, {sleep}) => result
if (import.meta.url === `file://${process.argv[1]}`) {
  const mod = await import(process.argv[2]);
  const c = launch({ extra: (process.env.CHROME_EXTRA || '').split(' ').filter(Boolean) }); let code = 0;
  try { const page = await newPage(c);
    const sw = await page.eval('screen.width'); if (sw !== 1920) throw new Error('screen.width=' + sw + ' (expected 1920)');
    console.log('RESULT ' + JSON.stringify(await mod.default(page, { sleep }))); }
  catch (e) { console.error('ERR', e); code = 1; }
  c.close(); await sleep(1500); process.exit(code);
}
