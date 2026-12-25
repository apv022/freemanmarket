// Markets: named groups of relays. "Nostr" is the open one everybody shares. Inside Sol there is also the Sol market,
// seen only by the people its owner picks. A seller can add their own groups. Each listing remembers which markets it
// was put in, and everything about it afterwards (a new price, one sold, a buyer's order) goes to those and no others.
// Looking around in a market never lists anything there.
import { normalizeRelayUrl, RELAY_NAMES, isSolOnly, SOL_ONLY_TAGS } from '../core/relays.js';
import { host, isSolMedia, SOL_RELAY } from '../core/host.js';
import { randomHex } from '../core/crypto.js';

export const NOSTR = 'nostr';
export const SOL = 'sol';
/** NIP-78 app data, signed by a Nostr key: "I belong to this person on Sol". It only ever goes to people on Sol. */
export const KIND_SOL_LINK = 30078;
const LINK_D = 'freeman-sol';

const uniq = (list) => [...new Set(list)];

export class Markets {
  constructor(app) {
    this.app = app;
    this.placed = {};   // listing coordinate -> { m: [market], r: { market: [relays it went to] }, s: { market: event id that arrived } }
    this.known = {};    // your key -> { p: signed profile, l: signed Sol link, m: { market: profile id sent there } }
    this.via = {};      // order id -> [market]
    this.view = null;
  }

  async load() {
    const get = (k) => this.app.store.get(k);
    const [placed, known, via, view, seen] = await Promise.all(['placed_v1', 'introduced_v1', 'order_via_v1', 'market_view_v1', 'seen_v1'].map(get));
    this.fresh = !placed; // from before listings had places: everything listed then went to Nostr
    this.placed = placed || {};
    this.known = known || {};
    this.via = via || {};
    this.view = view;
    for (const [id, urls] of Object.entries(seen || {})) this.app.pool.seen.set(id, new Set(urls));
  }

  /** Before this version there was one market, so whatever is on this phone already is in it. */
  async adoptOld(listings) {
    if (!this.fresh) return;
    this.fresh = false;
    if (!host.sol) for (const l of listings) this.placed[l.coord] = { m: [NOSTR], r: {}, s: { [NOSTR]: l.id } };
    await this.savePlaces();
  }

  savePlaces() { return this.app.store.set('placed_v1', this.placed); }
  saveKnown() { return this.app.store.set('introduced_v1', this.known); }

  // ---- the markets ----

  get settings() { return this.app.settings; }
  get groups() { return this.settings.markets || []; }

  list() {
    return [...(host.sol ? [{ id: SOL, relays: [SOL_RELAY] }] : []), { id: NOSTR, relays: this.settings.relays }, ...this.groups];
  }

  get(id) { return this.list().find((m) => m.id === id) || null; }
  has(id) { return Boolean(this.get(id)); }
  info(url) { return { name: RELAY_NAMES[url] || '', read: true, write: true, ...(this.settings.relayInfo?.[url] || {}) }; }
  /** Every relay the owner has added, whether or not it is in a market. */
  relays() { return uniq([...this.settings.relays, ...this.groups.flatMap((g) => g.relays), ...Object.keys(this.settings.relayInfo || {})]); }
  readable(id) { return (this.get(id)?.relays || []).filter((u) => this.info(u).read); }
  writable(id) { return (this.get(id)?.relays || []).filter((u) => this.info(u).write); }
  marketsOf(url) { return this.list().filter((m) => m.relays.includes(url)).map((m) => m.id); }

  get current() { return this.has(this.view) ? this.view : this.list()[0].id; }
  async look(id) {
    if (!this.has(id)) return;
    this.view = id;
    await this.app.store.set('market_view_v1', id);
  }

  /**
   * On a website, always. Inside Sol the open relays stay out of it until there is a reason: looking at Nostr,
   * something listed or bought there, or a counter that is open for business.
   */
  usesNostr() {
    return !host.sol || this.current === NOSTR || Boolean(this.app.till.armed) || Object.values(this.placed).some((p) => p.m.includes(NOSTR)) || Object.values(this.via).some((v) => v.includes(NOSTR));
  }

  /** Where to listen for orders and messages. */
  inbox() { return uniq(this.list().filter((m) => m.id !== NOSTR || this.usesNostr()).flatMap((m) => this.readable(m.id))); }

