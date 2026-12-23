// Central client-side state & protocol orchestrator for Freeman Market Nostr PWA.
// Coordinates RelayPool, IdentityManager, StockLedger, NIP-17 inbox/outbox, Lightning
// (receive-only NWC + LUD-16/21 + Plan C Rehearsal), Bitcoin watch-only, lazy Monero,
// multi-source FX quotes, and iOS resume reconnection.
import { createStore, requestPersistentStorage, migrateSnapshot } from '../core/storage.js';
import { RelayPool, DEFAULT_RELAYS, normalizeRelayUrl } from '../core/relays.js';
import { wrapNip17, unwrapNip17, isHex64 } from '../core/crypto.js';
import { fetchMultiSourceRate } from '../core/fx.js';
import {
  KIND_LISTING,
  KIND_LISTING_DRAFT,
  parseListingEvent,
  buildListingEventTemplate,
  buildDeleteListingTemplate,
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
import { IdentityManager, SIGNER_TYPES } from '../domain/identity.js';
import { DEFAULT_BLOSSOM_SERVERS } from '../domain/media.js';
import {
  KIND_FOLLOWS,
  KIND_MUTE,
  KIND_REPORT,
  KIND_REVIEW,
  buildBuyerNoteEventTemplate,
  buildReportEventTemplate,
  buildMuteListTemplate,
  parsePubkeyListFromEvent,
} from '../domain/trust.js';
import {
  ReceiveOnlyNwcClient,
  RehearsalWallet,
  requestLud16Invoice,
  checkLud21Verify,
  fetchLud16Metadata,
  buildOptionalZapRequest,
} from '../pay/lightning.js';
import {
  DEFAULT_ESPLORA_SERVERS,
  parseWatchOnlyKey,
  deriveBip84Address,
  checkBtcAddressViaEsplora,
} from '../pay/bitcoin.js';
import { logInfo, logWarn } from '../core/log.js';

export class FreemanApp {
  constructor() {
    this.store = createStore();
    this.identity = new IdentityManager(this.store);
    this.stock = new StockLedger();
    this.rehearsalWallet = new RehearsalWallet();
    this.rehearsalMode = false;
    this.soundEnabled = true;

    this.settings = {
      relays: [...DEFAULT_RELAYS],
      blossomServers: [...DEFAULT_BLOSSOM_SERVERS],
      esploraUrl: DEFAULT_ESPLORA_SERVERS.mainnet[0].url,
      esploraNetwork: 'mainnet',
      minPowForStrangers: 0,
      moderationLists: [],
      fiatCurrency: 'CAD',
      fxSourcesOverride: null, // Optional local test endpoints
    };

    this.wallets = {
      nwcUri: '',
      nwcInfo: null,
      lud16: '',
      btcWatchKey: '',
      btcNetwork: 'mainnet',
      btcNextIndex: 0,
      btcVerifiedFirstAddr: false,
      xmrSubaddresses: [],
      xmrUsed: [],
      xmrNetwork: 'mainnet',
      xmrHelperUrl: '',
    };

    this.pool = new RelayPool({ relays: this.settings.relays });
    this.nwcClient = null;
    this.moneroModule = null; // Lazy-loaded strictly on demand!

    this.profiles = new Map(); // pubkey -> { name, about, picture, lud16, nip05, createdAt }
    this.listings = new Map(); // coord -> parsedListing
    this.savedCoords = new Set();
    this.myFollows = new Set();
    this.mutedPubkeys = new Set();
    this.modListBlocked = new Set();
    this.reviewsBySeller = new Map(); // sellerPubkey -> event[]
    this.reportsByTarget = new Map(); // pubkey -> event[]
    this.dmRelaysByPubkey = new Map(); // pubkey -> relay[]

    // Raw unwrapped NIP-17 rumors grouped by orderId -> Map<eventId, rumor>
    this.orderEvents = new Map();
    this.orders = new Map(); // orderId -> reduced order state
    this.activeWatchers = new Map(); // orderId -> interval/cleanup
    this.activeDmSub = null;
    this.activeFeedSub = null;
    this.listeners = new Set();
    this.fxCache = { BTC: null, XMR: null };
    this.inPersonState = {
      listingCoord: null,
      qrMode: 'camera', // 'camera' | 'wallet'
      activeOrderId: null,
      activeInvoice: null,
      paidHandledOrders: new Set(),
    };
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

  async init() {
    // Allow isolated E2E tests to inject local relay/FX/Blossom/Esplora endpoints via query param or localStorage
    const rawSettings = await this.store.get('settings_v2');
    if (rawSettings) {
      this.settings = { ...this.settings, ...rawSettings };
    }
    const rawWallets = await this.store.get('wallets_v2');
    if (rawWallets) {
      this.wallets = { ...this.wallets, ...rawWallets };
    }
    const savedList = await this.store.get('saved_coords_v2');
    if (Array.isArray(savedList)) savedList.forEach((c) => this.savedCoords.add(c));
    const followsList = await this.store.get('follows_v2');
    if (Array.isArray(followsList)) followsList.forEach((p) => this.myFollows.add(p));
    const mutedList = await this.store.get('muted_v2');
    if (Array.isArray(mutedList)) mutedList.forEach((p) => this.mutedPubkeys.add(p));

    // Support URL bootstrap overrides for local tests/rehearsals (?relays=ws://127.0.0.1:...,...)
    if (typeof window !== 'undefined') {
      const qs = new URLSearchParams(window.location.search);
      const qRelays = qs.get('relays');
      if (qRelays) {
        const list = qRelays.split(',').map(normalizeRelayUrl).filter(Boolean);
        if (list.length) this.settings.relays = list;
      }
      if (qs.get('rehearsal') === '1') this.rehearsalMode = true;
    }

    this.pool.setRelays(this.settings.relays);
    await this.identity.load();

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

    // Re-attach NWC if configured
    if (this.wallets.nwcUri) {
      try {
        this.nwcClient = new ReceiveOnlyNwcClient(this.wallets.nwcUri, this.pool);
        this.nwcClient.startListening();
      } catch (err) {
        logWarn('nwc', err?.message || 'could not re-init NWC');
      }
    }

    this.pool.setAuthSigner(async (tmpl) => {
      const s = this.identity.getActiveSigner(this.pool);
      if (!s || !s.canSign) return null;
      return s.signEvent(tmpl);
    });

    this.startFeedSubscription();
    this.restartDmSubscription();
    requestPersistentStorage();
    this.notify('init');
  }

  async persistSettings() {
    await this.store.set('settings_v2', this.settings);
    this.pool.setRelays(this.settings.relays);
    this.notify('settings');
  }

  async persistWallets() {
    await this.store.set('wallets_v2', this.wallets);
    this.notify('wallets');
  }

  async persistOrderEvents() {
    const obj = {};
    for (const [orderId, m] of this.orderEvents.entries()) {
      obj[orderId] = [...m.values()];
    }
    await this.store.set('order_events_v2', obj);
  }

  async persistCachedListings() {
    const raw = [...this.listings.values()].slice(0, 120).map((l) => l.raw);
    await this.store.set('cached_listings_v2', raw);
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

  startFeedSubscription() {
    if (this.activeFeedSub) this.activeFeedSub.close();
    this.activeFeedSub = this.pool.subscribe(
      [
        { kinds: [KIND_LISTING, 5], limit: 150 },
        { kinds: [0, KIND_REVIEW, KIND_REPORT], limit: 150 },
      ],
      {
        onEvent: (ev) => this.ingestEvent(ev),
        onEose: () => this.notify('eose'),
      }
    );
  }

  /**
   * Subscribe to NIP-17 gift wraps (`kind:1059`) for BOTH the active identity AND all
   * per-seller ephemeral buyer pubkeys so buyer & seller phones update in real time.
   */
  restartDmSubscription() {
    if (this.activeDmSub) this.activeDmSub.close();
    const pubkeys = [];
    const active = this.identity.getActiveRecord();
    if (active && active.type !== SIGNER_TYPES.VIEW_ONLY) pubkeys.push(active.pubkey);
    for (const rec of this.identity.buyerEphemeralBySeller.values()) {
      if (rec?.pubkey) pubkeys.push(rec.pubkey);
    }
    const unique = [...new Set(pubkeys.filter(isHex64))];
    if (!unique.length) return;

    this.activeDmSub = this.pool.subscribe(
      [{ kinds: [1059], '#p': unique }],
      {
        onEvent: (ev) => this.handleIncomingGiftWrap(ev),
      }
    );
  }

  /**
   * Called on iOS `visibilitychange`, `pageshow`, `focus`, and `online` events.
   * Immediately reconnects all dropped WebSockets, refreshes DM inbox, and rechecks active invoices.
   */
  async handleResumeFromBackground() {
    logInfo('resume', 'resuming relays and rechecking active payments');
    this.pool.reconnectAll();
    this.restartDmSubscription();
    // Re-poll any open payment_requested orders immediately
    for (const order of this.orders.values()) {
      if (order.state === ORDER_STATES.PAYMENT_REQUESTED) {
        this.recheckOrderPayment(order.id).catch(() => {});
      }
    }
    this.notify('resume');
  }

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
      const prev = this.listings.get(parsed.coord);
      if (prev && (prev.createdAt > parsed.createdAt || (prev.createdAt === parsed.createdAt && prev.id <= parsed.id))) {
        return;
      }
      this.listings.set(parsed.coord, parsed);
      this.stock.setListingStock(parsed.coord, parsed.quantity);
      this.persistCachedListings().catch(() => {});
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

  async fetchListingByCoord({ kind = KIND_LISTING, pubkey, d, relays = [] }) {
    const coord = `${kind}:${pubkey}:${d}`;
    const targetRelays = [...new Set([...(relays || []), ...this.settings.relays])];
    // Add any hint relays temporarily so a brand-new phone finds the seller's listing immediately
    for (const r of relays || []) this.pool.ensureRelay(r);

    const events = await this.pool.queryOnce(
      [
        { kinds: [kind], authors: [pubkey], '#d': [d], limit: 5 },
        { kinds: [0, 10050, KIND_REVIEW], authors: [pubkey], limit: 10 },
        { kinds: [KIND_REVIEW], '#p': [pubkey], limit: 30 },
        { kinds: [5], authors: [pubkey], '#a': [coord], limit: 5 },
      ],
      { relays: targetRelays, timeoutMs: 2800 }
    );
    for (const ev of events) this.ingestEvent(ev);
    return this.listings.get(coord) || null;
  }

  async handleIncomingGiftWrap(wrapEvent) {
    const pTag = (wrapEvent.tags || []).find((t) => t[0] === 'p')?.[1];
    if (!isHex64(pTag)) return;

    // Pick whichever local signer owns pTag (either active seller or per-seller buyer ephemeral key)
    let signer = null;
    const active = this.identity.getActiveRecord();
    if (active && active.pubkey === pTag) {
      signer = this.identity.getActiveSigner(this.pool);
    } else {
      for (const [sellerPk, rec] of this.identity.buyerEphemeralBySeller.entries()) {
        if (rec.pubkey === pTag) {
          const got = await this.identity.getOrCreateBuyerSignerForSeller(sellerPk);
          signer = got.signer;
          break;
        }
      }
    }
    if (!signer || !signer.canSign) return;

    let unwrapped;
    try {
      unwrapped = await unwrapNip17(wrapEvent, signer);
    } catch {
      return;
    }
    const { rumor } = unwrapped;
    const orderId = (rumor.tags || []).find((t) => t[0] === 'order')?.[1]
      || (rumor.tags || []).find((t) => t[0] === 'subject')?.[1];
    if (!orderId) return;

    await this.recordOrderRumor(orderId, rumor);

    // Auto-respond in Sell-in-Person mode when a buyer taps Pay on the active listing!
    const order = this.orders.get(orderId);
    if (order && active && order.sellerPubkey === active.pubkey && order.inPerson && order.state === ORDER_STATES.REQUESTED) {
      this.autoHandleInPersonOrder(order).catch((err) => logWarn('inperson', err?.message || 'auto-invoice failed'));
    }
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
    const active = this.identity.getActiveRecord();
    const createEv = events.find((e) => e.kind === 16 && (e.tags || []).some((t) => t[0] === 'type' && t[1] === '1'));
    const sellerPk = createEv ? (createEv.tags || []).find((t) => t[0] === 'p')?.[1] : null;
    const isSeller = Boolean(active && sellerPk && active.pubkey === sellerPk);
    const order = reduceOrderEvents(events, { stockLedger: isSeller ? this.stock : null });
    if (order) this.orders.set(orderId, order);
    return order;
  }

  /**
   * Send a NIP-17 encrypted rumor to peer (and self-wrap to own relays for recovery).
   */
  async sendOrderRumor(orderId, rumorTemplate, signer, recipientPubkey) {
    const myPubkey = await signer.getPublicKey();
    const peerRelays = this.dmRelaysByPubkey.get(recipientPubkey) || this.settings.relays;
    const targetRelays = [...new Set([...peerRelays, ...this.settings.relays])];

    const { wrap: peerWrap, rumor } = await wrapNip17(rumorTemplate, signer, recipientPubkey);
    const { wrap: selfWrap } = await wrapNip17(rumor, signer, myPubkey);

    await this.recordOrderRumor(orderId, rumor);
    const [peerRes] = await Promise.all([
      this.pool.publish(peerWrap, targetRelays),
      this.pool.publish(selfWrap, this.settings.relays),
    ]);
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
    const res = await this.pool.publish(ev);
    this.ingestEvent(ev);

    // Publish NIP-65 (kind:10002) and NIP-17 DM inbox relays (kind:10050)
    const rList = await signer.signEvent({
      kind: 10002,
      tags: this.settings.relays.map((r) => ['r', r]),
      content: '',
    });
    const dmList = await signer.signEvent({
      kind: 10050,
      tags: this.settings.relays.slice(0, 3).map((r) => ['relay', r]),
      content: '',
    });
    await Promise.all([this.pool.publish(rList), this.pool.publish(dmList)]);
    const rec = this.identity.getActiveRecord();
    if (rec) await this.identity.updateProfileMeta(rec.id, { name, about, picture, lud16 });
    return res;
  }

  async publishListing(input, { draft = false } = {}) {
    const signer = this.identity.getActiveSigner(this.pool);
    if (!signer || !signer.canSign) throw new Error('Create a seller account or sign in first.');
    const tmpl = buildListingEventTemplate(input, { draft });
    const signed = await signer.signEvent(tmpl);
    const res = await this.pool.publish(signed);
    this.ingestEvent(signed);
    const parsed = parseListingEvent(signed);
    return { event: signed, listing: parsed, publishResult: res };
  }

  async deleteListing(listing) {
    const signer = this.identity.getActiveSigner(this.pool);
    if (!signer || !signer.canSign) throw new Error('Sign in as the seller to delete this listing.');
    const tmpl = buildDeleteListingTemplate(listing);
    const signed = await signer.signEvent(tmpl);
    const res = await this.pool.publish(signed);
    this.ingestEvent(signed);
    return res;
  }

  // --- Lightning & Multi-Currency Checkout ---

  async connectNwc(uri) {
    const client = new ReceiveOnlyNwcClient(uri, this.pool);
    const info = await client.verifyReceiveOnly();
    if (this.nwcClient) this.nwcClient.close();
    this.nwcClient = client;
    this.wallets.nwcUri = uri.trim();
    this.wallets.nwcInfo = info;
    if (client.cfg.lud16 && !this.wallets.lud16) this.wallets.lud16 = client.cfg.lud16;
    await this.persistWallets();
    return info;
  }

  async createSellerInvoiceForOrder(order, { amountSats, amountPiconero = null, media = ['lightning'] } = {}) {
    const payments = [];
    let lightningMeta = null;
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + 600;

    if (media.includes('lightning')) {
      if (this.rehearsalMode) {
        const inv = this.rehearsalWallet.createInvoice({ amountSats, description: order.listingTitle, expirySec: 600 });
        lightningMeta = inv;
        payments.push({ medium: 'lightning', value: inv.invoice, extra: inv.paymentHash });
      } else if (this.nwcClient) {
        const inv = await this.nwcClient.makeInvoice({ amountSats, description: order.listingTitle, expirySec: 600 });
        lightningMeta = inv;
        payments.push({ medium: 'lightning', value: inv.invoice, extra: inv.paymentHash });
      } else if (this.wallets.lud16) {
        const inv = await requestLud16Invoice(this.wallets.lud16, { amountSats, comment: order.listingTitle });
        lightningMeta = inv;
        payments.push({ medium: 'lightning', value: inv.invoice, extra: inv.verifyUrl || inv.paymentHash });
      }
    }

    if (media.includes('btc') && this.wallets.btcWatchKey) {
      const parsed = parseWatchOnlyKey(this.wallets.btcWatchKey, this.wallets.btcNetwork);
      const addr = deriveBip84Address(parsed, this.wallets.btcNextIndex || 0);
      if (parsed.mode === 'hd') {
        this.wallets.btcNextIndex = (this.wallets.btcNextIndex || 0) + 1;
        await this.persistWallets();
      }
      payments.push({ medium: 'bitcoin', value: addr, extra: String(amountSats) });
    }

    if (media.includes('xmr') && this.wallets.xmrSubaddresses.length) {
      const monero = await this.loadMonero();
      const usedSet = new Set(this.wallets.xmrUsed || []);
      const subaddr = monero.pickFreshSubaddress(this.wallets.xmrSubaddresses, usedSet, this.wallets.xmrNetwork);
      this.wallets.xmrUsed = [...usedSet, subaddr];
      await this.persistWallets();
      payments.push({ medium: 'monero', value: subaddr, extra: String(amountPiconero || 0n) });
    }

    if (!payments.length) {
      throw new Error('Set up a receiving wallet in Wallets (or enable Plan C Rehearsal) first.');
    }

    const signer = this.identity.getActiveSigner(this.pool);
    const rumor = buildPaymentRequestRumor({
      orderId: order.id,
      buyerPubkey: order.buyerPubkey,
      amountStr: order.amountStr,
      currency: order.currency,
      amountSats: amountSats ? String(amountSats) : null,
      payments,
      expiresAt: lightningMeta?.expiresAt || expiresAt,
      note: `Pay for ${order.listingTitle}`,
    });
    await this.sendOrderRumor(order.id, rumor, signer, order.buyerPubkey);

    if (lightningMeta) {
      this.inPersonState.activeInvoice = lightningMeta;
      this.startWatchingSellerInvoice(order.id, lightningMeta);
    }
    return { payments, lightningMeta };
  }

  async autoHandleInPersonOrder(order) {
    if (this.inPersonState.activeOrderId === order.id) return;
    this.inPersonState.activeOrderId = order.id;
    const listing = this.listings.get(order.listingCoord);
    const amountSats = await this.resolveSatsAmount(listing || { priceUnits: BigInt(order.amountStr || '0'), currency: order.currency });
    const accepts = listing?.accepts || ['lightning'];
    await this.createSellerInvoiceForOrder(order, { amountSats, media: accepts });
    this.notify('inperson');
  }

  async resolveSatsAmount(listing) {
    if (listing.currency === 'SATS') return BigInt(listing.priceUnits);
    if (listing.currency === 'BTC') return BigInt(listing.priceUnits);
    const rate = await this.getFxRate('BTC', listing.currency);
    if (!rate.ok) throw new Error(rate.error);
    const { fiatCentsToSats } = await import('../core/money.js');
    return fiatCentsToSats(listing.priceUnits, rate.rateCents);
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

  startWatchingSellerInvoice(orderId, inv) {
    this.stopWatchingOrder(orderId);
    let unsubNotif = null;

    const handleSettled = async (checkRes) => {
      if (!checkRes.settled) return;
      this.stopWatchingOrder(orderId);
      const order = this.orders.get(orderId);
      if (!order || order.state === ORDER_STATES.PAID || order.state === ORDER_STATES.COMPLETED) return;
      const signer = this.identity.getActiveSigner(this.pool);
      if (!signer?.canSign) return;
      const rumor = buildOrderActionRumor({
        orderId,
        peerPubkey: order.buyerPubkey,
        action: 'payment_verified',
        gammaStatus: 'confirmed',
        extraTags: [
          ['paid_by', 'seller_wallet_verified'],
          ['paid_method', 'lightning'],
          ['payment_hash', inv.paymentHash],
        ],
        content: checkRes.paidLate
          ? 'Payment verified by seller wallet (settled after invoice expiry).'
          : 'Payment verified by seller wallet.',
      });
      await this.sendOrderRumor(orderId, rumor, signer, order.buyerPubkey);
      this.notify(`paid:${orderId}`);
    };

    if (inv.source === 'nwc' && this.nwcClient) {
      unsubNotif = this.nwcClient.onPaymentReceived((notif) => {
        if (notif?.payment_hash?.toLowerCase() === inv.paymentHash.toLowerCase()) {
          this.nwcClient.lookupInvoice({
            paymentHash: inv.paymentHash,
            invoice: inv.invoice,
            expectedAmountMsat: inv.amountMsat,
            expiresAt: inv.expiresAt,
          }).then(handleSettled).catch(() => {});
        }
      });
    }

    const pollOnce = async () => {
      try {
        if (inv.source === 'rehearsal') {
          await handleSettled(this.rehearsalWallet.check(inv.paymentHash));
        } else if (inv.source === 'nwc' && this.nwcClient) {
          const res = await this.nwcClient.lookupInvoice({
            paymentHash: inv.paymentHash,
            invoice: inv.invoice,
            expectedAmountMsat: inv.amountMsat,
            expiresAt: inv.expiresAt,
          });
          await handleSettled(res);
        } else if (inv.source === 'lud16' && inv.verifyUrl) {
          const res = await checkLud21Verify(inv.verifyUrl, {
            paymentHash: inv.paymentHash,
            expectedAmountMsat: inv.amountMsat,
            expiresAt: inv.expiresAt,
          });
          await handleSettled(res);
        }
      } catch { /* retry on next tick */ }
    };

    const timer = setInterval(pollOnce, 1800);
    this.activeWatchers.set(orderId, () => {
      clearInterval(timer);
      if (unsubNotif) unsubNotif();
    });
    pollOnce();
  }

  stopWatchingOrder(orderId) {
    const cleanup = this.activeWatchers.get(orderId);
    if (cleanup) {
      cleanup();
      this.activeWatchers.delete(orderId);
    }
  }

  async recheckOrderPayment(orderId) {
    const order = this.orders.get(orderId);
    if (!order || !order.paymentRequest) return null;
    const inv = this.inPersonState.activeInvoice;
    const active = this.identity.getActiveRecord();
    const isSeller = active && active.pubkey === order.sellerPubkey;

    if (isSeller && inv && this.inPersonState.activeOrderId === orderId) {
      if (inv.source === 'rehearsal') return this.rehearsalWallet.check(inv.paymentHash);
      if (inv.source === 'nwc' && this.nwcClient) {
        return this.nwcClient.lookupInvoice({ paymentHash: inv.paymentHash, expectedAmountMsat: inv.amountMsat, expiresAt: inv.expiresAt });
      }
      if (inv.source === 'lud16' && inv.verifyUrl) {
        return checkLud21Verify(inv.verifyUrl, { paymentHash: inv.paymentHash, expectedAmountMsat: inv.amountMsat, expiresAt: inv.expiresAt });
      }
    }

    // Check Bitcoin on-chain if present
    const btcPay = order.paymentRequest.payments.find((p) => p.medium === 'bitcoin');
    if (isSeller && btcPay && this.settings.esploraUrl) {
      const sats = BigInt(btcPay.extra || order.paymentRequest.amountSats || '0');
      if (sats > 0n) {
        return checkBtcAddressViaEsplora(this.settings.esploraUrl, btcPay.value, sats, {
          minConfs: order.inPerson ? 0 : 1,
          expiresAt: order.paymentRequest.expiresAt,
        });
      }
    }

    // Check Monero via optional local helper if present
    const xmrPay = order.paymentRequest.payments.find((p) => p.medium === 'monero');
    if (isSeller && xmrPay && this.wallets.xmrHelperUrl) {
      const monero = await this.loadMonero();
      const pico = BigInt(xmrPay.extra || '0');
      if (pico > 0n) {
        return monero.checkMoneroViaLocalHelper(this.wallets.xmrHelperUrl, pico, {
          expiresAt: order.paymentRequest.expiresAt,
        });
      }
    }
    return null;
  }

  async markOrderPaidManually(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error('Order not found');
    const signer = this.identity.getActiveSigner(this.pool);
    if (!signer?.canSign) throw new Error('Sign in as seller first.');
    this.stopWatchingOrder(orderId);
    const rumor = buildOrderActionRumor({
      orderId,
      peerPubkey: order.buyerPubkey,
      action: 'payment_verified',
      gammaStatus: 'confirmed',
      extraTags: [
        ['paid_by', 'seller_manual'],
        ['paid_method', 'manual'],
      ],
      content: 'Marked paid manually by seller after checking wallet.',
    });
    await this.sendOrderRumor(orderId, rumor, signer, order.buyerPubkey);
    this.notify(`paid:${orderId}`);
  }

  /**
   * Buyer-side entry for both instant in-person pen demo and remote orders.
   * Creates a silent per-seller ephemeral key if buyer is not signed in.
   */
  async buyerStartOrder(listing, { quantity = 1, inPerson = false, note = '', optionalZap = false } = {}) {
    const { signer } = await this.identity.getOrCreateBuyerSignerForSeller(listing.pubkey);
    this.restartDmSubscription();

    const rumor = buildOrderCreateRumor({
      sellerPubkey: listing.pubkey,
      listingCoord: listing.coord,
      listingTitle: listing.title,
      quantity,
      amountStr: listing.priceRaw,
      currency: listing.currency,
      delivery: listing.delivery,
      inPerson,
      note,
    });
    const orderId = rumor.tags.find((t) => t[0] === 'order')[1];
    await this.sendOrderRumor(orderId, rumor, signer, listing.pubkey);

    // Optional (OFF by default) NIP-57 zap request if buyer explicitly opted in and seller has lud16
    if (optionalZap && inPerson) {
      const sellerProfile = this.profiles.get(listing.pubkey);
      if (sellerProfile?.lud16) {
        try {
          const amountSats = await this.resolveSatsAmount(listing);
          const zapReq = await buildOptionalZapRequest({
            signer,
            sellerPubkey: listing.pubkey,
            listingCoord: listing.coord,
            amountSats,
            relays: this.settings.relays,
            comment: `Bought ${listing.title}`,
          });
          await requestLud16Invoice(sellerProfile.lud16, { amountSats, zapRequestEvent: zapReq });
        } catch { /* optional zap never blocks sale */ }
      }
    }
    return this.orders.get(orderId);
  }

  async sendOrderAction(orderId, action, { text = '', tracking = '', carrier = '', address = '' } = {}) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error('Order not found');
    const active = this.identity.getActiveRecord();
    const isSeller = Boolean(active && active.pubkey === order.sellerPubkey);
    const signer = isSeller
      ? this.identity.getActiveSigner(this.pool)
      : (await this.identity.getOrCreateBuyerSignerForSeller(order.sellerPubkey)).signer;
    const peerPubkey = isSeller ? order.buyerPubkey : order.sellerPubkey;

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
        medium: pay.medium,
        reference: pay.value,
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
    const { signer } = await this.identity.getOrCreateBuyerSignerForSeller(order.sellerPubkey);
    const tmpl = buildBuyerNoteEventTemplate({
      listingCoord: order.listingCoord,
      orderId: order.id,
      sellerPubkey: order.sellerPubkey,
      positive,
      note,
    });
    const signed = await signer.signEvent(tmpl);
    const res = await this.pool.publish(signed);
    this.ingestEvent(signed);
    order.reviewed = true;
    this.notify(`order:${order.id}`);
    return res;
  }

  async reportListing(listing, reportType, reason) {
    const { signer } = await this.identity.getOrCreateBuyerSignerForSeller(listing.pubkey);
    const tmpl = buildReportEventTemplate({
      targetPubkey: listing.pubkey,
      eventId: listing.id,
      reportType,
      reason,
    });
    const signed = await signer.signEvent(tmpl);
    const res = await this.pool.publish(signed);
    this.ingestEvent(signed);
    return res;
  }

  async toggleSaveListing(coord) {
    if (this.savedCoords.has(coord)) this.savedCoords.delete(coord);
    else this.savedCoords.add(coord);
    await this.store.set('saved_coords_v2', [...this.savedCoords]);
    this.notify('saved');
  }

  async toggleFollowSeller(pubkey) {
    if (this.myFollows.has(pubkey)) this.myFollows.delete(pubkey);
    else this.myFollows.add(pubkey);
    await this.store.set('follows_v2', [...this.myFollows]);
    const signer = this.identity.getActiveSigner(this.pool);
    if (signer?.canSign) {
      const ev = await signer.signEvent({
        kind: KIND_FOLLOWS,
        tags: [...this.myFollows].map((pk) => ['p', pk]),
        content: '',
      });
      this.pool.publish(ev).catch(() => {});
    }
    this.notify('follows');
  }

  async mutePubkey(pubkey) {
    if (!isHex64(pubkey)) return;
    this.mutedPubkeys.add(pubkey);
    await this.store.set('muted_v2', [...this.mutedPubkeys]);
    const signer = this.identity.getActiveSigner(this.pool);
    if (signer?.canSign) {
      const ev = await signer.signEvent(buildMuteListTemplate([...this.mutedPubkeys]));
      this.pool.publish(ev).catch(() => {});
    }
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
