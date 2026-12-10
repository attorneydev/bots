// RFC 8291 Appendix A public test vectors, not secrets
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, createVerify, createECDH } from 'node:crypto';
import { encrypt, vapidHeaders, generateVapidKeys, b64u } from '../lib/webpush.js';

// RFC 8291 section 5 example
const V = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPriv: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPub: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPub: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  ct: '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
};

test('encrypt matches RFC 8291 section 5 vector', () => {
  const body = encrypt(Buffer.from(V.plaintext), V.uaPub, V.auth, {
    salt: Buffer.from(V.salt, 'base64url'),
    serverKey: { priv: V.asPriv, pub: V.asPub },
  });
  const expected = Buffer.concat([
    Buffer.from(V.salt, 'base64url'), Buffer.from([0, 0, 0x10, 0, 65]),
    Buffer.from(V.asPub, 'base64url'), Buffer.from(V.ct, 'base64url'),
  ]);
  assert.equal(b64u(body), b64u(expected));
});

test('vapid JWT verifies with the public key', () => {
  const keys = generateVapidKeys();
  const h = vapidHeaders('https://push.example.com/send/abc', 'mailto:a@b.c', keys);
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(h.Authorization);
  assert.ok(m);
  assert.equal(m[2], keys.pub);
  const [hd, pl, sig] = m[1].split('.');
  assert.equal(JSON.parse(Buffer.from(pl, 'base64url')).aud, 'https://push.example.com');
  const jwk = { kty: 'EC', crv: 'P-256', x: b64u(Buffer.from(keys.pub, 'base64url').subarray(1, 33)), y: b64u(Buffer.from(keys.pub, 'base64url').subarray(33)) };
  const ok = createVerify('SHA256').update(`${hd}.${pl}`).end()
    .verify({ key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  assert.ok(ok);
});

test('vapid signing works for a key shorter than 32 bytes (leading zero byte dropped)', () => {
  let e;
  do { e = createECDH('prime256v1'); e.generateKeys(); } while (e.getPrivateKey().length === 32); // ~1 in 256
  const short = { priv: b64u(e.getPrivateKey()), pub: b64u(e.getPublicKey()) };
  assert.ok(vapidHeaders('https://push.example.com/x', 'mailto:a@b.c', short).Authorization.startsWith('vapid t='));
  assert.equal(Buffer.from(generateVapidKeys().priv, 'base64url').length, 32);
});
