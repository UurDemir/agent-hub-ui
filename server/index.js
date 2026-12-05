import http from 'node:http';
import https from 'node:https';
import crypto, { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ClaudeCollector } from './claude.js';
import { CodexCollector } from './codex.js';
import { OpenClawCollector } from './openclaw.js';
import { GeminiCollector } from './gemini.js';
import { CopilotCollector } from './copilot.js';
import { OPENCODE_STATE, OpenCodeCollector } from './opencode.js';
import { Sources } from './sources.js';
import { metrics } from './metrics.js';
import { Notifier } from './notify.js';
import { WebPush } from './webpush.js';
import { StatusLog } from './timeline.js';
import { LocalHistory, dayOf } from './history.js';
import { MAX_MESSAGE_BODY, cleanMessage, sweepImages } from './attachments.js';
import { Inbox, Outbox } from './relay.js';
import { CliCheck } from './cli.js';
import { ProcessScanner } from './processes.js';
import { ProjectCatalog } from './projects.js';
import { Hub, Keyring } from './hub.js';
import { Reporter, ingestUrl } from './reporter.js';

const env = process.env;
const die = (msg) => { console.error(msg); process.exit(1); };
const PORT = env.PORT === '0' ? 0 : Number(env.PORT) || 4317;
// Transcripts contain your code and prompts: only listen on this machine.
const HOST = env.HOST || '127.0.0.1';
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const isLoopback = (h) => h === 'localhost' || /^127(\.\d{1,3}){3}$/.test(h) || /^(::1|::ffff:127\.[\d.]+)$/i.test(h);
// Blocks DNS rebinding: a web page whose domain resolves to 127.0.0.1 could otherwise read the API.
// Enforced for any loopback bind; binding elsewhere (HOST=0.0.0.0) needs --viewer-password instead.
// --allowed-host adds names a reverse proxy in front of the dashboard sends.
const LOOPBACK = isLoopback(HOST);
const EXTRA_HOSTS = (env.AGENT_HUB_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
let allowedHosts = new Set();
let url = ''; // the dashboard's address, once it listens
const hostAllowed = (req) => !LOOPBACK || allowedHosts.has(String(req.headers.host).toLowerCase());
// Someone viewing through a reverse proxy (--allowed-host) or over the network rather than on this PC.
// They see agents, but not this PC's Claude setup on the Projects page (CLAUDE.md, MCP, hooks…).
const remoteViewer = (req) => !LOOPBACK || EXTRA_HOSTS.includes(String(req.headers.host).toLowerCase());
const decode = (s) => { try { return decodeURIComponent(s); } catch { return null; } };
// Sending messages to sessions is opt-in (--allow-send) and only on a loopback bind; with --hub it
// also reaches machines that accept messages (relay.js), still only from a browser on this PC. Nothing that any
// local program can fetch hands out a send token: the CLI opens (or prints) a one-use link carrying
// an unlock code in its #fragment, and the tab trades that code for its own token at
// /api/send/unlock. Each use prints a fresh link for another tab. Sends carry the token in a header.
const SEND_REQUESTED = process.env.AGENT_HUB_ALLOW_SEND === '1' || process.argv.includes('--allow-send');
// Remote browsers can send only with --send-origin (the dashboard's https:// address) and a separate
// send password, and only to machines that accept messages, never to this PC's own sessions.
const SEND_ORIGINS = new Set();
for (const o of (env.AGENT_HUB_SEND_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean)) {
  let u = null;
  try { u = new URL(o); } catch { /* reported below */ }
  if (u?.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username) die(`--send-origin must be the dashboard's https:// address, like https://hub.example.com (got "${o}").`);
  SEND_ORIGINS.add(u.origin);
}
const REMOTE_SEND = SEND_REQUESTED && SEND_ORIGINS.size > 0;
const SEND_ON = SEND_REQUESTED && (LOOPBACK || REMOTE_SEND);
const SEND_EPOCH = SEND_ON ? randomBytes(8).toString('hex') : null; // not secret: lets a tab drop a token from an earlier run
const sendTokens = new Map(); // token -> { remote, at }
const REMOTE_TOKEN_MS = 12 * 3600e3;
let unlockCode = null;
const secretEqual = (got, want) => {
  const a = Buffer.from(String(got ?? ''));
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
};
const tokenOk = (t, remote) => {
  const now = Date.now();
  for (const [k, v] of sendTokens) if (v.remote && now - v.at > REMOTE_TOKEN_MS) sendTokens.delete(k);
  return [...sendTokens].some(([k, v]) => v.remote === remote && secretEqual(t, k));
};
function unlockLink() {
  unlockCode = randomBytes(32).toString('hex');
  return `${url}/#send=${unlockCode}`;
}
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const readSecret = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { return die(`Can't read ${file}: ${e.message}`); } };

