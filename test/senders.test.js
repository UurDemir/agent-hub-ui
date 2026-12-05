// Handing a message to Codex, OpenClaw and opencode sessions. The tools themselves aren't needed:
// their command line / HTTP service is faked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CliCheck, cliEnv, findCli, runCli } from '../server/cli.js';
import { CodexCollector } from '../server/codex.js';
import { OpenClawCollector } from '../server/openclaw.js';
import { OpenCodeCollector, readService } from '../server/opencode.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-senders-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// A "tool" that writes the arguments it got to a file.
const out = path.join(tmp, 'args.json');
const script = path.join(tmp, 'tool.mjs');
fs.writeFileSync(script, `import fs from 'node:fs'; if (process.argv[2] === 'fail') { console.error('secret detail'); process.exit(3); } fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env) }));`);
const ready = { ready: [process.execPath, script], refresh() {} };
const got = () => JSON.parse(fs.readFileSync(out, 'utf8'));
const NASTY = '--help "; $(touch x) %PATH% `id`\n& calc\\';

test('the tool is looked up on absolute PATH entries only; npm shims run through node', () => {
  const bin = path.join(tmp, 'bin');
  const pkg = path.join(bin, 'node_modules', '@openai', 'codex', 'bin');
  fs.mkdirSync(pkg, { recursive: true });
  const entry = path.join('@openai', 'codex', 'bin', 'codex.js');
  assert.equal(findCli('codex', entry, { env: { PATH: bin } }), null);
  fs.writeFileSync(path.join(pkg, 'codex.js'), '');
  fs.writeFileSync(path.join(bin, 'codex.cmd'), '');
  if (process.platform === 'win32') {
    assert.deepEqual(findCli('codex', entry, { env: { Path: `.;${bin}` }, platform: 'win32' }), [process.execPath, path.join(bin, 'node_modules', entry)]);
    fs.writeFileSync(path.join(bin, 'codex.exe'), '');
    assert.deepEqual(findCli('codex', entry, { env: { PATH: bin } }), [path.join(bin, 'codex.exe')]);
  } else {
    fs.writeFileSync(path.join(bin, 'codex'), '');
    assert.deepEqual(findCli('codex', entry, { env: { PATH: `.:${bin}` } }), [path.join(bin, 'codex')]);
  }
  assert.deepEqual(Object.keys(cliEnv({ PATH: 'x', AGENT_HUB_REPORT_KEY: 'k', agent_hub_viewer_password: 'p' })), ['PATH']);
});

test('only a version that can take messages counts', async () => {
  const check = (v) => new CliCheck({ name: 'codex', min: [0, 150, 0], find: () => ['codex'], run: async () => v });
  for (const [v, ok] of [['codex-cli 0.150.0', true], ['codex-cli 0.173.0', true], ['codex-cli 1.0.0', true], ['codex-cli 0.148.9', false], ['?', false]]) {
    const c = check(v);
    await c.refresh();
    assert.equal(!!c.ready, ok, v);
  }
});

test('a failing tool\'s own words stay out of the error a hub gets', async () => {
  await assert.rejects(runCli([process.execPath, script], ['fail'], { name: 'Codex' }), (e) => {
    assert.equal(e.message, 'Codex could not take the message (exit code 3).');
    assert.equal(e.detail, 'secret detail');
    return true;
  });
});

test('Codex: codex queue gets the text as one argument', async () => {
  const id = '019ac5e2-0000-7000-8000-00000000a001';
  const c = new CodexCollector({ sender: ready });
  c.threads.set(id, { id, live: true });
  await c.message(`codex:${id}`, { text: NASTY, images: [] });
  assert.deepEqual(got().args, ['queue', '--thread', id, `--message=${NASTY}`]);
  c.threads.get(id).live = false;
  await assert.rejects(c.message(`codex:${id}`, { text: 'x', images: [] }), { status: 404 });
  await assert.rejects(new CodexCollector().message(`codex:${id}`, { text: 'x', images: [] }), { status: 404 });
});

