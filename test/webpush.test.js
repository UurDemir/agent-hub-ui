import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebPush, cleanSubscription, encrypt, vapidHeader } from '../server/webpush.js';

// RFC 8291, section 5 and appendix A.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  message: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml'
    + 'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT'
    + 'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

test('encryption matches the example in RFC 8291', () => {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(RFC.asPrivate, 'base64url'));
  const out = encrypt(RFC.plaintext, { p256dh: RFC.uaPublic, auth: RFC.auth }, { salt: Buffer.from(RFC.salt, 'base64url'), ecdh });
  assert.equal(out.toString('base64url'), RFC.message);
});

const sub = (endpoint, over = {}) => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  return { endpoint, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }, ua, ...over };
};

test('a subscription may only point at a browser push service', () => {
  for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/Q', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
    assert.ok(cleanSubscription(sub(ok)), ok);
  }
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x',
    'https://127.0.0.1/x', 'https://user:pw@fcm.googleapis.com/x', 'https://notpush.apple.com.example/x']) {
    assert.equal(cleanSubscription(sub(bad)), null, bad);
  }
  assert.equal(cleanSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'AAAA', auth: 'AAAA' } }), null, 'bad keys');
  assert.equal(cleanSubscription('nope'), null);
});

test('VAPID: an ES256 token for the push service, with the public key', () => {
  const wp = new WebPush();
  const h = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', wp.keys, Date.UTC(2026, 0, 1));
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  assert.equal(k, wp.publicKey);
  const [head, claims, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), { aud: 'https://fcm.googleapis.com', exp: Date.UTC(2026, 0, 1) / 1000 + 12 * 3600, sub: 'https://www.npmjs.com/package/agent-hub-ui' });
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(k, 'base64url').subarray(1, 33).toString('base64url'), y: Buffer.from(k, 'base64url').subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
});

test('notifications reach every subscriber, readable only by it; gone subscriptions are dropped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-push-'));
  const sent = [];
  const send = async (url, init) => { sent.push({ url, init }); return { ok: !url.endsWith('/gone'), status: url.endsWith('/gone') ? 410 : 201 }; };
  const wp = new WebPush({ dataDir: dir, send });
  const a = sub('https://fcm.googleapis.com/fcm/send/a');
  const gone = sub('https://fcm.googleapis.com/fcm/send/gone');
  assert.equal(wp.subscribe(a), null);
  assert.equal(wp.subscribe(gone), null);
  assert.match(wp.subscribe(sub('https://evil.example/x')), /isn't supported/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'web-push.json')).mode & 0o777, 0o600);

  await wp.notify({ event: 'waiting', key: 'k1', title: 'proj needs you', body: 'Claude Code · proj', agent: { key: 'k1' }, t: 1 });
  assert.equal(sent.length, 2);
  const msg = sent.find((x) => x.url.endsWith('/a'));
  assert.equal(msg.init.headers.Urgency, 'high');
  assert.equal(msg.init.headers['Content-Encoding'], 'aes128gcm');

  // Decrypt as the browser would (RFC 8291, receiver side).
  const body = msg.init.body;
  const salt = body.subarray(0, 16);
  const asPublic = body.subarray(21, 21 + body[20]);
  const secret = a.ua.computeSecret(asPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.from(a.keys.auth, 'base64url'), Buffer.concat([Buffer.from('WebPush: info\0'), a.ua.getPublicKey(), asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const ct = body.subarray(21 + body[20]);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(-16));
  const plain = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2);
  assert.deepEqual(JSON.parse(plain.subarray(0, -1)), { title: 'proj needs you', body: 'Claude Code · proj', key: 'k1', event: 'waiting', t: 1 });

  // The 410 removed that one, and both the keys and the remaining subscription survive a restart.
  const again = new WebPush({ dataDir: dir, send });
  assert.equal(again.publicKey, wp.publicKey);
  assert.deepEqual(again.subs.map((s) => s.endpoint), ['https://fcm.googleapis.com/fcm/send/a']);
  again.unsubscribe('https://fcm.googleapis.com/fcm/send/a');
  assert.deepEqual(new WebPush({ dataDir: dir, send }).subs, []);
});

test('subscriptions end with the viewer password they were made under, and a full list refuses new ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-push-'));
  const wp = new WebPush({ dataDir: dir, password: 'pw1' });
  assert.equal(wp.subscribe(sub('https://fcm.googleapis.com/fcm/send/1')), null);
  assert.equal(new WebPush({ dataDir: dir, password: 'pw1' }).subs.length, 1);
  const changed = new WebPush({ dataDir: dir, password: 'pw2' });
  assert.equal(changed.subs.length, 0, 'a new viewer password drops the old subscriptions');
  assert.equal(changed.publicKey, wp.publicKey);

  // 10 a minute at most, then 50 in all; the existing ones are never pushed out.
  let t = 0;
  for (let i = 0; i < 10; i++) assert.equal(changed.subscribe(sub(`https://fcm.googleapis.com/fcm/send/a${i}`), t), null);
  assert.match(changed.subscribe(sub('https://fcm.googleapis.com/fcm/send/x'), t), /Too many new/);
  t = 61e3;
  for (let i = 10; i < 50; i++) { t += 7e3; assert.equal(changed.subscribe(sub(`https://fcm.googleapis.com/fcm/send/a${i}`), t), null, String(i)); }
  t += 61e3;
  assert.match(changed.subscribe(sub('https://fcm.googleapis.com/fcm/send/x'), t), /Already 50/);
  assert.equal(changed.subs[0].endpoint, 'https://fcm.googleapis.com/fcm/send/a0');
  assert.equal(changed.subscribe(sub('https://fcm.googleapis.com/fcm/send/a3'), t), null, 'a browser already on the list is fine');
});