/* ---------- configuration ---------- */

const HEADLESS = env.AGENT_HUB_HEADLESS === '1';
// --metrics: Prometheus counts at /metrics, behind the same Host check and viewer password.
const METRICS = env.AGENT_HUB_METRICS === '1';
const HUB = env.AGENT_HUB_HUB === '1';
const VIEWER_PASSWORD = env.AGENT_HUB_VIEWER_PASSWORD
  || (env.AGENT_HUB_VIEWER_PASSWORD_FILE ? readSecret(env.AGENT_HUB_VIEWER_PASSWORD_FILE) : '');
if (env.AGENT_HUB_VIEWER_PASSWORD_FILE && !VIEWER_PASSWORD) die(`${env.AGENT_HUB_VIEWER_PASSWORD_FILE} is empty; put the viewer password in it.`);
const viewerHash = VIEWER_PASSWORD && digest(VIEWER_PASSWORD);
const SEND_PASSWORD = env.AGENT_HUB_SEND_PASSWORD
  || (env.AGENT_HUB_SEND_PASSWORD_FILE ? readSecret(env.AGENT_HUB_SEND_PASSWORD_FILE) : '');
if (SEND_ORIGINS.size && !SEND_REQUESTED) die('--send-origin needs --allow-send.');
if (REMOTE_SEND && !HUB) die('--send-origin only makes sense with --hub: remote browsers can message reporting machines, not this PC.');
if (REMOTE_SEND && SEND_PASSWORD.length < 12) die('--send-origin needs a send password of at least 12 characters: --send-password-file <file> or $AGENT_HUB_SEND_PASSWORD.');
if (REMOTE_SEND && SEND_PASSWORD === VIEWER_PASSWORD) die('The send password must differ from the viewer password.');
const sendHash = REMOTE_SEND ? digest(SEND_PASSWORD) : null;
const TLS_CERT = env.AGENT_HUB_TLS_CERT;
const TLS_KEY = env.AGENT_HUB_TLS_KEY;
if ((TLS_CERT || TLS_KEY) && !(TLS_CERT && TLS_KEY)) die('--tls-cert and --tls-key go together.');
// --dashboard-tls: serve the dashboard over HTTPS too, with the same certificate.
const DASHBOARD_TLS = env.AGENT_HUB_DASHBOARD_TLS === '1';
if (DASHBOARD_TLS && !TLS_CERT) die('--dashboard-tls needs --tls-cert and --tls-key.');
const PROTO = DASHBOARD_TLS ? 'https' : 'http';
const tlsOptions = () => { try { return { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }; } catch (e) { return die(`Can't read the TLS certificate: ${e.message}`); } };

if (HUB && !env.AGENT_HUB_KEYS && !env.AGENT_HUB_MACHINES) die('--hub needs --hub-keys <file>: the machines allowed to report. Create entries with --new-key <name>.');
if (HUB && !LOOPBACK && !VIEWER_PASSWORD) {
  die(`--hub shows every reporting machine's activity, so the dashboard can't listen on ${HOST} without a login.
Keep --host 127.0.0.1 and put it behind your SSO reverse proxy (pass the public name with --allowed-host),
or set --viewer-password.`);
}
if (!HUB && !HEADLESS && !LOOPBACK && !VIEWER_PASSWORD) {
  die(`The dashboard shows your transcripts (code and prompts), so it can't listen on ${HOST} without a login.
Keep --host 127.0.0.1, or set --viewer-password.`);
}
if (HEADLESS && !env.AGENT_HUB_REPORT_TO) die('--headless only makes sense with --report-to <hub url>.');

let keyring = null;
if (HUB) {
  try { keyring = new Keyring(env.AGENT_HUB_KEYS, env.AGENT_HUB_KEYS ? undefined : env.AGENT_HUB_MACHINES); } catch (e) { die(`--hub-keys: ${e.message}`); }
}

