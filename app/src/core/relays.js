// Multi-relay Nostr WebSocket pool with failover, signature verification, deduplication,
// addressable newest-version resolution, NIP-09 deletion handling, NIP-40 expiry,
// NIP-42 AUTH, and client-side flood/rate limits.
import { verifyEvent, validateEvent, randomHex, generateSecretKey, finalizeEvent } from './crypto.js';
import { logInfo, logWarn } from './log.js';
import { host, SOL_RELAY } from './host.js';

export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://relay.plebeian.market', // Plebeian Market's own, so shoppers there see what is listed here (APV, December 25, 2026)
];
/** What people call one, where its address says less. Anyone can rename it. */
export const RELAY_NAMES = { 'wss://relay.plebeian.market': 'Plebeian Market' };

/** Goes up when DEFAULT_RELAYS changes. Kept with the settings, so a relay somebody took out is never put back. */
export const RELAY_SET = 2;
const SETS = { 1: DEFAULT_RELAYS.slice(0, 4) };
/** Saved settings, with the relays that became usual since. Only for a list its owner never touched. */
export function withUsualRelays(saved) {
  const from = saved.relaySet || 1;
  if (from >= RELAY_SET || !Array.isArray(saved.relays)) return { ...saved, relaySet: RELAY_SET };
  const old = SETS[from];
  const known = [...Object.keys(saved.relayInfo || {}), ...(saved.markets || []).flatMap((g) => g.relays || [])];
  const touched = String(saved.relays) !== String(old) || DEFAULT_RELAYS.some((u) => (old.includes(u) ? saved.relayInfo?.[u] : known.includes(u)));
  return { ...saved, relays: touched ? saved.relays : [...DEFAULT_RELAYS], relaySet: RELAY_SET };
}

const MAX_EVENT_BYTES = 128 * 1024;
const MAX_EVENTS_PER_SEC_PER_RELAY = 300;
const MAX_BULK_QUEUE = 1500;
const CONNECT_TIMEOUT_MS = 6000;
const MAX_FUTURE_SKEW_SEC = 15 * 60; // Reject events dated >15 min in the future

/** An Anchor can reach a relay in the same house without a certificate. A website can't. */
const onHomeNetwork = (h) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)[\d.]+$/.test(h) || h.endsWith('.local') || h.endsWith('.ts.net');

export function normalizeRelayUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === SOL_RELAY) return host.sol ? s : null; // the Sol market answers like a relay, and only inside Sol
  try {
    const u = new URL(s);
    const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]' || (host.sol && onHomeNetwork(u.hostname));
    if (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && isLocal)) return null;
    if (u.username || u.password) return null;
    return u.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/** A listing kept on Sol says so in itself, along with NIP-70's "-", which asks relays not to take it from anybody else. */
export const SOL_ONLY_TAGS = [['-'], ['spec', 'market', 'sol']];
export const isSolOnly = (ev) => (ev?.tags || []).some((x) => x[0] === 'spec' && x[1] === 'market' && x[2] === 'sol');

export function isEventExpired(ev, nowSec = Math.floor(Date.now() / 1000)) {
  if (!ev || !Array.isArray(ev.tags)) return false;
  for (const tag of ev.tags) {
    if (Array.isArray(tag) && tag[0] === 'expiration' && tag[1]) {
      const exp = Number(tag[1]);
      if (Number.isFinite(exp) && exp > 0 && nowSec >= exp) return true;
    }
  }
  return false;
}

export function getAddressableKey(ev) {
  if (!ev) return null;
  if (ev.kind === 0 || ev.kind === 3 || (ev.kind >= 10000 && ev.kind < 20000)) {
    return `${ev.kind}:${ev.pubkey}:`;
  }
  if (ev.kind >= 30000 && ev.kind < 40000) {
    const dTag = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === 'd');
    const dVal = dTag ? String(dTag[1] ?? '') : '';
    return `${ev.kind}:${ev.pubkey}:${dVal}`;
  }
  return null;
}

/**
 * Pure verified event reducer: deduplicates, verifies BIP-340 signature, filters expired
 * events, tracks NIP-09 deletions (checking author === target author), and retains only
 * the newest valid version for replaceable/addressable events (tie-break lowest id per NIP-01).
 */
