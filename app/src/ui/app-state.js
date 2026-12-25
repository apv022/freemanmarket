// Central client-side state & protocol orchestrator for Freeman Market Nostr PWA.
// Coordinates RelayPool, IdentityManager, StockLedger, NIP-17 inbox/outbox, Lightning
// (receive-only NWC + LUD-16/21 + Plan C Rehearsal), Bitcoin watch-only, lazy Monero,
// multi-source FX quotes, and iOS resume reconnection.
import { createStore, requestPersistentStorage, migrateSnapshot } from '../core/storage.js';
import { RelayPool, DEFAULT_RELAYS, RELAY_SET, normalizeRelayUrl, withUsualRelays } from '../core/relays.js';
import { host, linkBase, SOL_RELAY } from '../core/host.js';
import { Markets, NOSTR, SOL } from '../domain/markets.js';
import { wrapNip17, unwrapNip17, isHex64, nip19 } from '../core/crypto.js';
import { fetchMultiSourceRate } from '../core/fx.js';
import {
  KIND_LISTING,
  KIND_LISTING_DRAFT,
  MARKET_TAG,
  parseListingEvent,
  buildListingEventTemplate,
  buildDeleteListingTemplate,
  buildListingEditTemplate,
  buildStockTemplate,
  newestFirst,
} from '../domain/listing.js';
import {
  StockLedger,
  ORDER_STATES,
  reduceOrderEvents,
  buildOrderCreateRumor,
  buildPaymentRequestRumor,
  buildOrderActionRumor,
  buildShippingUpdateRumor,
  buildBuyerReceiptRumor,
  buildChatRumor,
} from '../domain/order.js';
import { IdentityManager, SIGNER_TYPES, watchApprovals } from '../domain/identity.js';
import { Inbox } from '../domain/inbox.js';
import { DEFAULT_BLOSSOM_SERVERS, OLD_BLOSSOM_SERVERS } from '../domain/media.js';
import {
  KIND_MUTE,
  KIND_REPORT,
  KIND_REVIEW,
  buildBuyerNoteEventTemplate,
  buildReportEventTemplate,
  parsePubkeyListFromEvent,
} from '../domain/trust.js';
import { claimHoldsUp } from '../domain/proof.js';
import {
  ReceiveOnlyNwcClient,
  requestLud16Invoice,
  checkLud21Verify,
  probeLightningAddress,
} from '../pay/lightning.js';
import { Till } from '../domain/till.js';
import { Belongings } from '../domain/belongings.js';
import {
  DEFAULT_ESPLORA_SERVERS,
  parseWatchOnlyKey,
  deriveBip84Address,
  checkBtcAddressViaEsplora,
} from '../pay/bitcoin.js';
import { decodeBolt11 } from '../core/bolt11.js';
import { CURRENCIES, formatUnitsToDecimal, parseDecimalToUnits, fiatCentsToSats, fiatCentsToPiconero, satsToFiatCents } from '../core/money.js';
import { logInfo, logWarn } from '../core/log.js';

const ASK_FRESH_SEC = 30 * 60; // somebody waiting on their order page for an invoice
const CHECK_CLAIM_MS = 20000;
const ORDER_FRESH_SEC = 15 * 60; // answer a tap from a few minutes ago, not one a relay replays from yesterday

export class FreemanApp {
  constructor() {
    this.store = createStore();
    this.identity = new IdentityManager(this.store);
    this.stock = new StockLedger();
    this.rehearsalMode = false;
    this.soundEnabled = true;

    this.settings = {
      relays: [...DEFAULT_RELAYS], // the open Nostr market
      relaySet: RELAY_SET,         // which usual relays this list started from
      relayInfo: {},               // relay -> { name, read, write }, for those the owner has touched
      markets: [],                 // the owner's own groups: { id, name, relays }
      linkBase: '',                // inside Sol: the public copy that links and codes point at
      blossomServers: [...DEFAULT_BLOSSOM_SERVERS],
      esploraUrl: DEFAULT_ESPLORA_SERVERS.mainnet[0].url,
      esploraNetwork: 'mainnet',
      minPowForStrangers: 0,
      moderationLists: [],
      fiatCurrency: 'CAD',
      fxSourcesOverride: null, // Optional local test endpoints
    };

    this.belongings = new Belongings(this.store); // each account's wallet, follows, hides and saved items
    this.markets = new Markets(this); // which relays belong together, and where each listing went

    this.pool = new RelayPool({ relays: this.settings.relays });
    this.nwcClients = new Map(); // connection link -> client
    this.moneroModule = null; // Lazy-loaded strictly on demand!

    this.profiles = new Map(); // pubkey -> { name, about, picture, lud16, nip05, createdAt }
    this.listings = new Map(); // coord -> parsedListing
    this.takenDown = {};       // coord -> when you took it down
    this.ownMeta = new Map();  // your key -> its whole profile, as last seen
    this.homes = new Map();    // your key -> other relays your listings live on
    this.shelf = Promise.resolve();
    this.shelving = new Set();
    this.modListBlocked = new Set();
    this.reviewsBySeller = new Map(); // sellerPubkey -> event[]
    this.reportsByTarget = new Map(); // pubkey -> event[]
    this.dmRelaysByPubkey = new Map(); // pubkey -> relay[]

    // Raw unwrapped NIP-17 rumors grouped by orderId -> Map<eventId, rumor>
    this.orderEvents = new Map();
    this.orders = new Map(); // orderId -> reduced order state
    this.activeDmSub = null;
    this.activeFeedSub = null;
    this.listeners = new Set();
    this.fxCache = { BTC: null, XMR: null };
    this.inPersonState = { qrMode: 'camera' }; // 'camera' | 'wallet'
    this.orderBy = {};          // buyer: which account asked, for orders sent with a throwaway key
    this.answering = new Set(); // in-person orders waiting for an invoice
    this.orderPay = {};         // buyer: the invoices this phone got for its orders, and what became of them
    this.ordersSeen = {};       // order id -> when it was last looked at
    this.claims = new Map();    // seller: buyers' receipts being checked
    this.purchases = {};        // what this phone bought at a counter, by payment hash
    this.outbox = [];           // signed events no relay has taken yet
    this.inbox = new Inbox(this.store);
    this.approvals = 0;         // how many things a signer app is asking somebody about
    watchApprovals((n) => { this.approvals = n; this.notify('signer'); });
    this.hiddenAt = 0;
    this.networkStarted = false;

    this.till = new Till({
      store: this.store,
      getSigner: (l) => this.identity.signerFor(l.pubkey),
      getWallet: (seller, { real = false } = {}) => {
        const nwc = this.nwcFor(seller);
        const { lud16 } = this.walletFor(seller);
        const kind = this.rehearsalMode && !real ? 'rehearsal' : nwc ? 'nwc' : lud16 ? 'lud16' : null;
        return { kind, nwc, lud16 };
      },
      resolveSats: (l) => this.resolveSatsAmount(l),
      relays: () => this.markets.writable(NOSTR),
      sellerName: (l) => this.identity.recordFor(l.pubkey)?.name || '',
      deliver: (ev) => this.deliver(ev),
      onChange: () => { this.refreshInbox(); this.notify('till'); },
      onPaid: (sale) => this.handleSalePaid(sale),
    });
  }

  subscribeChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(reason = 'update') {
    for (const fn of this.listeners) {
      try { fn(reason); } catch { /* ignore */ }
    }
  }

  // --- Whose is it? Everything a page shows is about the account in use. The work behind it covers them all. ---

  /** The account in use, or '' for nobody. */
  get activeKey() { return this.identity.getActiveRecord()?.pubkey || ''; }
  walletFor(pubkey) { return this.belongings.wallet(pubkey); }
  nwcFor(pubkey) { return this.nwcClients.get(this.walletFor(pubkey).nwcUri) || null; }
  get wallets() { return this.walletFor(this.activeKey); }
  get nwcClient() { return this.nwcFor(this.activeKey); }
  get savedCoords() { return this.belongings.list('saved', this.activeKey); }
  get myFollows() { return this.belongings.list('follows', this.activeKey); }
  get mutedPubkeys() { return this.belongings.list('muted', this.activeKey); }
  get counterItem() { return this.belongings.counter[this.activeKey] || null; }

  /** Things with no account of their own (bought before there was one) go with the first. */
  ownerOr(pubkey) { return this.identity.recordFor(pubkey) ? pubkey : this.myPubkeys()[0] || ''; }
  orderOwner(o) { return [this.activeKey, o.sellerPubkey, o.buyerPubkey].find((k) => k && [o.sellerPubkey, o.buyerPubkey].includes(k) && this.identity.recordFor(k)) || this.ownerOr(this.orderBy[o.id]); }
  myOrders(who = this.activeKey) { return [...this.orders.values()].filter((o) => this.orderOwner(o) === who); }
  myPurchases() { return Object.entries(this.purchases).filter(([, p]) => p.at && this.ownerOr(p.by) === this.activeKey); }

  /** The other accounts on this phone, with how many of something each has. Those with none are left out. */
  elsewhere(count) { return this.identity.identities.filter((r) => r.pubkey !== this.activeKey && this.identity.canSign(r)).map((rec) => ({ rec, n: count(rec.pubkey) })).filter((x) => x.n); }

  /** `light` opens the shop without the public feed or inbox: a buyer who just scanned needs neither. */
  async init({ light = false } = {}) {
    // Allow isolated E2E tests to inject local relay/FX/Blossom/Esplora endpoints via query param or localStorage
    const rawSettings = await this.store.get('settings_v2');
    if (rawSettings) {
      this.settings = { ...this.settings, ...withUsualRelays(rawSettings) };
      if (rawSettings.relaySet !== RELAY_SET) await this.store.set('settings_v2', this.settings);
      if (String(rawSettings.blossomServers) === String(OLD_BLOSSOM_SERVERS)) this.settings.blossomServers = [...DEFAULT_BLOSSOM_SERVERS]; // never changed by hand
    }

    // Support URL bootstrap overrides for local tests/rehearsals (?relays=ws://127.0.0.1:...,...)
    if (typeof window !== 'undefined') {
      const qs = new URLSearchParams(window.location.search);
      const qRelays = qs.get('relays');
      const local = !host.sol && ['127.0.0.1', 'localhost'].includes(window.location.hostname);
      if (qRelays && local) { // tests only: on a real site a link must not choose someone's relays
        const list = qRelays.split(',').map(normalizeRelayUrl).filter(Boolean);
        if (list.length) this.settings.relays = list;
      }
      if (qs.get('rehearsal') === '1') this.rehearsalMode = true;
    }

    this.useRelays();
    this.identity.pool = this.pool;
    await this.identity.load();
    await this.markets.load();
    this.takenDown = (await this.store.get('taken_down_v1')) || {};
    this.orderPay = (await this.store.get('order_pay_v1')) || {};
    this.ordersSeen = (await this.store.get('orders_seen_v1')) || {};

    // Restore cached listings FIRST so seller StockLedger is populated before replaying open orders
    const cachedListings = await this.store.get('cached_listings_v2');
    if (Array.isArray(cachedListings)) {
      for (const ev of cachedListings) {
        const res = this.pool.store.accept(ev);
        if (res.ok || res.reason === 'duplicate') {
          this.ingestEvent(ev);
        }
      }
    }

    await this.markets.adoptOld([...this.listings.values()].filter((l) => this.isMine(l)));

    // Before accounts were kept apart, one wallet served them all: it stays with every account that was selling.
    const selling = this.myPubkeys().filter((k) => [...this.listings.values()].some((l) => l.pubkey === k));
    await this.belongings.load(selling.length ? selling : [this.activeKey]);
    this.orderBy = (await this.store.get('order_by_v1')) || {};

    // Restore persisted orders & raw rumors so reload/iOS suspension never loses an open order
    const rawOrders = await this.store.get('order_events_v2');
    if (rawOrders && typeof rawOrders === 'object') {
      for (const [orderId, evList] of Object.entries(rawOrders)) {
        if (!Array.isArray(evList)) continue;
        const m = new Map();
        for (const ev of evList) if (ev?.id) m.set(ev.id, ev);
        this.orderEvents.set(orderId, m);
        this.recomputeOrder(orderId);
      }
    }

    this.wakeWallets();

    this.pool.setAuthSigner(async (tmpl) => {
      const s = this.identity.getActiveSigner(this.pool);
      if (!s || !s.canSign) return null;
      return s.signEvent(tmpl);
    });

    this.purchases = (await this.store.get('purchases_v1')) || {};
    const waiting = await this.store.get('outbox_v1');
    if (Array.isArray(waiting)) this.outbox = waiting;
    await Promise.all([this.till.load(), this.inbox.load()]);
    this.tellOwn();
    this.clearShelf();
    if (!light) this.startNetwork();
    this.notify('init');
  }

