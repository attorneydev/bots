// S8 spike server: 127.0.0.1:8790. Serves the PWA, stores one subscription, POST /send pushes "spike ok".
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { encrypt, vapidHeaders, generateVapidKeys } from './webpush.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.env.S8_OUT || join(here, '..', 'out');
mkdirSync(out, { recursive: true });
const keyFile = join(out, 's8-vapid.json'), subFile = join(out, 's8-subscription.json');
if (!existsSync(keyFile)) writeFileSync(keyFile, JSON.stringify(generateVapidKeys()), { mode: 0o600 });
const vapid = JSON.parse(readFileSync(keyFile, 'utf8'));

function vapidSubject() {
  if (process.env.S8_VAPID_SUBJECT) return process.env.S8_VAPID_SUBJECT;
  try {
    const dns = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' })).Self.DNSName.replace(/\.$/, '');
    if (dns) return `https://${dns}`;
  } catch {}
  console.error('S8_VAPID_SUBJECT unset and tailscale DNS name unavailable; set S8_VAPID_SUBJECT=https://... or mailto:...');
  process.exit(1);
}
const subject = vapidSubject();
console.log('vapid subject:', subject);

const files = {
  '/': ['index.html', 'text/html'], '/sw.js': ['sw.js', 'text/javascript'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
};
const body = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => r(s)); });

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, data, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(data); };
  try {
    if (req.method === 'GET' && files[url.pathname]) return send(200, readFileSync(join(here, files[url.pathname][0])), files[url.pathname][1]);
    if (req.method === 'GET' && url.pathname === '/vapid-public') return send(200, vapid.pub, 'text/plain');
    if (req.method === 'POST' && url.pathname === '/subscribe') {
      const s = JSON.parse(await body(req));
      if (!s.endpoint || !s.keys?.p256dh || !s.keys?.auth) return send(400, '{"error":"bad subscription"}');
      writeFileSync(subFile, JSON.stringify(s), { mode: 0o600 });
      return send(200, '{"ok":true}');
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      if (!existsSync(subFile)) return send(409, '{"error":"no subscription"}');
      const s = JSON.parse(readFileSync(subFile, 'utf8'));
      const payload = Buffer.from(JSON.stringify({ title: 'S8 spike', body: 'spike ok' }));
      const r = await fetch(s.endpoint, {
        method: 'POST',
        headers: { ...vapidHeaders(s.endpoint, subject, vapid), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '60', Urgency: 'high' },
        body: encrypt(payload, s.keys.p256dh, s.keys.auth),
      });
      return send(200, JSON.stringify({ status: r.status, text: (await r.text()).slice(0, 200) }));
    }
    send(404, '{"error":"not found"}');
  } catch (e) { send(500, JSON.stringify({ error: String(e.message) })); }
}).listen(8790, '127.0.0.1', () => console.log('s8 on http://127.0.0.1:8790'));