export class VerifiedEventStore {
  constructor() {
    this.byId = new Map();
    this.addressable = new Map(); // coord -> event
    this.deletedIds = new Map();  // eventId -> authorPubkey
    this.deletedCoords = new Map(); // coord -> { pubkey, created_at }
    this.rejected = { badSig: 0, expired: 0, future: 0, oversized: 0, flood: 0, deleted: 0 };
  }

  accept(ev, nowSec = Math.floor(Date.now() / 1000)) {
    if (!ev || typeof ev !== 'object') return { ok: false, reason: 'malformed' };
    const rawLen = JSON.stringify(ev).length;
    if (rawLen > MAX_EVENT_BYTES) {
      this.rejected.oversized++;
      return { ok: false, reason: 'oversized' };
    }
    // Several relays send the same event. Check the id first: a signature check costs a phone milliseconds each.
    if (typeof ev.id === 'string' && this.byId.has(ev.id)) {
      return { ok: false, reason: 'duplicate', event: this.byId.get(ev.id) };
    }
    if (!validateEvent(ev) || !verifyEvent(ev)) {
      this.rejected.badSig++;
      return { ok: false, reason: 'bad_signature' };
    }
    if (ev.created_at > nowSec + MAX_FUTURE_SKEW_SEC) {
      this.rejected.future++;
      return { ok: false, reason: 'future_timestamp' };
    }
    if (isEventExpired(ev, nowSec)) {
      this.rejected.expired++;
      return { ok: false, reason: 'expired' };
    }
    // NIP-09 deletion request handling
    if (ev.kind === 5) {
      this.byId.set(ev.id, ev);
      for (const tag of ev.tags || []) {
        if (tag[0] === 'e' && tag[1]) {
          this.deletedIds.set(tag[1], ev.pubkey);
          const existing = this.byId.get(tag[1]);
          if (existing && existing.pubkey === ev.pubkey) {
            this.byId.delete(tag[1]);
            const coord = getAddressableKey(existing);
            if (coord && this.addressable.get(coord)?.id === existing.id) {
              this.addressable.delete(coord);
            }
          }
        }
        if (tag[0] === 'a' && tag[1]) {
          const parts = String(tag[1]).split(':');
          if (parts.length >= 3 && parts[1] === ev.pubkey) {
            const prevDel = this.deletedCoords.get(tag[1]);
            if (!prevDel || ev.created_at >= prevDel.created_at) {
              this.deletedCoords.set(tag[1], { pubkey: ev.pubkey, created_at: ev.created_at });
            }
            const cur = this.addressable.get(tag[1]);
            if (cur && cur.pubkey === ev.pubkey && cur.created_at <= ev.created_at) {
              this.addressable.delete(tag[1]);
            }
          }
        }
      }
      return { ok: true, event: ev, replaced: false };
    }

    // Check if already deleted by its own author
    if (this.deletedIds.get(ev.id) === ev.pubkey) {
      this.rejected.deleted++;
      return { ok: false, reason: 'deleted' };
    }
    const coord = getAddressableKey(ev);
    if (coord) {
      const del = this.deletedCoords.get(coord);
      if (del && del.pubkey === ev.pubkey && ev.created_at <= del.created_at) {
        this.rejected.deleted++;
        return { ok: false, reason: 'deleted' };
      }
      const prev = this.addressable.get(coord);
      if (prev) {
        const isOlder = ev.created_at < prev.created_at ||
          (ev.created_at === prev.created_at && ev.id > prev.id);
        if (isOlder) {
          return { ok: false, reason: 'stale' };
        }
        this.addressable.set(coord, ev);
        this.byId.set(ev.id, ev);
        return { ok: true, event: ev, replaced: true, previous: prev };
      }
      this.addressable.set(coord, ev);
    }

    this.byId.set(ev.id, ev);
    return { ok: true, event: ev, replaced: false };
  }

  getAddressable(kind, pubkey, d = '') {
    return this.addressable.get(`${kind}:${pubkey}:${d}`) || null;
  }

  listByKind(kind) {
    const out = [];
    if (kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000) || (kind >= 30000 && kind < 40000)) {
      for (const ev of this.addressable.values()) {
        if (ev.kind === kind && !isEventExpired(ev)) out.push(ev);
      }
    } else {
      for (const ev of this.byId.values()) {
        if (ev.kind === kind && !isEventExpired(ev)) out.push(ev);
      }
    }
    return out.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  }
}