  rememberPurchase(hash, info) {
    info = { by: this.purchases[hash]?.by ?? this.activeKey, ...info };
    this.purchases = Object.fromEntries([[hash, info], ...Object.entries(this.purchases).filter(([h]) => h !== hash)].slice(0, 100));
    return this.store.set('purchases_v1', this.purchases);
  }

  /** Private inbox and unsent messages. The public feed is separate: only Browse needs it. */
  startNetwork() {
    if (this.networkStarted) return;
    this.networkStarted = true;
    this.restartDmSubscription();
    this.flushOutbox();
    this.sendMissing();
    this.watchChainOrders();
    this.catchUpOrders();
    if (this.identity.identities.length) requestPersistentStorage();
  }

  /** Every account's wallet connection, so a sale made under one is still confirmed while another is in use. */
  wakeWallets() {
    for (const [, { nwcUri }] of this.belongings.walletEntries()) {
      if (!nwcUri || this.nwcClients.has(nwcUri)) continue;
      try {
        this.useNwc(nwcUri, new ReceiveOnlyNwcClient(nwcUri, this.pool));
      } catch (err) {
        logWarn('nwc', err?.message || 'could not re-init NWC');
      }
    }
  }

  useNwc(uri, client) {
    this.nwcClients.set(uri, client);
    client.startListening();
    client.onPaymentReceived((n) => this.till.hint(n?.payment_hash));
  }

  tellOwn() { host.own([...this.markets.relays(), this.settings.esploraUrl, ...Object.values(this.belongings.wallets).map((w) => w.xmrHelperUrl)]); }

  /** Tell the relay pool, and inside Sol the Anchor, which addresses are the owner's own. */
  useRelays() {
    const all = [...new Set(this.markets.list().flatMap((m) => m.relays))];
    this.tellOwn();
    this.pool.setRelays(all, { read: this.markets.readable(NOSTR), write: this.markets.writable(NOSTR) });
  }

  /**
   * Send a signed event. If no relay takes it now, keep it and try again until one does. An empty list of relays is
   * nobody, and never "the usual ones". `place` says which market a listing is being put in.
   */
  async deliver(event, relays = null, { place = null, extra = null, remember = true } = {}) {
    if (relays && !relays.length) return { ok: true, nobody: true };
    let ok = false;
    try { ok = (await this.pool.publish(event, relays, undefined, { extra, remember })).ok; } catch (err) { logWarn('send', err?.message || 'not sent'); }
    const same = (o) => o.event.id === event.id && o.place?.market === place?.market && String(o.relays) === String(relays);
    if (!ok) {
      this.outbox = [...this.outbox.filter((o) => !same(o)), { event, relays, at: Date.now(), ...(place ? { place } : {}), ...(extra ? { extra } : {}), ...(remember ? {} : { remember }) }].slice(-200);
      await this.store.set('outbox_v1', this.outbox);
      this.scheduleOutbox();
    } else if (place) await this.markets.arrived(place.coord, place.market, event.id);
    return { ok };
  }

  /** A listing that never reached one of its markets, because the phone was closed or the relay was away for days. */
  sendMissing() {
    for (const l of this.listings.values()) {
      const p = this.markets.placed[l.coord];
      if (!p || !this.isMine(l)) continue;
      for (const { id, relays } of this.markets.routes(l)) {
        if (this.markets.isThere(l, id) || this.outbox.some((o) => o.event.id === l.id && o.place?.market === id)) continue;
        this.deliver(l.raw, relays, { place: { coord: l.coord, market: id } });
      }
    }
  }

  scheduleOutbox(ms = 4000) {
    if (this.outboxTimer || !this.outbox.length) return;
    this.outboxTimer = setTimeout(() => { this.outboxTimer = null; this.flushOutbox(); }, ms);
    this.outboxTimer.unref?.();
  }

  async flushOutbox() {
    if (this.flushing || !this.outbox.length) return;
    this.flushing = true;
    try {
      const away = new Set(); // relays that didn't answer this time: what waits for them stays in order, and holds up nothing else
      for (const item of [...this.outbox]) {
        const to = String(item.relays || '');
        let done = Date.now() - item.at > 3 * 86400e3; // give up after three days
        if (!done && !away.has(to)) {
          try {
            done = (await this.pool.publish(item.event, item.relays, undefined, { extra: item.extra || null, remember: item.remember !== false })).ok;
            if (done && item.place) await this.markets.arrived(item.place.coord, item.place.market, item.event.id);
          } catch { done = true; }
        }
        if (!done) { away.add(to); continue; }
        this.outbox = this.outbox.filter((o) => o !== item);
      }
      await this.store.set('outbox_v1', this.outbox);
    } finally {
      this.flushing = false;
      this.scheduleOutbox(8000);
    }
  }

  async persistSettings() {
    await this.store.set('settings_v2', this.settings);
    this.useRelays();
    this.refreshInbox();
    this.notify('settings');
  }

  async persistWallets() {
    await this.belongings.saveWallets();
    this.tellOwn();
    this.notify('wallets');
  }

  async persistOrderEvents() {
    const obj = {};
    for (const [orderId, m] of this.orderEvents.entries()) {
      obj[orderId] = [...m.values()];
    }
    await this.store.set('order_events_v2', obj);
  }

  cacheListingsSoon() {
    if (this.cacheTimer) return;
    this.cacheTimer = setTimeout(() => { this.cacheTimer = null; this.persistCachedListings().catch(() => {}); }, 800);
    this.cacheTimer.unref?.();
  }

  async persistCachedListings() {
    // Your own listings first, then Freeman Market's, so a busy feed can't push them out of the phone.
    const mine = new Set(this.identity.identities.map((i) => i.pubkey));
    const rank = (l) => (mine.has(l.pubkey) ? 2 : l.categories.includes(MARKET_TAG) ? 1 : 0);
    const kept = [...this.listings.values()]
      .sort((a, b) => rank(b) - rank(a) || b.createdAt - a.createdAt)
      .filter((l, i) => rank(l) === 2 || i < 120); // all of your own, or a big shop's stock would be forgotten
    await this.store.set('cached_listings_v2', kept.map((l) => l.raw));
    await this.store.set('seen_v1', Object.fromEntries(kept.map((l) => [l.id, [...this.markets.seenOn(l)]]).filter(([, urls]) => urls.length)));
  }

  /**
   * Lazy-load the Monero module ONLY when user opens Monero settings or pays with Monero.
   */
  async loadMonero() {
    if (!this.moneroModule) {
      this.moneroModule = await import('../pay/monero.js');
    }
    return this.moneroModule;
  }

  stopFeedSubscription() {
    this.activeFeedSub?.close();
    this.activeFeedSub = null;
  }

  startFeedSubscription() {
    if (this.activeFeedSub) this.activeFeedSub.close();
    this.feedSettled = false;
    const market = this.markets.current; // looking only: nothing of yours is sent
    const here = new Set();
    this.activeFeedSub = this.pool.subscribe(
      [
        // Asked for by name, or other shops' newest 150 would crowd them out.
        { kinds: [KIND_LISTING], '#t': [MARKET_TAG], limit: 300 }, // enough that one shop restocking doesn't hide everybody else
        { kinds: [KIND_LISTING, 5], limit: 150 },
        { kinds: [0, KIND_REVIEW, KIND_REPORT], limit: 150 },
      ],
      {
        bulk: (ev) => Array.isArray(ev.tags) && ev.tags.some((x) => x?.[0] === 't' && x[1] === MARKET_TAG), // ours first
        relays: this.markets.readable(market),
        onEvent: (ev) => { if (ev.kind === KIND_LISTING) here.add(ev.id); this.ingestEvent(ev); },
        onEose: (url, all) => {
          if (url === SOL_RELAY) this.dropUnshared(here);
          if (all) this.feedSettled = true;
          this.notify('eose');
        },
      }
    );
  }

  /** Somebody on Sol who stopped showing you their things: the Anchor no longer has them, so neither does this page. */
  dropUnshared(here) {
    for (const l of [...this.listings.values()]) {
      const seen = this.markets.seenOn(l);
      if (this.isMine(l) || here.has(l.id) || seen.size !== 1 || !seen.has(SOL_RELAY)) continue;
      this.listings.delete(l.coord);
      this.cacheListingsSoon();
    }
  }

  /** Look at another market. It changes what you see and nothing else. */
  async lookAt(id) {
    if (id === this.markets.current) return;
    await this.markets.look(id);
    this.startFeedSubscription();
    this.refreshInbox();
    this.notify('market');
  }

  /** Listen in the right places after something changed which markets are in use. */
  refreshInbox() { if (this.networkStarted && this.inboxAt !== String(this.markets.inbox())) this.restartDmSubscription(); }

  /**
   * Subscribe to NIP-17 gift wraps (`kind:1059`) for BOTH the active identity AND all
   * per-seller ephemeral buyer pubkeys so buyer & seller phones update in real time.
   */
  restartDmSubscription() {
    if (this.activeDmSub) this.activeDmSub.close();
    const pubkeys = [];
    const mine = this.myPubkeys(); // every account on this phone, not only the one in use
    pubkeys.push(...mine);
    for (const rec of this.identity.buyerEphemeralBySeller.values()) {
      if (rec?.pubkey) pubkeys.push(rec.pubkey);
    }
    const unique = [...new Set(pubkeys.filter(isHex64))];
    this.inboxAt = String(this.markets.inbox());
    if (!unique.length) return;
    // Your own shop, in case it was set up on another phone.
    if (mine.length) this.fetchMyListings({ wide: false }).catch(() => {});

    this.activeDmSub = this.pool.subscribe(
      [{ kinds: [1059], '#p': unique }],
      {
        relays: this.markets.inbox(),
        onEvent: (ev, url) => this.handleIncomingGiftWrap(ev, url),
      }
    );
  }

