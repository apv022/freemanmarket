// One listing, opened from Browse or a shared link. Buying here goes through the seller's phone by private
// message, so it needs both of you online. At a counter, people scan the seller's code instead (checkout.js).
import { el, clear, slot, trustedSvg, copyText, showToast, showPaid, hidePaid, formatCountdown } from '../dom.js';
import { col } from '../layout.js';
import { t } from '../../i18n/en.js';
import { elsewhere } from '../switch.js';
import { renderQrSvg, invoiceQr } from '../../core/qr.js';
import { decodeBolt11 } from '../../core/bolt11.js';
import { verifyEvent, npubFromHex } from '../../core/crypto.js';
import { MARKET_TAG, decodeListingNaddr, decodeSignedListingFallback, parseListingEvent, buildListingShareUrl, buildSignedListingFallbackUrl } from '../../domain/listing.js';
import { ORDER_STATES } from '../../domain/order.js';
import { computeSellerTrustFacts } from '../../domain/trust.js';
import { CURRENCIES, formatSats, formatCentsToFiat, formatUnitsToDecimal } from '../../core/money.js';
import { buildBip21Uri } from '../../pay/bitcoin.js';
import { listingPrice, priceText } from '../price.js';
import { gallery } from '../photo.js';
import { listingCard } from '../card.js';
import { host } from '../../core/host.js';

const now = () => Math.floor(Date.now() / 1000);
const OPEN = [ORDER_STATES.REQUESTED, ORDER_STATES.ACCEPTED, ORDER_STATES.PAYMENT_REQUESTED, ORDER_STATES.PAID];
const MEDIA = { lightning: 'Lightning', bitcoin: 'Bitcoin', monero: 'Monero' };