  // ---- managing them ----

  async addGroup(name, relays = []) {
    const g = { id: `g${randomHex(4)}`, name: String(name).trim().slice(0, 40), relays: relays.map(normalizeRelayUrl).filter(Boolean) };
    if (!g.name) throw new Error('Give the group a name.');
    this.settings.markets = [...this.groups, g];
    await this.app.persistSettings();
    return g;
  }

  async changeGroup(id, patch) {
    this.settings.markets = this.groups.map((g) => (g.id === id ? { ...g, ...patch, id } : g));
    await this.app.persistSettings();
  }

  async removeGroup(id) {
    this.settings.markets = this.groups.filter((g) => g.id !== id);
    await this.app.persistSettings();
  }

  async setRelay(url, patch) {
    this.settings.relayInfo = { ...this.settings.relayInfo, [url]: { ...this.info(url), ...patch } };
    await this.app.persistSettings();
  }

  /** Put a relay in exactly these markets. */
  async sortRelay(url, ids) {
    const put = (list, on) => (on ? uniq([...list, url]) : list.filter((u) => u !== url));
    this.settings.relays = put(this.settings.relays, ids.includes(NOSTR));
    this.settings.markets = this.groups.map((g) => ({ ...g, relays: put(g.relays, ids.includes(g.id)) }));
    await this.setRelay(url, {});
  }

  async removeRelay(url) {
    const { [url]: _, ...rest } = this.settings.relayInfo || {};
    this.settings.relayInfo = rest;
    this.settings.relays = this.settings.relays.filter((u) => u !== url);
    this.settings.markets = this.groups.map((g) => ({ ...g, relays: g.relays.filter((u) => u !== url) }));
    await this.app.persistSettings();
  }

  // ---- where a listing is ----

  seenOn(l) { return this.app.pool.seen.get(l.id) || new Set(); }

  /** Which markets hold it. One of yours without a record (listed with another app or device) goes by where it turned up. */
  places(l) {
    const p = this.placed[l.coord];
    if (p) return p.m;
    if (isSolOnly(l.raw)) return host.sol ? [SOL] : [];
    const seen = [...this.seenOn(l)];
    if (!seen.length) return host.sol ? [] : [NOSTR];
    const found = uniq(seen.flatMap((u) => this.marketsOf(u)));
    // A relay that is both in a group and in the open market says nothing about which was meant, so it isn't taken as open.
    const open = seen.some((u) => { const m = this.marketsOf(u); return !m.length || (m.length === 1 && m[0] === NOSTR); });
    return found.filter((id) => id !== NOSTR || open);
  }

  /** The relays a change to this listing goes to, for each market it is in. */
  routes(l, ids = this.places(l)) {
    const p = this.placed[l.coord];
    return ids.map((id) => {
      const went = (p?.r?.[id] || []).filter((u) => this.info(u).write); // still there if it has left the group since
      const homes = id === NOSTR ? this.app.homes.get(l.pubkey) || [] : [];
      return { id, relays: uniq([...this.writable(id), ...went, ...homes]) };
    });
  }

  async place(coord, ids) {
    const old = this.placed[coord] || {};
    const keep = (o) => Object.fromEntries(Object.entries(o || {}).filter(([id]) => ids.includes(id)));
    this.placed[coord] = { m: [...ids], r: Object.fromEntries(ids.map((id) => [id, uniq([...(old.r?.[id] || []), ...this.writable(id)])])), s: keep(old.s) };
    await this.savePlaces();
  }

  async arrived(coord, id, eventId) {
    const p = this.placed[coord];
    if (!p?.m.includes(id)) return;
    p.s = { ...p.s, [id]: eventId };
    await this.savePlaces();
    this.app.notify('placed');
  }

  /** Has this version reached that market yet? */
  isThere(l, id) { const p = this.placed[l.coord]; return p ? p.s?.[id] === l.id : this.seenOn(l).size > 0; }

  async forget(coord) { delete this.placed[coord]; await this.savePlaces(); }