  /**
   * Called on iOS `visibilitychange`, `pageshow`, `focus`, and `online` events.
   * Immediately reconnects all dropped WebSockets, refreshes DM inbox, and rechecks active invoices.
   */
  async handleResumeFromBackground() {
    const away = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
    this.hiddenAt = 0;
    logInfo('resume', 'reconnecting and rechecking payments');
    // Ask the wallet first. It needs no relay.
    this.till.wake().catch(() => {});
    this.clearShelf();
    if (away > 4000) host.wake();
    this.pool.reconnectAll({ force: away > 4000 });
    this.inbox.resume();
    this.flushOutbox();
    this.catchUpOrders();
    this.notify('resume');
  }

  handleHidden() { this.hiddenAt = Date.now(); }

  ingestEvent(ev) {
    if (!ev) return;
    if (ev.kind === 0) {
      try {
        const meta = JSON.parse(ev.content || '{}');
        const prev = this.profiles.get(ev.pubkey);
        if (!prev || ev.created_at >= prev.createdAt) {
          this.profiles.set(ev.pubkey, {
            name: String(meta.display_name || meta.name || '').slice(0, 60),
            about: String(meta.about || '').slice(0, 500),
            picture: String(meta.picture || ''),
            lud16: String(meta.lud16 || ''),
            nip05: String(meta.nip05 || ''),
            createdAt: ev.created_at,
          });
          this.followOwnProfile(ev, meta);
          this.notify('profile');
        }
      } catch { /* ignore malformed profile JSON */ }
      return;
    }
    if (ev.kind === 10050) {
      const relays = (ev.tags || []).filter((t) => t[0] === 'relay').map((t) => normalizeRelayUrl(t[1])).filter(Boolean);
      if (relays.length) this.dmRelaysByPubkey.set(ev.pubkey, relays);
      return;
    }
    if (ev.kind === KIND_LISTING || ev.kind === KIND_LISTING_DRAFT) {
      const parsed = parseListingEvent(ev);
      if (!parsed) return;
      if (this.takenDown[parsed.coord] >= parsed.createdAt) return; // a relay that kept a copy can't bring it back here
      const prev = this.listings.get(parsed.coord);
      if (prev && (prev.createdAt > parsed.createdAt || (prev.createdAt === parsed.createdAt && prev.id <= parsed.id))) {
        return;
      }
      this.listings.set(parsed.coord, parsed);
      this.stock.setListingStock(parsed.coord, parsed.quantity);
      this.cacheListingsSoon();
      this.notify('listing');
      return;
    }
    if (ev.kind === 5) {
      // Remove deleted listings verified by author match
      for (const tag of ev.tags || []) {
        if (tag[0] === 'a' && tag[1]) {
          const cur = this.listings.get(tag[1]);
          if (cur && cur.pubkey === ev.pubkey && cur.createdAt <= ev.created_at) {
            this.listings.delete(tag[1]);
            this.notify('listing');
          }
        }
      }
      return;
    }
    if (ev.kind === KIND_REVIEW) {
      const pTag = (ev.tags || []).find((t) => t[0] === 'p')?.[1];
      if (isHex64(pTag)) {
        const arr = this.reviewsBySeller.get(pTag) || [];
        if (!arr.some((x) => x.id === ev.id)) {
          arr.push(ev);
          this.reviewsBySeller.set(pTag, arr);
          this.notify('review');
        }
      }
      return;
    }
    if (ev.kind === KIND_REPORT) {
      const pTag = (ev.tags || []).find((t) => t[0] === 'p')?.[1];
      if (isHex64(pTag)) {
        const arr = this.reportsByTarget.get(pTag) || [];
        if (!arr.some((x) => x.id === ev.id)) {
          arr.push(ev);
          this.reportsByTarget.set(pTag, arr);
          this.notify('report');
        }
      }
    }
  }

  async fetchListingByCoord({ kind = KIND_LISTING, pubkey, d, relays = [], facts = true }) {
    const coord = `${kind}:${pubkey}:${d}`;
    // Inside Sol, a page that names no relays isn't a reason to go asking the open ones.
    const open = !host.sol || relays?.length || this.markets.usesNostr();
    const targetRelays = [...new Set([...(relays || []), ...(open ? this.markets.readable(NOSTR) : []), ...(host.sol ? this.markets.inbox() : [])])];
    // Add any hint relays temporarily so a brand-new phone finds the seller's listing immediately
    for (const r of relays || []) this.pool.ensureRelay(r);

    const events = await this.pool.queryOnce(
      [
        { kinds: [kind], authors: [pubkey], '#d': [d], limit: 5 },
        { kinds: [5], authors: [pubkey], '#a': [coord], limit: 5 },
      ],
      { relays: targetRelays, timeoutMs: 6000, enough: (evs) => evs.some((e) => e.kind === kind && e.pubkey === pubkey) }
    );
    for (const ev of events) this.ingestEvent(ev);
    if (facts && this.listings.has(coord)) this.fetchSellerFacts(pubkey, targetRelays);
    return this.listings.get(coord) || null;
  }

  /** Seller's name, inbox and buyer notes. Never worth holding the page for. */
  async fetchSellerFacts(pubkey, relays) {
    const events = await this.pool.queryOnce(
      [{ kinds: [0, 10050], authors: [pubkey], limit: 6 }, { kinds: [KIND_REVIEW], '#p': [pubkey], limit: 30 }],
      { relays, timeoutMs: 4000 }
    );
    for (const ev of events) this.ingestEvent(ev);
  }

  async handleIncomingGiftWrap(wrapEvent, url = '') {
    const pTag = (wrapEvent.tags || []).find((t) => t[0] === 'p')?.[1];
    if (!isHex64(pTag)) return;

    // Pick whichever local signer owns pTag (one of your accounts, or a per-seller buyer key)
    let signer = this.identity.signerFor(pTag);
    if (!signer) {
      signer = this.identity.buyerSignerFor(pTag);
    }
    if (!signer || !signer.canSign) return;

    if (signer.type === SIGNER_TYPES.NIP46 || signer.type === SIGNER_TYPES.NIP07) {
      this.inbox.take(wrapEvent, pTag, () => unwrapNip17(wrapEvent, signer), ({ rumor }) => this.readRumor(rumor, pTag, url));
      return;
    }
    let unwrapped;
    try {
      unwrapped = await unwrapNip17(wrapEvent, signer);
    } catch {
      return;
    }
    await this.readRumor(unwrapped.rumor, pTag, url);
  }

  async readRumor(rumor, pTag, url = '') {
    if ((rumor.tags || []).some((t) => t[0] === 'sale')) { this.till.onBuyerNote(rumor); return; }
    const orderId = (rumor.tags || []).find((t) => t[0] === 'order')?.[1]
      || (rumor.tags || []).find((t) => t[0] === 'subject')?.[1];
    if (!orderId) return;

    const known = this.orderEvents.get(orderId)?.has(rumor.id);
    await this.recordOrderRumor(orderId, rumor);
    if (known) return;
    if (url) await this.markets.route(orderId, this.markets.cameFrom(url, this.listings.get(this.orders.get(orderId)?.listingCoord))); // answer the way it came

    // Auto-respond in Sell-in-Person mode when a buyer taps Pay on the active listing!
    const order = this.orders.get(orderId);
    if (order && this.isSellerOf(order) && order.inPerson && order.state === ORDER_STATES.REQUESTED) {
      this.answerInPersonOrder(order.id);
    }
    if (order && this.isSellerOf(order)) this.catchUpOrder(order);
    if (order && !order.inPerson && rumor.pubkey !== pTag && rumor.created_at > (this.ordersSeen[orderId] || 0)) this.notify(`order-news:${orderId}`);
  }

  // --- Orders: what the seller's phone does by itself ---

  catchUpOrders() { for (const o of this.orders.values()) if (this.isSellerOf(o)) this.catchUpOrder(o); }

  /** A buyer asking for a fresh invoice, or saying they paid one this phone never made. */
  catchUpOrder(order) {
    if (order.invoiceAsk && Date.now() / 1000 - order.invoiceAsk.at < ASK_FRESH_SEC) this.answerInvoiceAsk(order.id);
    if (order.buyerReceipt?.proof && !order.paidVerified) this.checkBuyerReceipt(order.id);
  }

  async answerInvoiceAsk(orderId, attempt = 0) {
    const order = this.orders.get(orderId);
    const ask = order?.invoiceAsk;
    if (!ask || (this.answering.has(ask.id) && !attempt) || Date.now() / 1000 - ask.at > ASK_FRESH_SEC) return;
    this.answering.add(ask.id);
    try {
      await this.sendInvoice(order, { answers: ask.id });
      this.answering.delete(ask.id);
    } catch (err) {
      logWarn('order', err?.message || 'invoice failed');
      if (attempt === 1) this.notify(`problem:${err?.message || 'Could not make an invoice'}`);
      setTimeout(() => this.answerInvoiceAsk(orderId, attempt + 1), Math.min(20000, 1500 * 2 ** attempt)).unref?.();
    }
  }

  /** The seller's price, never the one in the buyer's message. */
  async sendInvoice(order, extra = {}) {
    const listing = this.listings.get(order.listingCoord);
    if (!listing) throw new Error('That item is no longer on this phone.');
    return this.createSellerInvoiceForOrder(order, { ...(await this.resolveAmounts(listing, order.quantity, order.delivery === 'shipping')), media: listing.accepts, ...extra });
  }

  /** Say yes. Unless they're meeting, the invoice goes along, so the buyer can pay without waiting for another answer. */
  async acceptOrder(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error('Order not found');
    if (!this.hasStock(order)) throw new Error('You don’t have enough of these left.');
    if (!this.rehearsalMode && !this.canGetPaid(order.sellerPubkey)) throw new Error('Connect a wallet first, under Wallets, so they can pay you.');
    await this.sendOrderAction(orderId, 'accept');
    if (order.delivery === 'pickup') return;
    await this.sendInvoice(this.orders.get(orderId)).catch((err) => logWarn('order', `invoice later: ${err?.message}`)); // the buyer can ask for one, or use the address
  }

  canGetPaid(who = this.activeKey) { const w = this.walletFor(who); return Boolean(this.hasLightning(who) || w.btcWatchKey || w.xmrSubaddresses.length); }

