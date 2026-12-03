// Messages from a hub's dashboard to sessions on reporting machines. Off unless all of these agree:
// the hub runs with --allow-send, the machine's keys-file entry has "messages": true, and the
// reporter itself runs with --accept-messages. Reporters only ever connect out: the reporter keeps
// a request open at POST /inbox (same key as /ingest) and the hub answers it with one message.
// A message is handed out at most once, and one nobody picks up within seconds is dropped, so it
// can't be delivered later by surprise.
import { randomUUID } from 'node:crypto';
import { MAX_MESSAGE_BODY, cleanMessage } from './attachments.js';
import { postJson } from './post.js';

const V = 1; // same protocol number as hub.js
const HOLD_MS = 25e3;        // how long the hub keeps an idle /inbox request open
const PICKUP_MS = 8e3;       // a queued message not handed out by then is dropped
const RESULT_MS = 20e3;      // …and a handed-out one without a result by then is reported as unknown
const MAX_QUEUED = 20;       // per machine
const RATE = { max: 20, ms: 60e3 }; // what a reporter accepts, whatever the hub sends

// Text from the other side, fit for a terminal: no control characters, short.
const plain = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200) : '');
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/* ---------- hub side ---------- */

export class Outbox {
  waiting = new Map(); // machine -> { instance, hash, reply }
  queued = new Map();  // machine -> messages not handed out yet
  sent = new Map();    // message id -> message handed out, awaiting its result

  // entryFor(name): the machine's current keys-file entry, or null.
  constructor({ hub, entryFor, times = {} }) {
    this.hub = hub;
    this.entryFor = entryFor;
    this.times = { HOLD_MS, PICKUP_MS, RESULT_MS, ...times };
  }

  // Why this machine can't get messages right now, or null.
  refusal(name) {
    const m = this.hub.machines.get(name);
    if (!this.entryFor(name)?.messages) return 'The hub\'s keys file doesn\'t allow messages to this machine ("messages": true).';
    if (!m?.online) return 'That machine is not connected.';
    if (!m.accepts) return 'That machine doesn\'t accept messages (it needs --accept-messages).';
    return null;
  }

  // Resolves to { ok } or { ok: false, status, error } once the machine answered (or didn't).
  send(name, { key, text, images }) {
    const no = this.refusal(name);
    if (no) return Promise.resolve({ ok: false, status: 403, error: no });
    const queue = this.queued.get(name) || [];
    if (queue.length >= MAX_QUEUED) return Promise.resolve({ ok: false, status: 429, error: 'Too many messages waiting for that machine.' });
    return new Promise((resolve) => {
      const item = { id: randomUUID(), name, instance: this.hub.machines.get(name).instance, body: { key, text, images } };
      item.done = (result) => { clearTimeout(item.timer); this.sent.delete(item.id); resolve(result); };
      item.timer = setTimeout(() => {
        this.queued.set(name, (this.queued.get(name) || []).filter((x) => x !== item));
        item.done({ ok: false, status: 504, error: 'That machine didn\'t pick the message up, so it was not delivered.' });
      }, this.times.PICKUP_MS);
      this.queued.set(name, [...queue, item]);
      this.flush(name);
    });
  }

  flush(name) {
    const w = this.waiting.get(name);
    const queue = this.queued.get(name) || [];
    if (!w || !queue.length) return;
    this.waiting.delete(name);
    // The key may have been revoked or replaced while this request was open.
    const entry = this.entryFor(name);
    if (!entry?.messages || !entry.hash.equals(w.hash)) return w.reply({ status: 403, body: { error: 'Messages are not allowed for this machine' } });
    const item = queue.shift();
    this.queued.set(name, queue);
    if (item.instance !== w.instance) {
      item.done({ ok: false, status: 409, error: 'That machine restarted; the message was not delivered.' });
      this.waiting.set(name, w);
      return this.flush(name);
    }
    clearTimeout(item.timer);
    this.sent.set(item.id, item);
    item.timer = setTimeout(() => item.done({ ok: false, status: 504, error: 'No confirmation from that machine. The message may have been delivered.' }), this.times.RESULT_MS);
    w.reply({ status: 200, body: { ok: true, messages: [{ id: item.id, ...item.body }] } });
  }