let reportUrl = null;
if (env.AGENT_HUB_REPORT_TO) {
  try { reportUrl = ingestUrl(env.AGENT_HUB_REPORT_TO, env.AGENT_HUB_ALLOW_HTTP === '1'); } catch (e) { die(e.message); }
}

/* ---------- data ---------- */

const ACCEPT = env.AGENT_HUB_ACCEPT_MESSAGES === '1'; // --accept-messages, from the hub this PC reports to
const MESSAGING = SEND_ON || ACCEPT;
const claude = new ClaudeCollector();
const procs = new ProcessScanner();
const runs = (id) => () => procs.others.some((o) => o.id === id);
const codex = new CodexCollector({
  running: runs('codex'),
  sender: MESSAGING ? new CliCheck({ name: 'codex', npmEntry: path.join('@openai', 'codex', 'bin', 'codex.js'), min: [0, 150, 0] }) : null,
});
const openclaw = new OpenClawCollector({
  running: runs('openclaw'),
  sender: MESSAGING ? new CliCheck({ name: 'openclaw', npmEntry: path.join('openclaw', 'openclaw.mjs'), min: [2026, 7, 0] }) : null,
});
const gemini = new GeminiCollector({ running: runs('gemini') });
const copilot = new CopilotCollector({ running: runs('copilot-cli') });
const opencode = new OpenCodeCollector({ running: runs('opencode'), stateDir: MESSAGING ? OPENCODE_STATE : null });
const sources = new Sources([claude, codex, openclaw, gemini, copilot, opencode]);
// A tool with its own collector is listed with the other AI tools only while none of its sessions
// shows up as an agent (process id in processes.js -> collector).
const COLLECTED = { codex, openclaw, gemini, 'copilot-cli': copilot, opencode };
const localOthers = () => procs.others.filter((o) => !COLLECTED[o.id]?.hasLive());
const catalog = new ProjectCatalog(claude);
const history = new LocalHistory();
const entryFor = (name) => { keyring.refresh(); return keyring.entries.find((e) => e.name === name) || null; };
// --data-dir keeps the hub's machines, sessions and history across restarts (a container volume).
const hub = HUB ? new Hub({
  dataDir: env.AGENT_HUB_DATA_DIR || null, retainDays: Number(env.AGENT_HUB_RETAIN_DAYS) || 7,
  levelFor: (name) => entryFor(name)?.share || null,
  canMessage: (name) => SEND_ON && entryFor(name)?.messages === true,
}) : null;
// Messages from this hub's dashboard to sessions on reporting machines.
const outbox = hub && SEND_ON ? new Outbox({ hub, entryFor }) : null;
if (hub?.dataDir) {
  const stop = () => { hub.save(); process.exit(0); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
const clients = new Set();
if (ACCEPT && !reportUrl) die('--accept-messages only makes sense with --report-to <hub url>.');
let reporter = null;
if (reportUrl) {
  try {
    reporter = new Reporter({
      url: reportUrl,
      key: env.AGENT_HUB_REPORT_KEY || (env.AGENT_HUB_REPORT_KEY_FILE ? readSecret(env.AGENT_HUB_REPORT_KEY_FILE) : ''),
      share: env.AGENT_HUB_SHARE || 'metadata',
      collector: sources, procs: { get others() { return localOthers(); } }, version: VERSION, accept: ACCEPT,
    });
  } catch (e) { die(e.message); }
}

// --notify: push notifications when an agent needs you or finishes (see notify.js).
const notifyTargets = [
  ...(env.AGENT_HUB_NOTIFY || '').split(/[\s,]+/),
  ...(env.AGENT_HUB_NOTIFY_FILE ? readSecret(env.AGENT_HUB_NOTIFY_FILE).split(/\r?\n/) : []),
].map((t) => t.trim()).filter((t) => t && !t.startsWith('#'));
// --web-push: the same notifications, to the browsers that turn them on (see webpush.js).
const webPush = env.AGENT_HUB_WEB_PUSH === '1'
  ? new WebPush({ dataDir: env.AGENT_HUB_DATA_DIR || null, password: VIEWER_PASSWORD || '' })
  : null;
let notifier = null;
if (notifyTargets.length || webPush) {
  try {
    notifier = new Notifier({
      targets: notifyTargets, share: env.AGENT_HUB_NOTIFY_SHARE || 'metadata', host: os.hostname(), allowHttp: env.AGENT_HUB_ALLOW_HTTP === '1',
      sinks: webPush ? [(n) => webPush.notify(n)] : [],
      on: (env.AGENT_HUB_NOTIFY_ON || 'waiting,done').split(',').map((x) => x.trim()).filter(Boolean),
      minSeconds: env.AGENT_HUB_NOTIFY_MIN_SECONDS ? Number(env.AGENT_HUB_NOTIFY_MIN_SECONDS) : 30,
    });
    const to = [...notifier.targets.map((t) => t.label), ...(webPush ? [`web push (${webPush.file ? 'kept in --data-dir' : 'until restart; add --data-dir to keep it'})`] : [])];
    console.log(`Notifications on: ${to.join(', ')} (sharing: ${notifier.share})`);
  } catch (e) { die(e.message); }
}

const agents = () => (hub ? [...sources.snapshot(), ...hub.snapshot()] : sources.snapshot());
const others = () => (hub ? [...localOthers(), ...hub.others()] : localOthers());
const allEvents = (n) => (hub ? { ...sources.allEvents(n), ...hub.allEvents(n) } : sources.allEvents(n));
// In hub mode: this PC first (its agents keep their plain keys), then the reporting machines.
const machines = () => (hub ? [{ id: '@local', name: os.hostname(), local: true, online: true }, ...hub.list()] : null);

const frame = (type, json) => `event: ${type}\ndata: ${json}\n\n`;
const broadcast = (type, json) => { for (const res of clients) res.write(frame(type, json)); };

let lastAgents = '';
let lastMachines = '';
let agentsTimer = null;
const statusLog = new StatusLog();
function pushAgents() {
  agentsTimer = null;
  const list = agents();
  statusLog.record(list);
  const json = JSON.stringify(list);
  if (json !== lastAgents) { lastAgents = json; broadcast('agents', json); }
  notifier?.check(list, machines());
  if (hub) {
    const m = JSON.stringify(machines());
    if (m !== lastMachines) { lastMachines = m; broadcast('machines', m); }
  }
}
// Reports from many machines arrive all the time; send at most a few snapshots a second.
const schedulePush = () => { agentsTimer ??= setTimeout(pushAgents, 250); };

sources.on('tick', pushAgents);
sources.on('events', (key, events) => broadcast('events', JSON.stringify({ key, events })));
procs.on('update', () => broadcast('others', JSON.stringify(others())));
hub?.on('agents', schedulePush);
hub?.on('events', (key, events) => broadcast('events', JSON.stringify({ key, events })));
hub?.on('others', () => broadcast('others', JSON.stringify(others())));
reporter?.on('status', (s) => broadcast('reporting', JSON.stringify(s)));

/* ---------- dashboard ---------- */

function stream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // let nginx pass events through as they happen
  });
  res.write(frame('init', JSON.stringify({
    host: os.hostname(),
    send: remoteViewer(req) && !REMOTE_SEND ? null : SEND_EPOCH,
    sendOrigins: remoteViewer(req) && REMOTE_SEND ? [...SEND_ORIGINS] : null, // set: unlock with the send password there
    agents: agents(),
    others: others(),
    events: allEvents(200),
    machines: machines(),
    reporting: reporter?.status || null,
    projects: !remoteViewer(req),
  })));
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://x');
  const rel = url.pathname === '/' ? 'index.html' : decode(url.pathname)?.replace(/^\/+/, '');
  if (rel == null) { res.writeHead(400).end('Bad request'); return; }
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(body));
}