  /** The buyer says they paid. If the wallet's own server backs every part of it, the order is paid. If not, the seller looks. */
  async checkBuyerReceipt(orderId) {
    const order = this.orders.get(orderId);
    const r = order?.buyerReceipt;
    if (!r?.proof || order.paidVerified) return;
    const last = this.claims.get(orderId);
    if (last?.busy || (last && Date.now() - last.at < CHECK_CLAIM_MS)) return;
    const claim = { busy: true, at: Date.now() };
    this.claims.set(orderId, claim);
    try {
      const inv = decodeBolt11(r.reference);
      if (this.till.sales.has(inv.paymentHash)) { this.till.hint(inv.paymentHash); return; } // one of ours: look now, not in five seconds
      const { lud16 } = this.walletFor(order.sellerPubkey);
      if (!lud16) return;
      const listing = this.listings.get(order.listingCoord);
      const { amountSats } = await this.resolveAmounts(listing, order.quantity, order.delivery === 'shipping');
      const sats = listing.currency === 'SATS' ? amountSats : (amountSats * 95n) / 100n; // the rate moved between their phone and ours
      const used = new Set([...this.till.sales.keys(), ...[...this.orders.values()].map((o) => o.paymentHash).filter(Boolean)]);
      const mine = await requestLud16Invoice(lud16, { amountSats });
      const res = claimHoldsUp({ invoice: r.reference, preimage: r.proof, verifyUrl: r.verifyUrl }, mine, { sats, since: order.createdAt, used });
      if (!res.ok) { claim.why = res.why; return; }
      const says = await checkLud21Verify(r.verifyUrl, { paymentHash: res.hash, invoice: r.reference, requirePreimage: true });
      if (says.settled) await this.sendPaymentVerified(orderId, { hash: res.hash });
      else throw new Error('not settled yet');
    } catch (err) {
      logWarn('order', `receipt: ${err?.message}`);
      setTimeout(() => this.checkBuyerReceipt(orderId), CHECK_CLAIM_MS + 1000).unref?.(); // no signal, or a slow server
    } finally { claim.busy = false; claim.at = Date.now(); }
  }

  // --- Orders: the buyer's side ---

  /** The invoice to show right now, or null when there is none worth showing. */
  liveInvoice(order) {
    const nowSec = Math.floor(Date.now() / 1000);
    const own = this.orderPay[order.id];
    const req = order.paymentRequest;
    const sent = req?.payments.find((p) => p.medium === 'lightning');
    if (sent && req.expiresAt > nowSec + 20) return { invoice: sent.value, verifyUrl: /^https?:/.test(sent.extra) ? sent.extra : '', expiresAt: req.expiresAt };
    return own?.invoice && own.expiresAt > nowSec + 20 ? own : null;
  }

  /** What this order should cost in sats, worked out here and not taken from anybody's message. */
  async orderSats(order) {
    const info = CURRENCIES[order.currency];
    const units = parseDecimalToUnits(order.amountStr, info.decimals);
    return this.resolveSatsAmount({ currency: order.currency, priceUnits: units });
  }

  /** Straight from the seller's Lightning address if we have it, otherwise ask the seller's phone. */
  async freshInvoice(order) {
    if (order.payTo) {
      try {
        const inv = await requestLud16Invoice(order.payTo, { amountSats: await this.orderSats(order), comment: `Freeman Market: ${order.listingTitle}` });
        if (inv.verifyUrl) { // without one, nobody could tell it was paid
          await this.keepOrderPay(order.id, { invoice: inv.invoice, verifyUrl: inv.verifyUrl, expiresAt: inv.expiresAt, hash: inv.paymentHash });
          return;
        }
      } catch (err) { logWarn('order', `address: ${err?.message}`); }
    }
    if (!order.invoiceAsk || Date.now() / 1000 - order.invoiceAsk.at > 60) await this.sendOrderAction(order.id, 'ask_invoice');
  }

  async keepOrderPay(orderId, patch) {
    const old = this.orderPay[orderId] || {};
    // An older invoice may still be on its way from a slow wallet, so it stays on the list.
    const tried = patch.invoice && old.invoice && old.invoice !== patch.invoice ? [...(old.tried || []), { invoice: old.invoice, verifyUrl: old.verifyUrl }].slice(-5) : old.tried || [];
    this.orderPay = { ...this.orderPay, [orderId]: { ...old, ...patch, tried } };
    await this.store.set('order_pay_v1', this.orderPay);
    this.notify(`order:${orderId}`);
  }

  /** The buyer's phone asks the wallet server itself, so they know at once. Then it tells the seller's phone. */
  async checkOrderPaid(order) {
    const own = this.orderPay[order.id] || {};
    if (own.paidAt || order.paidVerified) return true;
    const sent = order.paymentRequest?.payments.find((p) => p.medium === 'lightning');
    const list = [sent && /^https?:/.test(sent.extra) ? { invoice: sent.value, verifyUrl: sent.extra } : null, own.invoice ? own : null, ...(own.tried || [])].filter(Boolean);
    for (const x of list) {
      try {
        const { paymentHash } = decodeBolt11(x.invoice);
        const res = await checkLud21Verify(x.verifyUrl, { paymentHash, invoice: x.invoice, requirePreimage: true });
        if (!res.settled) continue;
        await this.keepOrderPay(order.id, { paidAt: Math.floor(Date.now() / 1000), paidInvoice: x.invoice });
        await this.sendOrderAction(order.id, 'buyer_sent', { receipt: { invoice: x.invoice, preimage: res.preimage, verifyUrl: x.verifyUrl } });
        return true;
      } catch { /* no signal: asked again shortly */ }
    }
    return false;
  }

  /** Orders with something new from the other person: every account's, or one account's. */
  unreadOrders(who = null) {
    let n = 0;
    for (const [id, m] of this.orderEvents) {
      const o = this.orders.get(id);
      if (!o || o.inPerson || (who !== null && this.orderOwner(o) !== who)) continue;
      const me = this.isSellerOf(o) ? o.sellerPubkey : o.buyerPubkey;
      const seen = this.ordersSeen[id] || 0;
      if ([...m.values()].some((e) => e.pubkey !== me && e.created_at > seen)) n += 1;
    }
    return n;
  }

  isUnread(order) {
    const me = this.isSellerOf(order) ? order.sellerPubkey : order.buyerPubkey;
    return !order.inPerson && [...(this.orderEvents.get(order.id)?.values() || [])].some((e) => e.pubkey !== me && e.created_at > (this.ordersSeen[order.id] || 0));
  }

  markOrderSeen(orderId) {
    const last = Math.max(0, ...[...(this.orderEvents.get(orderId)?.values() || [])].map((e) => e.created_at));
    if (last <= (this.ordersSeen[orderId] || 0)) return;
    this.ordersSeen = { ...this.ordersSeen, [orderId]: last };
    this.store.set('orders_seen_v1', this.ordersSeen).catch(() => {});
    this.notify('orders-seen');
  }