  // One /inbox request from an authenticated machine: takes results, then answers with a message
  // as soon as there is one. `onClose(fn)` registers what to do if the connection goes away.
  poll(entry, body, onClose = () => {}) {
    if (!isObj(body) || body.v !== V || typeof body.instance !== 'string') return Promise.resolve({ status: 400, body: { error: 'Bad request' } });
    if (!entry.messages) return Promise.resolve({ status: 403, body: { error: 'Messages are not allowed for this machine (its keys-file entry needs "messages": true)' } });
    const m = this.hub.machines.get(entry.name);
    if (!m?.online || m.instance !== body.instance || !m.accepts) return Promise.resolve({ status: 409, body: { error: 'Report first' } });
    for (const r of Array.isArray(body.results) ? body.results.slice(0, 100) : []) {
      const item = this.sent.get(r?.id);
      if (!item || item.name !== entry.name || item.instance !== body.instance) continue;
      item.done(r.ok === true ? { ok: true } : { ok: false, status: 502, error: plain(r.error) || 'Delivery failed' });
    }
    return new Promise((resolve) => {
      this.waiting.get(entry.name)?.reply({ status: 200, body: { ok: true, messages: [] } }); // a newer request replaces it
      const w = { instance: body.instance, hash: entry.hash };
      const timer = setTimeout(() => w.reply({ status: 200, body: { ok: true, messages: [] } }), this.times.HOLD_MS);
      timer.unref();
      w.reply = (r) => {
        clearTimeout(timer);
        if (this.waiting.get(entry.name) === w) this.waiting.delete(entry.name);
        resolve(r);
      };
      onClose(() => w.reply({ status: 499, body: {} }));
      this.waiting.set(entry.name, w);
      this.flush(entry.name);
    });
  }
}

/* ---------- reporter side ---------- */

export class Inbox {
  results = [];
  taken = []; // when recent messages were accepted
  lastError = '';

  // deliver(key, { text, images }) hands a message to a local session and throws if it can't.
  constructor({ reporter, deliver, log = console.log }) {
    Object.assign(this, { reporter, deliver, log });
    this.url = new URL('inbox', reporter.url);
  }

  start() { this.loop(); }

  async loop() {
    for (;;) {
      const wait = await this.once();
      if (wait) await new Promise((r) => setTimeout(r, wait));
    }
  }

  // One request; returns how long to wait before the next one.
  async once() {
    if (this.reporter.status.state !== 'ok') return 1000;
    const results = this.results;
    let res;
    try {
      res = await postJson(this.url, this.reporter.key, { v: V, instance: this.reporter.instance, results }, { timeout: 45e3, max: MAX_MESSAGE_BODY + 65536 });
    } catch (e) {
      return this.trouble(`can't reach the hub's inbox: ${e.message}`, 5000);
    }
    if (res.status === 409) return 2000; // the hub lost track of this reporter; the next report fixes it
    if (res.status === 404) return this.trouble('this hub doesn\'t pass messages on (an older version, --allow-send is off, or its proxy only forwards /ingest)', 60e3);
    if (res.status !== 200 || !res.body) return this.trouble(`the hub answered ${plain(res.body?.error) || `HTTP ${res.status}`}`, res.status === 403 || res.status === 401 ? 60e3 : 5000);
    this.results = this.results.filter((r) => !results.includes(r));
    if (this.lastError) { this.lastError = ''; this.log('[messages] receiving messages from the hub again'); }
    for (const m of Array.isArray(res.body.messages) ? res.body.messages.slice(0, 5) : []) {
      if (isObj(m) && typeof m.id === 'string') this.results.push({ id: m.id.slice(0, 64), ...await this.handle(m) });
    }
    // An answer that comes at once with nothing in it (a misbehaving proxy) must not spin.
    return res.body.messages?.length ? 0 : 250;
  }

  trouble(error, wait) {
    if (error !== this.lastError) console.error(`[messages] ${error}`);
    this.lastError = error;
    return wait;
  }

  async handle(m) {
    try {
      const now = Date.now();
      this.taken = this.taken.filter((t) => now - t < RATE.ms);
      if (this.taken.length >= RATE.max) throw new Error('Too many messages; that machine takes 20 a minute.');
      this.taken.push(now);
      const { text, images } = cleanMessage(m);
      const key = typeof m.key === 'string' ? m.key.slice(0, 200) : '';
      await this.deliver(key, { text, images });
      this.log(`[messages] the hub sent a message to ${key.slice(0, 60).replace(/[^\w:.-]/g, '?')} (${text.length} characters, ${images.length} image${images.length === 1 ? '' : 's'})`);
      return { ok: true };
    } catch (e) {
      this.log(`[messages] refused a message from the hub: ${e.message}${e.detail ? ` ${e.detail}` : ''}`);
      return { ok: false, error: e.message };
    }
  }
}