async function projects(req, res) {
  const id = decode(new URL(req.url, 'http://x').pathname.slice('/api/projects'.length).replace(/^\/+/, ''));
  if (id == null) return json(res, 400, { error: 'Bad request' });
  try {
    if (!id) return json(res, 200, catalog.list());
    const d = await catalog.detail(id);
    return d ? json(res, 200, d) : json(res, 404, { error: 'Unknown project' });
  } catch (e) {
    console.error('[projects]', e);
    return json(res, 500, { error: e.message });
  }
}

// History and Usage. This PC's own transcripts only for someone on this PC (like the Projects
// page); the hub's archive holds only what each machine shared, so every viewer gets that part.
async function historyApi(req, res) {
  const u = new URL(req.url, 'http://x');
  const mine = !remoteViewer(req);
  if (u.pathname === '/api/usage') {
    const days = Math.min(120, Math.max(1, Number(u.searchParams.get('days')) || 30));
    const since = Date.now() - days * 86400e3;
    let machinesUsage = null, machinesByDay = null, machinesByKind = null;
    if (hub) {
      // Per machine, per day (of each session's last activity) and per tool, from what they reported.
      const rows = new Map(), byDay = new Map(), byKind = new Map();
      const bump = (map, k, init, out, cost, priced) => {
        const r = map.get(k) || { ...init, sessions: 0, out: 0, cost: 0, priced: false };
        r.sessions++;
        r.out += out;
        r.cost += cost;
        if (priced) r.priced = true;
        map.set(k, r);
      };
      const add = (machine, a, t) => {
        if (!(t >= since)) return;
        const out = (Number(a.outTokens) || 0) + (a.subagents || []).reduce((n, s) => n + (Number(s.outTokens) || 0), 0);
        const cost = (typeof a.cost === 'number' ? a.cost : 0) + (a.subagents || []).reduce((n, s) => n + (typeof s.cost === 'number' ? s.cost : 0), 0);
        const priced = typeof a.cost === 'number';
        bump(rows, machine, { machine }, out, cost, priced);
        bump(byDay, dayOf(t), { day: dayOf(t) }, out, cost, priced);
        const kind = ['codex', 'openclaw', 'gemini', 'copilot', 'opencode'].includes(a.kind) ? a.kind : 'claude';
        bump(byKind, kind, { kind }, out, cost, priced);
      };
      for (const a of hub.snapshot()) add(a.machine, a, a.lastAt);
      for (const h of hub.history({ limit: 100000 })) add(h.machine, h.agent, h.endedAt);
      machinesUsage = [...rows.values()].sort((a, b) => b.out - a.out);
      machinesByDay = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
      machinesByKind = [...byKind.values()].sort((a, b) => b.out - a.out);
    }
    return json(res, 200, { local: mine ? await history.usageReport(days) : null, machines: machinesUsage, machinesByDay, machinesByKind });
  }
  const rest = decode(u.pathname.slice('/api/history'.length).replace(/^\/+/, ''));
  if (rest == null) return json(res, 400, { error: 'Bad request' });
  if (!rest) {
    const q = String(u.searchParams.get('q') || '').slice(0, 200);
    const before = Number(u.searchParams.get('before')) || Infinity;
    return json(res, 200, {
      local: mine ? await history.list({ q, before, limit: 50 }) : null,
      remote: hub ? hub.history({ q, limit: 200 }) : null,
    });
  }
  if (rest.includes(':')) { // a hub archive key: <machine>:<session key>
    const x = hub?.archived(rest);
    return x ? json(res, 200, { agent: x.agent, events: x.events }) : json(res, 404, { error: 'Not in the history' });
  }
  if (!mine) return json(res, 404, { error: "This PC's own history is only available on this PC itself." });
  const s = history.session(rest);
  return s ? json(res, 200, { agent: s.agent, events: { [s.agent.key]: s.events } }) : json(res, 404, { error: 'No such session' });
}