  /** A private way back to one order, for a buyer with no account: the key made for this seller, inside the link. */
  orderLink(order) {
    const rec = this.identity.buyerRecordByPubkey(order.buyerPubkey);
    if (!rec || !this.markets.routeOf(order.id, this.listings.get(order.listingCoord)).includes(NOSTR)) return null; // the link opens on a website, which can only reach the open relays
    const bytes = new TextEncoder().encode(JSON.stringify([1, order.sellerPubkey, rec.skHex, order.id]));
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return `${this.linkBase()}#/keep/${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  }

  linkBase() { return linkBase(this.settings); }

  async openOrderLink(code) {
    const [v, seller, skHex, orderId] = JSON.parse(atob(code.replace(/-/g, '+').replace(/_/g, '/')));
    if (v !== 1 || !isHex64(seller) || !isHex64(skHex) || typeof orderId !== 'string') throw new Error('unreadable');
    await this.identity.keepBuyerKey(seller, skHex);
    this.restartDmSubscription();
    return orderId;
  }

  async recordOrderRumor(orderId, rumor) {
    let m = this.orderEvents.get(orderId);
    if (!m) {
      m = new Map();
      this.orderEvents.set(orderId, m);
    }
    if (m.has(rumor.id)) return this.orders.get(orderId);
    m.set(rumor.id, rumor);
    const order = this.recomputeOrder(orderId);
    await this.persistOrderEvents();
    this.notify(`order:${orderId}`);
    return order;
  }

  recomputeOrder(orderId) {
    const m = this.orderEvents.get(orderId);
    if (!m) return null;
    const events = [...m.values()];
    const createEv = events.find((e) => e.kind === 16 && (e.tags || []).some((t) => t[0] === 'type' && t[1] === '1'));
    const sellerPk = createEv ? (createEv.tags || []).find((t) => t[0] === 'p')?.[1] : null;
    const isSeller = Boolean(sellerPk && this.identity.recordFor(sellerPk));
    // Stock is checked when the seller acts (hasStock). Replaying history must never undo a paid order.
    const holds = {
      tryReserve: () => ({ ok: true }), release() {}, commitSold() {},
    };
    const order = reduceOrderEvents(events, { stockLedger: isSeller ? holds : null });
    if (!order) return order;
    this.orders.set(orderId, order);
    if (isSeller) {
      const pay = order.paymentRequest;
      const holding = order.state === ORDER_STATES.ACCEPTED
        || (order.state === ORDER_STATES.PAYMENT_REQUESTED && Date.now() / 1000 < pay.expiresAt + 300);
      this.stock.release(order.listingCoord, orderId); // sold units come off the listing itself
      if (holding) this.stock.tryReserve(order.listingCoord, orderId, order.quantity);
    }
    return order;
  }

  /**
   * Send a NIP-17 encrypted rumor to peer (and self-wrap to own relays for recovery).
   */
  async sendOrderRumor(orderId, rumorTemplate, signer, recipientPubkey) {
    const myPubkey = await signer.getPublicKey();
    // Two phones, two clocks. Never dated before what it answers, or it would be sorted ahead of it and refused.
    const last = Math.max(0, ...[...(this.orderEvents.get(orderId)?.values() || [])].map((e) => e.created_at));
    if (rumorTemplate.created_at <= last) rumorTemplate = { ...rumorTemplate, created_at: last + 1 };
    const about = rumorTemplate.tags.find((x) => x[0] === 'item')?.[1] || this.orders.get(orderId)?.listingCoord;
    const ids = this.markets.routeOf(orderId, this.listings.get(about));
    await this.markets.route(orderId, ids);
    const link = ids.includes(SOL) ? await this.markets.solLink(signer, myPubkey) : null; // so they can answer

    const { wrap: peerWrap, rumor } = await wrapNip17(rumorTemplate, signer, recipientPubkey);
    const { wrap: selfWrap } = await wrapNip17(rumor, signer, myPubkey);

    await this.recordOrderRumor(orderId, rumor);
    if (signer.type === SIGNER_TYPES.NIP46 || signer.type === SIGNER_TYPES.NIP07) await this.inbox.know(selfWrap, myPubkey); // our own words, no need to ask to read them
    const sent = ids.map((id) => {
      const relays = this.markets.writable(id);
      this.deliver(selfWrap, relays, id === SOL ? { extra: { self: true } } : {});
      if (id === SOL) return this.deliver(peerWrap, relays, { extra: { bind: link } });
      return this.deliver(peerWrap, id === NOSTR ? [...new Set([...(this.dmRelaysByPubkey.get(recipientPubkey) || relays), ...relays])] : relays);
    });
    const peerRes = { ok: (await Promise.all(sent)).some((x) => x.ok && !x.nobody) };
    this.refreshInbox();
    return { rumor, publishResult: peerRes };
  }

  // --- Publishing Listings & Profile ---

  async publishProfile({ name, about = '', picture = '', lud16 = '' }) {
    const signer = this.identity.getActiveSigner(this.pool);
    if (!signer || !signer.canSign) throw new Error('Sign in with a seller account first.');
    const content = JSON.stringify({
      name,
      display_name: name,
      about,
      picture,
      ...(lud16 ? { lud16 } : {}),
    });
    const ev = await signer.signEvent({ kind: 0, tags: [], content });
    this.ingestEvent(ev);
    const rec = this.identity.getActiveRecord();
    const res = await this.tellProfile(rec.pubkey, ev);
    if (rec) await this.identity.updateProfileMeta(rec.id, { name, about, picture, lud16 });
    return res;
  }

  /** A name and picture go to the markets this account sells in. On a website that always includes Nostr. */
  async tellProfile(pubkey, ev) {
    const k = (this.markets.known[pubkey] ||= {});
    k.p = ev;
    const ids = this.markets.profilePlaces(pubkey);
    k.m = Object.fromEntries(ids.map((id) => [id, ev.id]));
    await this.markets.saveKnown();
    const sent = ids.map((id) => this.deliver(ev, this.markets.writable(id)));
    if (ids.includes(NOSTR)) this.tellRelays(pubkey).catch((err) => logWarn('profile', err?.message || 'not sent'));
    const all = await Promise.all(sent);
    return { ok: all.every((x) => x.ok) };
  }

  /** NIP-65 (kind:10002) and NIP-17 (kind:10050): where other apps find this account and its inbox. */
  async tellRelays(pubkey) {
    const rec = this.identity.recordFor(pubkey);
    const signer = this.identity.signerFor(pubkey);
    if (!signer?.canSign || rec?.isExistingPublicProfile) return; // theirs already says so, and isn't ours to replace
    const tag = (u) => { const { read, write } = this.markets.info(u); return read && write ? ['r', u] : ['r', u, read ? 'read' : 'write']; };
    this.deliver(await signer.signEvent({ kind: 10002, tags: this.settings.relays.filter((u) => this.markets.info(u).read || this.markets.info(u).write).map(tag), content: '' }));
    this.deliver(await signer.signEvent({ kind: 10050, tags: this.markets.readable(NOSTR).slice(0, 3).map((u) => ['relay', u]), content: '' }));
  }

  /** The first thing an account lists in a market brings its name along, and on Sol the note that says whose key it is. */
  introduce(pubkey, id) {
    const key = `${pubkey}:${id}`;
    this.introducing ||= new Map();
    if (!this.introducing.has(key)) this.introducing.set(key, this.introduceTo(pubkey, id).finally(() => this.introducing.delete(key)));
    return this.introducing.get(key);
  }

  async introduceTo(pubkey, id) {
    const signer = this.identity.signerFor(pubkey);
    if (!signer?.canSign || (id === NOSTR && !host.sol)) return;
    const k = (this.markets.known[pubkey] ||= {});
    if (id === SOL) {
      const link = await this.markets.solLink(signer, pubkey);
      if (k.linked !== link.id && (await this.deliver(link, [SOL_RELAY])).ok) { k.linked = link.id; await this.markets.saveKnown(); }
    }
    const rec = this.identity.recordFor(pubkey);
    if (!k.p) k.p = this.pool.store.getAddressable(0, pubkey) || (rec.isExistingPublicProfile ? null : await signer.signEvent({ kind: 0, tags: [], content: JSON.stringify({ name: rec.name, display_name: rec.name, ...(rec.picture ? { picture: rec.picture } : {}) }) }));
    if (!k.p || k.m?.[id] === k.p.id) return;
    k.m = { ...k.m, [id]: k.p.id };
    await this.markets.saveKnown();
    this.deliver(k.p, this.markets.writable(id));
    if (id === NOSTR) await this.tellRelays(pubkey);
  }

  /** A new seller: a key made on this phone, then straight on. Telling the relays happens behind their back. */
  async openShop(name) {
    const rec = await this.identity.createNewSeller(name);
    await this.belongings.adopt(rec.pubkey);
    requestPersistentStorage();
    this.startNetwork();
    this.restartDmSubscription();
    this.publishProfile({ name: rec.name }).catch((err) => logWarn('profile', err?.message || 'not sent'));
    this.notify('identity');
    return rec;
  }

  setCounterItem(coord) { this.belongings.setCounter(coord); }

  /** `places` are the markets it goes to, and it goes nowhere else. None at all keeps it on this device. */
  async publishListing(input, { draft = false, places = this.markets.usual() } = {}) {
    const signer = this.identity.getActiveSigner(this.pool);
    if (!signer || !signer.canSign) throw new Error('Create a seller account or sign in first.');
    const ids = places.filter((id) => this.markets.has(id));
    const tmpl = this.markets.mark(buildListingEventTemplate(input, { draft }), ids);
    const signed = await signer.signEvent(tmpl);
    const listing = parseListingEvent(signed);
    await this.markets.place(listing.coord, ids); // written down before anything leaves
    this.pool.store.accept(signed);
    this.ingestEvent(signed);
    await this.persistCachedListings(); // the page may be closed before it has gone anywhere
    const sent = this.sendListing(listing, signed); // keeps trying; the counter works without waiting for it
    this.refreshInbox();
    return { event: signed, listing, sent };
  }

  /** To each of its markets on its own, so one that is away doesn't pass for the other having it. */
  async sendListing(l, ev, routes = this.markets.routes(l)) {
    const each = await Promise.all(routes.map(async ({ id, relays }) => {
      this.introduce(l.pubkey, id).catch((err) => logWarn('profile', err?.message || 'not sent'));
      return { id, ...(await this.deliver(ev, relays, { place: { coord: l.coord, market: id } })) };
    }));
    return { ok: each.every((x) => x.ok), each };
  }

  // --- Your own listings ---

  myPubkeys() { return this.identity.identities.filter((i) => this.identity.canSign(i)).map((i) => i.pubkey); }
  /** Can this phone sign for it, whichever account is in use? */
  isMine(l) { return Boolean(l && this.identity.recordFor(l.pubkey)); }
  /** What the account in use has listed. Another account's things only show once they switch to it. */
  myListings() {
    return [...this.listings.values()].filter((l) => l.pubkey === this.activeKey).sort((a, b) => (a.status === 'sold') - (b.status === 'sold') || newestFirst(a, b));
  }

  // --- A seller's shop ---

  /** What a buyer can get from one seller, newest first. */
  shopListings(pubkey) {
    return [...this.listings.values()].filter((l) => l.pubkey === pubkey && l.kind === KIND_LISTING && l.status === 'active' && l.quantity > 0 && l.visibility !== 'hidden').sort(newestFirst);
  }

  /** Short, so the code scans across a table. Relays are only named when they aren't the ones every copy starts with. */
  shopHash(pubkey) {
    const own = this.shopListings(pubkey);
    const relays = (own.length ? [...new Set(own.flatMap((l) => this.markets.hints(l)))] : this.markets.writable(NOSTR)).filter((r) => !DEFAULT_RELAYS.includes(r)).slice(0, 2);
    return `#/shop/${relays.length ? nip19.nprofileEncode({ pubkey, relays }) : nip19.npubEncode(pubkey)}`;
  }

  /** True once somebody answered, so an empty shop can be told apart from no signal. */
  async fetchShop(pubkey, hints = []) {
    const about = this.shopListings(pubkey);
    const near = about.length ? about.flatMap((l) => this.markets.readFor(l)) : host.sol && !hints.length ? this.markets.inbox() : [...this.markets.readable(NOSTR), ...(host.sol ? this.markets.inbox() : [])];
    const relays = [...new Set([...near, ...hints])];
    const got = await this.pool.queryOnce([{ kinds: [KIND_LISTING, 5], authors: [pubkey], limit: 300 }, { kinds: [0, 10050], authors: [pubkey], limit: 4 }], { relays, timeoutMs: 6000 });
    got.forEach((ev) => this.ingestEvent(ev));
    return got.length > 0 || this.pool.getStatus().some((r) => r.state === 'open');
  }

  /**
   * Everything listed with your keys, from any app. `wide` also asks the relays your account says it writes to
   * (NIP-65), which is where another app may have put them.
   */
  async fetchMyListings({ wide = true } = {}) {
    const authors = this.myPubkeys();
    if (!authors.length) return 0;
    const ask = [{ kinds: [KIND_LISTING, KIND_LISTING_DRAFT, 5], authors, limit: 300 }];
    const near = [...ask, { kinds: [0, 10002], authors, limit: 20 }];
    const got = await this.pool.queryOnce(near, { relays: this.markets.inbox(), timeoutMs: 6000 });
    got.forEach((ev) => this.ingestEvent(ev));
    if (wide && this.markets.usesNostr()) {
      const more = got.filter((e) => e.kind === 10002)
        .flatMap((e) => e.tags.filter((x) => x[0] === 'r' && x[2] !== 'read').map((x) => normalizeRelayUrl(x[1])))
        .filter((u) => u && !this.markets.relays().includes(u));
      const urls = [...new Set(more)].slice(0, 6);
      if (urls.length) (await this.pool.queryOnce(ask, { relays: urls, timeoutMs: 6000 })).forEach((ev) => { this.homes.set(ev.pubkey, urls); this.ingestEvent(ev); });
    }
    return this.myListings().length;
  }

  /** Sign a new version of one of your listings and put it out where the old one was. */
  async replaceListing(l, template, routes = this.markets.routes(l)) {
    const signer = this.identity.signerFor(l.pubkey);
    if (!signer?.canSign) throw new Error('This listing belongs to an account that isn’t on this phone.');
    const signed = await signer.signEvent(template);
    this.pool.store.accept(signed);
    this.ingestEvent(signed);
    await this.persistCachedListings(); // now, not in a moment: the browser may be about to close
    this.refreshInbox();
    return { listing: this.listings.get(l.coord), sent: this.sendListing(l, signed, routes) };
  }

  /** `places`, when given, is where it should be from now on. A market it leaves is asked to delete it. */
  async editListing(l, input, { places = null } = {}) {
    const before = this.markets.places(l);
    const ids = places ? places.filter((id) => this.markets.has(id)) : before;
    const left = before.filter((id) => !ids.includes(id));
    const template = this.markets.mark(buildListingEditTemplate(l, input), ids);
    if (left.length) {
      const signer = this.identity.signerFor(l.pubkey);
      if (!signer?.canSign) throw new Error('This listing belongs to an account that isn’t on this phone.');
      const stays = new Set(this.markets.routes(l, ids).flatMap((x) => x.relays)); // a relay in both markets still has it
      const gone = await signer.signEvent(buildDeleteListingTemplate(l, 'No longer listed here', template.created_at));
      template.created_at += 1;
      for (const { relays } of this.markets.routes(l, left)) this.deliver(gone, relays.filter((u) => !stays.has(u)), { remember: false }); // it isn't gone for us
    }
    if (places) await this.markets.place(l.coord, ids);
    return this.replaceListing(l, template, this.markets.routes(l, ids));
  }
  async setListingStock(l, n) { return this.replaceListing(l, buildStockTemplate(l, n)); }

