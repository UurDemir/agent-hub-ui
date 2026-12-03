// Merges the activity collectors (Claude Code, Codex…) into one source with the collector
// interface the server and the reporter use: 'events' (key, events), 'tick', snapshot(), allEvents().
import { EventEmitter } from 'node:events';

export class Sources extends EventEmitter {
  constructor(collectors) {
    super();
    this.collectors = collectors;
    for (const c of collectors) c.on('events', (key, events) => this.emit('events', key, events));
    // Every collector ticks once a second; one tick is enough to send a fresh snapshot.
    collectors[0]?.on('tick', () => this.emit('tick'));
  }

  start() { for (const c of this.collectors) c.start(); }
  snapshot() { return this.collectors.flatMap((c) => c.snapshot()); }
  // Hands a message ({ text, images: [base64] }) to a session; throws if it can't take one.
  async message(key, msg) {
    for (const c of this.collectors) {
      if (!c.message || !c.snapshot().some((a) => a.key === key)) continue;
      if (!c.snapshot().some((a) => a.key === key && a.canMessage)) break;
      return c.message(key, msg);
    }
    throw Object.assign(new Error('That session is not running, or can\'t take messages'), { status: 404 });
  }
  allEvents(limit) { return Object.assign({}, ...this.collectors.map((c) => c.allEvents(limit))); }
}
