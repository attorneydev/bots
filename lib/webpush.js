// Zero-dependency Web Push: RFC 8291 (aes128gcm) + RFC 8292 (VAPID, ES256). node:crypto only.
import { createECDH, createHmac, createPrivateKey, createSign, randomBytes, createCipheriv } from 'node:crypto';

export const b64u = (b) => Buffer.from(b).toString('base64url');
const unb64u = (s) => Buffer.from(s, 'base64url');
const pad32 = (k) => Buffer.concat([Buffer.alloc(32 - k.length), k]); // getPrivateKey() drops leading zero bytes
const hmac = (k, d) => createHmac('sha256', k).update(d).digest();
const hkdf = (salt, ikm, info, len) => hmac(hmac(salt, ikm), Buffer.concat([info, Buffer.from([1])])).subarray(0, len); // len <= 32

export function generateVapidKeys() {
  const e = createECDH('prime256v1'); e.generateKeys();
  return { priv: b64u(pad32(e.getPrivateKey())), pub: b64u(e.getPublicKey()) };
}

// serverKey ({priv,pub} b64url) and salt are injectable for the RFC test vector only.
export function encrypt(payload, p256dh, auth, { salt = randomBytes(16), serverKey } = {}) {
  const ecdh = createECDH('prime256v1');
  if (serverKey) ecdh.setPrivateKey(unb64u(serverKey.priv)); else ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();
  const uaPub = unb64u(p256dh);
  const secret = ecdh.computeSecret(uaPub);
  const ikm = hkdf(unb64u(auth), secret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  // shortcut: single record (payload <= 3993 bytes, push services cap at ~4096), no padding.
  const ct = Buffer.concat([c.update(Buffer.concat([payload, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  return Buffer.concat([salt, Buffer.from([0, 0, 0x10, 0, asPub.length]), asPub, ct]);
}

export function vapidHeaders(endpoint, subject, keys, exp = Math.floor(Date.now() / 1000) + 12 * 3600) {
  const hd = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const pl = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp, sub: subject }));
  const pub = unb64u(keys.pub);
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64u(pad32(unb64u(keys.priv))), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) } });
  const sig = createSign('SHA256').update(`${hd}.${pl}`).sign({ key, dsaEncoding: 'ieee-p1363' });
  return { Authorization: `vapid t=${hd}.${pl}.${b64u(sig)}, k=${keys.pub}` };
}