  /**
   * Ask every relay to delete it (NIP-09). It's marked sold first, so a relay that ignores the request
   * is left holding something nobody can buy.
   */
  async takeDownListing(l) {
    const signer = this.identity.signerFor(l.pubkey);
    if (!signer?.canSign) throw new Error('This listing belongs to an account that isn’t on this phone.');
    if (this.till.armed?.coord === l.coord) this.till.disarm();
    let cur = l;
    if (l.status !== 'sold') cur = (await this.setListingStock(l, 0)).listing || l;
    const at = Math.max(Math.floor(Date.now() / 1000), cur.createdAt + 1);
    const signed = await signer.signEvent(buildDeleteListingTemplate(cur, undefined, at));
    this.takenDown[l.coord] = at;
    await this.store.set('taken_down_v1', this.takenDown);
    this.listings.delete(l.coord);
    await this.persistCachedListings();
    const routes = this.markets.routes(l);
    await this.markets.forget(l.coord);
    this.notify('listing');
    const all = await Promise.all(routes.map(({ relays }) => this.deliver(signed, relays)));
    return { ok: all.every((x) => x.ok) };
  }

  // --- The accounts on this phone ---

  /** One of ours changed its profile, here or in another app: the phone keeps the name and picture for offline. */
  followOwnProfile(ev, meta) {
    const rec = this.identity.recordFor(ev.pubkey);
    if (!rec) return;
    this.ownMeta.set(ev.pubkey, meta);
    const k = (this.markets.known[ev.pubkey] ||= {});
    if (!k.p || k.p.created_at < ev.created_at) { k.p = ev; this.markets.saveKnown().catch(() => {}); }
    if ((rec.profileAt || 0) > ev.created_at) return; // an old copy from a slow relay
    const p = this.profiles.get(ev.pubkey);
    if ((!p.name || p.name === rec.name) && p.picture === (rec.picture || '')) return;
    this.identity.updateProfileMeta(rec.id, { name: p.name, picture: p.picture, profileAt: ev.created_at }).then(() => this.notify('identity'), () => {});
  }

  async useAccount(id) {
    const rec = await this.identity.switchActive(id);
    this.restartDmSubscription();
    this.notify('identity');
    return rec;
  }

  /** Name and picture for an account made here. Anything another app added to the profile is kept. */
  async saveProfile(rec, { name, picture }) {
    const signer = this.identity.signerFor(rec.pubkey);
    if (!signer?.canSign) throw new Error('This account isn’t on this phone.');
    const evs = await this.pool.queryOnce([{ kinds: [0], authors: [rec.pubkey], limit: 3 }], { relays: this.markets.inbox(), timeoutMs: 3000, enough: (e) => e.length > 0 }).catch(() => []);
    evs.forEach((ev) => this.ingestEvent(ev));
    const meta = { ...(this.ownMeta.get(rec.pubkey) || {}), name, display_name: name };
    if (picture !== undefined) { if (picture) meta.picture = picture; else delete meta.picture; }
    const at = Math.max(Math.floor(Date.now() / 1000), (this.profiles.get(rec.pubkey)?.createdAt || 0) + 1);
    const signed = await signer.signEvent({ kind: 0, tags: [], content: JSON.stringify(meta), created_at: at });
    await this.identity.updateProfileMeta(rec.id, { name, picture: meta.picture || '', profileAt: at });
    this.ingestEvent(signed);
    this.notify('identity');
    return this.tellProfile(rec.pubkey, signed);
  }

  /** What would be left hanging if this account came off the phone. */
  accountTies(rec) {
    const done = [ORDER_STATES.COMPLETED, ORDER_STATES.CANCELLED];
    return {
      forSale: [...this.listings.values()].filter((l) => l.pubkey === rec.pubkey && l.status === 'active').length,
      orders: [...this.orders.values()].filter((o) => [o.sellerPubkey, o.buyerPubkey].includes(rec.pubkey) && !done.includes(o.state)).length,
    };
  }

  /** Take an account, its orders and its messages off this phone. Nothing on Nostr is touched. */
  async removeAccount(id) {
    const rec = this.identity.identities.find((i) => i.id === id);
    if (!rec) return;
    if (this.identity.canSign(rec)) {
      if (this.till.armed?.pubkey === rec.pubkey) this.till.disarm();
      for (const o of [...this.orders.values()]) {
        if (![o.sellerPubkey, o.buyerPubkey].includes(rec.pubkey)) continue;
        this.stock.release(o.listingCoord, o.id);
        this.orders.delete(o.id);
        this.orderEvents.delete(o.id);
      }
      delete this.markets.known[rec.pubkey];
      this.markets.saveKnown().catch(() => {});
      this.homes.delete(rec.pubkey);
      this.ownMeta.delete(rec.pubkey);
    }
    await this.identity.remove(id);
    if (!this.identity.recordFor(rec.pubkey)) {
      const { nwcUri } = this.walletFor(rec.pubkey);
      await this.belongings.forget(rec.pubkey);
      this.closeNwc(nwcUri);
    }
    await this.persistOrderEvents();
    await this.inbox.forget(rec.pubkey);
    this.restartDmSubscription();
    this.notify('identity');
  }

  /** Someone who already has a Nostr account just connected it: use their name, never overwrite their profile. */
  async welcomeAccount(rec) {
    rec.publicWarningDismissed = true; // they chose this account a moment ago
    rec.name = `${rec.npub.slice(0, 12)}…`;  // until their profile turns up
    await this.identity.persist();
    await this.belongings.adopt(rec.pubkey);
    requestPersistentStorage();
    this.startNetwork();
    this.restartDmSubscription();
    this.notify('identity');
    try {
      const evs = await this.pool.queryOnce([{ kinds: [0, 10002], authors: [rec.pubkey], limit: 6 }], { timeoutMs: 5000, enough: (e) => e.some((x) => x.kind === 0) });
      evs.forEach((ev) => this.ingestEvent(ev));
      const name = this.profiles.get(rec.pubkey)?.name;
      if (name) { await this.identity.updateProfileMeta(rec.id, { name }); this.notify('identity'); }
    } catch { /* the name can wait */ }
    return rec;
  }

  // --- Lightning & Multi-Currency Checkout ---

  async connectNwc(uri) {
    const client = new ReceiveOnlyNwcClient(uri, this.pool);
    const w = this.wallets; // before the wait: they may switch accounts while the wallet answers
    const info = await client.verifyReceiveOnly();
    const old = w.nwcUri;
    w.nwcUri = uri.trim();
    w.nwcInfo = info;
    this.nwcClients.get(w.nwcUri)?.close();
    this.useNwc(w.nwcUri, client);
    this.closeNwc(old);
    await this.persistWallets();
    this.till.wake();
    return info;
  }

  async disconnectNwc() {
    const old = this.wallets.nwcUri;
    Object.assign(this.wallets, { nwcUri: '', nwcInfo: null });
    this.closeNwc(old);
    await this.persistWallets();
  }

  /** Unless another account still gets paid through it. */
  closeNwc(uri) {
    if (!uri || this.belongings.walletEntries().some(([, w]) => w.nwcUri === uri)) return;
    this.nwcClients.get(uri)?.close();
    this.nwcClients.delete(uri);
  }

  /** Get paid where another account on this phone already does. Only ever because they tapped it. */
  async sameWalletAs(pubkey) {
    const { lud16, lud16Info, nwcUri, nwcInfo } = this.walletFor(pubkey);
    Object.assign(this.wallets, { lud16, lud16Info, nwcUri, nwcInfo });
    await this.persistWallets();
    this.till.wake();
  }

  /** Try the address like a sale would, then remember it together with what it can do. */
  async connectLightningAddress(address) {
    const w = this.wallets;
    const probe = await probeLightningAddress(address);
    w.lud16 = probe.address;
    w.lud16Info = { ...probe, minSats: String(probe.minSats), maxSats: String(probe.maxSats) };
    await this.persistWallets();
    this.till.wake();
    return probe;
  }

  hasLightning(who = this.activeKey) { return Boolean(this.nwcFor(who) || this.walletFor(who).lud16); }

  async createSellerInvoiceForOrder(order, { amountSats, amountPiconero = null, media = ['lightning'], answers = '' } = {}) {
    const seller = order.sellerPubkey; // paid to whoever listed it, not to whoever is using the phone
    const w = this.walletFor(seller);
    const payments = [];
    let lightningMeta = null;
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + 600;

    if (media.includes('lightning') && (this.rehearsalMode || this.hasLightning(seller))) {
      lightningMeta = await this.till.createInvoice({ seller, amountSats, memo: order.listingTitle });
      payments.push({ medium: 'lightning', value: lightningMeta.invoice || `rehearsal-${lightningMeta.paymentHash}`, extra: lightningMeta.verifyUrl || lightningMeta.paymentHash });
    }

    if (media.includes('btc') && w.btcWatchKey) {
      const parsed = parseWatchOnlyKey(w.btcWatchKey, w.btcNetwork);
      const index = this.belongings.nextBtcIndex(w);
      const addr = deriveBip84Address(parsed, index);
      if (parsed.mode === 'hd') {
        w.btcNextIndex = index + 1;
        await this.persistWallets();
      }
      payments.push({ medium: 'bitcoin', value: addr, extra: String(amountSats) });
    }

    if (media.includes('xmr') && w.xmrSubaddresses.length && amountPiconero > 0n) {
      const monero = await this.loadMonero();
      const subaddr = monero.pickFreshSubaddress(w.xmrSubaddresses, this.belongings.usedXmr(), w.xmrNetwork);
      w.xmrUsed = [...new Set([...(w.xmrUsed || []), subaddr])];
      await this.persistWallets();
      payments.push({ medium: 'monero', value: subaddr, extra: String(amountPiconero) });
    }

    if (!payments.length) {
      throw new Error('Connect a wallet to get paid.');
    }

    const signer = this.identity.signerFor(order.sellerPubkey);
    const rumor = buildPaymentRequestRumor({
      orderId: order.id,
      buyerPubkey: order.buyerPubkey,
      amountStr: order.amountStr,
      currency: order.currency,
      amountSats: amountSats ? String(amountSats) : null,
      payments,
      expiresAt: lightningMeta?.expiresAt || expiresAt,
      payTo: this.payToFor(media, seller),
      answers,
      note: `Pay for ${order.listingTitle}`,
    });
    await this.sendOrderRumor(order.id, rumor, signer, order.buyerPubkey);

    if (lightningMeta) {
      await this.till.track(lightningMeta, {
        orderId: order.id, seller, coord: order.listingCoord, title: order.listingTitle, price: order.amountStr, currency: order.currency, sats: amountSats,
      });
    }
    this.watchChainOrders();
    return { payments, lightningMeta };
  }