class RelayConnection {
  constructor(url, pool) {
    this.url = url;
    this.pool = pool;
    this.ws = null;
    this.state = 'closed'; // connecting | open | closed
    this.lastError = '';
    this.latencyMs = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.closedManually = false;
    this.subs = new Map(); // subId -> { filters, onEvent, onEose }
    this.pendingPublish = new Map(); // eventId -> { resolve, timer }
    this.windowSec = 0;
    this.windowCount = 0;
  }

  connect() {
    if (this.closedManually) return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.state = 'connecting';
    const started = Date.now();
    try {
      const WS = this.pool.WebSocketImpl || globalThis.WebSocket;
      const ws = new WS(this.url);
      this.ws = ws;
      // Venue Wi-Fi can swallow a handshake without an error. Give up and retry instead of hanging.
      const stuck = setTimeout(() => {
        if (ws.readyState !== 0) return;
        this.lastError = 'connect timeout';
        try { ws.close(); } catch { /* ignore */ }
        if (this.ws === ws) this.dropped();
      }, CONNECT_TIMEOUT_MS);
      stuck.unref?.();
      ws.onopen = () => {
        clearTimeout(stuck);
        if (this.ws !== ws) return;
        this.state = 'open';
        this.latencyMs = Date.now() - started;
        this.lastError = '';
        this.reconnectAttempts = 0;
        logInfo('relay', `connected ${this.url}`);
        // Replay all active subscriptions
        for (const [subId, sub] of this.subs.entries()) {
          this.sendRaw(['REQ', subId, ...sub.filters]);
        }
        this.pool.emitStatus();
      };
      ws.onmessage = (msg) => {
        if (this.ws !== ws) return;
        this.handleMessage(typeof msg.data === 'string' ? msg.data : String(msg.data));
      };
      ws.onerror = () => {
        this.lastError = 'connection error';
      };
      ws.onclose = () => {
        clearTimeout(stuck);
        if (this.ws === ws) this.dropped();
      };
    } catch (err) {
      this.state = 'closed';
      this.lastError = err?.message || 'failed to open';
      this.pool.emitStatus();
      if (!this.closedManually) this.scheduleReconnect();
    }
  }

  dropped() {
    this.state = 'closed';
    this.ws = null;
    for (const [eid, p] of this.pendingPublish.entries()) {
      clearTimeout(p.timer);
      p.resolve({ relay: this.url, ok: false, message: 'disconnected' });
      this.pendingPublish.delete(eid);
    }
    this.pool.emitStatus();
    if (!this.closedManually) this.scheduleReconnect();
  }

