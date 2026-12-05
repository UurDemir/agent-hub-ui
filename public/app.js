'use strict';

const CATS = ['read', 'edit', 'run', 'web', 'agent', 'mcp', 'plan', 'ask', 'other'];
const CAT_NAMES = { read: 'Read / search', edit: 'Edit', run: 'Shell', web: 'Web', agent: 'Subagent', mcp: 'MCP', plan: 'Plan', ask: 'Ask', other: 'Other' };
const STATUS_LABEL = { working: 'WORKING', waiting: 'NEEDS YOU', idle: 'IDLE', offline: 'ENDED', done: 'DONE' };
const STATUS_ORDER = { waiting: 0, working: 1, idle: 2, done: 3, offline: 4 };
const MAX_EVENTS = 600;

const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const CAT_COLOR = Object.fromEntries(CATS.map((c) => [c, cssVar('--c-' + c)]));
const COLOR = { error: cssVar('--c-error'), working: cssVar('--working'), text: cssVar('--text') };

const store = {
  get: (k, d) => { try { return localStorage.getItem('hub.' + k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('hub.' + k, v); } catch { /* storage unavailable */ } },
};

const state = {
  agents: [],                // shown agents (all, or one machine's in hub mode)
  allAgents: [],
  others: [],
  machines: null,            // hub mode: [{ id, name, online, share, … }]; '@local' is this PC
  machine: store.get('machine', ''), // machine filter, '' = all
  reporting: null,           // this PC reports to a hub: { to, share, state, error }
  host: '',
  projectsOn: true,          // false for viewers coming through a proxy or the network
  byKey: new Map(),          // agent or subagent key -> summary (subagents get .parent)
  events: new Map(),         // key -> events[]
  seen: new Map(),           // key -> Set(event id)
  tools: new Map(),          // toolId -> tool event (results attach to it)
  expanded: new Set(),
  prevStatus: new Map(),
  selected: store.get('sel', null),
  rangeMin: Number(store.get('range', 10)),
  showEnded: store.get('ended', '0') === '1',
  notify: store.get('notify', '0') === '1' && 'Notification' in window && Notification.permission === 'granted',
  laneKeys: '',
  detailKey: null,
  sendEpoch: null,           // id of the server run when it was started with --allow-send, else null
  sendToken: null,           // this tab's send token, once unlocked
  unlockError: '',
  sendOrigins: null,         // remote viewer of a hub that allows sending: https addresses it works from
};

// --allow-send: the CLI opens (or prints) a one-use link with #send=<code>. Take the code out of the
// address bar before the router sees it; the tab trades it for its own token once connected.
// The token lives in sessionStorage, so it survives reloads of this tab only.
let unlockCode = null;
function takeUnlockCode() {
  const code = location.hash.match(/^#send=([0-9a-f]{64})$/)?.[1];
  if (!code) return false;
  unlockCode = code;
  history.replaceState(null, '', location.pathname + location.search + '#/');
  return true;
}
takeUnlockCode();
// A link pasted into an open dashboard tab only changes the hash. This listener runs before the
// router's (projects.js loads later), so the router then sees the cleaned-up '#/'.
window.addEventListener('hashchange', () => {
  if (takeUnlockCode() && state.sendEpoch && !state.sendToken) unlockSending();
});
const tabSend = {
  get: () => { try { return JSON.parse(sessionStorage.getItem('hub.send')); } catch { return null; } },
  set: (v) => { try { sessionStorage.setItem('hub.send', JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

// With the one-use code from the link or, for a remote browser, the send password.
async function unlockSending(password) {
  const code = unlockCode;
  unlockCode = null;
  try {
    const r = await fetch('/api/send/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(password ? { password } : { code }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    tabSend.set({ token: d.token, epoch: d.epoch });
    state.sendToken = d.epoch === state.sendEpoch ? d.token : null;
    state.unlockError = '';
  } catch (e) {
    state.unlockError = e.message;
  }
  for (const host of document.querySelectorAll('#compose, #fl-compose')) delete host.dataset.sig;
  renderDetail();
  renderCanvas();
}

const $ = (s) => document.querySelector(s);
// Who wrote a prompt: you, you through Agent Hub's message box, another session, or a subagent's task.
// `a` is the agent or subagent; on a hub, prompts typed on another machine are a USER's.
// Which tool runs an agent: Claude Code sessions have no kind or a Claude Code one (bg, interactive…).
const TOOL_KINDS = { codex: 'CODEX', openclaw: 'OPENCLAW', gemini: 'GEMINI', copilot: 'COPILOT', opencode: 'OPENCODE' };
const toolKind = (a) => (Object.hasOwn(TOOL_KINDS, (a.parent || a).kind) ? (a.parent || a).kind : null);
const isOtherTool = (a) => !!toolKind(a); // not Claude Code: no Projects page for its folder
const agentWho = (a) => TOOL_KINDS[toolKind(a)] || 'CLAUDE';
const kindTag = (a) => (toolKind(a) ? `<span class="tag">${toolKind(a)}</span>` : a.kind === 'bg' ? '<span class="tag">background</span>' : '');
const promptWho = (e, a) => (a.parent ? 'TASK' : e.from === 'agent-hub' ? 'YOU · HUB' : e.from ? 'SESSION' : a.remote ? 'USER' : 'YOU');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtDur(ms) {
  if (ms == null || !isFinite(ms)) return '';
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const fmtMs = (ms) => (ms == null ? '' : ms < 1000 ? `${ms}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : fmtDur(ms));
const fmtK = (n) => (!n ? '0' : n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`);
const fmtBytes = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '#');
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function shortModel(m) {
  const x = /claude-(\w+)-(\d+)-(\d+)/.exec(m || '');
  return x ? `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}` : (m || '—');
}
// Hub mode: which machine an agent runs on. Agents of this PC have no `machine`.
const machineOf = (a) => (a.parent ? a.parent : a).machine || '@local';
const machineName = (a) => (a.parent ? a.parent : a).machine || state.host;
function nowText(a) {
  if (a.status === 'waiting' && a.waitingFor) return a.waitingFor;
  const n = a.now || {};
  if (n.cat === 'mcp') return [n.label, n.summary].filter(Boolean).join(' · ');
  return n.summary || (n.label && n.verb !== 'Thinking' ? n.label : '') || '';
}

/* ---------------- data ---------------- */

function addEvents(key, events) {
  let arr = state.events.get(key);
  let seen = state.seen.get(key);
  if (!arr) { arr = []; seen = new Set(); state.events.set(key, arr); state.seen.set(key, seen); }
  for (const e of events) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    if (e.kind === 'result') {
      const tool = state.tools.get(e.toolId);
      if (tool) tool.result = e;
      continue;
    }
    if (e.kind === 'tool') state.tools.set(e.toolId, e);
    arr.push(e);
  }
  if (arr.length > MAX_EVENTS) {
    for (const e of arr.splice(0, arr.length - MAX_EVENTS)) {
      seen.delete(e.id);
      if (e.kind === 'tool') state.tools.delete(e.toolId);
    }
  }
}

function setAgents(agents) {
  agents.sort((a, b) => (STATUS_ORDER[a.status] - STATUS_ORDER[b.status]) || (b.lastAt - a.lastAt));
  state.allAgents = agents;
  // Filtering by machine only hides cards; every agent stays in byKey so its events are kept.
  state.agents = state.machines && state.machine ? agents.filter((a) => machineOf(a) === state.machine) : agents;
  state.byKey = new Map();
  for (const a of agents) {
    state.byKey.set(a.key, a);
    noteContext(a);
    for (const s of a.subagents) { s.parent = a; s.name = s.type; state.byKey.set(s.key, s); }
  }
  for (const k of [...state.events.keys()]) {
    if (!state.byKey.has(k)) { state.events.delete(k); state.seen.delete(k); }
  }
  for (const k of [...state.ctxHist.keys()]) if (!state.byKey.has(k)) state.ctxHist.delete(k);
  for (const a of agents) {
    const prev = state.prevStatus.get(a.key);
    if (prev === 'working' && (a.status === 'idle' || a.status === 'waiting')) {
      notify(`${a.name} ${a.status === 'waiting' ? 'needs you' : 'finished'}`, a.now?.summary || a.lastSay?.text || '');
    }
    state.prevStatus.set(a.key, a.status);
  }
  const shown = state.byKey.get(state.selected);
  if (!shown || !state.agents.includes(shown.parent || shown)) {
    state.selected = state.agents.find((a) => a.status === 'working')?.key || state.agents[0]?.key || null;
  }
  renderAll();
}

function setMachines(machines) {
  state.machines = machines;
  if (state.machine && !machines?.some((m) => m.id === state.machine)) state.machine = '';
  renderMachines();
}

function pickMachine(id) {
  state.machine = id;
  store.set('machine', id);
  setAgents(state.allAgents);
  renderMachines();
  renderOthers();
}

/* ---------------- header ---------------- */

function renderCounters() {
  const live = state.agents.filter((a) => a.live);
  const count = (s) => live.filter((a) => a.status === s).length;
  const subs = live.flatMap((a) => a.subagents).filter((s) => s.status === 'working').length;
  const waiting = count('waiting');
  $('#counters').innerHTML = `
    <span class="ctr working"><b>${count('working')}</b> working</span>
    <span class="ctr waiting ${waiting ? 'hot' : ''}"><b>${waiting}</b> need you</span>
    <span class="ctr"><b>${count('idle')}</b> idle</span>
    <span class="ctr"><b>${subs}</b> subagents active</span>
    <span class="ctr"><b>${visibleOthers().length}</b> other tools</span>
    ${typeof BUDGET !== 'undefined' && BUDGET.usd && BUDGET.today != null ? `<a class="ctr budget ${BUDGET.today >= BUDGET.usd ? 'over' : ''}" href="#/usage" title="Today's estimated cost against your daily budget"><b>${esc(fmtUsd(BUDGET.today))}</b> of ${esc(fmtUsd(BUDGET.usd))} today</a>` : ''}`;
  const w = count('working');
  document.title = `${waiting ? '⚠ ' : ''}${w ? `(${w}) ` : ''}Agent Hub`;
}

function setConn(on, host) {
  $('#conn').classList.toggle('on', on);
  $('#conn span').textContent = on ? 'live' : 'reconnecting';
  if (host) state.host = host;
  renderHost();
}

function renderHost() {
  const ms = state.machines;
  $('#host').textContent = ms
    ? `${state.host} · hub · ${ms.filter((m) => m.online).length}/${ms.length} machines online`
    : state.host || 'connecting…';
}

/* ---------------- hub: machines and reporting ---------------- */

const NOT_SHARED = '(not shared by that machine)';
const SHARE_NOTE = {
  metadata: 'Shared at the metadata level: no prompts, replies, titles or tool details leave that machine.',
  activity: 'Shared at the activity level: tool summaries and plans, but no prompts, replies or tool output.',
};

function renderMachines() {
  const ms = state.machines;
  const pick = $('#machine-pick');
  pick.hidden = !ms;
  $('#tabs a[data-view=machines]').hidden = !ms;
  $('#machines-h').hidden = !ms;
  $('#machines').hidden = !ms;
  $('#others-h').textContent = ms ? 'Other AI tools' : 'Other AI tools on this PC';
  renderHost();
  if (!ms) return;
  const options = `<option value="">All machines</option>${ms.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}${m.local ? ' (this PC)' : m.online ? '' : ' (offline)'}</option>`).join('')}`;
  if (pick._html !== options) { pick.innerHTML = options; pick._html = options; }
  pick.value = state.machine;
  const liveOn = (id) => state.allAgents.filter((a) => a.live && machineOf(a) === id).length;
  $('#machines').innerHTML = ms.map((m) => `
    <div class="other machine ${state.machine === m.id ? 'on' : ''}" data-machine="${esc(m.id)}" title="${esc(m.local ? 'This PC' : `${m.host || ''} · agent-hub-ui ${m.version || '?'}`)}">
      <span class="dot ${!m.online ? '' : liveOn(m.id) ? 's-working' : 's-idle'}"></span>
      <div><div class="nm">${esc(m.name)}${m.local ? ' <span class="tag">this PC</span>' : ''}${m.outdated ? ` <span class="tag warn" title="This machine runs agent-hub-ui ${esc(m.version || '(unknown version)')}. Update it: older reporters can't let this hub keep prompt text out of names and tool summaries when it lowers their sharing level.">update</span>` : ''}</div>
      <div class="m">${liveOn(m.id)} running${m.local ? '' : ` · ${esc(m.share || '')}${m.messages ? ' · messages' : ''}`}${m.online ? '' : ` · offline, last seen <span data-since="${Number(m.lastSeen) || 0}"></span> ago`}</div></div>
    </div>`).join('');
}

function renderReporting() {
  const r = state.reporting;
  const el = $('#reporting');
  el.hidden = !r;
  if (!r) return;
  el.className = `reporting ${r.state === 'ok' ? 'ok' : r.state === 'error' ? 'err' : ''}`;
  el.textContent = `Reporting to ${r.to.replace(/^https?:\/\//, '')} · ${r.share}${r.accept ? ' · accepts messages' : ''}`;
  el.title = r.state === 'error' ? r.error : `This PC sends its agents' activity to a hub at the "${r.share}" level.${r.accept ? ' That hub may send messages to sessions here.' : ''}`;
}

function visibleOthers() {
  return state.machines && state.machine ? state.others.filter((o) => (o.machine || '@local') === state.machine) : state.others;
}

/* ---------------- cards ---------------- */

function cardHTML(a) {
  const n = a.now || {};
  const subs = a.subagents.filter((s) => s.status === 'working' || Date.now() - s.lastAt < 30 * 60e3);
  return `
  <article class="card s-${a.status} ${a.key === state.selected ? 'sel' : ''}" data-key="${esc(a.key)}">
    <div class="card-top">
      <span class="dot"></span><span class="status">${STATUS_LABEL[a.status] || a.status}</span>
      ${kindTag(a)}
      ${state.clashes?.has(a.key) ? `<span class="tag warn" title="${esc(clashTip(state.clashes.get(a.key)))}">same file</span>` : ''}
      ${isQuiet(a) ? `<span class="tag warn" title="Still working, but nothing new for ${Math.round((Date.now() - a.lastAt) / 60e3)} minutes: hung, waiting on something, or a long command">quiet</span>` : ''}
      <span class="spacer"></span>
      <span title="Last activity">${a.lastAt ? `<span data-since="${a.lastAt}"></span> ago` : ''}</span>
    </div>
    <h3 title="${esc(a.title || a.name)}">${esc(a.name)}</h3>
    <div class="where">${state.machines ? `<span class="machine" title="Machine">⌂ ${esc(machineName(a))}</span>` : ''}<span title="${esc(a.cwd)}">${esc(a.project || '—')}</span>${a.branch ? `<span class="branch">⎇ ${esc(a.branch)}</span>` : ''}</div>
    <div class="now c-${n.cat || 'other'}">
      <span class="verb">${esc(n.verb || '')}</span>
      <span class="what" title="${esc(nowText(a))}">${esc(nowText(a))}</span>
      ${a.status === 'working' && n.since ? `<span class="timer" data-since="${n.since}"></span>` : ''}
    </div>
    ${a.status !== 'working' && a.lastPrompt ? `<p class="latest">› ${esc(a.lastPrompt)}</p>` : ''}
    ${subs.length ? `<div class="chips">${subs.map((s) => `<span class="chip-sub s-${s.status}" title="${esc(s.description)}"><span class="dot"></span>${esc(s.type)}</span>`).join('')}</div>` : ''}
    <footer class="stats">
      <span><b>${shortModel(a.model)}</b></span>
      <span>ctx <b>${fmtK(a.context)}</b></span>
      <span>out <b>${fmtK(a.outTokens)}</b></span>
      <span><b>${a.toolCount}</b> tools</span>
      ${a.pid ? `<span>pid <b>${a.pid}</b></span>` : ''}
    </footer>
  </article>`;
}

// Same-file warning: two running agents on one machine that edited the same file in the last 30
// minutes, which is how parallel agents undo each other's work. Paths come from their edit tool calls
// (shared from the activity level up, so a machine at metadata takes no part).
const CLASH_MS = 30 * 60e3;
function editedPaths(a) {
  const since = Date.now() - CLASH_MS;
  const evs = [...state.events].filter(([k]) => k === a.key || k.startsWith(`${a.key}/`)).flatMap(([, list]) => list).filter((e) => e.t >= since);
  return changedFiles(evs).map((f) => f.path);
}
function normPath(p, cwd) {
  let s = String(p).trim();
  if (!/^([a-zA-Z]:)?[\\/]/.test(s) && cwd) s = `${cwd}/${s}`;
  const win = /^[a-zA-Z]:/.test(s) || s.includes('\\');
  s = s.replace(/\\/g, '/').replace(/\/(\.\/)+/g, '/').replace(/\/{2,}/g, '/');
  return win ? s.toLowerCase() : s;
}
function computeClashes() {
  const owners = new Map(); // "<machine>|<path>" -> [{ a, path }]
  for (const a of state.allAgents) {
    if (a.parent || !a.live || a.status === 'offline') continue;
    for (const p of new Set(editedPaths(a))) {
      const id = `${machineOf(a)}|${normPath(p, a.cwd)}`;
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id).push({ a, path: p });
    }
  }
  const out = new Map(); // agent key -> [{ id, path, with: [names] }]
  for (const [id, list] of owners) {
    if (list.length < 2) continue;
    for (const x of list) {
      if (!out.has(x.a.key)) out.set(x.a.key, []);
      out.get(x.a.key).push({ id, path: x.path, with: list.filter((y) => y !== x).map((y) => y.a.name) });
    }
  }
  return out;
}
const clashTip = (list) => list.map((c) => `${c.path}, also edited by ${c.with.join(', ')}`).join('\n');
let clashIds = new Set();
function checkClashes() {
  state.clashes = computeClashes();
  const ids = new Set([...state.clashes.values()].flat().map((c) => c.id));
  for (const c of [...state.clashes.values()].flat()) {
    if (!clashIds.has(c.id)) { notify('Two agents are editing the same file', `${c.path}: ${c.with.join(', ')}`); clashIds.add(c.id); }
  }
  clashIds = ids;
}

// Working, but nothing new for 15 minutes (the same rule as --notify-on quiet).
const QUIET_MS = 15 * 60e3;
const isQuiet = (a) => a.status === 'working' && Number(a.lastAt) > 0 && Date.now() - a.lastAt >= QUIET_MS;
// A quiet session sends no updates, so look again now and then.
setInterval(() => { if (state.agents.some(isQuiet)) renderCards(); }, 30e3);

function renderCards() {
  checkClashes();
  const live = state.agents.filter((a) => a.live);
  const ended = state.agents.filter((a) => !a.live);
  $('#cards').innerHTML = live.length ? live.map(cardHTML).join('') : '<div class="others"><span class="none">No agent sessions are running right now.</span></div>';
  $('#recent').innerHTML = ended.map(cardHTML).join('');
  $('#recent-h').hidden = !ended.length;
  $('#floor-count').textContent = `${live.length} running`;
}

function pulse(key) {
  const top = key.split('/')[0];
  const el = document.querySelector(`.card[data-key="${CSS.escape(top)}"]`);
  if (!el) return;
  el.classList.remove('pulse');
  void el.offsetWidth;
  el.classList.add('pulse');
}

function renderOthers() {
  const others = visibleOthers();
  $('#others').innerHTML = others.length
    ? others.map((o) => `
      <div class="other" title="${esc(o.cmd)}">
        <span class="dot s-idle"></span>
        <div><div class="nm">${esc(o.label)}${state.machines ? ` <span class="tag">${esc(o.machine || state.host)}</span>` : ''}</div>
        <div class="m">${o.pids.length} process${o.pids.length > 1 ? 'es' : ''} · ${fmtBytes(o.memory)}${o.startedAt ? ` · up <span data-since="${o.startedAt}"></span>` : ''}</div></div>
      </div>`).join('')
    : '<span class="none">None running. Watching for Cursor, Windsurf, Copilot CLI, Codex CLI, OpenClaw, Gemini CLI, Aider, opencode, Goose, Claude Desktop, Ollama and LM Studio.</span>';
}

/* ---------------- swimlanes ---------------- */

function laneRows() {
  const winStart = Date.now() - state.rangeMin * 60e3;
  const active = (key) => (state.events.get(key) || []).some((e) => e.t >= winStart);
  const rows = [];
  for (const a of state.agents) {
    if (!a.live && (!active(a.key) || (!state.showEnded && a.key !== state.selected))) continue;
    rows.push({ key: a.key, a, sub: false });
    for (const s of a.subagents) {
      if (s.status === 'working' || active(s.key)) rows.push({ key: s.key, a: s, sub: true });
    }
  }
  return rows;
}

function renderLanes() {
  const rows = laneRows();
  const keys = rows.map((r) => r.key).join('|');
  const host = $('#lanes');
  if (keys !== state.laneKeys) {
    state.laneKeys = keys;
    host.innerHTML = rows.length ? rows.map((r) => `
      <div class="lane ${r.sub ? 'sub' : ''}" data-key="${esc(r.key)}">
        <div class="lane-label"><span class="dot"></span><div class="lane-text"><div class="lane-name"></div><div class="lane-now"></div></div></div>
        <canvas></canvas>
      </div>`).join('') : '<div class="none">No live agents in this window.</div>';
  }
  for (const r of rows) {
    const el = host.querySelector(`.lane[data-key="${CSS.escape(r.key)}"]`);
    if (!el) continue;
    el.classList.toggle('sel', r.key === state.selected);
    el.querySelector('.dot').className = `dot s-${r.a.status}`;
    el.querySelector('.lane-name').textContent = r.sub
      ? `${r.a.type}${r.a.description ? ' · ' + r.a.description : ''}`
      : `${state.machines ? `${machineName(r.a)} · ` : ''}${r.a.name}`;
    const n = r.a.now || {};
    el.querySelector('.lane-now').textContent = `${n.verb || ''} ${nowText(r.a)}`.trim();
  }
}

function renderAxis() {
  const win = state.rangeMin * 60e3;
  const n = 5;
  const labels = [];
  for (let i = 0; i <= n; i++) {
    const left = (i / n) * 100;
    labels.push(`<span style="left:${left}%">${i === n ? 'now' : '-' + fmtDur(Math.round((win * (1 - i / n)) / 1000) * 1000).replace(/ 00s| 00m/, '')}</span>`);
  }
  $('#axis').innerHTML = `<div></div><div class="ticks">${labels.join('')}</div>`;
}

function drawLanes() {
  const now = Date.now();
  const win = state.rangeMin * 60e3;
  const t0 = now - win;
  const step = win <= 2 * 60e3 ? 15e3 : win <= 10 * 60e3 ? 60e3 : win <= 30 * 60e3 ? 5 * 60e3 : 15 * 60e3;
  for (const lane of document.querySelectorAll('.lane')) {
    const cv = lane.querySelector('canvas');
    const agent = state.byKey.get(lane.dataset.key);
    if (!cv || !agent) continue;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const X = (t) => ((t - t0) / win) * w;

    g.fillStyle = 'rgba(255,255,255,0.035)';
    for (let t = Math.ceil(t0 / step) * step; t < now; t += step) g.fillRect(Math.round(X(t)), 0, 1, h);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(0, Math.round(h / 2), w, 1);

    const working = agent.status === 'working';
    const hits = [];
    for (const e of state.events.get(lane.dataset.key) || []) {
      if (e.kind === 'tool') {
        const end = e.result ? e.t + Math.max(e.result.ms || 0, 0) : working ? now : e.t;
        if (end < t0) continue;
        const x0 = X(e.t);
        const x1 = Math.max(x0 + 3, X(end));
        g.globalAlpha = e.result ? 0.9 : 1;
        g.fillStyle = CAT_COLOR[e.cat] || CAT_COLOR.other;
        if (!e.result && working) { g.shadowColor = g.fillStyle; g.shadowBlur = 10; }
        g.beginPath();
        g.roundRect(x0, 8, x1 - x0, h - 16, 2);
        g.fill();
        g.shadowBlur = 0;
        if (e.result && !e.result.ok) { g.fillStyle = COLOR.error; g.fillRect(x0, 2, Math.max(3, x1 - x0), 4); }
        g.globalAlpha = 1;
        hits.push({ x0, x1, e });
      } else if (e.t >= t0 && (e.kind === 'prompt' || e.kind === 'say')) {
        const x = X(e.t);
        if (e.kind === 'prompt') {
          g.fillStyle = COLOR.text;
          g.fillRect(x - 0.75, 0, 1.5, h);
          g.beginPath(); g.moveTo(x - 4, 0); g.lineTo(x + 4, 0); g.lineTo(x, 5); g.fill();
        } else {
          g.fillStyle = 'rgba(219,226,236,.6)';
          g.beginPath(); g.arc(x, h - 3.5, 2.2, 0, Math.PI * 2); g.fill();
        }
        hits.push({ x0: x - 3, x1: x + 3, e });
      }
    }
    if (working) {
      g.globalAlpha = 0.45 + 0.45 * Math.sin(now / 250);
      g.fillStyle = COLOR.working;
      g.fillRect(w - 2, 0, 2, h);
      g.globalAlpha = 1;
    }
    cv._hits = hits;
  }
}

function laneTip(ev) {
  const cv = ev.target;
  const tip = $('#tip');
  if (!(cv instanceof HTMLCanvasElement) || !cv._hits) { tip.hidden = true; return; }
  const x = ev.offsetX;
  const hit = [...cv._hits].reverse().find((h) => x >= h.x0 - 2 && x <= h.x1 + 2);
  if (!hit) { tip.hidden = true; return; }
  const e = hit.e;
  if (e.kind === 'tool') {
    const r = e.result;
    const st = r ? `${r.ok ? 'done' : 'failed'} in ${fmtMs(r.ms)}` : 'running';
    tip.innerHTML = `<b style="color:${CAT_COLOR[e.cat]}">${esc(e.label)}</b> ${esc(e.summary)}<div class="m">${fmtTime(e.t)} · ${st}</div>`;
  } else {
    tip.innerHTML = `<b>${e.kind === 'prompt' ? promptWho(e, state.byKey.get(cv.parentElement?.dataset.key) || {}) : 'Agent'}</b> ${esc(e.text.slice(0, 220))}<div class="m">${fmtTime(e.t)}</div>`;
  }
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = `${Math.min(ev.clientX + 14, innerWidth - r.width - 10)}px`;
  tip.style.top = `${ev.clientY + 16}px`;
}

/* ---------------- detail ---------------- */

function detailHeadHTML(a) {
  const n = a.now || {};
  const isSub = !!a.parent;
  const kv = (k, v, title) => (v ? `<dt>${k}</dt><dd title="${esc(title ?? v)}">${esc(v)}</dd>` : '');
  let html = `<div class="d-head s-${a.status}">`;
  if (isSub) html += `<button class="back" data-select="${esc(a.parent.key)}">← ${esc(a.parent.name)}</button>`;
  html += `
    <div class="card-top">
      <span class="dot"></span><span class="status">${STATUS_LABEL[a.status] || a.status}</span>
      ${isSub ? '<span class="tag">subagent</span>' : kindTag(a)}
    </div>
    <h3>${esc(isSub ? a.type : a.name)}</h3>
    ${isSub && a.description ? `<div class="d-title">${esc(a.description)}</div>` : ''}
    ${!isSub && a.title && a.title !== a.name ? `<div class="d-title">${esc(a.title)}</div>` : ''}
    <div class="now c-${n.cat || 'other'}">
      <span class="verb">${esc(n.verb || '')}</span>
      <span class="what" title="${esc(nowText(a))}">${esc(nowText(a))}</span>
      ${a.status === 'working' && n.since ? `<span class="timer" data-since="${n.since}"></span>` : ''}
    </div>
    <dl class="kv">
      ${!isSub && state.machines ? kv('Machine', machineName(a)) : ''}
      ${isSub || !a.cwd || a.remote || isOtherTool(a) || !state.projectsOn ? '' : `<dt>Folder</dt><dd title="${esc(a.cwd)}"><a href="#/projects/${encodeURIComponent(a.cwd.replace(/[^a-zA-Z0-9]/g, '-'))}">${esc(a.cwd)}</a></dd>`}
      ${!isSub && (a.remote || isOtherTool(a) || !state.projectsOn) ? kv('Folder', a.cwd || a.project) : ''}
      ${isSub ? '' : kv('Branch', a.branch)}
      ${kv('Model', a.model)}
      <dt>Output</dt><dd>${fmtK(a.outTokens)} tokens · ${a.toolCount} tool calls</dd>
      ${a.startedAt ? `<dt>Started</dt><dd>${fmtTime(a.startedAt)} · <span data-since="${a.startedAt}"></span> ago</dd>` : ''}
      ${!isSub && a.pid ? kv('Process', `pid ${a.pid}${a.version ? ' · v' + a.version : ''}`) : ''}
      ${!isSub ? kv('Session', a.sessionId) : ''}
    </dl>
    ${(a.parent || a).remote && SHARE_NOTE[(a.parent || a).share] ? `<div class="share-note">${esc(SHARE_NOTE[(a.parent || a).share])}</div>` : ''}
    ${!a.parent && state.clashes?.has(a.key) ? `<div class="clash-note"><b>Same file as another agent.</b> ${state.clashes.get(a.key).map((c) => `<div><code>${esc(c.path)}</code> · also ${esc(c.with.join(', '))}</div>`).join('')}</div>` : ''}
    ${!isSub && a.prs?.length ? `<div class="chips">${a.prs.map((p) => `<a class="chip-sub" href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener">PR #${esc(p.number)}</a>`).join('')}</div>` : ''}
  </div>`;
  // The message box goes between the header and the sections below (renderDetail()).
  const head = html;
  html = '';

  if (!isSub && a.job && (a.job.detail || a.job.fan?.length)) {
    html += `<div class="d-section"><h4>Background job · ${esc(a.job.state || '')}</h4>
      ${a.job.detail ? `<div style="font-size:13px">${esc(a.job.detail)}</div>` : ''}
      ${a.job.fan?.length ? `<div class="bg-tasks" style="margin-top:6px">${a.job.fan.map((f) => `<div title="${esc(f.label)}">▸ ${esc(f.kind)}: ${esc(f.label)} · <span data-since="${Number(f.startedAt) || 0}"></span></div>`).join('')}</div>` : ''}
    </div>`;
  }
  if (!isSub && a.todos?.length) {
    const done = a.todos.filter((t) => t.status === 'completed').length;
    html += `<div class="d-section"><h4>Plan · ${done}/${a.todos.length}</h4><ul class="todos">
      ${a.todos.map((t) => `<li class="${esc(t.status)}">${esc(t.content)}</li>`).join('')}</ul></div>`;
  }
  if (!isSub && a.subagents.length) {
    html += `<div class="d-section"><h4>Subagents</h4><div class="sub-list">
      ${a.subagents.map((s) => `
        <div class="sub-row s-${s.status}" data-select="${esc(s.key)}">
          <span class="dot"></span><span>${esc(s.type)}</span>
          <span style="color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.description)}</span>
          <span class="m">${s.status === 'working' ? esc(s.now?.verb || '') : STATUS_LABEL[s.status]} · ${s.toolCount} tools</span>
        </div>`).join('')}</div></div>`;
  }
  const evs = state.events.get(a.key) || [];
  if (a.status === 'offline') html += wrapUpHTML(a, evs);
  html += contextHTML(a, evs);
  html += toolStatsHTML(evs);
  html += filesChangedHTML(a.key, evs);
  return [head, html];
}

/* ---------------- context, tools, wrap-up ---------------- */

// Context size over time (state.ctxHist, seeded from /api/timeline when an agent is opened and
// extended from the stream), against the model's window. The window isn't recorded anywhere, so it
// is 200k unless the model says 1M or the context is already past 200k.
state.ctxHist = new Map();
const ctxLimit = (a) => (/\[1m\]|-1m\b/i.test(a.model || '') || a.context > 200e3 ? 1e6 : 200e3);
function noteContext(a) {
  if (!Number.isFinite(a.context)) return;
  const h = state.ctxHist.get(a.key) || [];
  if (h.at(-1)?.[1] !== a.context) h.push([Date.now(), a.context]);
  if (h.length > 600) h.splice(0, h.length - 600);
  state.ctxHist.set(a.key, h);
}
async function seedContext(key) {
  try {
    const d = await getJson('/api/timeline?hours=24');
    const row = d.rows.find((r) => r.key === key);
    if (!row?.ctx?.length) return;
    const live = state.ctxHist.get(key) || [];
    state.ctxHist.set(key, [...row.ctx.filter(([t]) => !live.length || t < live[0][0]), ...live]);
    if (state.selected === key) renderDetail();
  } catch { /* the gauge works without history */ }
}

function contextHTML(a, evs) {
  if (!Number.isFinite(a.context) || !a.context) return '';
  const limit = ctxLimit(a);
  const pct = Math.min(100, (a.context / limit) * 100);
  const level = pct >= 85 ? 'hot' : pct >= 60 ? 'warm' : '';
  const h = state.ctxHist.get(a.key) || [];
  let spark = '';
  if (h.length >= 2) {
    const t0 = h[0][0];
    const t1 = Math.max(Date.now(), h.at(-1)[0]);
    const x = (t) => (((t - t0) / Math.max(1, t1 - t0)) * 300).toFixed(1);
    const y = (n) => (38 - (Math.min(n, limit) / limit) * 36).toFixed(1);
    const pts = [...h, [t1, h.at(-1)[1]]].map(([t, n]) => `${x(t)},${y(n)}`).join(' ');
    const compactions = evs.filter((e) => e.kind === 'note' && e.text === 'Context compacted' && e.t >= t0)
      .map((e) => `<line x1="${x(e.t)}" x2="${x(e.t)}" y1="0" y2="40" class="ctx-compact"><title>Compacted ${esc(fmtTime(e.t))}</title></line>`).join('');
    spark = `<svg class="ctx-spark" viewBox="0 0 300 40" preserveAspectRatio="none" aria-label="Context size over time">
        <line x1="0" x2="300" y1="${y(limit * 0.85)}" y2="${y(limit * 0.85)}" class="ctx-line85"/>${compactions}
        <polyline points="${pts}" class="ctx-path"/></svg>
      <div class="ctx-axis"><span>${esc(fmtTime(t0))}</span><span>now</span></div>`;
  }
  return `<div class="d-section"><h4>Context · ${fmtK(a.context)} of ~${fmtK(limit)}</h4>
      <div class="ctx-gauge ${level}" title="${pct.toFixed(0)}% of an assumed ${fmtK(limit)}-token window"><i style="width:${pct.toFixed(1)}%"></i></div>
      ${spark}
    </div>`;
}

// What the tool calls were: the mix by category, failures, the slowest, and a call repeated often
// (an agent rerunning failing tests, say).
function toolStatsHTML(evs) {
  const tools = evs.filter((e) => e.kind === 'tool');
  if (tools.length < 3) return '';
  const by = new Map();
  for (const e of tools) by.set(CATS.includes(e.cat) ? e.cat : 'other', (by.get(CATS.includes(e.cat) ? e.cat : 'other') || 0) + 1);
  const failed = tools.filter((e) => e.result && !e.result.ok);
  const slow = tools.filter((e) => e.result?.ms > 0).sort((p, q) => q.result.ms - p.result.ms).slice(0, 3);
  const counts = new Map();
  for (const e of tools) if (e.summary) { const k = `${e.label} ${e.summary}`; counts.set(k, (counts.get(k) || 0) + 1); }
  const repeated = [...counts].filter(([, n]) => n >= 3).sort((p, q) => q[1] - p[1]).slice(0, 2);
  const cats = [...by].sort((p, q) => q[1] - p[1]);
  return `<div class="d-section"><h4>Tool calls · ${tools.length}${failed.length ? ` · <span class="err">${failed.length} failed (${Math.round((failed.length / tools.length) * 100)}%)</span>` : ''}</h4>
      <div class="ts-bar">${cats.map(([c, n]) => `<i style="width:${((n / tools.length) * 100).toFixed(2)}%;background:var(--c-${c})" title="${esc(CAT_NAME[c] || c)}: ${n}"></i>`).join('')}</div>
      <div class="ts-legend">${cats.map(([c, n]) => `<span><i style="background:var(--c-${c})"></i>${esc(CAT_NAME[c] || c)} ${n}</span>`).join('')}</div>
      ${slow.length ? `<div class="ts-list"><b>Slowest</b>${slow.map((e) => `<div><span>${esc(e.label)}</span> <span class="m">${esc(e.summary || '')}</span> <em>${fmtMs(e.result.ms)}</em></div>`).join('')}</div>` : ''}
      ${repeated.length ? `<div class="ts-list"><b>Repeated</b>${repeated.map(([k, n]) => `<div><span class="m">${esc(k)}</span> <em>×${n}</em></div>`).join('')}</div>` : ''}
    </div>`;
}
const CAT_NAME = { read: 'Read / search', edit: 'Edit', run: 'Shell', web: 'Web', agent: 'Subagent', mcp: 'MCP', plan: 'Plan', ask: 'Ask', other: 'Other' };

// A finished session in a few numbers.
function wrapUpHTML(a, evs) {
  const tools = evs.filter((e) => e.kind === 'tool');
  const failedRuns = tools.filter((e) => e.cat === 'run' && e.result && !e.result.ok);
  const files = changedFiles(evs).length;
  const prs = evs.filter((e) => e.kind === 'pr' && e.url);
  const dur = a.startedAt && a.lastAt ? a.lastAt - a.startedAt : 0;
  const cell = (v, label) => `<div><b>${v}</b><span>${label}</span></div>`;
  return `<div class="d-section wrap-up"><h4>Wrap-up</h4>
      <div class="wu-grid">
        ${dur ? cell(esc(fmtDur(dur)), 'long') : ''}
        ${typeof a.cost === 'number' ? cell(`≈ ${esc(fmtUsd(a.cost))}`, 'cost') : ''}
        ${cell(fmtK(a.outTokens), 'output tokens')}
        ${cell(Number(a.toolCount) || tools.length, 'tool calls')}
        ${cell(files, files === 1 ? 'file changed' : 'files changed')}
        ${cell(failedRuns.length, failedRuns.length === 1 ? 'failed command' : 'failed commands')}
      </div>
      ${prs.length ? `<div class="chips">${prs.map((p) => `<a class="chip-sub" href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener">${esc(p.text || 'PR')}</a>`).join('')}</div>` : ''}
      ${failedRuns.length ? `<div class="ts-list"><b>Failed commands</b>${failedRuns.slice(-3).map((e) => `<div><span class="m">${esc(e.summary || e.label)}</span></div>`).join('')}</div>` : ''}
    </div>`;
}

/* ---------------- files changed ---------------- */

// Tools that change files, across Claude Code, Codex and OpenClaw.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write', 'edit']);

// [{ path, n, failed, events }] for the edits among `events`. Paths come from the tool's input
// (its detail); below the full sharing level there is none, so the summary's file name is used.
function changedFiles(events) {
  const files = new Map();
  for (const e of events) {
    if (e.kind !== 'tool' || !EDIT_TOOLS.has(e.name)) continue;
    const d = typeof e.detail === 'string' ? e.detail : '';
    let paths;
    if (e.name === 'apply_patch') paths = [...d.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
    else if (e.name === 'MultiEdit' || e.name === 'NotebookEdit') {
      try { const j = JSON.parse(d); paths = [j.file_path || j.notebook_path]; } catch { paths = []; }
    } else paths = [d.split('\n')[0].trim()];
    paths = paths.filter(Boolean);
    if (!paths.length && e.summary) paths = e.summary.split(', ').filter((p) => p && !/ \+\d+ files$/.test(p));
    for (const p of paths) {
      const f = files.get(p) || { path: p, n: 0, failed: 0, events: [] };
      f.n++;
      if (e.result && !e.result.ok) f.failed++;
      f.events.push(e);
      files.set(p, f);
    }
  }
  return [...files.values()].sort((a, b) => b.events.at(-1).t - a.events.at(-1).t);
}

function filesChangedHTML(key, events) {
  const files = changedFiles(events);
  if (!files.length) return '';
  const split = (p) => { const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')); return i < 0 ? ['', p] : [p.slice(0, i + 1), p.slice(i + 1)]; };
  return `<div class="d-section"><h4>Files changed · ${files.length}</h4><div class="files-changed">${files.map((f) => {
    const id = `files:${key}:${f.path}`;
    const open = state.expanded.has(id);
    const [dir, name] = split(f.path);
    return `<div class="fc-row ${open ? 'open' : ''}" data-files="${esc(id)}" title="${esc(f.path)}">
        <span class="fc-name">${esc(name)}</span><span class="fc-dir">${esc(dir)}</span>
        <span class="m">${f.n}×${f.failed ? ` · <span class="err">${f.failed} failed</span>` : ''}</span>
      </div>${open ? f.events.slice().reverse().map((e) => `<pre class="fc-diff">${fmtTime(e.t)} · ${esc(e.label)}${e.result && !e.result.ok ? ' · failed' : ''}\n${esc(e.detail ?? NOT_SHARED)}</pre>`).join('') : ''}`;
  }).join('')}</div></div>`;
}

function eventHTML(e, a) {
  const time = `<span class="ev-time">${fmtTime(e.t)}</span>`;
  switch (e.kind) {
    case 'tool': {
      const r = e.result;
      const open = state.expanded.has(e.id);
      const st = r
        ? `<span class="ev-st ${r.ok ? 'ok' : 'err'}">${r.ok ? '✓' : '✗'} ${fmtMs(r.ms)}</span>`
        : a.status === 'working'
          ? `<span class="ev-st run">● <span data-since="${e.t}"></span></span>`
          : '<span class="ev-st">—</span>';
      return `<div class="ev ev-tool c-${e.cat}" data-id="${esc(e.id)}">
        <div class="ev-row">${time}<span class="chip">${esc(e.label)}</span><span class="ev-sum">${esc(e.summary)}</span>${st}</div>
        ${open ? `<pre>${esc(e.detail ?? NOT_SHARED)}</pre>${r ? `<pre class="res ${r.ok ? '' : 'err'}">${esc(r.text ?? NOT_SHARED) || '(no output)'}</pre>` : ''}` : ''}
      </div>`;
    }
    case 'say':
      return `<div class="ev ev-say"><div class="ev-row">${time}</div>
        <div class="body ${state.expanded.has(e.id) ? '' : 'clamp'}" data-id="${esc(e.id)}">${esc(e.text)}</div></div>`;
    case 'prompt':
      return `<div class="ev ev-prompt"><div class="ev-row"><span class="who">${promptWho(e, a)}</span>${time}</div>
        <div class="body">${esc(e.text)}</div></div>`;
    case 'pr':
      return `<div class="ev ev-pr"><div class="ev-row">${time}<a href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener">${esc(e.text)}</a></div></div>`;
    default:
      return `<div class="ev ev-note">— ${esc(e.text)} · ${fmtTime(e.t)} —</div>`;
  }
}

function renderDetail() {
  const a = state.byKey.get(state.selected);
  const host = $('#detail');
  if (!a) {
    state.detailKey = null;
    host.innerHTML = '<div class="empty">Select an agent to follow what it\'s doing.</div>';
    return;
  }
  if (state.detailKey !== a.key) {
    state.detailKey = a.key;
    seedContext(a.key);
    host.innerHTML = `<button class="btn sheet-close" type="button" data-sheet-close>← Agents</button>
      <div id="d-top"></div>
      <div id="compose"></div>
      <div id="d-more"></div>
      <div class="feed-h"><h4 style="margin:0;font:600 11px var(--mono);letter-spacing:.1em;color:var(--dim)">TIMELINE · NEWEST FIRST</h4><span class="ev-time" id="feed-count"></span></div>
      <div class="feed" id="feed"></div>`;
  }
  const [head, more] = detailHeadHTML(a);
  $('#d-top').innerHTML = head;
  $('#d-more').innerHTML = more;
  renderCompose($('#compose'), a);
  renderFeed();
}

// Message box for agent `a` (or none) in `host`; used by the detail panel and the canvas chat panel.
// Rebuilt only when the agent or what it shows changes, so a half-typed message survives updates.
function renderCompose(host, a) {
  // A remote viewer can message reporting machines only, after typing the send password.
  const mode = !a || a.parent || !a.canMessage || (state.sendOrigins && !a.remote) ? 'none'
    : state.sendToken ? 'form'
    : state.sendOrigins ? (state.sendOrigins.includes(location.origin) ? 'password' : 'elsewhere')
    : state.sendEpoch ? 'locked' : 'off';
  const sig = `${mode}:${a?.key || ''}:${state.unlockError}:${a?.share || ''}`;
  if (host.dataset.sig === sig) return;
  host.dataset.sig = sig;
  host.dataset.key = a?.key || '';
  host.className = mode === 'none' ? '' : 'compose';
  host.innerHTML = mode === 'form'
    ? `<form class="compose-form">
        <textarea rows="2" maxlength="20000" placeholder="Message this session… (Enter to send, Shift+Enter for a new line)"></textarea>
        <div class="compose-imgs"></div>
        <div class="compose-row"><span class="compose-msg">${a.remote && a.share !== 'full' ? `${esc(a.machine)} shares only ${esc(a.share)}, so its replies won't show here.` : ''}</span>
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
          <button class="btn compose-attach" type="button" title="Attach images (or paste or drop them here)">Image</button><button class="btn" type="submit">Send</button></div>
      </form>`
    : mode === 'off'
      ? state.projectsOn
        ? '<div class="compose-msg">To message this session from here, start Agent Hub with <code>--allow-send</code>.</div>'
        : '<div class="compose-msg">Messages can only be sent from a browser on the hub PC.</div>'
      : mode === 'password'
      ? `<form class="unlock-form"><div class="compose-row"><input type="password" autocomplete="current-password" placeholder="Send password" aria-label="Send password">
          <button class="btn" type="submit">Unlock sending</button></div>
          <div class="compose-msg ${state.unlockError ? 'err' : ''}">${esc(state.unlockError)}</div></form>`
      : mode === 'elsewhere'
      ? `<div class="compose-msg">To send messages, open this dashboard at ${state.sendOrigins.map((o) => `<a href="${esc(safeUrl(o))}">${esc(o)}</a>`).join(' or ')}.</div>`
      : mode === 'locked'
        ? `<div class="compose-msg ${state.unlockError ? 'err' : ''}">${state.unlockError
          ? esc(state.unlockError)
          : 'Messaging is on, but not in this tab. Open the one-use link Agent Hub printed in its terminal.'}</div>`
        : '';
  if (mode !== 'none') host.insertAdjacentHTML('beforeend', '<div class="compose-out"></div>');
  renderOutbox(host);
}

// Messages sent from this tab, per session (newest last), and what became of each: sending, sent
// (the session's tool took it), seen (it shows up as a prompt in the session), failed or unknown
// (a hub got no answer from the machine). Kept in memory only; images only until delivered.
const outbox = new Map();
const OUTBOX_KEEP = 4;
const OUT_LABEL = { sending: 'Sending…', sent: 'Delivered', seen: 'Seen by the session', failed: 'Not delivered', unknown: 'No confirmation' };
const OUT_TIP = {
  sent: 'Handed to the session. It is marked seen once it shows up in the session’s timeline.',
  seen: 'The session took it: it is in its timeline.',
};
const msgSig = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);
const seenPrompts = new WeakSet();

// Marks messages of `key` that `events` show the session took; returns whether any changed.
function markSeen(key, events) {
  let changed = false;
  for (const it of outbox.get(key) || []) {
    if ((it.state !== 'sent' && it.state !== 'unknown') || !it.text) continue;
    const want = msgSig(it.text);
    const e = events.find((x) => x.kind === 'prompt' && !seenPrompts.has(x) && (!x.t || x.t >= it.at - 120e3) && msgSig(x.text).startsWith(want));
    if (!e) continue;
    seenPrompts.add(e);
    Object.assign(it, { state: 'seen', error: '', images: null });
    changed = true;
  }
  return changed;
}

function renderOutbox(host) {
  const box = host?.querySelector(':scope > .compose-out');
  if (!box) return;
  const list = outbox.get(host.dataset.key) || [];
  const what = (it) => it.text || `${it.n} image${it.n === 1 ? '' : 's'}`;
  box.innerHTML = list.map((it) => `<div class="out out-${it.state}" data-out="${esc(it.id)}">
      <span class="out-dot"></span><span class="out-text" title="${esc(what(it))}">${esc(what(it))}${it.text && it.n ? ` <i>+${it.n} image${it.n === 1 ? '' : 's'}</i>` : ''}</span>
      <span class="out-state" title="${esc(it.error || OUT_TIP[it.state] || '')}">${esc(OUT_LABEL[it.state])}${it.error ? `: ${esc(it.error)}` : ''}</span>
      ${it.state === 'failed' ? '<button type="button" class="out-btn" data-out-retry>Retry</button>' : ''}
      ${it.state === 'unknown' ? '<button type="button" class="out-btn" data-out-retry title="It may have arrived already; this sends it a second time">Send again</button>' : ''}
      ${it.state !== 'sending' ? '<button type="button" class="out-btn" data-out-drop title="Remove from this list">×</button>' : ''}
    </div>`).join('');
}
function renderOutboxes() { for (const host of document.querySelectorAll('.compose[data-key]')) renderOutbox(host); }

// Images waiting in a message box, as { b64, url }. The server checks them again (attachments.js).
const MAX_IMAGES = 4;
const MAX_IMAGES_BYTES = 8 * 1024 * 1024;
const formImages = new WeakMap();
const imagesOf = (form) => formImages.get(form) || [];
function setImages(form, list) {
  formImages.set(form, list);
  form.querySelector('.compose-imgs').innerHTML = list.map((x, i) => `<button type="button" data-img="${i}" title="Remove"><img src="${esc(x.url)}" alt="attached image"></button>`).join('');
}
const readImage = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve({ url: r.result, b64: String(r.result).split(',')[1] || '', size: file.size });
  r.onerror = () => reject(new Error('Could not read that image'));
  r.readAsDataURL(file);
});
async function addImages(form, files) {
  const msg = form.querySelector('.compose-msg');
  try {
    const list = [...files].filter((f) => /^image[/](png|jpeg|gif|webp)$/.test(f.type));
    if (list.length < files.length) throw new Error('Only PNG, JPEG, GIF and WebP images can be sent');
    const all = [...imagesOf(form), ...await Promise.all(list.map(readImage))];
    if (all.length > MAX_IMAGES) throw new Error(`Up to ${MAX_IMAGES} images per message`);
    if (all.reduce((n, x) => n + x.size, 0) > MAX_IMAGES_BYTES) throw new Error(`Images are limited to ${MAX_IMAGES_BYTES / 1048576} MB per message`);
    setImages(form, all);
    msg.className = 'compose-msg';
    msg.textContent = '';
  } catch (e) {
    msg.classList.add('err');
    msg.textContent = e.message;
  }
}

function sendMessage(form) {
  const key = form.closest('[data-key]')?.dataset.key;
  const box = form.querySelector('textarea');
  const text = box.value.trim();
  const images = imagesOf(form);
  if (!key || (!text && !images.length)) return;
  const it = { id: Math.random().toString(36).slice(2), text, images: images.map((x) => x.b64), n: images.length, state: 'sending', error: '', at: Date.now() };
  outbox.set(key, [...(outbox.get(key) || []), it].slice(-OUTBOX_KEEP));
  box.value = '';
  setImages(form, []);
  deliverMessage(key, it);
}

async function deliverMessage(key, it) {
  Object.assign(it, { state: 'sending', error: '', at: Date.now() });
  renderOutboxes();
  try {
    const r = await fetch('/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Hub-Token': state.sendToken },
      body: JSON.stringify({ key, text: it.text, images: it.images || [] }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 403 && /locked in this tab/.test(d.error)) { // the token expired
      tabSend.set(null);
      state.sendToken = null;
      state.unlockError = d.error;
    }
    if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { status: r.status });
    // Claude Code's socket gives no receipt; the session's transcript does (markSeen).
    Object.assign(it, { state: 'sent', images: null });
    markSeen(key, state.events.get(key) || []);
  } catch (e) {
    // A hub that got no answer from the machine can't tell whether the session took it.
    Object.assign(it, { state: e.status === 504 && /may have been delivered/.test(e.message) ? 'unknown' : 'failed', error: e.message });
  }
  if (!state.sendToken) { renderDetail(); if (typeof renderCanvas === 'function') renderCanvas(); }
  renderOutboxes();
}

function renderFeed() {
  const a = state.byKey.get(state.selected);
  const feed = $('#feed');
  if (!a || !feed) return;
  const events = (state.events.get(a.key) || []).slice(-250).reverse();
  const prevH = feed.scrollHeight;
  const prevTop = feed.scrollTop;
  feed.innerHTML = events.length ? events.map((e) => eventHTML(e, a)).join('') : '<div class="ev ev-note">No activity recorded yet.</div>';
  if (prevTop > 0) feed.scrollTop = prevTop + (feed.scrollHeight - prevH);
  $('#feed-count').textContent = `${events.length} events`;
  updateTimers(feed);
}

/* ---------------- misc ---------------- */

function updateTimers(root = document) {
  const now = Date.now();
  for (const el of root.querySelectorAll('[data-since]')) el.textContent = fmtDur(now - Number(el.dataset.since));
}

function select(key) {
  if (!key || !state.byKey.has(key)) return;
  state.selected = key;
  store.set('sel', key);
  renderCards();
  renderLanes();
  renderDetail();
  updateTimers();
}

// On a phone the detail panel is a full-screen sheet over the agent list. It opens when an agent is
// tapped and gets a history entry, so the phone's Back button closes it.
const phone = matchMedia('(max-width: 700px)');
function openSheet() {
  if (!phone.matches || document.body.classList.contains('sheet')) return;
  document.body.classList.add('sheet');
  history.pushState({ sheet: true }, '');
}
function closeSheet() {
  if (!document.body.classList.contains('sheet')) return;
  if (history.state?.sheet) history.back(); // popstate removes the class
  else document.body.classList.remove('sheet');
}
window.addEventListener('popstate', () => document.body.classList.remove('sheet'));
phone.addEventListener('change', () => { if (!phone.matches) document.body.classList.remove('sheet'); });

function notify(title, body) {
  // With web push the hub sends them itself, also when no tab is open.
  if (!state.notify || !document.hidden || push.sub) return;
  try { new Notification(title, { body: body.slice(0, 200), tag: title }); } catch { /* unsupported */ }
}

function renderNotifyBtn() {
  const b = $('#notify');
  b.classList.toggle('on', state.notify);
  b.textContent = state.notify ? (push.sub ? 'Push on' : 'Notifications on') : 'Notifications off';
  b.title = push.sub ? 'This browser gets a notification when an agent finishes or needs input, even with no tab open'
    : push.key ? 'Get a notification when an agent finishes or needs input, even with no tab open'
    : 'Notify me when an agent finishes or needs input (while a tab is open)';
}

// Web push (--web-push on the server): the Notifications button also subscribes this browser to the
// hub's own notifications, which arrive with no tab open. iOS only allows it once the dashboard is
// added to the home screen. Needs https, or this PC.
const push = { key: null, reg: null, sub: null };
const b64uOf = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const bytesOf = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const postPush = (what, body) => fetch(`/api/push/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function setupPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !window.isSecureContext) return;
  try {
    const r = await fetch('/api/push');
    if (!r.ok) return;
    const { key } = await r.json();
    push.reg = await navigator.serviceWorker.register('sw.js');
    push.key = key;
    let sub = await push.reg.pushManager.getSubscription();
    // The server made new keys (restarted without --data-dir): the old subscription is useless.
    if (sub && b64uOf(sub.options.applicationServerKey) !== key) { await sub.unsubscribe().catch(() => {}); sub = null; }
    if (sub) { push.sub = sub; await postPush('subscribe', { subscription: sub.toJSON() }); }
    else if (state.notify) await subscribePush();
  } catch (e) { console.warn('[push]', e.message); }
  renderNotifyBtn();
}

async function subscribePush() {
  try {
    const sub = await push.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytesOf(push.key) });
    const r = await postPush('subscribe', { subscription: sub.toJSON() });
    if (!r.ok) { await sub.unsubscribe().catch(() => {}); throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`); }
    push.sub = sub;
  } catch (e) { console.warn('[push]', e.message); push.sub = null; }
}

async function unsubscribePush() {
  const sub = push.sub;
  push.sub = null;
  if (!sub) return;
  await postPush('unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

// A tapped notification opens its agent in this tab (sw.js).
navigator.serviceWorker?.addEventListener('message', (ev) => {
  const hash = ev.data?.open;
  if (typeof hash === 'string' && /^#\/(live\/[^#]*)?$/.test(hash)) location.hash = hash;
});

function renderAll() {
  renderCounters();
  renderCards();
  renderLanes();
  renderDetail();
  renderCanvas();
  updateTimers();
}

function connect() {
  const es = new EventSource('/api/stream');
  es.addEventListener('init', (m) => {
    const d = JSON.parse(m.data);
    state.events.clear(); state.seen.clear(); state.tools.clear();
    for (const [k, evs] of Object.entries(d.events)) addEvents(k, evs);
    state.others = d.others || [];
    state.sendEpoch = d.send || null;
    state.sendOrigins = d.sendOrigins || null;
    const saved = tabSend.get();
    state.sendToken = state.sendEpoch && saved?.epoch === state.sendEpoch ? saved.token : null;
    if (unlockCode && state.sendEpoch && !state.sendToken) unlockSending();
    for (const host of document.querySelectorAll('#compose, #fl-compose')) delete host.dataset.sig;
    state.reporting = d.reporting || null;
    state.projectsOn = d.projects !== false;
    $('#tabs a[data-view="projects"]').hidden = !state.projectsOn;
    // History and Usage show this PC's transcripts (on this PC only) and a hub's archive.
    for (const v of ['history', 'usage']) $(`#tabs a[data-view="${v}"]`).hidden = !state.projectsOn && !d.machines;
    renderReporting();
    setConn(true, d.host);
    setMachines(d.machines || null);
    renderOthers();
    setAgents(d.agents);
  });
  es.addEventListener('agents', (m) => { setAgents(JSON.parse(m.data)); if (state.machines) renderMachines(); });
  es.addEventListener('machines', (m) => { setMachines(JSON.parse(m.data)); setAgents(state.allAgents); });
  es.addEventListener('reporting', (m) => { state.reporting = JSON.parse(m.data); renderReporting(); });
  es.addEventListener('events', (m) => {
    const { key, events } = JSON.parse(m.data);
    addEvents(key, events);
    if (key === state.selected) renderFeed();
    if (outbox.has(key) && markSeen(key, events)) renderOutboxes();
    pulse(key);
    canvasActivity(key);
  });
  es.addEventListener('others', (m) => { state.others = JSON.parse(m.data); renderOthers(); renderCounters(); renderCanvas(); updateTimers(); });
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
}

/* ---------------- wiring ---------------- */

$('#legend').innerHTML = CATS.filter((c) => c !== 'other').map((c) => `<span><i style="background:${CAT_COLOR[c]}"></i>${CAT_NAMES[c]}</span>`).join('')
  + '<span><i style="background:var(--text);width:2px"></i>Your message</span>';

for (const b of document.querySelectorAll('#range button')) {
  b.classList.toggle('on', Number(b.dataset.min) === state.rangeMin);
  b.onclick = () => {
    state.rangeMin = Number(b.dataset.min);
    store.set('range', state.rangeMin);
    for (const x of document.querySelectorAll('#range button')) x.classList.toggle('on', x === b);
    renderAxis();
    renderLanes();
  };
}

document.addEventListener('click', (ev) => {
  const machine = ev.target.closest('[data-machine]');
  if (machine) return pickMachine(state.machine === machine.dataset.machine ? '' : machine.dataset.machine);
  const sel = ev.target.closest('[data-select]');
  if (sel) return select(sel.dataset.select);
  const card = ev.target.closest('.card, .lane');
  if (card) { select(card.dataset.key); return openSheet(); }
  if (ev.target.closest('[data-sheet-close]')) return closeSheet();
  const files = ev.target.closest('[data-files]');
  if (files) {
    const fid = files.dataset.files;
    if (state.expanded.has(fid)) state.expanded.delete(fid); else state.expanded.add(fid);
    if (files.closest('#detail')) renderDetail();
    else if (typeof renderHistoryDetail === 'function') renderHistoryDetail();
    return;
  }
  const tool = ev.target.closest('.ev-tool');
  const body = ev.target.closest('.ev-say .body');
  const id = tool?.dataset.id || body?.dataset.id;
  if (id) {
    if (state.expanded.has(id)) state.expanded.delete(id); else state.expanded.add(id);
    renderFeed();
  }
});

document.addEventListener('submit', (ev) => {
  if (ev.target.matches('.unlock-form')) {
    ev.preventDefault();
    const password = ev.target.querySelector('input').value;
    if (password) unlockSending(password);
    return;
  }
  if (!ev.target.matches('.compose-form')) return;
  ev.preventDefault();
  sendMessage(ev.target);
});
document.addEventListener('click', (ev) => {
  const out = ev.target.closest('[data-out]');
  const key = out?.closest('[data-key]')?.dataset.key;
  if (!key) return;
  const list = outbox.get(key) || [];
  const it = list.find((x) => x.id === out.dataset.out);
  if (it && ev.target.closest('[data-out-retry]')) deliverMessage(key, it);
  if (it && ev.target.closest('[data-out-drop]')) { outbox.set(key, list.filter((x) => x !== it)); renderOutboxes(); }
});
document.addEventListener('click', (ev) => {
  const form = ev.target.closest('.compose-form');
  if (!form) return;
  if (ev.target.closest('.compose-attach')) form.querySelector('input[type=file]').click();
  const img = ev.target.closest('[data-img]');
  if (img) setImages(form, imagesOf(form).filter((_, i) => i !== Number(img.dataset.img)));
});
document.addEventListener('change', (ev) => {
  if (!ev.target.matches('.compose-form input[type=file]')) return;
  addImages(ev.target.form, [...ev.target.files]);
  ev.target.value = '';
});
document.addEventListener('paste', (ev) => {
  const files = [...(ev.clipboardData?.files || [])];
  // Text copied from some apps carries a picture of itself along; that's pasted as text.
  if (!files.length || ev.clipboardData.types.includes('text/plain') || !ev.target.matches?.('.compose-form textarea')) return;
  ev.preventDefault();
  addImages(ev.target.form, files);
});
// A file dropped beside the box must not navigate this (unlocked) tab away.
document.addEventListener('dragover', (ev) => { if (ev.dataTransfer?.types.includes('Files')) ev.preventDefault(); });
document.addEventListener('drop', (ev) => {
  if (!ev.dataTransfer?.files.length) return;
  ev.preventDefault();
  const form = ev.target.closest('.compose')?.querySelector('.compose-form');
  if (form) addImages(form, [...ev.dataTransfer.files]);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || !ev.target.matches('.compose-form textarea')) return;
  ev.preventDefault();
  sendMessage(ev.target.form);
});

/* ---------------- command palette (Ctrl+K) ---------------- */

// Jump to any page, agent, machine or project by typing part of its name.
const PAL = { items: [], shown: [], i: 0, projects: null };
function paletteItems() {
  const pages = [['Live', '#/'], ['Canvas', '#/canvas'], ['Timeline', '#/timeline'], ['History', '#/history'], ['Usage', '#/usage'],
    ...(state.machines ? [['Machines', '#/machines']] : []), ...(state.projectsOn ? [['Projects', '#/projects']] : [])];
  return [
    ...state.allAgents.map((a) => ({ kind: 'agent', title: a.name, sub: [STATUS_LABEL[a.status], state.machines ? machineName(a) : '', a.project].filter(Boolean).join(' · '), go: `#/live/${encodeURIComponent(a.key)}`, status: a.status })),
    ...pages.map(([title, go]) => ({ kind: 'page', title, sub: 'page', go })),
    ...(state.machines || []).map((m) => ({ kind: 'machine', title: m.name, sub: `machine${m.online ? '' : ' · offline'}`, go: '#/machines' })),
    ...(PAL.projects || []).map((p) => ({ kind: 'project', title: p.name, sub: p.path, go: `#/projects/${encodeURIComponent(p.id)}` })),
  ];
}
// Every typed character in order, earlier and closer matches first.
function paletteScore(text, q) {
  const s = text.toLowerCase();
  const at = s.indexOf(q);
  if (at >= 0) return 1000 - at;
  let i = 0, gaps = 0, last = -1;
  for (const ch of q) {
    const j = s.indexOf(ch, last + 1);
    if (j < 0) return -1;
    gaps += j - last - 1;
    last = j;
    i++;
  }
  return 500 - gaps;
}
function renderPalette() {
  const q = $('#pal-q').value.trim().toLowerCase();
  PAL.shown = (q ? PAL.items.map((x) => ({ x, s: Math.max(paletteScore(x.title, q), paletteScore(x.sub, q) - 300) })).filter((r) => r.s >= 0).sort((p, r) => r.s - p.s).map((r) => r.x) : PAL.items).slice(0, 12);
  PAL.i = Math.min(PAL.i, Math.max(0, PAL.shown.length - 1));
  $('#pal-list').innerHTML = PAL.shown.length ? PAL.shown.map((x, i) => `<a href="${esc(x.go)}" class="pal-item ${i === PAL.i ? 'on' : ''} ${x.status ? `s-${esc(x.status)}` : ''}" data-pal="${i}">
      ${x.kind === 'agent' ? '<span class="dot"></span>' : `<span class="pal-kind">${esc(x.kind)}</span>`}<b>${esc(x.title)}</b><span class="pal-sub">${esc(x.sub)}</span></a>`).join('')
    : '<div class="pal-none">Nothing matches.</div>';
}
function openPalette() {
  let el = $('#palette');
  if (!el) {
    document.body.insertAdjacentHTML('beforeend', `<div id="palette" hidden><div class="pal-box" role="dialog" aria-label="Go to">
        <input id="pal-q" placeholder="Go to an agent, page, machine or project…" autocomplete="off" spellcheck="false">
        <div id="pal-list"></div><div class="pal-hint">↑↓ to pick · Enter to open · Esc to close</div></div></div>`);
    el = $('#palette');
    el.addEventListener('click', (ev) => { if (ev.target === el || ev.target.closest('.pal-item')) closePalette(); });
    $('#pal-q').addEventListener('input', () => { PAL.i = 0; renderPalette(); });
  }
  if (state.projectsOn && !PAL.projects) {
    getJson('/api/projects').then((d) => { PAL.projects = d.projects || []; if (!el.hidden) { PAL.items = paletteItems(); renderPalette(); } }).catch(() => { PAL.projects = []; });
  }
  PAL.items = paletteItems();
  PAL.i = 0;
  $('#pal-q').value = '';
  el.hidden = false;
  renderPalette();
  $('#pal-q').focus();
}
function closePalette() { const el = $('#palette'); if (el) el.hidden = true; }
document.addEventListener('keydown', (ev) => {
  const open = $('#palette') && !$('#palette').hidden;
  if ((ev.key === 'k' || ev.key === 'K') && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); if (open) closePalette(); else openPalette(); return; }
  if (!open) {
    if (ev.key === '/' && !ev.target.closest?.('input, textarea, select, [contenteditable]')) { ev.preventDefault(); openPalette(); }
    return;
  }
  if (ev.key === 'Escape') { ev.preventDefault(); closePalette(); }
  else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    PAL.i = (PAL.i + (ev.key === 'ArrowDown' ? 1 : -1) + PAL.shown.length) % Math.max(1, PAL.shown.length);
    renderPalette();
  } else if (ev.key === 'Enter' && PAL.shown[PAL.i]) {
    ev.preventDefault();
    location.hash = PAL.shown[PAL.i].go;
    closePalette();
  }
});

$('#pal-open').onclick = openPalette;
$('#machine-pick').addEventListener('change', (ev) => pickMachine(ev.target.value));
$('#lanes').addEventListener('mousemove', laneTip);
$('#lanes').addEventListener('mouseleave', () => { $('#tip').hidden = true; });

$('#notify').onclick = async () => {
  if (!('Notification' in window)) return;
  const on = !state.notify;
  if (on && Notification.permission !== 'granted') await Notification.requestPermission();
  state.notify = on && Notification.permission === 'granted';
  store.set('notify', state.notify ? '1' : '0');
  if (push.reg) await (state.notify ? subscribePush() : unsubscribePush());
  renderNotifyBtn();
};

$('#show-ended').classList.toggle('on', state.showEnded);
$('#show-ended').onclick = () => {
  state.showEnded = !state.showEnded;
  store.set('ended', state.showEnded ? '1' : '0');
  $('#show-ended').classList.toggle('on', state.showEnded);
  renderLanes();
};

renderNotifyBtn();
setupPush();
renderAxis();
setInterval(() => updateTimers(), 1000);
setInterval(() => requestAnimationFrame(drawLanes), 200);
window.addEventListener('resize', renderAxis);
connect();