  /** A buyer tapped Pay on the item page while standing here. Answer, and keep trying if the wallet stumbles. */
  async answerInPersonOrder(orderId, attempt = 0) {
    if (this.answering.has(orderId) && !attempt) return;
    const order = this.orders.get(orderId);
    if (!order || order.state !== ORDER_STATES.REQUESTED || Date.now() / 1000 - order.createdAt > ORDER_FRESH_SEC) {
      this.answering.delete(orderId);
      return;
    }
    this.answering.add(orderId);
    try {
      const listing = this.listings.get(order.listingCoord);
      // The price is the seller's listing, never what the buyer's message says it is.
      if (!listing) throw new Error('That item is not on this phone.');
      if (!this.hasStock(order)) throw new Error(`${listing.title} is sold out.`);
      const amounts = await this.resolveAmounts(listing, order.quantity);
      await this.createSellerInvoiceForOrder(order, { ...amounts, media: listing.accepts });
      this.answering.delete(orderId);
      this.notify('till');
    } catch (err) {
      logWarn('inperson', err?.message || 'invoice failed');
      if (attempt === 1) this.notify(`problem:${err?.message || 'Could not make an invoice'}`);
      const t = setTimeout(() => this.answerInPersonOrder(orderId, attempt + 1), Math.min(15000, 1000 * 2 ** attempt));
      t.unref?.();
    }
  }

  /** The buyer may fetch invoices straight from this address, once we've said yes to them. */
  payToFor(media, seller) { return !this.rehearsalMode && !this.nwcFor(seller) && (media || ['lightning']).includes('lightning') ? this.walletFor(seller).lud16 || '' : ''; }

  hasStock(order) { return this.stock.available(order.listingCoord) >= order.quantity; }

  /** What to ask for, per coin. A coin without a trustworthy price is left out, never guessed. */
  async resolveAmounts(item, quantity = 1, shipped = false) {
    const listing = { ...item, priceUnits: item.priceUnits * BigInt(quantity) + (shipped ? item.shippingCostUnits : 0n) };
    const amountSats = await this.resolveSatsAmount(listing);
    let amountPiconero = 0n;
    if (listing.accepts?.includes('xmr') && this.walletFor(listing.pubkey).xmrSubaddresses.length) {
      try { amountPiconero = await this.resolvePiconeroAmount(listing, amountSats); }
      catch (err) { logWarn('fx', `Monero left out: ${err?.message}`); }
    }
    return { amountSats, amountPiconero };
  }

  async resolvePiconeroAmount(listing, amountSats) {
    if (listing.currency === 'XMR') return BigInt(listing.priceUnits);
    const isSats = listing.currency === 'SATS' || listing.currency === 'BTC';
    const fiat = isSats ? this.settings.fiatCurrency : listing.currency;
    const xmr = await this.getFxRate('XMR', fiat);
    if (!xmr.ok) throw new Error(xmr.error);
    if (!isSats) return fiatCentsToPiconero(listing.priceUnits, xmr.rateCents);
    const btc = await this.getFxRate('BTC', fiat);
    if (!btc.ok) throw new Error(btc.error);
    // sats -> XMR through the two rates directly, so a 500-sat price isn't rounded to whole cents first.
    const PICO_PER_XMR = 1_000_000_000_000n;
    const den = 100_000_000n * xmr.rateCents;
    return (BigInt(amountSats) * btc.rateCents * PICO_PER_XMR + den - 1n) / den;
  }

  async resolveSatsAmount(listing) {
    if (listing.currency === 'SATS' || listing.currency === 'BTC') return BigInt(listing.priceUnits);
    if (listing.currency === 'XMR') {
      const [xmr, btc] = [await this.getFxRate('XMR', this.settings.fiatCurrency), await this.getFxRate('BTC', this.settings.fiatCurrency)];
      if (!xmr.ok || !btc.ok) throw new Error(xmr.error || btc.error);
      const den = 1_000_000_000_000n * btc.rateCents;
      return (BigInt(listing.priceUnits) * xmr.rateCents * 100_000_000n + den - 1n) / den;
    }
    const rate = await this.getFxRate('BTC', listing.currency);
    if (!rate.ok) throw new Error(rate.error);
    return fiatCentsToSats(listing.priceUnits, rate.rateCents);
  }

  /** "about C$0.60" for a sats price, or null when no fresh price is known. */
  async fiatFor(sats, fiat = this.settings.fiatCurrency) {
    const rate = await this.getFxRate('BTC', fiat);
    return rate.ok ? { cents: satsToFiatCents(sats, rate.rateCents), currency: fiat } : null;
  }

  async getFxRate(asset = 'BTC', fiat = 'CAD', force = false) {
    const key = `${asset.toUpperCase()}:${fiat.toUpperCase()}`;
    const cached = this.fxCache[key];
    if (!force && cached && cached.ok && Date.now() < cached.expiresAt) return cached;
    const res = await fetchMultiSourceRate(asset, fiat, {
      sources: this.settings.fxSourcesOverride?.[asset.toUpperCase()] || null,
    });
    this.fxCache[key] = res;
    return res;
  }

  /** The till says a sale is paid: take it off the shelf, tell the buyer, light up the screen. */
  handleSalePaid(sale) {
    const order = sale.orderId && this.orders.get(sale.orderId);
    sale.twice = Boolean(order?.paidVerified && order.paymentHash !== sale.id);
    this.notify(`sale-paid:${sale.id}`);
    if (sale.orderId) this.sendPaymentVerified(sale.orderId, { hash: sale.id, method: 'lightning', manual: sale.manual, late: sale.late }).catch((err) => logWarn('order', err?.message || 'not sent'));
    else if (!sale.rehearsal) this.clearShelf();
  }

  /** One at a time, so two sales in the same second both count. */
  takeFromStock(coord, change = -1) {
    const next = this.shelf.then(async () => {
      const l = this.listings.get(coord);
      if (!l) throw new Error('listing not loaded yet');
      if (!this.isMine(l)) return;
      const { sent } = await this.setListingStock(l, l.quantity + change);
      await Promise.race([sent, new Promise((r) => setTimeout(r, 50))]);
    });
    this.shelf = next.catch(() => {});
    return next;
  }

  /** Take every paid counter sale off its listing once, even if the browser closed the instant it was paid. */
  clearShelf() {
    for (const sale of this.till.sales.values()) {
      if (sale.state !== 'paid' || sale.offShelf !== false || sale.rehearsal || sale.orderId || this.shelving.has(sale.id)) continue;
      this.shelving.add(sale.id);
      this.takeFromStock(sale.coord)
        .then(() => { sale.offShelf = true; return this.till.save(); })
        .catch((err) => logWarn('stock', err?.message || 'not updated'))
        .finally(() => this.shelving.delete(sale.id));
    }
  }

  async sendPaymentVerified(orderId, { hash = '', method = 'lightning', manual = false, late = false } = {}) {
    const order = this.orders.get(orderId);
    if (!order || order.state === ORDER_STATES.PAID || order.state === ORDER_STATES.COMPLETED) return;
    const signer = this.identity.signerFor(order.sellerPubkey);
    if (!signer?.canSign) throw new Error('Sign in as seller first.');
    const rumor = buildOrderActionRumor({
      orderId,
      peerPubkey: order.buyerPubkey,
      action: 'payment_verified',
      gammaStatus: 'confirmed',
      extraTags: [
        ['paid_by', manual ? 'seller_manual' : 'seller_wallet_verified'],
        ['paid_method', manual ? 'manual' : method],
        ...(hash ? [['payment_hash', hash]] : []),
      ],
      content: manual ? 'Marked paid by the seller after checking their wallet.' : late ? 'Payment arrived after the invoice expired.' : 'Payment confirmed by the seller’s wallet.',
    });
    this.takeFromStock(order.listingCoord, -order.quantity).catch((err) => logWarn('stock', err?.message || 'not updated'));
    await this.sendOrderRumor(orderId, rumor, signer, order.buyerPubkey);
    this.notify(`paid:${orderId}`);
  }

  isSellerOf(order) { return Boolean(order && this.identity.recordFor(order.sellerPubkey)); }

  /** Watch the chain for orders that offered an address. Lightning never waits for this. */
  watchChainOrders() {
    if (this.chainTimer) return;
    const open = () => [...this.orders.values()].filter((o) => o.state === ORDER_STATES.PAYMENT_REQUESTED && this.isSellerOf(o)
      && o.paymentRequest?.payments.some((p) => p.medium === 'bitcoin' || (p.medium === 'monero' && this.walletFor(o.sellerPubkey).xmrHelperUrl)));
    const step = async () => {
      this.chainTimer = null;
      const list = open();
      for (const o of list) { try { await this.recheckOrderPayment(o.id); } catch { /* next round */ } }
      if (open().length) { this.chainTimer = setTimeout(step, 20000); this.chainTimer.unref?.(); }
    };
    if (open().length) { this.chainTimer = setTimeout(step, 1500); this.chainTimer.unref?.(); }
  }

  /** Ask every wallet this order could have been paid to. Marks it paid when one of them says so. */
  async recheckOrderPayment(orderId) {
    const order = this.orders.get(orderId);
    if (!order?.paymentRequest || !this.isSellerOf(order)) return null;
    if (order.state !== ORDER_STATES.PAYMENT_REQUESTED) return { status: order.state };
    await this.till.wake();
    if (this.orders.get(orderId)?.state === ORDER_STATES.PAID) return { status: 'paid', settled: true };
    let res = null;

    const btcPay = order.paymentRequest.payments.find((p) => p.medium === 'bitcoin');
    const sats = BigInt(btcPay?.extra || '0');
    if (btcPay && sats > 0n && this.settings.esploraUrl) {
      res = await checkBtcAddressViaEsplora(this.settings.esploraUrl, btcPay.value, sats, { minConfs: 1, expiresAt: order.paymentRequest.expiresAt });
      if (res.status === 'confirmed') { await this.sendPaymentVerified(orderId, { method: 'bitcoin' }); return res; }
    }
    const xmrPay = order.paymentRequest.payments.find((p) => p.medium === 'monero');
    const pico = BigInt(xmrPay?.extra || '0');
    const { xmrHelperUrl } = this.walletFor(order.sellerPubkey);
    if (xmrPay && pico > 0n && xmrHelperUrl) {
      const monero = await this.loadMonero();
      const x = await monero.checkMoneroViaLocalHelper(xmrHelperUrl, pico, { expiresAt: order.paymentRequest.expiresAt });
      if (x.status === 'confirmed') { await this.sendPaymentVerified(orderId, { method: 'monero' }); return x; }
      res = res || x;
    }
    return res || { status: 'waiting', settled: false };
  }

  async markOrderPaidManually(orderId) {
    if (!this.orders.has(orderId)) throw new Error('Order not found');
    const sale = [...this.till.sales.values()].find((x) => x.orderId === orderId && x.state !== 'paid');
    if (sale && !sale.rehearsal) await this.till.markByHand(sale.id);
    else await this.sendPaymentVerified(orderId, { manual: true });
  }