  /**
   * Replace the socket even if it claims to be open. After a phone wakes up, a socket often still
   * says "open" while the network behind it is long gone, and nothing would ever arrive on it.
   */
  refresh() {
    const old = this.ws;
    this.ws = null;
    this.reconnectAttempts = 0;
    if (old) { try { old.close(); } catch { /* ignore */ } }
    this.dropped();
    this.connect();
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.closedManually) return;
    const delay = Math.min(15000, 500 * Math.pow(2, Math.min(this.reconnectAttempts, 5)));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  sendRaw(arr) {
    if (this.ws && this.ws.readyState === 1) {
      try {
        this.ws.send(JSON.stringify(arr));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  handleMessage(raw) {
    if (raw.length > MAX_EVENT_BYTES + 2048) {
      this.pool.store.rejected.oversized++;
      return;
    }
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!Array.isArray(msg) || msg.length < 2) return;

    const [type, arg1, arg2, arg3] = msg;
    if (type === 'EVENT' && typeof arg1 === 'string' && arg2 && typeof arg2 === 'object') {
      const sec = Math.floor(Date.now() / 1000);
      if (sec !== this.windowSec) {
        this.windowSec = sec;
        this.windowCount = 0;
      }
      this.windowCount++;
      if (this.windowCount > this.pool.maxEventsPerSec) {
        this.pool.store.rejected.flood++;
        return;
      }
      const sub = this.subs.get(arg1);
      if (sub?.bulk) this.pool.enqueueBulk(arg2, sub, this.url);
      else this.pool.deliver(arg2, sub, this.url);
    } else if (type === 'EOSE' && typeof arg1 === 'string') {
      const sub = this.subs.get(arg1);
      // "That's all" waits its turn behind the events that came before it.
      if (sub?.bulk) this.pool.enqueueBulk(null, sub, this.url);
      else if (sub?.onEose) sub.onEose(this.url);
    } else if (type === 'OK' && typeof arg1 === 'string') {
      const p = this.pendingPublish.get(arg1);
      if (p) {
        clearTimeout(p.timer);
        this.pendingPublish.delete(arg1);
        p.resolve({ relay: this.url, ok: Boolean(arg2), message: String(arg3 || '') });
      }
    } else if (type === 'AUTH' && typeof arg1 === 'string' && this.pool.authSigner) {
      // NIP-42 AUTH response
      this.pool.authSigner({
        kind: 22242,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['relay', this.url], ['challenge', arg1]],
        content: '',
      }).then((signed) => {
        if (signed) this.sendRaw(['AUTH', signed]);
      }).catch(() => {});
    } else if (type === 'NOTICE' && typeof arg1 === 'string') {
      logWarn('relay-notice', `${this.url}: ${arg1.slice(0, 120)}`);
    }
  }

  subscribe(subId, filters, onEvent, onEose, bulk = false) {
    this.subs.set(subId, { filters, onEvent, onEose, bulk });
    if (this.state === 'open') {
      this.sendRaw(['REQ', subId, ...filters]);
    } else {
      this.connect();
    }
  }

  unsubscribe(subId) {
    this.subs.delete(subId);
    if (this.state === 'open') this.sendRaw(['CLOSE', subId]);
  }

  publish(event, timeoutMs = 4500, extra = null) {
    return new Promise((resolve) => {
      const finish = (res) => resolve(res);
      const attemptSend = () => {
        const timer = setTimeout(() => {
          this.pendingPublish.delete(event.id);
          finish({ relay: this.url, ok: false, message: 'timeout' });
        }, timeoutMs);
        this.pendingPublish.set(event.id, { resolve: finish, timer });
        if (!this.sendRaw(extra && this.url === SOL_RELAY ? ['EVENT', event, extra] : ['EVENT', event])) {
          clearTimeout(timer);
          this.pendingPublish.delete(event.id);
          finish({ relay: this.url, ok: false, message: 'send failed' });
        }
      };
      if (this.state === 'open') {
        attemptSend();
        return;
      }
      this.connect();
      const waitStart = Date.now();
      const poll = setInterval(() => {
        if (this.state === 'open') {
          clearInterval(poll);
          attemptSend();
        } else if (Date.now() - waitStart >= timeoutMs) {
          clearInterval(poll);
          finish({ relay: this.url, ok: false, message: 'connect timeout' });
        }
      }, 60);
    });
  }

  close() {
    this.closedManually = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [, p] of this.pendingPublish.entries()) {
      clearTimeout(p.timer);
      p.resolve({ relay: this.url, ok: false, message: 'closed' });
    }
    this.pendingPublish.clear();
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.state = 'closed';
  }
}

export class RelayPool {
  constructor({ relays = DEFAULT_RELAYS, WebSocketImpl = null, maxEventsPerSec = MAX_EVENTS_PER_SEC_PER_RELAY } = {}) {
    this.WebSocketImpl = WebSocketImpl;
    this.maxEventsPerSec = maxEventsPerSec;
    this.bulk = [];
    this.bulkFirst = [];
    this.store = new VerifiedEventStore();
    this.seen = new Map(); // listing event id -> the relays that have it
    this.conns = new Map();
    this.statusListeners = new Set();
    this.authSigner = null;
    this.setRelays(relays);
  }

  deliver(raw, sub, relayUrl) {
    const res = this.store.accept(raw);
    if (res.ok || (res.reason === 'duplicate' && res.event?.sig === raw.sig)) this.sawOn(res.event, relayUrl);
    // A second subscription may ask for an event we already hold; it still needs to hear about it.
    const usable = res.ok || (res.reason === 'duplicate' && res.event);
    if (usable && sub?.onEvent) sub.onEvent(res.event, relayUrl);
  }