// Checks shared by the messaging endpoints; returns true if it already answered.
function refuseSend(req, res) {
  let why;
  if (req.method !== 'POST') why = [405, 'Use POST'];
  else if (!SEND_ON) why = [403, 'Sending is off. Start Agent Hub with --allow-send.'];
  else if (remoteViewer(req) && !REMOTE_SEND) why = [403, 'Sending only works from a browser on this PC.'];
  else if (remoteViewer(req) ? !SEND_ORIGINS.has(req.headers.origin) : req.headers.origin !== `${PROTO}://${req.headers.host}`) why = [403, 'Bad origin'];
  else if (!String(req.headers['content-type']).startsWith('application/json')) why = [415, 'Expected JSON'];
  if (why) json(res, why[0], { error: why[1] });
  return !!why;
}

// --web-push: the key a browser subscribes with, and its (un)subscription. Anyone who can see the
// dashboard may get its notifications; a POST must come from a page of this same host.
async function pushApi(req, res) {
  if (!webPush) return json(res, 404, { error: 'Web push is off. Start Agent Hub with --web-push.' });
  if (req.url === '/api/push' && req.method === 'GET') return json(res, 200, { key: webPush.publicKey });
  let origin;
  try { origin = new URL(req.headers.origin); } catch { /* checked below */ }
  if (req.method !== 'POST' || !origin || origin.host !== req.headers.host || !/^https?:$/.test(origin.protocol)) return json(res, 403, { error: 'Bad request' });
  let body;
  try { body = JSON.parse(await readBody(req, 8192)); } catch { return json(res, 400, { error: 'Bad request' }); }
  if (req.url === '/api/push/subscribe') {
    const no = webPush.subscribe(body?.subscription);
    return no ? json(res, 400, { error: no }) : json(res, 200, { ok: true });
  }
  if (req.url === '/api/push/unsubscribe') { webPush.unsubscribe(String(body?.endpoint || '')); return json(res, 200, { ok: true }); }
  return json(res, 404, { error: 'Not found' });
}