test('OpenClaw: chat.send without delivery to the chat channel', async () => {
  const c = new OpenClawCollector({ sender: ready });
  c.gatewayUp = true;
  c.sessions.set('main\nagent:main:whatsapp:1', { id: 'x', agentId: 'main', sessionKey: 'agent:main:whatsapp:1', sessionId: 'sid', parentKey: null });
  await c.message('openclaw:sid', { text: NASTY, images: [] });
  const { args } = got();
  assert.deepEqual(args.slice(0, 4), ['gateway', 'call', 'chat.send', '--json']);
  const p = JSON.parse(args[4].slice('--params='.length));
  assert.deepEqual({ ...p, idempotencyKey: '' }, { sessionKey: 'agent:main:whatsapp:1', message: NASTY, idempotencyKey: '', deliver: false });
  c.gatewayUp = false;
  await assert.rejects(c.message('openclaw:sid', { text: 'x', images: [] }), { status: 404 });
});

test('opencode 2.x: the prompt goes to the registered loopback service', async () => {
  const seen = [];
  let pid = process.pid;
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: b && JSON.parse(b) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/api/info' ? { pid, version: '2.4.4' } : { data: {} }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  const reg = (o = {}) => fs.writeFileSync(path.join(tmp, 'service.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, version: '2.4.4', password: 'pw', ...o }));
  const db = path.join('x', 'opencode.db');
  assert.equal(readService(tmp, db), null);
  for (const bad of [{ url: 'http://10.0.0.5:1' }, { url: 'http://127.0.0.1.evil.test:1' }, { url: 'https://127.0.0.1:1' }, { pid: 0 }, { pid: '1' }]) { reg(bad); assert.equal(readService(tmp, db), null, JSON.stringify(bad)); }
  reg();
  assert.equal(readService(tmp, path.join('x', 'opencode-beta2.db')), null, 'another channel');

  const c = new OpenCodeCollector({ stateDir: tmp });
  c.up = true;
  const s = { id: 'ses_1', file: db, schema: 'v2', row: { time_updated: Date.now() }, updatedAt: Date.now(), tr: { pending: new Map(), lastAt: Date.now() } };
  c.sessions.set(s.id, s);
  await c.message('opencode:ses_1', { text: 'hello', images: [PNG] });
  assert.deepEqual(seen.at(-1), { url: '/api/session/ses_1/prompt', auth: `Basic ${Buffer.from('opencode:pw').toString('base64')}`,
    body: { text: 'hello', delivery: 'queue', files: [{ uri: `data:image/png;base64,${PNG}`, name: 'image-1.png' }] } });

  const before = seen.length;
  pid = 1; // something else answers on that port
  await assert.rejects(c.message('opencode:ses_1', { text: 'x', images: [] }), /did not answer as expected/);
  assert.deepEqual(seen.slice(before).map((x) => x.url), ['/api/info']);
  s.schema = 'v1';
  await assert.rejects(c.message('opencode:ses_1', { text: 'x', images: [] }), { status: 404 });
});

test('opencode 2.x: opencode.db is also the prod channel\'s, which registers as service-prod.json', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'oc-prod-'));
  // Two services: the latest channel's doesn't know the session, the prod channel's does.
  const serve = (has) => new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push(req.url);
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/info') return res.end(JSON.stringify({ pid: process.pid }));
        res.statusCode = has ? 200 : 404;
        res.end(JSON.stringify(has ? { data: {} } : { error: 'SessionNotFound' }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` }));
  });
  const [latest, prod] = await Promise.all([serve(false), serve(true)]);
  after(() => { latest.server.close(); prod.server.close(); });
  const db = path.join('x', 'opencode.db');
  fs.writeFileSync(path.join(dir, 'service-prod.json'), JSON.stringify({ url: prod.url, pid: process.pid }));
  assert.equal(readService(dir, db)?.url, prod.url, 'found without a service.json');
  assert.equal(readService(dir, path.join('x', 'opencode-beta2.db')), null, 'a channel database only has its own registration');
  fs.writeFileSync(path.join(dir, 'service.json'), JSON.stringify({ url: latest.url, pid: process.pid }));

  const c = new OpenCodeCollector({ stateDir: dir });
  c.up = true;
  c.sessions.set('ses_2', { id: 'ses_2', file: db, schema: 'v2', row: { time_updated: Date.now() }, updatedAt: Date.now(), tr: { pending: new Map(), lastAt: Date.now() } });
  await c.message('opencode:ses_2', { text: 'hello', images: [] });
  assert.deepEqual(latest.seen, ['/api/info', '/api/session/ses_2/prompt']);
  assert.deepEqual(prod.seen, ['/api/info', '/api/session/ses_2/prompt']);
});