  /**
   * The public feed can bring hundreds of events at once. Check them in slices so taps stay instant.
   * `sub.bulk` can be a function that picks the events to check before all others. No `raw` means end of stored events.
   */
  enqueueBulk(raw, sub, relayUrl) {
    const queue = raw && typeof sub.bulk === 'function' && sub.bulk(raw) ? this.bulkFirst : this.bulk;
    if (raw && queue.length >= MAX_BULK_QUEUE) { this.store.rejected.flood++; return; }
    queue.push([raw, sub, relayUrl]);
    if (this.bulkTimer) return;
    const drain = () => {
      const until = Date.now() + 8;
      while ((this.bulkFirst.length || this.bulk.length) && Date.now() < until) {
        const [ev, to, url] = (this.bulkFirst.length ? this.bulkFirst : this.bulk).shift();
        if (ev) this.deliver(ev, to, url);
        else to.onEose?.(url);
      }
      this.bulkTimer = this.bulkFirst.length || this.bulk.length ? setTimeout(drain, 12) : null;
    };
    this.bulkTimer = setTimeout(drain, 0);
  }

  /** Which relays hold a listing decides which market it shows in, and where a change to it goes. */
  sawOn(ev, relayUrl) {
    if (!relayUrl || (ev?.kind !== 30402 && ev?.kind !== 30403)) return;
    if (!this.seen.has(ev.id)) this.seen.set(ev.id, new Set());
    this.seen.get(ev.id).add(relayUrl);
  }

  setAuthSigner(fn) {
    this.authSigner = fn;
  }

  onStatus(fn) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  emitStatus() {
    const list = this.getStatus();
    for (const fn of this.statusListeners) {
      try { fn(list); } catch { /* ignore */ }
    }
  }

  statusOf(url) {
    const c = this.conns.get(normalizeRelayUrl(url));
    return c ? { url: c.url, state: c.state, latencyMs: c.latencyMs, lastError: c.lastError } : { url, state: 'closed', latencyMs: null, lastError: '' };
  }

  getStatus() {
    return this.main.map((u) => this.conns.get(u)).filter(Boolean).map((c) => ({
      url: c.url,
      state: c.state,
      latencyMs: c.latencyMs,
      lastError: c.lastError,
    }));
  }

  getRelays() {
    return [...this.defaults.read]; // not the wallet's relay, nor one a link asked for: those are used by name only
  }

  ensureRelay(rawUrl) {
    const url = normalizeRelayUrl(rawUrl);
    if (!url) return null;
    if (!this.conns.has(url)) {
      const conn = new RelayConnection(url, this);
      this.conns.set(url, conn);
    }
    return this.conns.get(url);
  }

  /** `urls` is every relay in use. `read` and `write` are the ones meant when a call names none. */
  setRelays(urls, { read = urls, write = urls } = {}) {
    const clean = (list) => [...new Set((list || []).map(normalizeRelayUrl).filter(Boolean))];
    const normalized = clean(urls);
    this.defaults = { read: clean(read), write: clean(write) };
    const before = this.main || [];
    this.main = normalized;
    for (const url of before) {
      const conn = this.conns.get(url);
      if (conn && !normalized.includes(url)) {
        conn.close();
        this.conns.delete(url);
      }
    }
    for (const url of normalized) {
      this.ensureRelay(url);
    }
    this.emitStatus();
  }

  reconnectAll({ force = false } = {}) {
    for (const conn of this.conns.values()) {
      conn.closedManually = false;
      if (!conn.subs.size && !conn.ws) continue; // nothing is using this relay
      if (force) conn.refresh();
      else if (conn.state !== 'open') { conn.reconnectAttempts = 0; conn.connect(); }
    }
  }

  /** An empty list means nobody. Only leaving the relays out means the usual ones. */
  async publish(event, targetRelays = null, timeoutMs = 4500, { waitForAll = false, remember = true, extra = null } = {}) {
    if (!verifyEvent(event)) throw new Error('Refusing to publish unsigned or invalid event');
    let urls = targetRelays ? [...new Set(targetRelays.map(normalizeRelayUrl).filter(Boolean))] : this.defaults.write;
    if (isSolOnly(event)) urls = urls.filter((u) => u === SOL_RELAY); // whoever asks, and whatever list they pass
    if (remember) this.store.accept(event);
    const conns = urls.map((u) => this.ensureRelay(u)).filter(Boolean);
    // One dead relay must not hold up a sale: answer as soon as one relay has the event, and let the
    // others finish behind it. `settled` resolves with the full result for callers who want it.
    const results = [];
    const summary = () => {
      const accepted = results.filter((r) => r.ok).length;
      return { ok: accepted > 0, accepted, total: conns.length, results: [...results] };
    };
    const jobs = conns.map((c) => c.publish(event, timeoutMs, extra).then((r) => { results.push(r); if (r.ok) this.sawOn(event, r.relay); return r; }));
    const settled = Promise.all(jobs).then(summary);
    const first = new Promise((resolve) => { for (const j of jobs) j.then((r) => { if (r.ok) resolve(); }); });
    if (waitForAll) return settled;
    await Promise.race([first, settled]);
    return { ...summary(), settled };
  }

