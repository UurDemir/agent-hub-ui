// Messages from a hub's dashboard to sessions on reporting machines (server/relay.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanMessage, imageType, makeRoom, MAX_IMAGES_BYTES, saveImages, sweepImages, withImages } from '../server/attachments.js';
import { Hub, Keyring, newMachineKey, PROTOCOL } from '../server/hub.js';
import { keyHash } from '../server/messaging.js';
import { Inbox, Outbox } from '../server/relay.js';
import { Reporter, ingestUrl, messagesUrlOk } from '../server/reporter.js';

const SERVER = fileURLToPath(new URL('../server/index.js', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-relay-'));
const children = [];
// The hub's hold timer doesn't keep a process alive, and some tests wait for nothing else; Node 20
// and 22 would cancel them.
const awake = setInterval(() => {}, 1000);
after(async () => {
  clearInterval(awake);
  for (const c of children) c.kill();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/* ---------- attachments ---------- */

test('messages and images are checked by their bytes', () => {
  assert.equal(imageType(PNG), 'png');
  assert.equal(imageType(Buffer.from('<svg xmlns="http://x"/>')), null);
  assert.deepEqual(cleanMessage({ text: ' hi ' }), { text: 'hi', images: [] });
  assert.equal(cleanMessage({ images: [PNG.toString('base64')] }).images.length, 1);
  for (const bad of [{}, { text: '  ' }, { text: 'x'.repeat(20001) }, { text: 'a', images: 'x' }, { text: 'a', images: ['../x'] },
    { text: 'a', images: [Buffer.from('#!/bin/sh echo hello').toString('base64')] }, { text: 'a', images: Array(5).fill(PNG.toString('base64')) },
    { text: 'a', images: [Buffer.concat([PNG, Buffer.alloc(MAX_IMAGES_BYTES)]).toString('base64')] }]) {
    assert.throws(() => cleanMessage(bad), (e) => e.status === 400);
  }
});

test('images are saved under a name of our own and swept after a day', () => {
  const base = fs.mkdtempSync(path.join(tmp, 'img-'));
  const [file] = saveImages([PNG.toString('base64')], base);
  assert.deepEqual(fs.readFileSync(file), PNG);
  assert.match(path.relative(base, file), /^agent-hub-images-\w+[\\/][0-9a-f-]{36}\.png$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(withImages('see', [file]), `see\n\nAttached image (open with your file reading tool):\n- ${file}`);
  sweepImages(base);
  assert.ok(fs.existsSync(file));
  sweepImages(base, Date.now() + 25 * 3600e3);
  assert.ok(!fs.existsSync(file));
});

test('saved images are capped; the oldest go first', () => {
  const d = fs.mkdtempSync(path.join(tmp, 'cap-'));
  ['a', 'b', 'c'].forEach((n, i) => { fs.writeFileSync(path.join(d, n), Buffer.alloc(100)); fs.utimesSync(path.join(d, n), i + 1, i + 1); });
  makeRoom(d, 100, 250);
  assert.deepEqual(fs.readdirSync(d), ['c']);
});

/* ---------- outbox / inbox ---------- */

function setup({ messages = true, accepts = true, times } = {}) {
  const { entry: e } = newMachineKey('pc-1');
  const ring = new Keyring(undefined, JSON.stringify({ machines: [{ ...e, messages }] }));
  const entry = ring.entries[0];
  const current = { entry };
  const hub = new Hub({ canMessage: () => current.entry?.messages === true });
  hub.ingest(entry, { v: PROTOCOL, instance: 'i1', seq: 1, share: 'metadata', messages: accepts,
    init: { agents: [{ key: 's1', sessionId: 's1', live: true, status: 'idle', canMessage: true, subagents: [] }], others: [], events: {} } });
  const outbox = new Outbox({ hub, entryFor: () => current.entry, times });
  const poll = (results, over = {}) => outbox.poll(entry, { v: PROTOCOL, instance: 'i1', results, ...over });
  return { hub, outbox, entry, current, poll };
}

test('all three sides have to allow messages', async () => {
  assert.equal(setup().hub.snapshot()[0].canMessage, true);
  for (const [opts, why] of [[{ messages: false }, /keys file/], [{ accepts: false }, /--accept-messages/]]) {
    const { hub, outbox, poll } = setup(opts);
    assert.equal(hub.snapshot()[0].canMessage, false);
    assert.equal(hub.list()[0].messages, false);
    const r = await outbox.send('pc-1', { key: 's1', text: 'hi', images: [] });
    assert.equal(r.status, 403);
    assert.match(r.error, why);
    assert.ok([403, 409].includes((await poll()).status));
  }
  const off = new Hub();
  off.ingest({ name: 'pc-1', share: 'full' }, { v: PROTOCOL, instance: 'i', seq: 1, share: 'full', messages: true, init: { agents: [{ key: 's', sessionId: 's', live: true, canMessage: true }] } });
  assert.equal(off.snapshot()[0].canMessage, false, 'a hub without --allow-send');
});

test('a waiting reporter gets a message once, and its result reaches the sender', async () => {
  const { outbox, poll } = setup();
  const waiting = poll();
  const sent = outbox.send('pc-1', { key: 's1', text: 'hi', images: [] });
  const { body } = await waiting;
  assert.equal(body.messages.length, 1);
  assert.deepEqual([body.messages[0].key, body.messages[0].text], ['s1', 'hi']);
  const next = poll([{ id: body.messages[0].id, ok: true }]);
  assert.deepEqual(await sent, { ok: true });
  const again = outbox.send('pc-1', { key: 's1', text: 'two', images: [] });
  const two = (await next).body.messages[0];
  assert.equal(two.text, 'two');
  poll([{ id: two.id, ok: false, error: 'nope' }]);
  assert.deepEqual(await again, { ok: false, status: 502, error: 'nope' });
});

test('a message nobody picks up is dropped, not delivered later', async () => {
  const { outbox, poll } = setup({ times: { PICKUP_MS: 30, HOLD_MS: 30 } });
  const r = await outbox.send('pc-1', { key: 's1', text: 'hi', images: [] });
  assert.equal(r.status, 504);
  assert.match(r.error, /not delivered/);
  assert.deepEqual((await poll()).body.messages, []);
});

test('a key revoked while its request is open gets nothing; another machine can\'t answer for it', async () => {
  const { outbox, current, poll, entry } = setup({ times: { PICKUP_MS: 50, RESULT_MS: 50 } });
  const waiting = poll();
  current.entry = { ...entry, hash: randomBytes(32) };
  const sent = outbox.send('pc-1', { key: 's1', text: 'hi', images: [] });
  assert.equal((await waiting).status, 403);
  assert.equal((await sent).status, 504);

  const s = setup({ times: { RESULT_MS: 60 } });
  const w = s.poll();
  const p = s.outbox.send('pc-1', { key: 's1', text: 'hi', images: [] });
  const { id } = (await w).body.messages[0];
  s.hub.machines.set('pc-2', { ...s.hub.machines.get('pc-1'), name: 'pc-2' });
  s.outbox.poll({ ...s.entry, name: 'pc-2' }, { v: PROTOCOL, instance: 'i1', results: [{ id, ok: true }] });
  assert.equal((await p).status, 504);
});

test('the reporter checks messages itself and limits their rate', async () => {
  const got = [];
  const inbox = new Inbox({ reporter: { url: new URL('https://h/ingest') }, deliver: async (k, m) => { got.push([k, m.text]); }, log() {} });
  assert.equal(inbox.url.href, 'https://h/inbox');
  assert.equal((await inbox.handle({ key: 's1', text: '' })).ok, false);
  for (let i = 0; i < 25; i++) await inbox.handle({ key: 's1', text: `m${i}` });
  assert.equal(got.length, 19, 'the refused one counts too');
  const r = await inbox.handle({ key: 's1', text: 'x' });
  assert.match(r.error, /Too many/);
});

test('--accept-messages needs an encrypted hub even with --allow-http', () => {
  assert.equal(messagesUrlOk(ingestUrl('https://hub.test')), true);
  assert.equal(messagesUrlOk(ingestUrl('http://127.0.0.1:4318')), true);
  const url = ingestUrl('http://nas.test:4318', true);
  assert.throws(() => new Reporter({ url, key: 'k', share: 'full', accept: true }), /needs an https/);
  assert.ok(new Reporter({ url, key: 'k', share: 'full' }));
});

/* ---------- end to end ---------- */

function start(env) {
  const no = (n) => path.join(tmp, `no-${n}`);
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, CODEX_HOME: no('codex'), OPENCLAW_STATE_DIR: no('openclaw'), GEMINI_CLI_HOME: no('gemini'), COPILOT_HOME: no('copilot'), XDG_DATA_HOME: no('xdg'), AGENT_HUB_OPEN: '', AGENT_HUB_VIEWER_PASSWORD: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d; });
  child.stderr.on('data', (d) => { child.log += d; });
  return child;
}
async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what()}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('a message typed on the hub reaches the session on the other machine', async () => {
  // A live "Claude session" on the PC: this test process, with a fake messaging socket.
  const pcHome = path.join(tmp, 'pc');
  const sessions = path.join(pcHome, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'hub'));
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\LOCAL\\agent-hub-test-${randomBytes(8).toString('hex')}` : path.join(tmp, 's.sock');
  const got = [];
  const server = net.createServer((c) => { let d = ''; c.on('data', (x) => { d += x; }); c.on('end', () => { got.push(d.trim().split('\n').map((l) => JSON.parse(l))); c.end(); }); });
  await new Promise((r) => server.listen(sock, r));
  after(() => server.close());
  const sessionId = '33333333-2222-3333-4444-555555555555';
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: tmp, status: 'idle', kind: 'interactive', messagingSocketPath: sock }));
  fs.writeFileSync(path.join(sessions, `${process.pid}.${keyHash(sock)}.key`), JSON.stringify({ peerToken: 'a'.repeat(32) }));

  const { key, entry } = newMachineKey('laptop');
  const keys = path.join(tmp, 'keys.json');
  fs.writeFileSync(keys, JSON.stringify({ machines: [{ ...entry, messages: true }] }));
  const hub = start({ CLAUDE_CONFIG_DIR: path.join(tmp, 'hub'), PORT: '0', AGENT_HUB_HUB: '1', AGENT_HUB_KEYS: keys, AGENT_HUB_ALLOW_SEND: '1', AGENT_HUB_INGEST_PORT: '0', AGENT_HUB_INGEST_HOST: '127.0.0.1' });
  const at = await waitFor(() => {
    const ingest = /ingest listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(hub.log)?.[1];
    const web = /running at (http:\/\/127\.0\.0\.1:\d+)/.exec(hub.log)?.[1];
    const code = /#send=([0-9a-f]{64})/.exec(hub.log)?.[1];
    return ingest && web && code && { ingest, web, code };
  }, () => hub.log);
  const pc = start({ CLAUDE_CONFIG_DIR: pcHome, AGENT_HUB_HEADLESS: '1', AGENT_HUB_SHARE: 'metadata', AGENT_HUB_ACCEPT_MESSAGES: '1', AGENT_HUB_REPORT_TO: `http://127.0.0.1:${at.ingest}`, AGENT_HUB_REPORT_KEY: key });

  const list = async () => (await (await fetch(`${at.web}/api/agents`)).json());
  const agent = await waitFor(async () => (await list()).agents.find((a) => a.remote && a.canMessage), () => `${hub.log}\n${pc.log}`);
  assert.equal(agent.key, `laptop:${sessionId}`);

  const post = (p, body, headers = {}) => fetch(at.web + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: at.web, ...headers }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  const msg = { key: agent.key, text: 'hello laptop', images: [PNG.toString('base64')] };
  assert.equal((await post('/api/send', msg)).status, 403, 'no token');
  const { token } = (await post('/api/send/unlock', { code: at.code })).body;
  const sent = await post('/api/send', msg, { 'X-Agent-Hub-Token': token });
  assert.deepEqual(sent, { status: 200, body: { ok: true } }, pc.log);
  const [auth, user] = got[0];
  assert.deepEqual(auth, { type: 'auth', token: 'a'.repeat(32) });
  assert.equal(user.session_id, sessionId);
  const file = /\n- (.+\.png)$/.exec(user.message.content)[1];
  assert.match(user.message.content, /^hello laptop\n\nAttached image/);
  assert.deepEqual(fs.readFileSync(file), PNG);
  fs.rmSync(path.dirname(file), { recursive: true });
  assert.match(pc.log, /the hub sent a message to 33333333/);
  assert.ok(!(pc.log + hub.log).includes('hello laptop'), 'message text is not logged');

  // The ingest port gives nothing without a machine key, and a stolen machine key can't send.
  assert.equal((await fetch(`http://127.0.0.1:${at.ingest}/inbox`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${at.ingest}/api/send`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: '{}' })).status, 404);
  assert.equal((await post('/api/send', { ...msg, key: 'laptop:other' }, { 'X-Agent-Hub-Token': token })).status, 404);

  // Taking "messages" out of the keys file stops it without a restart.
  fs.writeFileSync(keys, JSON.stringify({ machines: [entry] }));
  await waitFor(async () => !(await list()).agents.find((a) => a.remote).canMessage, () => 'the keys file change');
  const refused = await post('/api/send', msg, { 'X-Agent-Hub-Token': token });
  assert.equal(refused.status, 404);
  assert.match(refused.body.error, /keys file/);
  assert.equal(got.length, 1);
});

// A NAS-style hub: only remote browsers, through a proxy that serves https://hub.test.
test('a remote browser sends only from --send-origin with the send password, and only to other machines', async () => {
  const hubHome = path.join(tmp, 'nas');
  const sessions = path.join(hubHome, 'sessions'); // the hub's own live session, which must stay out of reach
  fs.mkdirSync(sessions, { recursive: true });
  const own = '44444444-2222-3333-4444-555555555555';
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: own, cwd: tmp, status: 'idle', kind: 'interactive', messagingSocketPath: 'x' }));
  const { key, entry } = newMachineKey('laptop');
  const env = { CLAUDE_CONFIG_DIR: hubHome, PORT: '0', AGENT_HUB_HUB: '1', AGENT_HUB_MACHINES: JSON.stringify({ machines: [{ ...entry, messages: true }] }), AGENT_HUB_INGEST_PORT: '0', AGENT_HUB_INGEST_HOST: '127.0.0.1',
    AGENT_HUB_ALLOW_SEND: '1', AGENT_HUB_VIEWER_PASSWORD: 'viewer-password', AGENT_HUB_ALLOWED_HOSTS: 'hub.test', AGENT_HUB_SEND_ORIGINS: 'https://hub.test' };
  for (const [bad, why] of [[{}, /send password/], [{ AGENT_HUB_SEND_PASSWORD: 'short' }, /12 characters/], [{ AGENT_HUB_SEND_PASSWORD: 'viewer-password' }, /must differ/],
    [{ AGENT_HUB_SEND_PASSWORD: 'x'.repeat(16), AGENT_HUB_SEND_ORIGINS: 'http://hub.test' }, /https/], [{ AGENT_HUB_SEND_PASSWORD: 'x'.repeat(16), AGENT_HUB_HUB: '' }, /--hub/]]) {
    const c = start({ ...env, ...bad });
    await waitFor(() => c.exitCode != null && why.test(c.log), () => `${why}: ${c.log}`);
    assert.equal(c.exitCode, 1);
  }
  const hub = start({ ...env, HOST: '127.0.0.1', AGENT_HUB_SEND_PASSWORD: 'correct horse battery' });
  const at = await waitFor(() => {
    const ingest = /ingest listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(hub.log)?.[1];
    const web = /running at http:\/\/127\.0\.0\.1:(\d+)/.exec(hub.log)?.[1];
    return ingest && web && { ingest, web };
  }, () => hub.log);
  const ask = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: at.web, path: p, method, headers: { Host: 'hub.test', Origin: 'https://hub.test', 'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from('x:viewer-password').toString('base64')}`, ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; if (p === '/api/stream' && d.includes('\n\n')) { req.destroy(); resolve({ status: 200, init: JSON.parse(/data: (.*)/.exec(d)[1]) }); } });
      res.on('end', () => resolve({ status: res.statusCode, body: d && d.startsWith('{') ? JSON.parse(d) : d }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  const { init } = await ask('GET', '/api/stream');
  assert.deepEqual(init.sendOrigins, ['https://hub.test']);
  assert.ok(init.send);

  const pw = { password: 'correct horse battery' };
  assert.equal((await ask('POST', '/api/send/unlock', pw, { Authorization: '' })).status, 401, 'viewer login comes first');
  for (const Origin of ['http://hub.test', 'https://evil.test', 'null']) assert.equal((await ask('POST', '/api/send/unlock', pw, { Origin })).status, 403, Origin);
  const local = /#send=([0-9a-f]{64})/.exec(hub.log)[1];
  assert.equal((await ask('POST', '/api/send/unlock', { code: local })).status, 403, 'the local link is no use to a remote browser');
  const { token } = (await ask('POST', '/api/send/unlock', pw)).body;
  assert.match(token, /^[0-9a-f]{64}$/);

  const send = (k, headers = {}) => ask('POST', '/api/send', { key: k, text: 'hi' }, { 'X-Agent-Hub-Token': token, ...headers });
  const mine = await send(own);
  assert.equal(mine.status, 403);
  assert.match(mine.body.error, /only message machines that report/);
  assert.equal((await send(own, { Host: `127.0.0.1:${at.web}`, Origin: `http://127.0.0.1:${at.web}` })).status, 403, 'nor is its token any use locally');

  const pcHome = path.join(tmp, 'nas-pc');
  fs.mkdirSync(path.join(pcHome, 'sessions'), { recursive: true });
  const sessionId = '55555555-2222-3333-4444-555555555555';
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\LOCAL\\agent-hub-test-${randomBytes(8).toString('hex')}` : path.join(tmp, 's2.sock');
  let got = '';
  const server = net.createServer((c) => { c.on('data', (x) => { got += x; }); c.on('end', () => c.end()); });
  await new Promise((r) => server.listen(sock, r));
  after(() => server.close());
  fs.writeFileSync(path.join(pcHome, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: tmp, status: 'idle', kind: 'interactive', messagingSocketPath: sock }));
  fs.writeFileSync(path.join(pcHome, 'sessions', `${process.pid}.${keyHash(sock)}.key`), JSON.stringify({ peerToken: 'b'.repeat(32) }));
  const pc = start({ CLAUDE_CONFIG_DIR: pcHome, AGENT_HUB_HEADLESS: '1', AGENT_HUB_ACCEPT_MESSAGES: '1', AGENT_HUB_REPORT_TO: `http://127.0.0.1:${at.ingest}`, AGENT_HUB_REPORT_KEY: key });
  await waitFor(async () => (await ask('GET', '/api/agents')).body.agents.some((a) => a.remote && a.canMessage), () => `${hub.log}\n${pc.log}`);
  assert.deepEqual(await send(`laptop:${sessionId}`), { status: 200, body: { ok: true } });
  assert.match(got, /"content":"hi"/);

  for (let i = 0; i < 4; i++) assert.equal((await ask('POST', '/api/send/unlock', { password: 'nope' })).status, 403);
  assert.equal((await ask('POST', '/api/send/unlock', pw)).status, 429, 'locked after five wrong ones (the code above was the first)');
  for (const secret of ['correct horse', 'viewer-password', token]) assert.ok(!hub.log.includes(secret));
});
