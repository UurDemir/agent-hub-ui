// What each agent was doing over the last day, for the Timeline page: a status change log fed with
// every agents snapshot (the same list the dashboard streams, so it holds nothing the dashboard
// doesn't already show). Kept in memory only; a restart starts it afresh. A session that has ended
// keeps the name it had then, so when serving, a reporting machine's rows are dropped once that
// machine is gone or now shares less than it did (levelNow), like the hub's own archive.
import { LEVELS } from './share.js';

const KEEP_MS = 24 * 3600e3;
const MAX_AGENTS = 500;
const MAX_PER_MACHINE = 100; // so one reporter can't push the others out
const MAX_CHANGES = 500; // per agent
const SHOWN = new Set(['working', 'waiting', 'idle']);
const MAX_CTX = 600; // context samples per agent

export class StatusLog {
  rows = new Map(); // key -> { meta, changes: [[t, status]] }

  record(agents, now = Date.now()) {
    const seen = new Set();
    for (const a of Array.isArray(agents) ? agents : []) {
      if (!a || typeof a.key !== 'string') continue;
      seen.add(a.key);
      const status = SHOWN.has(a.status) ? a.status : 'off';
      let row = this.rows.get(a.key);
      if (!row) {
        if (status === 'off') continue;
        const mine = [...this.rows].filter(([, r]) => r.meta.machine === (a.machine || null));
        if (mine.length >= MAX_PER_MACHINE) {
          const [oldest] = mine.sort((x, y) => x[1].changes.at(-1)[0] - y[1].changes.at(-1)[0])[0];
          this.rows.delete(oldest);
        }
        row = { changes: [] };
        this.rows.set(a.key, row);
      }
      row.meta = { name: a.name, kind: a.kind || 'claude', machine: a.machine || null, project: a.project || null };
      row.share = typeof a.share === 'string' ? a.share : null;
      if (row.changes.at(-1)?.[1] !== status) row.changes.push([now, status]);
      // Context size, when it moved by more than 1% (it grows a little with every reply).
      const ctx = Number.isFinite(a.context) ? Math.max(0, Math.round(a.context)) : null;
      row.ctx ||= [];
      const last = row.ctx.at(-1)?.[1];
      if (ctx != null && (last == null || Math.abs(ctx - last) > Math.max(1000, last * 0.01))) row.ctx.push([now, ctx]);
      if (row.ctx.length > MAX_CTX) row.ctx.splice(0, row.ctx.length - MAX_CTX);
      if (row.changes.length > MAX_CHANGES) row.changes.splice(0, row.changes.length - MAX_CHANGES);
    }
    for (const [key, row] of this.rows) {
      if (!seen.has(key) && row.changes.at(-1)?.[1] !== 'off') row.changes.push([now, 'off']);
      // Drop what ended before the window; an agent that has been off all along goes entirely.
      while (row.changes.length > 1 && row.changes[1][0] < now - KEEP_MS) row.changes.shift();
      while (row.ctx?.length && row.ctx[0][0] < now - KEEP_MS) row.ctx.shift();
      if (row.changes.length === 1 && row.changes[0][1] === 'off' && row.changes[0][0] < now - KEEP_MS) this.rows.delete(key);
    }
    if (this.rows.size > MAX_AGENTS) {
      const oldest = [...this.rows].sort((a, b) => a[1].changes.at(-1)[0] - b[1].changes.at(-1)[0]);
      for (const [key] of oldest.slice(0, this.rows.size - MAX_AGENTS)) this.rows.delete(key);
    }
  }

  // Spans [from, to, status] within the last `hours`, for the agents that did something in them.
  // levelNow(machine): the level that reporting machine shares now, or null if it's gone.
  spans(hours = 6, now = Date.now(), levelNow = () => null) {
    const from = now - Math.min(24, Math.max(0.25, Number(hours) || 6)) * 3600e3;
    const out = [];
    for (const [key, row] of this.rows) {
      if (row.meta.machine) {
        const level = levelNow(row.meta.machine);
        if (!level || LEVELS.indexOf(level) < LEVELS.indexOf(row.share)) continue;
      }
      const spans = [];
      row.changes.forEach(([t, status], i) => {
        const end = row.changes[i + 1]?.[0] ?? now;
        if (status !== 'off' && end > from) spans.push([Math.max(t, from), end, status]);
      });
      if (spans.length) out.push({ key, ...row.meta, spans, ctx: (row.ctx || []).filter(([t]) => t >= from) });
    }
    return { from, now, rows: out };
  }
}