  subscribe(filters, { relays = null, onEvent = null, onEose = null, bulk = false } = {}) {
    const subId = `fm_${randomHex(6)}`;
    const filterList = Array.isArray(filters) ? filters : [filters];
    const urls = relays ? [...new Set(relays.map(normalizeRelayUrl).filter(Boolean))] : this.getRelays();
    const conns = urls.map((u) => this.ensureRelay(u)).filter(Boolean);
    if (!conns.length && onEose) setTimeout(() => onEose('', true), 0);
    const seenSub = new Set();
    let eoseCount = 0;
    const wrappedEvent = (ev, relayUrl) => {
      if (seenSub.has(ev.id)) return;
      seenSub.add(ev.id);
      if (onEvent) onEvent(ev, relayUrl);
    };
    const wrappedEose = (relayUrl) => {
      eoseCount++;
      if (onEose) onEose(relayUrl, eoseCount >= conns.length);
    };
    for (const c of conns) {
      c.subscribe(subId, filterList, wrappedEvent, wrappedEose, bulk);
    }
    return {
      subId,
      close: () => {
        for (const c of conns) c.unsubscribe(subId);
      },
    };
  }

  async queryOnce(filters, { relays = null, timeoutMs = 2500, enough = null } = {}) {
    return new Promise((resolve) => {
      const events = [];
      let done = false;
      let sub = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (sub) sub.close();
        resolve(events);
      };
      const timer = setTimeout(finish, timeoutMs);
      sub = this.subscribe(filters, {
        relays,
        onEvent: (ev) => {
          events.push(ev);
          // Stop waiting for slow relays once the caller has what it came for.
          if (enough && enough(events)) setTimeout(finish, 0);
        },
        onEose: (_url, allDone) => { if (allDone) finish(); },
      });
    });
  }

  async checkRelayHealth(url, timeoutMs = 2500) {
    const conn = this.ensureRelay(url);
    if (!conn) return { url, ok: false, latencyMs: null, error: 'invalid url' };
    const start = Date.now();
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok, error = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ url: conn.url, ok, latencyMs: ok ? Date.now() - start : null, error });
      };
      const timer = setTimeout(() => done(false, 'timeout'), timeoutMs);
      if (conn.state === 'open') {
        done(true);
        return;
      }
      conn.connect();
      const poll = setInterval(() => {
        if (conn.state === 'open') {
          clearInterval(poll);
          done(true);
        } else if (conn.lastError) {
          clearInterval(poll);
          done(false, conn.lastError);
        }
      }, 60);
      setTimeout(() => clearInterval(poll), timeoutMs + 50);
    });
  }

  /** Prove a relay both takes and returns an event, using a throwaway key and an event kind relays don't store. */
  async roundTrip(url, timeoutMs = 4000) {
    const conn = this.ensureRelay(url);
    if (!conn) return { url, ok: false, wrote: false, error: 'invalid url' };
    const sk = generateSecretKey();
    const probe = finalizeEvent({ kind: 20402, created_at: Math.floor(Date.now() / 1000), tags: [['t', 'freeman-check']], content: '' }, sk);
    const start = Date.now();
    return new Promise((resolve) => {
      let sub = null;
      let reason = '';
      let done = false;
      const finish = (ok, wrote) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sub?.close();
        resolve({ url: conn.url, ok, wrote, latencyMs: Date.now() - start, error: ok ? '' : (reason || conn.lastError || 'no answer') });
      };
      const timer = setTimeout(() => finish(false, false), timeoutMs);
      sub = this.subscribe([{ kinds: [20402], authors: [probe.pubkey] }], { relays: [conn.url], onEvent: () => finish(true, true) });
      conn.publish(probe, timeoutMs).then((r) => {
        if (!r.ok) { reason = r.message; if (r.message !== 'timeout') finish(false, false); }
      });
    });
  }

  closeAll() {
    if (this.bulkTimer) clearTimeout(this.bulkTimer);
    for (const conn of this.conns.values()) conn.close();
  }
}
