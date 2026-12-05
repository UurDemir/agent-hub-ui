// #/timeline: what every agent did over the last hours (from the server's status log, /api/timeline),
// with its tool calls as ticks. #/machines (hub only): one card per reporting machine.
// Uses app.js's helpers and state, and projects.js's getJson() at call time.

// hours: the range shown; null until the first load picks the smallest one that holds everything.
const TL = { hours: null, data: null, timer: null };
const TL_RANGES = [0.25, 1, 6, 24];
const TL_LABEL = { working: 'Working', waiting: 'Needs you', idle: 'Idle' };

async function loadTimeline() {
  try { TL.data = await getJson('/api/timeline?hours=24'); } catch (e) { TL.data = { error: e.message }; }
  renderTimeline();
}

// Refreshed every 10 s while it's shown.
function showTimeline() {
  if (!TL.data) renderTimeline();
  loadTimeline();
  clearInterval(TL.timer);
  TL.timer = setInterval(() => {
    if ($('#view-timeline').hidden) { clearInterval(TL.timer); TL.timer = null; } else loadTimeline();
  }, 10e3);
}

const clockOf = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function renderTimeline() {
  const host = $('#view-timeline');
  if (host.hidden) return;
  const d = TL.data;
  let html = `<div class="pj-top">
      <div><h2 class="pj-h1">Timeline</h2>
        <p class="pj-sub">When each agent worked, waited for you or sat idle${state.machines ? ', on every machine' : ''}. Kept since Agent Hub started, for up to a day.</p></div>
      <div class="seg" id="tl-hours">${TL_RANGES.map((h) => `<button data-hours="${h}" class="${TL.hours === h ? 'on' : ''}">${h < 1 ? `${h * 60}m` : `${h}h`}</button>`).join('')}</div>
    </div>`;
  if (!d) { host.innerHTML = `${html}<div class="pj-loading">Loading…</div>`; return; }
  if (d.error) { host.innerHTML = `${html}<div class="pj-loading">Couldn't load the timeline: ${esc(d.error)}</div>`; return; }
  if (TL.hours == null) {
    const age = d.now - Math.min(d.now, ...d.rows.map((r) => r.spans[0][0]));
    TL.hours = TL_RANGES.find((h) => h * 3600e3 >= age * 1.1) || 24;
    return renderTimeline();
  }
  const from = d.now - TL.hours * 3600e3;
  const clipped = d.rows.map((r) => ({ ...r, spans: r.spans.filter((x) => x[1] > from).map(([a, b, st]) => [Math.max(a, from), b, st]) })).filter((r) => r.spans.length);
  d.from = from;
  const span = d.now - d.from;
  const pct = (t) => (((t - d.from) / span) * 100).toFixed(3);
  const total = (row, st) => row.spans.reduce((n, [a, b, s]) => n + (s === st ? b - a : 0), 0);
  const rows = clipped.sort((a, b) => a.spans[0][0] - b.spans[0][0]);

  // The headline numbers: what needed you and for how long.
  const waits = rows.flatMap((r) => r.spans.filter((s) => s[2] === 'waiting').map((s) => ({ r, ms: s[1] - s[0], s })));
  const longest = waits.sort((a, b) => b.ms - a.ms)[0];
  const sum = (st) => rows.reduce((n, r) => n + total(r, st), 0);
  html += `<div class="us-cards tl-cards">
      <div class="us-card"><b>${rows.length}</b><span>agents active</span></div>
      <div class="us-card"><b>${fmtDur(sum('working'))}</b><span>working, in all</span></div>
      <div class="us-card"><b class="${sum('waiting') ? 'tl-warn' : ''}">${fmtDur(sum('waiting'))}</b><span>waiting for you</span></div>
      <div class="us-card"><b>${longest ? fmtDur(longest.ms) : '—'}</b><span>${longest ? `longest wait · ${esc(longest.r.name)}` : 'longest wait'}</span></div>
    </div>`;

  const step = TL.hours <= 0.25 ? 2 : TL.hours <= 1 ? 10 : TL.hours <= 6 ? 60 : 180; // minutes between axis labels
  const first = Math.ceil(d.from / (step * 60e3)) * step * 60e3;
  const marks = [];
  for (let t = first; t <= d.now; t += step * 60e3) marks.push(t);
  const axis = `<div class="tl-row tl-axis"><div></div><div class="tl-track">${marks.map((t) => `<span style="left:${pct(t)}%">${esc(clockOf(t))}</span>`).join('')}</div></div>`;
  const grid = marks.map((t) => `<i class="tl-grid" style="left:${pct(t)}%"></i>`).join('');

  const rowHTML = (r) => {
    const ticks = (state.events.get(r.key) || []).filter((e) => e.kind === 'tool' && e.t >= d.from).slice(-400)
      .map((e) => `<b class="tl-tick" style="left:${pct(e.t)}%;background:var(--c-${CATS.includes(e.cat) ? e.cat : 'other'})"></b>`).join('');
    const spans = r.spans.map(([a, b, s]) => `<i class="tl-span s-${s}" style="left:${pct(a)}%;width:${Math.max(0.15, (b - a) / span * 100).toFixed(3)}%"
        title="${esc(`${TL_LABEL[s]} ${clockOf(a)}–${clockOf(b)} (${fmtDur(b - a)})`)}"></i>`).join('');
    const now = r.spans.at(-1);
    const live = now[1] >= d.now - 1000;
    return `<a class="tl-row" href="#/live/${encodeURIComponent(r.key)}">
        <div class="tl-label"><span class="dot ${live ? `s-${now[2]}` : ''}"></span><div><b>${esc(r.name)}</b>
          <span>${esc([Object.hasOwn(TOOL_KINDS, r.kind) ? TOOL_KINDS[r.kind] : 'CLAUDE', r.project].filter(Boolean).join(' · '))}</span></div></div>
        <div class="tl-track">${grid}${spans}${ticks}</div>
      </a>`;
  };
  // On a hub, grouped by machine (this PC first).
  const groups = new Map();
  for (const r of rows) {
    const m = r.machine || '';
    if (!groups.has(m)) groups.set(m, []);
    groups.get(m).push(r);
  }
  const order = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  html += `<section class="panel tl">
      <div class="panel-h"><h2>Agents</h2><div class="legend">
        <span><i class="tl-key s-working"></i>Working</span><span><i class="tl-key s-waiting"></i>Needs you</span><span><i class="tl-key s-idle"></i>Idle</span>
        <span><b class="tl-key tick"></b>Tool call</span></div></div>
      ${axis}
      ${rows.length ? order.map((m) => `${state.machines ? `<div class="tl-group">${esc(m || `${state.host || 'This PC'} (this PC)`)}</div>` : ''}${groups.get(m).map(rowHTML).join('')}`).join('')
        : '<div class="pj-empty">No agent did anything in this time. The timeline starts when Agent Hub starts.</div>'}
    </section>`;
  host.innerHTML = html;
  for (const b of host.querySelectorAll('[data-hours]')) b.onclick = () => { TL.hours = Number(b.dataset.hours); renderTimeline(); };
}