// Wrong send passwords: after 5 in 5 minutes, nobody can try for 5 minutes.
let wrongAt = [];
function unlockRemote(password) {
  const now = Date.now();
  wrongAt = wrongAt.filter((t) => now - t < 300e3);
  if (wrongAt.length >= 5) return { status: 429, error: 'Too many wrong passwords. Try again in a few minutes.' };
  if (typeof password === 'string' && crypto.timingSafeEqual(digest(password), sendHash)) return null;
  wrongAt.push(now);
  console.warn('[send] wrong send password');
  return { status: 403, error: 'Wrong send password.' };
}

async function unlock(req, res) {
  if (refuseSend(req, res)) return;
  let body;
  try { body = JSON.parse((await readBody(req, 1024)).toString('utf8')); } catch { return json(res, 400, { error: 'Bad request' }); }
  if (remoteViewer(req)) {
    const no = unlockRemote(body?.password);
    if (no) return json(res, no.status, { error: no.error });
    const token = randomBytes(32).toString('hex');
    sendTokens.set(token, { remote: true, at: Date.now() });
    console.log(`[send] messaging unlocked with the send password from ${req.headers.origin}`);
    return json(res, 200, { token, epoch: SEND_EPOCH });
  }
  if (!unlockCode || !secretEqual(body?.code, unlockCode)) {
    return json(res, 403, { error: 'This unlock link was already used. Open the newest link Agent Hub printed in its terminal.' });
  }
  const token = randomBytes(32).toString('hex');
  sendTokens.set(token, { remote: false, at: Date.now() });
  console.log(`Messaging unlocked in a browser tab. To unlock another tab, open: ${unlockLink()}`);
  return json(res, 200, { token, epoch: SEND_EPOCH });
}

async function send(req, res) {
  if (refuseSend(req, res)) return;
  if (!tokenOk(req.headers['x-agent-hub-token'], remoteViewer(req))) return json(res, 403, { error: 'Messaging is locked in this tab. Unlock it again.' });
  let body;
  try { body = JSON.parse((await readBody(req, MAX_MESSAGE_BODY)).toString('utf8')); } catch { return json(res, 400, { error: 'Bad request' }); }
  let msg;
  try { msg = cleanMessage(body); } catch (e) { return json(res, 400, { error: e.message }); }
  const key = typeof body.key === 'string' ? body.key : '';
  // A key of a reporting machine's session, as the dashboard got it.
  const remote = outbox && hub.snapshot().find((a) => a.key === key);
  // Only possible with a machine named like a collector's key prefix ("codex"): never guess.
  if (remote && sources.snapshot().some((a) => a.key === key)) return json(res, 409, { error: 'Two sessions share this key. Rename that machine in the keys file.' });
  if (remote) {
    const r = remote.canMessage
      ? await outbox.send(remote.machine, { key: key.slice(remote.machine.length + 1), ...msg })
      : { ok: false, status: 404, error: outbox.refusal(remote.machine) || 'That session is not running, or can\'t take messages' };
    console.log(`[send] ${r.ok ? 'delivered a message to' : 'could not message'} a session on ${remote.machine}`);
    return r.ok ? json(res, 200, { ok: true }) : json(res, r.status, { error: r.error });
  }
  if (remoteViewer(req)) return json(res, 403, { error: 'From here you can only message machines that report to this hub.' });
  try {
    await sources.message(key, msg);
    return json(res, 200, { ok: true });
  } catch (e) {
    return json(res, e.status || 502, { error: e.detail ? `${e.message} ${e.detail}` : e.message });
  }
}