  /**
   * Buyer-side entry for both instant in-person pen demo and remote orders.
   * Creates a silent per-seller ephemeral key if buyer is not signed in.
   */
  async buyerStartOrder(listing, { quantity = 1, inPerson = false, note = '' } = {}) {
    const by = this.activeKey;
    const { signer, ephemeral } = await this.identity.getOrCreateBuyerSignerForSeller(listing.pubkey);
    if (!inPerson) requestPersistentStorage();
    const info = CURRENCIES[listing.currency];
    const shipping = listing.delivery === 'shipping' && listing.shippingCostUnits > 0n && info ? listing.shippingCostUnits : 0n;
    const total = info ? formatUnitsToDecimal(listing.priceUnits * BigInt(quantity) + shipping, info.decimals, info.decimals > 2) : listing.priceRaw;

    const rumor = buildOrderCreateRumor({
      sellerPubkey: listing.pubkey,
      listingCoord: listing.coord,
      listingTitle: listing.title,
      quantity,
      amountStr: total,
      shippingStr: shipping ? formatUnitsToDecimal(shipping, info.decimals, info.decimals > 2) : '',
      currency: listing.currency,
      delivery: listing.delivery,
      inPerson,
    });
    const orderId = rumor.tags.find((t) => t[0] === 'order')[1];
    await this.markets.route(orderId, this.markets.seenIn(listing).slice(0, 1)); // through the market they found it in
    this.restartDmSubscription();
    if (ephemeral && by) { this.orderBy = { ...this.orderBy, [orderId]: by }; await this.store.set('order_by_v1', this.orderBy); }
    await this.sendOrderRumor(orderId, rumor, signer, listing.pubkey);
    // The words go as an ordinary private message (NIP-17), so a seller sees them in any Nostr app that reads those.
    if (note) await this.sendOrderRumor(orderId, buildChatRumor({ orderId, peerPubkey: listing.pubkey, text: note }), signer, listing.pubkey);

    return this.orders.get(orderId);
  }

  async sendOrderAction(orderId, action, { text = '', tracking = '', carrier = '', address = '', reason = '', receipt = null } = {}) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error('Order not found');
    const isSeller = this.isSellerOf(order);
    const signer = isSeller
      ? this.identity.signerFor(order.sellerPubkey)
      : this.identity.buyerSignerFor(order.buyerPubkey); // the key that placed the order, even if they've signed in since
    if (!signer?.canSign) throw new Error('The account this order was made with isn’t on this phone.');
    const peerPubkey = isSeller ? order.buyerPubkey : order.sellerPubkey;
    if (action === 'accept' && !this.hasStock(order)) throw new Error('You don’t have enough of these left.');

    let rumor;
    if (action === 'chat') {
      rumor = buildChatRumor({ orderId, peerPubkey, text });
    } else if (action === 'handoff') {
      rumor = buildShippingUpdateRumor({ orderId, buyerPubkey: peerPubkey, tracking, carrier, note: text });
    } else if (action === 'buyer_sent') {
      const pay = order.paymentRequest?.payments?.[0] || { medium: 'lightning', value: '' };
      rumor = buildBuyerReceiptRumor({
        orderId,
        sellerPubkey: peerPubkey,
        medium: receipt ? 'lightning' : pay.medium,
        reference: receipt ? receipt.invoice : pay.value,
        proof: receipt?.preimage || '',
        verifyUrl: receipt?.verifyUrl || '',
        amountStr: order.amountStr,
        note: text,
      });
    } else if (action === 'send_address') {
      rumor = buildOrderActionRumor({
        orderId,
        peerPubkey,
        action: 'send_address',
        extraTags: [['address', address.trim()]],
        content: 'Encrypted shipping address sent.',
      });
    } else {
      const payTo = action === 'accept' ? this.payToFor(this.listings.get(order.listingCoord)?.accepts, order.sellerPubkey) : '';
      const gammaMap = {
        accept: 'pending',
        cancel: 'cancelled',
        decline_inspection: 'cancelled',
        confirm_received: 'completed',
      };
      rumor = buildOrderActionRumor({
        orderId,
        peerPubkey,
        action,
        gammaStatus: gammaMap[action] || null,
        extraTags: [...(reason ? [['reason', reason]] : []), ...(payTo ? [['pay_to', payTo]] : [])],
        content: text,
      });
    }
    return this.sendOrderRumor(orderId, rumor, signer, peerPubkey);
  }

  async eraseOrderAddressLocally(orderId) {
    const m = this.orderEvents.get(orderId);
    if (m) {
      for (const [id, ev] of m.entries()) {
        if (ev.tags?.some((t) => t[0] === 'address')) {
          ev.tags = ev.tags.filter((t) => t[0] !== 'address');
          ev.content = '[Shipping address erased locally]';
        }
      }
      await this.persistOrderEvents();
    }
    const order = this.orders.get(orderId);
    if (order) {
      order.shippingAddress = null;
      order.addressErased = true;
    }
    this.notify(`order:${orderId}`);
  }

  async submitBuyerNote(order, { positive = true, note }) {
    const signer = this.identity.buyerSignerFor(order.buyerPubkey);
    if (!signer?.canSign) throw new Error('The account this order was made with isn’t on this phone.');
    const tmpl = buildBuyerNoteEventTemplate({
      listingCoord: order.listingCoord,
      orderId: order.id,
      sellerPubkey: order.sellerPubkey,
      positive,
      note,
    });
    const signed = await signer.signEvent(tmpl);
    const res = await this.pool.publish(signed, this.noteRelays(this.listings.get(order.listingCoord), order.id));
    this.ingestEvent(signed);
    order.reviewed = true;
    this.notify(`order:${order.id}`);
    return res;
  }

  /** Notes and reports are public, so they stay in the market they are about. On Sol there is nobody to show one to. */
  noteRelays(l, orderId = '') { return (orderId ? this.markets.routeOf(orderId, l) : this.markets.seenIn(l)).filter((id) => id !== SOL).flatMap((id) => this.markets.writable(id)); }

  async reportListing(listing, reportType, reason) {
    const { signer } = await this.identity.getOrCreateBuyerSignerForSeller(listing.pubkey);
    const tmpl = buildReportEventTemplate({
      targetPubkey: listing.pubkey,
      eventId: listing.id,
      reportType,
      reason,
    });
    const signed = await signer.signEvent(tmpl);
    const res = await this.pool.publish(signed, this.noteRelays(listing));
    this.ingestEvent(signed);
    return res;
  }

  async toggleSaveListing(coord) {
    if (this.savedCoords.has(coord)) this.savedCoords.delete(coord);
    else this.savedCoords.add(coord);
    await this.belongings.saveLists();
    this.notify('saved');
  }

  // Following and hiding stay on this phone. The public lists they resemble (kinds 3 and 10000) are replaced whole on
  // every write, so an app that hasn't read all of someone's list first wipes it. Theirs is never ours to touch.
  async toggleFollowSeller(pubkey) {
    if (this.myFollows.has(pubkey)) this.myFollows.delete(pubkey);
    else this.myFollows.add(pubkey);
    await this.belongings.saveLists();
    this.notify('follows');
  }

  async mutePubkey(pubkey) {
    if (!isHex64(pubkey)) return;
    this.mutedPubkeys.add(pubkey);
    await this.belongings.saveLists();
    this.notify('muted');
  }

  async subscribeModerationList(pubkey) {
    const events = await this.pool.queryOnce([{ kinds: [30000, KIND_MUTE], authors: [pubkey], limit: 3 }]);
    for (const ev of events) {
      for (const pk of parsePubkeyListFromEvent(ev)) this.modListBlocked.add(pk);
    }
    if (!this.settings.moderationLists.includes(pubkey)) {
      this.settings.moderationLists.push(pubkey);
      await this.persistSettings();
    }
    this.notify('modlist');
  }

  /**
   * Pre-flight Readiness Check for January 3 Sell-in-Person mode:
   * Tests every relay, receive-only wallet connection, price oracles, and device clock.
   */
  async runReadinessCheck() {
    const checks = [];

    // 1. Relays
    const relayResults = await Promise.all(this.settings.relays.map((u) => this.pool.checkRelayHealth(u)));
    const okRelays = relayResults.filter((r) => r.ok);
    checks.push({
      id: 'relays',
      label: `Nostr relays (${okRelays.length}/${relayResults.length} online)`,
      ok: okRelays.length >= 1,
      detail: relayResults.map((r) => `${r.url}: ${r.ok ? `${r.latencyMs}ms` : r.error}`).join(' · '),
    });

    // 2. Receiving wallet (strictly receive-only)
    if (this.rehearsalMode) {
      checks.push({
        id: 'wallet',
        label: 'Wallet (Plan C Rehearsal fake wallet)',
        ok: true,
        detail: 'REHEARSAL MODE — no real funds. Exit Rehearsal for a real sale.',
      });
    } else if (this.nwcClient) {
      try {
        const info = await this.nwcClient.verifyReceiveOnly(4000);
        checks.push({
          id: 'wallet',
          label: `Lightning NWC (${info.alias})`,
          ok: true,
          detail: `Receive-only verified (${info.network}): ${info.methods.join(', ')}`,
        });
      } catch (err) {
        checks.push({ id: 'wallet', label: 'Lightning NWC wallet', ok: false, detail: err.message });
      }
    } else if (this.wallets.lud16) {
      try {
        const meta = await fetchLud16Metadata(this.wallets.lud16);
        checks.push({
          id: 'wallet',
          label: `Lightning Address (${this.wallets.lud16})`,
          ok: true,
          detail: `Reachable (${meta.minSendable / 1000n}–${meta.maxSendable / 1000n} sats)`,
        });
      } catch (err) {
        checks.push({ id: 'wallet', label: 'Lightning Address', ok: false, detail: err.message });
      }
    } else {
      checks.push({
        id: 'wallet',
        label: 'Receiving wallet',
        ok: false,
        detail: 'No Lightning wallet connected. Add receive-only NWC or Lightning Address in Wallets, or use Plan C Rehearsal.',
      });
    }

    // 3. Price sources (informational if listing is priced directly in sats)
    const fx = await this.getFxRate('BTC', this.settings.fiatCurrency, true);
    checks.push({
      id: 'fx',
      label: `Price sources (BTC/${this.settings.fiatCurrency})`,
      ok: fx.ok,
      optionalForSats: true,
      detail: fx.ok
        ? `${fx.sources.length} sources agree (spread ${(Number(fx.spreadBps) / 100).toFixed(2)}%)`
        : `${fx.error} (Sats-priced items like the 500-sat pen still work without FX!)`,
    });

    // 4. Device clock sanity
    const nowSec = Math.floor(Date.now() / 1000);
    const clockPlausible = nowSec > 1700000000 && nowSec < 2200000000;
    checks.push({
      id: 'clock',
      label: 'Device clock',
      ok: clockPlausible,
      detail: clockPlausible ? new Date().toISOString() : 'Device clock looks badly skewed—events & invoices may fail.',
    });

    const ready = checks.filter((c) => !c.optionalForSats).every((c) => c.ok);
    return { ready, checks, checkedAt: Date.now() };
  }
}

export { migrateSnapshot };