/* ---------- machines ---------- */

let MC_TIMER = null;
function showMachinesPage() {
  renderMachinesPage();
  clearInterval(MC_TIMER);
  MC_TIMER = setInterval(() => {
    if ($('#view-machines').hidden) { clearInterval(MC_TIMER); MC_TIMER = null; } else renderMachinesPage();
  }, 2000);
}

// Tool calls per 5 minutes over the last 2 hours, from the events this tab has.
function activityBars(keys) {
  const now = Date.now();
  const bins = new Array(24).fill(0);
  for (const k of keys) {
    for (const e of state.events.get(k) || []) {
      const i = 23 - Math.floor((now - e.t) / 300e3);
      if (e.kind === 'tool' && i >= 0 && i < 24) bins[i]++;
    }
  }
  const max = Math.max(1, ...bins);
  return `<div class="mc-bars" title="Tool calls per 5 minutes, last 2 hours">${bins.map((n) => `<i style="height:${Math.max(n ? 8 : 2, (n / max) * 100).toFixed(1)}%"></i>`).join('')}</div>`;
}

function renderMachinesPage() {
  const host = $('#view-machines');
  if (host.hidden) return;
  const ms = state.machines;
  let html = `<div class="pj-top"><div><h2 class="pj-h1">Machines</h2>
      <p class="pj-sub">The machines that report to this hub: what they run, what they share and when they were last heard from.</p></div></div>`;
  if (!ms) { host.innerHTML = `${html}<div class="pj-empty">This dashboard isn't a hub. Start it with <code>--hub</code> to see other machines here.</div>`; return; }
  html += `<div class="mc-grid">${ms.map((m) => {
    const agents = state.allAgents.filter((a) => machineOf(a) === m.id);
    const count = (st) => agents.filter((a) => a.status === st).length;
    const keys = [...state.events.keys()].filter((k) => agents.some((a) => k === a.key || k.startsWith(`${a.key}/`)));
    const kv = (k, v) => (v ? `<dt>${k}</dt><dd title="${esc(v)}">${esc(v)}</dd>` : '');
    return `<section class="panel mc ${m.online ? '' : 'off'}">
        <div class="mc-head"><span class="dot ${!m.online ? '' : count('waiting') ? 's-waiting' : count('working') ? 's-working' : 's-idle'}"></span>
          <h3>${esc(m.name)}</h3>
          ${m.local ? '<span class="tag">this PC</span>' : ''}${m.outdated ? '<span class="tag warn">update</span>' : ''}${m.online ? '' : '<span class="tag">offline</span>'}
        </div>
        <div class="mc-counts"><span><b class="c-working">${count('working')}</b> working</span><span><b class="c-waiting">${count('waiting')}</b> need you</span><span><b>${count('idle')}</b> idle</span></div>
        ${activityBars(keys)}
        <dl class="kv">
          ${m.local ? kv('Host', state.host) : kv('Host', m.host)}
          ${m.local ? '' : kv('Version', m.version ? `agent-hub-ui ${m.version}${m.outdated ? ' (outdated)' : ''}` : 'unknown')}
          ${m.local ? '' : kv('Sharing', m.share)}
          ${m.local ? '' : kv('Messages', m.messages ? 'can be sent from here' : 'off')}
          ${m.local || !m.connectedAt || !m.online ? '' : `<dt>Connected</dt><dd><span data-since="${Number(m.connectedAt) || 0}"></span> ago</dd>`}
          ${m.online || m.local ? '' : `<dt>Last seen</dt><dd><span data-since="${Number(m.lastSeen) || 0}"></span> ago</dd>`}
        </dl>
        ${agents.length ? `<div class="mc-agents">${agents.slice(0, 8).map((a) => `<a href="#/live/${encodeURIComponent(a.key)}" class="s-${esc(a.status)}"><span class="dot"></span>${esc(a.name)}</a>`).join('')}${agents.length > 8 ? `<span class="m">+${agents.length - 8} more</span>` : ''}</div>` : '<div class="m mc-none">No sessions right now.</div>'}
        <button class="btn" data-mc-only="${esc(m.id)}">Show only its agents</button>
      </section>`;
  }).join('')}</div>`;
  host.innerHTML = html;
  updateTimers(host);
  for (const b of host.querySelectorAll('[data-mc-only]')) b.onclick = () => { pickMachine(b.dataset.mcOnly); location.hash = '#/'; };
}