// --viewer-password: HTTP Basic auth in front of the whole dashboard (any user name).
function viewerAllowed(req) {
  if (!viewerHash) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  return crypto.timingSafeEqual(digest(decoded.slice(decoded.indexOf(':') + 1)), viewerHash);
}

function handle(req, res) {
  if (!hostAllowed(req)) { res.writeHead(403).end('Forbidden host'); return; }
  // For container health checks: answers before the login and says nothing about any session.
  if (req.url === '/healthz') return json(res, 200, { ok: true });
  // No framing by other sites (clickjacking the message box).
  res.setHeader('X-Frame-Options', 'DENY');
  // Only this server's own scripts run, so a mistake in escaping can't reach the message box.
  res.setHeader('Content-Security-Policy', "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if (!viewerAllowed(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Agent Hub", charset="UTF-8"' }).end('Login required');
    return;
  }
  if (req.url === '/api/stream') return stream(req, res);
  if (req.url === '/api/send' || req.url === '/api/send/unlock') {
    return (req.url === '/api/send' ? send : unlock)(req, res)
      .catch((e) => { if (!res.headersSent) json(res, 400, { error: e.message }); });
  }
  if (req.url === '/api/push' || req.url.startsWith('/api/push/')) {
    return pushApi(req, res).catch((e) => { if (!res.headersSent) json(res, e.status || 400, { error: e.message }); });
  }
  if (req.url.startsWith('/api/projects')) {
    if (remoteViewer(req)) return json(res, 404, { error: 'The Projects page is only available on this PC itself.' });
    return projects(req, res);
  }
  if (req.url === '/api/history' || req.url.startsWith('/api/history?') || req.url.startsWith('/api/history/') || req.url.startsWith('/api/usage')) {
    return historyApi(req, res).catch((e) => { console.error('[history]', e); if (!res.headersSent) json(res, 500, { error: e.message }); });
  }
  if (req.url === '/metrics') {
    if (!METRICS) return json(res, 404, { error: 'Metrics are off. Start Agent Hub with --metrics.' });
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(metrics({ agents: agents(), machines: machines(), others: others(), host: os.hostname() }));
  }
  if (req.url === '/api/timeline' || req.url.startsWith('/api/timeline?')) {
    const levelNow = (name) => hub?.machines.get(name)?.share || null;
    return json(res, 200, statusLog.spans(new URL(req.url, 'http://x').searchParams.get('hours'), Date.now(), levelNow));
  }
  if (req.url === '/api/agents') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ agents: agents(), others: others(), machines: machines() }));
  }
  serveStatic(req, res);
}

/* ---------- hub ingest ---------- */

const MAX_BODY = 16 * 1024 * 1024;      // compressed
const MAX_INFLATED = 32 * 1024 * 1024;
const MAX_INBOX = 256 * 1024;           // a reporter's /inbox request: a few delivery results
const gunzip = promisify(zlib.gunzip);
const rejectedAt = new Map(); // remote address -> last time a bad key was logged

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function ingest(req, res) {
  const route = new URL(req.url, 'http://x').pathname;
  if (req.method !== 'POST' || !(route === '/ingest' || (route === '/inbox' && outbox))) return json(res, 404, { error: 'Not found' });
  const entry = keyring.match(/^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1]);
  if (!entry) {
    const from = req.socket.remoteAddress;
    if (Date.now() - (rejectedAt.get(from) || 0) > 60e3) {
      if (rejectedAt.size > 1000) rejectedAt.clear();
      rejectedAt.set(from, Date.now());
      console.warn(`[hub] rejected a report with an unknown key from ${from} (logged once a minute)`);
    }
    return json(res, 401, { error: 'Unknown machine key' });
  }
  try {
    const inbox = route === '/inbox';
    let buf = await readBody(req, inbox ? MAX_INBOX : MAX_BODY);
    if (/gzip/i.test(req.headers['content-encoding'] || '')) buf = await gunzip(buf, { maxOutputLength: inbox ? MAX_INBOX : MAX_INFLATED });
    const body = JSON.parse(buf.toString('utf8'));
    const r = inbox ? await outbox.poll(entry, body, (fn) => res.on('close', fn)) : hub.ingest(entry, body);
    if (!res.destroyed) json(res, r.status, r.body);
  } catch (e) {
    return json(res, e.status || 400, { error: e.status ? e.message : 'Unreadable report' });
  }
}

