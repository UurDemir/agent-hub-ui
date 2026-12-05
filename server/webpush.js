// Web Push (--web-push): the "waiting" and "done" notifications of notify.js, sent straight to the
// browsers that asked for them from the dashboard (Notifications button), including a phone with the
// dashboard added to its home screen. No app or outside notification service of your own is needed:
// the browser's push service (Google's for Chrome/Android, Apple's, Mozilla's, Microsoft's) carries
// each message, encrypted end to end for that browser (RFC 8291), so the push service can't read it.
// What a message says is notify.js's text at --notify-share (default metadata).
//
// Keys and subscriptions live in <data dir>/web-push.json (0600) with --data-dir, otherwise only in
// memory: a restart then asks each browser to subscribe again. Each subscription remembers the viewer
// password it was made under (`epoch`: scrypt of it with a random salt kept in the same file, slow
// to guess from): changing or removing --viewer-password drops them all, so someone who lost access
// stops getting notifications too.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Where a subscription may point: the push services of the browsers that have one. Nothing else, so
// a subscription can't make this server send requests to any other address.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];
const MAX_SUBS = 50;
const RATE = { max: 10, ms: 60e3 }; // new subscriptions per minute
const TIMEOUT_MS = 10e3;
// The contact the push services ask for ("sub"): the project's page, never anyone's address.
const CONTACT = 'https://www.npmjs.com/package/agent-hub-ui';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');

// A subscription as PushSubscription.toJSON() gives it -> { endpoint, p256dh, auth } or null.
export function cleanSubscription(s) {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || s.endpoint.length > 1024) return null;
  let url;
  try { url = new URL(s.endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !PUSH_HOSTS.some((re) => re.test(url.hostname))) return null;
  const p256dh = typeof s.keys?.p256dh === 'string' ? unb64u(s.keys.p256dh) : null;
  const auth = typeof s.keys?.auth === 'string' ? unb64u(s.keys.auth) : null;
  if (p256dh?.length !== 65 || p256dh[0] !== 4 || auth?.length !== 16) return null;
  return { endpoint: url.href, p256dh: b64u(p256dh), auth: b64u(auth) };
}

// RFC 8291 (aes128gcm, one record). `salt` and `ecdh` (a node ECDH object) are for tests only.
export function encrypt(payload, sub, { salt = crypto.randomBytes(16), ecdh } = {}) {
  const uaPublic = unb64u(sub.p256dh);
  const authSecret = unb64u(sub.auth);
  const local = ecdh || crypto.createECDH('prime256v1');
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const secret = local.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

// VAPID (RFC 8292): a short-lived ES256 token for the push service at `endpoint`.
export function vapidHeader(endpoint, keys, now = Date.now()) {
  const enc = (o) => b64u(JSON.stringify(o));
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: CONTACT })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.publicRaw}`;
}

function loadKeys(jwk) {
  const privateKey = jwk ? crypto.createPrivateKey({ key: jwk, format: 'jwk' }) : crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const pub = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  return { privateKey, publicRaw: b64u(Buffer.concat([Buffer.from([4]), unb64u(pub.x), unb64u(pub.y)])) };
}

export class WebPush {
  // send(url, init): the HTTP call, replaceable in tests.
  constructor({ dataDir = null, password = '', send, log = console } = {}) {
    this.added = [];
    this.file = dataDir ? path.join(dataDir, 'web-push.json') : null;
    this.log = log;
    this.send = send || ((url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }));
    if (dataDir) try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* reported by save() */ }
    let saved = null;
    try { saved = this.file && JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    try { this.keys = loadKeys(saved?.vapid); } catch { this.keys = loadKeys(null); saved = null; }
    this.salt = typeof saved?.salt === 'string' && saved.salt.length === 32 ? saved.salt : crypto.randomBytes(16).toString('hex');
    this.epoch = crypto.scryptSync(String(password || ''), this.salt, 16, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');
    const kept = (Array.isArray(saved?.subs) ? saved.subs : []).filter((s) => s?.epoch === this.epoch);
    this.subs = kept.map((s) => cleanSubscription({ endpoint: s.endpoint, keys: s })).filter(Boolean).map((s) => ({ ...s, epoch: this.epoch }));
    if (!saved || this.subs.length !== (saved.subs?.length || 0)) this.save();
  }

  get publicKey() { return this.keys.publicRaw; }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      const vapid = this.keys.privateKey.export({ format: 'jwk' });
      fs.writeFileSync(tmp, JSON.stringify({ vapid, salt: this.salt, subs: this.subs }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) { this.log.error(`[web-push] can't save ${this.file}: ${e.message}`); }
  }

  // Returns null, or why the subscription was refused. A full list refuses new browsers rather than
  // dropping old ones, so nobody can push the others out.
  subscribe(raw, now = Date.now()) {
    const s = cleanSubscription(raw);
    if (!s) return "This browser's push service isn't supported.";
    if (this.subs.some((x) => x.endpoint === s.endpoint)) return null;
    this.added = this.added.filter((t) => now - t < RATE.ms);
    if (this.added.length >= RATE.max) return 'Too many new subscriptions. Try again in a minute.';
    if (this.subs.length >= MAX_SUBS) return `Already ${MAX_SUBS} browsers get these notifications; turn them off in one first.`;
    this.added.push(now);
    this.subs = [...this.subs, { ...s, epoch: this.epoch }];
    this.save();
    return null;
  }

  unsubscribe(endpoint) {
    const n = this.subs.length;
    this.subs = this.subs.filter((x) => x.endpoint !== endpoint);
    if (this.subs.length !== n) this.save();
  }

  // One notification from notify.js to every subscribed browser.
  notify(n) {
    if (!this.subs.length) return Promise.resolve();
    const payload = JSON.stringify({ title: n.title, body: n.body, key: n.agent?.key || null, event: n.event, t: n.t });
    // Topic: a newer message about the same agent replaces one the phone hasn't received yet.
    const topic = b64u(crypto.createHash('sha256').update(String(n.key)).digest()).slice(0, 32);
    return Promise.all(this.subs.map(async (s) => {
      try {
        const res = await this.send(s.endpoint, {
          method: 'POST',
          headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Topic: topic,
            Urgency: n.event === 'waiting' ? 'high' : 'normal', Authorization: vapidHeader(s.endpoint, this.keys) },
          body: encrypt(payload, s),
        });
        // Gone: the browser unsubscribed or the subscription expired.
        if (res.status === 404 || res.status === 410) return this.unsubscribe(s.endpoint);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (e) {
        this.log.error(`[web-push] ${new URL(s.endpoint).hostname}: ${e.message}`); // never the endpoint itself
      }
    }));
  }
}