  /** Does it belong on this market's page? */
  shows(l, id) {
    if (id === NOSTR && !host.sol && !this.groups.length) return true;
    if (this.placed[l.coord]) return this.placed[l.coord].m.includes(id);
    if (isSolOnly(l.raw)) return id === SOL;
    const seen = this.seenOn(l);
    if (id !== NOSTR) return (this.get(id)?.relays || []).some((u) => seen.has(u));
    if (!seen.size) return !host.sol;
    const own = new Set([SOL_RELAY, ...this.groups.flatMap((g) => g.relays).filter((u) => !this.settings.relays.includes(u))]);
    return [...seen].some((u) => !own.has(u));
  }

  /** The markets a buyer can see it in: the one they are looking at first. */
  seenIn(l) {
    const ids = this.list().map((m) => m.id).filter((id) => this.shows(l, id));
    return ids.length ? ids.sort((a, b) => (b === this.current) - (a === this.current)) : [isSolOnly(l.raw) ? SOL : NOSTR]; // opened from a link, so nobody has it in front of them
  }

  readFor(l) { return uniq(this.seenIn(l).flatMap((id) => this.readable(id))); }

  /** Relays for a link to it. An address on Sol means nothing in a link. */
  hints(l) { return uniq((this.placed[l.coord] ? this.places(l) : this.seenIn(l)).flatMap((id) => this.writable(id))).filter((u) => u !== SOL_RELAY); }

  /** Can somebody without Sol open it? */
  isOpen(l) { return this.hints(l).length > 0; }

  /** What a new listing is ticked for. Inside Sol, Nostr is never ticked for you. */
  usual() { return [this.list()[0].id]; }

  /** Make the listing itself match where it is going. */
  mark(template, ids) {
    const solOnly = ids.length === 1 && ids[0] === SOL;
    const marked = isSolOnly(template);
    let tags = template.tags.filter((x) => !(marked && x[0] === '-') && !(x[0] === 'spec' && x[1] === 'market'));
    if (solOnly) tags = [...tags, ...SOL_ONLY_TAGS.map((x) => [...x])];
    // A picture kept on Sol names its owner and opens nowhere else.
    if (ids.some((id) => id !== SOL)) tags = tags.filter((x) => !(x[0] === 'image' && isSolMedia(x[1])) && !(x[0] === 'imeta' && x.some((v) => isSolMedia(String(v).replace(/^url /, '')))));
    return { ...template, tags };
  }

  // ---- who you are there ----

  /** Signed once per key: which Sol person it belongs to, so an order can find its way back. */
  async solLink(signer, pubkey) {
    const k = (this.known[pubkey] ||= {});
    const mine = (ev) => ev?.tags?.some((x) => x[0] === 'sol' && x[1] === host.me);
    if (!mine(k.l)) {
      if (!host.me) throw new Error('Your Anchor hasn’t answered yet. Try again in a moment.');
      k.l = await signer.signEvent({ kind: KIND_SOL_LINK, tags: [['d', LINK_D], ['sol', host.me]], content: '' });
      await this.saveKnown();
    }
    return k.l;
  }

  /** The markets that should hear about a new name or picture. */
  profilePlaces(pubkey) {
    const ids = uniq([...(host.sol ? [] : [NOSTR]), ...Object.keys(this.known[pubkey]?.m || {}), ...Object.entries(this.placed).filter(([c]) => c.split(':')[1] === pubkey).flatMap(([, p]) => p.m)]);
    return ids.filter((id) => this.has(id));
  }

  // ---- orders ----

  /** An order stays in the market it came from. */
  async route(orderId, ids) {
    const old = this.via[orderId] || [];
    const all = uniq([...old, ...ids]);
    if (all.length === old.length) return;
    this.via[orderId] = all;
    await this.app.store.set('order_via_v1', this.via);
  }

  /** Which market a message came through, given what is known about the listing it is about. */
  cameFrom(url, l) {
    const ids = this.marketsOf(url);
    if (!ids.length) return [NOSTR];
    if (ids.length === 1) return ids;
    const near = l ? ids.filter((id) => (this.placed[l.coord] ? this.places(l) : this.seenIn(l)).includes(id)) : [];
    return near.length ? near : ids.filter((id) => id !== NOSTR);
  }

  routeOf(orderId, l) {
    const v = (this.via[orderId] || []).filter((id) => this.has(id));
    if (v.length) return v;
    if (l && this.app.isMine(l)) { const p = this.places(l); if (p.length) return p; }
    return l ? this.seenIn(l).slice(0, 1) : [host.sol ? SOL : NOSTR];
  }
}
