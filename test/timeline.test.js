import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StatusLog } from '../server/timeline.js';

const H = 3600e3;
const agent = (key, status, more = {}) => ({ key, name: key, status, kind: 'claude', project: 'p', ...more });

test('status changes become spans; an agent that disappears ends its span', () => {
  const log = new StatusLog();
  const t0 = 10 * H;
  log.record([agent('a', 'working')], t0);
  log.record([agent('a', 'working')], t0 + 60e3); // no change
  log.record([agent('a', 'waiting'), agent('b', 'offline')], t0 + 120e3);
  log.record([agent('a', 'idle'), agent('b', 'working', { machine: 'laptop' })], t0 + 180e3);
  log.record([agent('b', 'working', { machine: 'laptop' })], t0 + 240e3);
  const { rows, from, now } = log.spans(1, t0 + 300e3, () => 'activity');
  assert.equal(now - from, H);
  assert.deepEqual(rows.find((r) => r.key === 'a').spans, [[t0, t0 + 120e3, 'working'], [t0 + 120e3, t0 + 180e3, 'waiting'], [t0 + 180e3, t0 + 240e3, 'idle']]);
  const b = rows.find((r) => r.key === 'b');
  assert.deepEqual(b.spans, [[t0 + 180e3, t0 + 300e3, 'working']], 'offline is not shown; a running span lasts until now');
  assert.equal(b.machine, 'laptop');
});

test('only the requested window, and nothing older than a day is kept', () => {
  const log = new StatusLog();
  log.record([agent('old', 'working')], 0);
  log.record([agent('old', 'idle'), agent('new', 'working')], 2 * H);
  log.record([agent('new', 'working')], 3 * H);
  assert.deepEqual(log.spans(0.5, 3 * H).rows.map((r) => r.key).sort(), ['new', 'old']);
  assert.deepEqual(log.spans(0.5, 3 * H).rows.find((r) => r.key === 'old').spans, [[2.5 * H, 3 * H, 'idle']], 'clipped to the window');
  log.record([agent('new', 'working')], 27.5 * H);
  assert.deepEqual([...log.rows.keys()], ['new'], 'gone for a day: forgotten');
  assert.equal(log.rows.get('new').changes.length, 1);
});

test('a reporting machine that is gone, or now shares less, loses its rows', () => {
  const log = new StatusLog();
  log.record([agent('pc:1', 'working', { machine: 'pc', share: 'full', name: 'fix the login bug' }), agent('local', 'working')], H);
  const keys = (levelNow) => log.spans(1, 1.5 * H, levelNow).rows.map((r) => r.key).sort();
  assert.deepEqual(keys(() => 'full'), ['local', 'pc:1']);
  assert.deepEqual(keys(() => 'metadata'), ['local'], 'lowered: its old names are not served');
  assert.deepEqual(keys(() => null), ['local'], 'gone');
});

test('one machine can only keep 100 rows, and never pushes out the others', () => {
  const log = new StatusLog();
  log.record([agent('mine', 'working')], 0);
  for (let i = 0; i < 300; i++) log.record([agent('mine', 'working'), agent(`x:${i}`, 'working', { machine: 'x', share: 'full' })], i + 1);
  assert.ok(log.rows.has('mine'));
  assert.equal([...log.rows.values()].filter((r) => r.meta.machine === 'x').length, 100);
  assert.ok(log.rows.has('x:299') && !log.rows.has('x:0'), 'the oldest of that machine go');
});