export function renderItemView(container, app, param, { isSignedPayload = false } = {}) {
  let listing = null;
  let orderId = null;
  let asked = 0;
  let medium = 'lightning';
  let qr = false;
  let fiat = '';
  let gone = false;
  let celebrated = false;
  let writing = false; // the ask form is open

  clear(container);
  const page = slot({ class: 'split item-page' });
  const photo = slot({ class: 'item-photo' });
  const facts = slot();
  const buy = slot({ class: 'sale-action', dataset: { testid: 'payment-panel' } });
  const trust = slot({ class: 'item-trust' });
  const rest = slot(); // what else they sell
  container.append(page);

  async function load() {
    page.show('loading', () => el('p', { class: 'muted' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('common.loading')));
    try {
      if (isSignedPayload) {
        const { event, relays } = decodeSignedListingFallback(param);
        if (!verifyEvent(event)) throw new Error(t('item.changed'));
        for (const r of relays) app.pool.ensureRelay(r);
        app.pool.store.accept(event);
        app.ingestEvent(event);
        listing = parseListingEvent(event);
      } else {
        const ref = param.startsWith('naddr1') ? decodeListingNaddr(param) : (() => {
          const [kind, pubkey, ...d] = decodeURIComponent(param).split(':');
          return { kind: Number(kind), pubkey, d: d.join(':') };
        })();
        listing = app.listings.get(`${ref.kind}:${ref.pubkey}:${ref.d}`) || await app.fetchListingByCoord(ref);
      }
    } catch (err) {
      page.show(['bad', err.message], () => [el('h1', {}, t('item.unavailable')), el('p', { class: 'note warn' }, err.message)]);
      return;
    }
    if (gone) return;
    if (!listing) {
      page.show('missing', () => [el('h1', {}, t('item.unavailable')), el('p', {}, t('item.notFound')),
        el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', onClick: load }, t('common.retry')), el('a', { class: 'btn', href: '#/' }, t('nav.browse')))]);
      return;
    }
    const open = app.myOrders().filter((o) => !app.isSellerOf(o) && o.listingCoord === listing.coord && OPEN.includes(o.state) && now() - o.createdAt < 86400).sort((a, b) => b.createdAt - a.createdAt)[0];
    orderId = open?.id || null;
    celebrated = open?.state === ORDER_STATES.PAID;
    page.show('item', () => [photo, col('side item-side', facts, buy), trust, rest]);
    draw();
    app.fetchShop(listing.pubkey).catch(() => {});
    if (!app.profiles.has(listing.pubkey)) app.fetchSellerFacts(listing.pubkey, app.markets.readFor(listing)).catch(() => {});
    if (listing.currency === 'SATS') app.fiatFor(listing.priceUnits).then((f) => { if (f && f.cents > 0n) { fiat = formatCentsToFiat(f.cents, f.currency); draw(); } }).catch(() => {});
  }

  // The seller's name often lands a second or two after the page. These change in place, so nobody loses what they're typing.
  const names = { writeTo: slot({}), how: slot({ class: 'small muted' }), direct: slot({ class: 'small muted' }) };

  function askForm() {
    const text = el('textarea', { maxlength: '1000', dataset: { testid: 'ask-text' } });
    text.value = t('item.hello');
    return el('div', { class: 'stack' }, el('label', {}, names.writeTo, text),
      el('button', { type: 'button', class: 'primary big', dataset: { testid: 'ask-send' }, onClick: tap(() => start(false, text.value.trim() || t('item.hello'))) }, t('item.send')));
  }

  async function start(inPerson, note = '') {
    asked = now();
    const o = await app.buyerStartOrder(listing, { inPerson, note });
    orderId = o.id;
    if (!inPerson) location.hash = `#/order/${o.id}`;
    draw();
  }

  function payment(order) {
    const req = order.paymentRequest;
    const media = req.payments.map((p) => p.medium);
    if (!media.includes(medium)) medium = media[0];
    const p = req.payments.find((x) => x.medium === medium);
    if (now() >= req.expiresAt) {
      return [el('div', { class: 'note warn' }, el('strong', {}, t('buy.expired')), el('p', {}, t('item.expiredBody'))),
        el('button', { type: 'button', class: 'primary big', onClick: tap(() => start(true)) }, t('item.freshInvoice'))];
    }
    let uri = '';
    let bad = '';
    if (p.medium === 'lightning') {
      uri = `lightning:${p.value}`;
      if (!p.value.startsWith('rehearsal-')) {
        try {
          const inv = decodeBolt11(p.value);
          if (inv.amountSats !== BigInt(req.amountSats || 0) || (listing.currency === 'SATS' && inv.amountSats !== listing.priceUnits)) bad = t('item.wrongAmount', { got: formatSats(inv.amountSats), want: listingPrice(listing) });
        } catch { bad = t('item.badInvoice'); }
      } else uri = '';
    } else if (p.medium === 'bitcoin') {
      uri = buildBip21Uri({ address: p.value, amountSats: BigInt(p.extra || 0) > 0n ? BigInt(p.extra) : null, label: listing.title });
    } else {
      uri = `monero:${p.value}${BigInt(p.extra || 0) > 0n ? `?tx_amount=${formatUnitsToDecimal(BigInt(p.extra), 12, true)}` : ''}`;
    }
    if (bad) return el('p', { class: 'note warn', dataset: { testid: 'invoice-warning' } }, bad);
    const amount = p.medium === 'monero' ? `${formatUnitsToDecimal(BigInt(p.extra || 0), 12, true)} XMR` : formatSats(req.amountSats || 0);
    return [
      media.length > 1 ? el('div', { class: 'segmented', role: 'group', 'aria-label': t('item.payWith') }, ...media.map((m) => el('button', { type: 'button', 'aria-pressed': String(m === medium), onClick: () => { medium = m; draw(); } }, MEDIA[m]))) : null,
      uri ? el('a', { class: 'btn primary big pay', href: uri, dataset: { testid: 'open-wallet-link' } }, t('buy.pay', { amount })) : el('p', { class: 'note warn' }, t('practice.bar')),
      el('div', { class: 'pair' },
        el('button', { type: 'button', dataset: { testid: 'copy-invoice-btn' }, onClick: () => copyText(p.value) }, p.medium === 'lightning' ? t('buy.copy') : t('item.copyAddress')),
        el('button', { type: 'button', onClick: () => { qr = !qr; draw(); } }, qr ? t('buy.hideQr') : t('buy.qr'))),
      qr && uri ? el('div', { class: 'qr-box' }, trustedSvg(p.medium === 'lightning' ? invoiceQr(p.value) : renderQrSvg(uri))) : null,
      el('p', { class: 'live' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('buy.waiting')),
      p.medium !== 'lightning' ? el('p', { class: 'small muted' }, t('item.slowCoin')) : null,
      el('p', { class: 'small muted' }, t('buy.soon', { time: formatCountdown(req.expiresAt) })),
    ];
  }

  function draw() {
    if (gone || !listing) return;
    listing = app.listings.get(listing.coord) || listing;
    const l = listing;
    const sent = orderId ? app.orders.get(orderId) : null;
    const order = sent && app.orderOwner(sent) === app.activeKey ? sent : null; // not one another account sent
    const seller = app.profiles.get(l.pubkey)?.name || t('item.unnamed');
    const own = app.isMine(l);
    const sold = l.status === 'sold' || l.quantity <= 0;
    const paid = order && [ORDER_STATES.PAID, ORDER_STATES.HANDED_OFF, ORDER_STATES.COMPLETED].includes(order.state);

    photo.show([...l.images, ...l.videos].map((i) => i.url), () => gallery(l));
    facts.show([l.title, l.priceRaw, l.currency, seller, l.location, l.description, l.terms, sold, l.quantity, fiat], () => el('div', { class: 'item-facts' },
      el('h1', { dataset: { testid: 'item-title' } }, l.title),
      el('div', { class: 'sale-price', dataset: { testid: 'item-price' } }, listingPrice(l)),
      l.delivery === 'shipping' && l.shippingCostUnits > 0n && CURRENCIES[l.currency] ? el('p', { class: 'muted', dataset: { testid: 'item-shipping' } }, t('item.plusShipping', { amount: priceText(formatUnitsToDecimal(l.shippingCostUnits, CURRENCIES[l.currency].decimals, CURRENCIES[l.currency].decimals > 2), l.currency) })) : null,
      fiat ? el('p', { class: 'muted' }, t('buy.about', { amount: fiat })) : null,
      el('p', { class: 'muted' }, el('a', { href: app.shopHash(l.pubkey), dataset: { testid: 'seller-link' } }, t('buy.from', { seller })), ['', l.location, sold ? t('item.soldBadge') : l.quantity > 1 ? t('counter.left', { n: l.quantity }) : ''].filter((x, i) => !i || x).join(' · ')),
      l.description && l.description !== l.title ? el('p', { class: 'body-text' }, l.description) : null,
      l.terms ? el('p', { class: 'note' }, l.terms) : null));

    const waitedTooLong = order?.inPerson && order.state === ORDER_STATES.REQUESTED && now() - Math.max(asked, order.createdAt) > 15;
    const tick = order?.paymentRequest && !paid ? formatCountdown(order.paymentRequest.expiresAt).slice(0, -1) : '';
    buy.show([own, app.activeKey, sold, l.status, l.delivery, order?.state, order?.paidManual, waitedTooLong, medium, qr, tick, writing], () => {
      if (paid) {
        return [el('div', { class: 'receipt', dataset: { testid: 'receipt' } }, el('strong', {}, t(order.paidManual ? 'paid.manual' : 'paid.title')), el('span', {}, listingPrice(l))),
          el('a', { class: 'btn primary big', href: '#/sell' }, t('paid.sellCta')), el('a', { class: 'btn', href: `#/order/${order.id}` }, t('item.openOrder'))];
      }
      if (order?.paymentRequest) return payment(order);
      if (order?.inPerson && order.state === ORDER_STATES.REQUESTED) {
        return [el('p', { class: waitedTooLong ? 'note' : 'live' }, waitedTooLong ? null : el('span', { class: 'pulse', 'aria-hidden': 'true' }), t(waitedTooLong ? 'item.noAnswer' : 'item.asking')),
          waitedTooLong ? el('button', { type: 'button', class: 'big', onClick: tap(() => start(true)) }, t('common.retry')) : null];
      }
      if (order) return el('a', { class: 'btn primary big', href: `#/order/${order.id}` }, t('item.openOrder'));
      if (own && l.pubkey !== app.activeKey) return elsewhere(app, [{ rec: app.identity.recordFor(l.pubkey) }], (name) => t('item.otherAccount', { name }));
      if (own) return [el('a', { class: 'btn primary big', href: '#/inperson', onClick: () => app.setCounterItem(l.coord) }, t('sell.showCode')), el('div', { class: 'pair' }, el('a', { class: 'btn', href: `#/edit/${encodeURIComponent(l.coord)}`, dataset: { testid: 'edit-own' } }, t('mine.edit')), el('button', { type: 'button', onClick: tap(share) }, t('common.share')))];
      if (sold) return el('p', { class: 'note' }, t('item.soldBody'));
      if (l.status !== 'active') return el('p', { class: 'note' }, t('item.notNow'));
      return [
        writing ? askForm() : el('button', { type: 'button', class: 'primary big', dataset: { testid: 'ask-seller-btn' }, onClick: () => { writing = true; draw(); buy.querySelector('textarea')?.focus(); } }, t('item.requestItem')),
        l.delivery === 'pickup' && !writing ? el('button', { type: 'button', class: 'big', dataset: { testid: 'pay-btn' }, onClick: tap(() => start(true)) }, t('item.withSeller', { price: listingPrice(l) })) : null,
        names.how,
        el('div', { class: 'pair' },
          el('button', { type: 'button', onClick: () => app.toggleSaveListing(l.coord) }, t('browse.saveItem')),
          el('button', { type: 'button', onClick: tap(share) }, t('common.share'))),
        names.direct,
      ];
    });
    names.writeTo.show(seller, () => t('item.writeTo', { seller }));
    names.how.show(seller, () => t(l.categories.includes(MARKET_TAG) ? 'item.how' : 'item.howOther', { seller: seller[0].toUpperCase() + seller.slice(1) }));
    names.direct.show(seller, () => t('buy.direct', { seller }));

    if (order?.state === ORDER_STATES.PAID && !celebrated) {
      celebrated = true;
      showPaid({
        amount: listingPrice(l), title: l.title, manual: order.paidManual, sound: app.soundEnabled,
        note: order.paidManual ? t('paid.buyerManual', { seller }) : t('paid.buyerNote', { seller }),
        actions: [{ label: t('paid.done') }, { label: t('paid.sellCta'), secondary: true, href: '#/sell' }],
      });
    }

    const notes = app.reviewsBySeller.get(l.pubkey) || [];
    const reports = app.reportsByTarget.get(l.pubkey) || [];
    const others = app.shopListings(l.pubkey).filter((x) => x.coord !== l.coord);
    rest.show([seller, own, others.length, others.slice(0, 4).map((x) => x.id)], () => (own || !others.length ? null : el('section', { class: 'more-from', dataset: { testid: 'more-from' } },
      el('h2', {}, t('shop.moreFrom', { name: seller })),
      el('div', { class: 'grid' }, ...others.slice(0, 4).map((x) => listingCard(app, x, { inShop: true }))),
      others.length > 4 ? el('a', { class: 'btn', href: app.shopHash(l.pubkey) }, t('shop.seeAll', { n: others.length + 1 })) : null)));
    trust.show([own, notes.length, reports.length, app.myFollows.size], () => (own ? null : trustPanel(l, notes, reports)));
  }

  function trustPanel(l, notes, reports) {
    const f = computeSellerTrustFacts({
      sellerPubkey: l.pubkey, eventsBySeller: [...app.listings.values()].filter((x) => x.pubkey === l.pubkey).map((x) => x.raw),
      myFollows: app.myFollows, buyerNotes: notes, reportsFromNetwork: reports,
    });
    return el('details', { class: 'disclosure' }, el('summary', {}, t('item.trustFactsTitle')),
      el('ul', { class: 'check-list' },
        el('li', {}, el('span', {}, t('item.key')), el('code', { class: 'small' }, `${npubFromHex(l.pubkey).slice(0, 18)}…`)),
        el('li', {}, el('span', {}, t('item.seen')), el('strong', {}, f.keyAgeDays > 0 ? t('item.days', { n: f.keyAgeDays }) : t('browse.newSellerBadge'))),
        el('li', {}, el('span', {}, t('item.notes')), el('strong', {}, String(f.distinctBuyerNotesCount))),
        f.networkReportCount > 0 ? el('li', {}, el('span', {}, t('item.reports')), el('span', { class: 'pill warn' }, String(f.networkReportCount))) : null),
      ...f.buyerNotes.slice(0, 5).map((n) => el('div', { class: 'note' }, el('strong', {}, n.positive ? t('item.good') : t('item.poor')), ` ${n.text}`)),
      el('p', { class: 'small muted' }, f.caveat),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'small', onClick: () => app.toggleFollowSeller(l.pubkey) }, app.myFollows.has(l.pubkey) ? t('browse.followingSeller') : t('browse.followSeller')),
        app.markets.isOpen(l) || !host.sol ? el('button', { type: 'button', class: 'small', onClick: () => copyText(buildSignedListingFallbackUrl(app.linkBase(), l.raw, app.markets.hints(l))) }, t('item.signedLink')) : null,
        app.noteRelays(l).length ? el('button', { type: 'button', class: 'small', onClick: tap(async () => { await app.reportListing(l, 'other', 'Reported via Freeman Market'); showToast(t('item.reported')); }) }, t('item.reportItem')) : null,
        el('button', { type: 'button', class: 'small', onClick: tap(async () => { await app.mutePubkey(l.pubkey); location.hash = '#/'; }) }, t('item.muteSeller'))));
  }

  async function share() {
    if (!app.markets.isOpen(listing)) { showToast(t(host.sol ? 'places.onlySol' : 'places.here'), true); return; } // a link nobody else could open
    const url = buildListingShareUrl(app.linkBase(), listing, app.markets.hints(listing));
    if (navigator.share) {
      try { await navigator.share({ title: listing.title, url }); return; } catch (err) { if (err?.name === 'AbortError') return; }
    }
    await copyText(url);
  }

  const unsub = app.subscribeChange((why) => { if (/^(listing|profile|review|saved|resume|order:|paid:|identity|follows)/.test(why)) draw(); });
  const beat = setInterval(draw, 1000);
  load();
  return () => { gone = true; clearInterval(beat); unsub(); hidePaid(); };
}

function tap(fn) {
  return async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await fn(); } catch (err) { showToast(err?.message || 'That didn’t work. Try again.', true); } finally { btn.disabled = false; }
  };
}
