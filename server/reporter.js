// Reports this machine's agents to a hub (see hub.js). Opt-in with --report-to; nothing leaves the
// machine otherwise. Every ~second it POSTs what changed, filtered to the chosen sharing level
// (share.js): a full snapshot first, and again whenever the hub or the connection lost track.
import crypto from 'node:crypto';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { PROTOCOL } from './hub.js';
import { postJson } from './post.js';
import { levelOf, shareAgents, shareAllEvents, shareEvents, shareOthers } from './share.js';

const FLUSH_MS = 1000;
const HEARTBEAT_MS = 5000;     // the hub marks a machine disconnected after 20s of silence
const MAX_PENDING = 5000;      // events buffered while the hub is unreachable; beyond that, resend a snapshot
const TIMEOUT_MS = 15000;

const isLoopback = (host) => host === 'localhost' || /^127(\.\d{1,3}){3}$/.test(host) || host === '[::1]' || host === '::1';

// Checks the hub URL up front so a typo or an unencrypted link fails at startup.
export function ingestUrl(to, allowHttp = false) {
  let u;
  try { u = new URL(to); } catch { throw new Error(`--report-to: not a URL: ${to}`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('--report-to must be an http(s):// URL');
  if (u.protocol === 'http:' && !isLoopback(u.hostname) && !allowHttp) {
    throw new Error(`Refusing to send transcripts over plain http to ${u.host}. Use https://, or --allow-http if the network is already encrypted (VPN, Tailscale, WireGuard).`);
  }
  if (u.username || u.password) throw new Error('--report-to must not contain credentials; pass the key with --report-key-file or $AGENT_HUB_REPORT_KEY');
  return new URL('ingest', u.href.endsWith('/') ? u.href : `${u.href}/`);
}

// `accept` (--accept-messages): the hub may send messages to sessions here (see relay.js). Anyone who
// controls the connection could then instruct agents on this machine, so it has to be encrypted:
// --allow-http isn't enough.
export function messagesUrlOk(url) {
  return url.protocol === 'https:' || isLoopback(url.hostname);
}

export class Reporter extends EventEmitter {
  constructor({ url, key, share, collector, procs, version, accept = false }) {
    super();
    if (!levelOf(share)) throw new Error(`--share must be metadata, activity or full (got "${share}")`);
    if (!key) throw new Error('A machine key is required: --report-key-file <file> or $AGENT_HUB_REPORT_KEY');
    Object.assign(this, { url, key, share, collector, procs, version, accept });
    if (accept && !messagesUrlOk(url)) throw new Error('--accept-messages needs an https:// hub (or one on this machine), also with --allow-http: whoever is on the network path could instruct your agents.');
    this.instance = crypto.randomUUID();
    this.seq = 0;
    this.needInit = true;
    this.pending = [];
    this.pendingCount = 0;
    this.sentAgents = '';
    this.sentOthers = '';
    this.sentAt = 0;
    this.retryAt = 0;
    this.failures = 0;
    this.busy = false;
    this.status = { to: url.origin, share, state: 'connecting', error: '', since: Date.now(), accept };
  }

  start() {
    this.collector.on('events', (key, events) => {
      if (this.needInit) return; // the next snapshot carries them
      const shared = shareEvents(events, this.share);
      if (!shared.length) return;
      this.pending.push({ key, events: shared });
      this.pendingCount += shared.length;
      if (this.pendingCount > MAX_PENDING) this.resync();
    });
    console.log(`Reporting this machine's agents to ${this.url.origin} (sharing: ${this.share})`);
    if (this.accept) console.log('Messages from that hub to sessions on this machine are accepted (--accept-messages).');
    setInterval(() => this.flush(), FLUSH_MS).unref?.();
    this.flush();
  }

  resync() {
    this.needInit = true;
    this.pending = [];
    this.pendingCount = 0;
  }

  setStatus(state, error = '') {
    if (state === this.status.state && error === this.status.error) return;
    if (state === 'ok') console.log(`[report] connected to ${this.url.origin}`);
    else if (state === 'error') console.error(`[report] ${error}`);
    this.status = { ...this.status, state, error, since: Date.now() };
    this.emit('status', this.status);
  }

  body() {
    const b = { v: PROTOCOL, instance: this.instance, seq: this.seq + 1, share: this.share, host: os.hostname(), version: this.version, messages: this.accept };
    const local = this.collector.snapshot();
    // Which sessions take messages is nobody's business unless this machine accepts them.
    const agents = JSON.stringify(shareAgents(this.accept ? local : local.map((a) => ({ ...a, canMessage: false })), this.share));
    const others = JSON.stringify(shareOthers(this.procs.others, this.share));
    if (this.needInit) {
      b.init = { agents: JSON.parse(agents), others: JSON.parse(others), events: shareAllEvents(this.collector.allEvents(200), this.share) };
    } else {
      if (agents !== this.sentAgents) b.agents = JSON.parse(agents);
      if (others !== this.sentOthers) b.others = JSON.parse(others);
      if (this.pending.length) b.events = this.pending;
      if (!b.agents && !b.others && !b.events && Date.now() - this.sentAt < HEARTBEAT_MS) return null;
    }
    return { b, agents, others };
  }

  async flush() {
    if (this.busy || Date.now() < this.retryAt) return;
    const next = this.body();
    if (!next) return;
    const { b, agents, others } = next;
    this.pending = [];
    this.pendingCount = 0;
    this.needInit = false;
    this.busy = true;
    try {
      const res = await this.post(b);
      if (res.status === 200) {
        this.seq = b.seq;
        this.sentAt = Date.now();
        this.sentAgents = agents;
        this.sentOthers = others;
        this.failures = 0;
        if (res.body?.needInit) this.resync();
        this.setStatus('ok');
        return;
      }
      const why = res.body?.error || `HTTP ${res.status}`;
      // The ingest port always answers JSON; a dashboard answers a login prompt (401) or 404 instead.
      if (!res.body && (res.status === 401 || res.status === 404)) {
        this.fail(`${this.url.origin} isn't a hub's ingest port (${why}). If that's the hub's dashboard, report to its ingest port instead (default 4318).`, 60e3);
      } else if (res.status === 401) this.fail(`The hub rejected this machine's key (${why})`, 60e3);
      else if (res.status === 409) this.fail(why, 15e3);
      else this.fail(`The hub refused the report: ${why}`);
    } catch (e) {
      this.fail(`Hub unreachable at ${this.url.origin}: ${e.message}`);
    } finally {
      this.busy = false;
    }
  }

  fail(message, wait) {
    this.resync();
    this.failures++;
    this.retryAt = Date.now() + (wait ?? Math.min(60e3, 1000 * 2 ** Math.min(this.failures, 6)));
    this.setStatus('error', message);
  }

  post(body) { return postJson(this.url, this.key, body, { timeout: TIMEOUT_MS }); }
}
