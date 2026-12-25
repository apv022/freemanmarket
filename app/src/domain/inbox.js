// Private messages for an account whose key is in a signer app or a browser's signer. It asks a person before it opens each one, so
// here each is asked about once, a few at a time, and what was read (or can't be) is remembered across reloads.
import { logWarn } from '../core/log.js';

const KEY = 'inbox_done_v1';
const AT_ONCE = 4;   // a signer app shows these together
const KEEP = 4000;

export class Inbox {
  constructor(store) {
    this.store = store;
    this.done = new Map();    // message id -> whose
    this.asked = new Set();   // in line, being asked about, or turned down since this page was opened
    this.line = [];
    this.busy = 0;
    this.paused = false;
  }

  async load() {
    const rows = await this.store.get(KEY);
    if (Array.isArray(rows)) this.done = new Map([...rows, ...this.done]);
  }

  take(wrap, owner, open, read) {
    if (this.done.has(wrap.id) || this.asked.has(wrap.id)) return;
    this.asked.add(wrap.id);
    this.line.push({ wrap, owner, open, read });
    this.next();
  }

  next() {
    while (!this.paused && this.busy < AT_ONCE && this.line.length) {
      this.busy += 1;
      this.one(this.line.shift()).finally(() => { this.busy -= 1; this.next(); });
    }
  }

  async one(item) {
    let opened;
    try { opened = await item.open(); } catch (err) {
      if (/^SIGNER_LOST/.test(err?.message)) {
        // Nobody is answering. Ask again when they're back, not over and over behind their back.
        this.paused = true;
        this.line.unshift(item);
      } else if (!err?.signer || err.signer === 'not an order') await this.know(item.wrap, item.owner); // broken, or SolCrypt looked and it isn’t ours to read. That won’t change.
      return;
    }
    try { await item.read(opened); await this.know(item.wrap, item.owner); } catch (err) { logWarn('inbox', err?.message || 'not read'); this.asked.delete(item.wrap.id); }
  }

  resume() { this.paused = false; this.next(); }

  know(wrap, owner) {
    this.done.set(wrap.id, owner);
    while (this.done.size > KEEP) this.done.delete(this.done.keys().next().value);
    return this.store.set(KEY, [...this.done]);
  }

  /** The account left this phone, its orders with it. If it comes back, it can ask again. */
  forget(owner) {
    this.line = this.line.filter((x) => x.owner !== owner);
    for (const [id, who] of this.done) if (who === owner) { this.done.delete(id); this.asked.delete(id); }
    this.resume();
    return this.store.set(KEY, [...this.done]);
  }
}