/* ---------- start ---------- */

const listenUrl = (proto, host, port) => `${proto}://${host === '0.0.0.0' || host === '::' ? 'localhost' : host.includes(':') ? `[${host}]` : host}:${port}`;

function onListenError(what, port) {
  return (e) => {
    if (e.code === 'EADDRINUSE') console.error(`Port ${port} is already in use. ${what} may already be running; otherwise pick another port.`);
    else console.error(`${what} could not start: ${e.message}`);
    process.exit(1);
  };
}

sources.start();
procs.start();
reporter?.start();
if (reporter && ACCEPT) new Inbox({ reporter, deliver: (key, msg) => sources.message(key, msg) }).start();
if (MESSAGING) { sweepImages(); setInterval(() => sweepImages(), 3600e3).unref(); }
hub?.start();

if (HUB) {
  const port = env.AGENT_HUB_INGEST_PORT === '0' ? 0 : Number(env.AGENT_HUB_INGEST_PORT) || 4318;
  const host = env.AGENT_HUB_INGEST_HOST || '0.0.0.0';
  const tls = !!TLS_CERT;
  const handler = (req, res) => ingest(req, res).catch((e) => { console.error('[ingest]', e.message); if (!res.headersSent) json(res, 500, { error: 'Internal error' }); });
  const server = tls
    ? https.createServer(tlsOptions(), handler)
    : http.createServer(handler);
  server.requestTimeout = 60e3;
  server.on('error', onListenError('The hub ingest port', port));
  server.listen(port, host, () => {
    const url = listenUrl(tls ? 'https' : 'http', host, server.address().port);
    console.log(`Hub ingest listening at ${url}  (${keyring.entries.length} machine key${keyring.entries.length === 1 ? '' : 's'})`);
    if (!tls && !isLoopback(host)) {
      console.warn('  Warning: no TLS. Machine keys and agent activity cross the network in clear text unless a TLS proxy or VPN carries them.');
    }
  });
}

if (!HEADLESS) {
  // A bad request must never take the dashboard down for everyone.
  const onRequest = (req, res) => {
    try {
      handle(req, res);
    } catch (e) {
      console.error('[http]', e.message);
      if (!res.headersSent) res.writeHead(400).end('Bad request');
    }
  };
  const server = DASHBOARD_TLS ? https.createServer(tlsOptions(), onRequest) : http.createServer(onRequest);
  server.on('error', onListenError('Agent Hub', PORT));
  server.listen(PORT, HOST, () => {
    const port = server.address().port;
    allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', HOST.includes(':') ? `[${HOST}]` : HOST]
      .map((h) => `${h}:${port}`.toLowerCase()).concat(EXTRA_HOSTS));
    url = listenUrl(PROTO, HOST, port);
    console.log(`Agent Hub running at ${url}  (Ctrl+C to stop)`);
    if (!LOOPBACK && VIEWER_PASSWORD && !DASHBOARD_TLS) console.warn('  The viewer password is sent in clear text unless a TLS proxy or VPN carries it.');
    if (SEND_REQUESTED && !SEND_ON) console.warn('--allow-send is ignored unless Agent Hub listens on a loopback address, or --send-origin and a send password are set (hub only).');
    if (REMOTE_SEND) console.log(`Messages to reporting machines can be sent from ${[...SEND_ORIGINS].join(', ')} with the send password.`);
    const open = process.argv.includes('--open') || env.AGENT_HUB_OPEN === '1';
    const link = SEND_ON && LOOPBACK ? unlockLink() : url;
    if (SEND_ON && LOOPBACK) {
      console.log(open
        ? 'Messaging is on (--allow-send). The tab opened now can send; later tabs need the link printed after it unlocks.'
        : `Messaging is on (--allow-send). Open this one-use link to send from a tab: ${link}`);
    }
    if (open) {
      if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', link]);
      else execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [link]);
    }
  });
}
