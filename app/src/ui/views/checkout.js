// What a stranger sees two seconds after pointing their camera at the seller's phone.
//
// Everything needed to pay came inside the code, so this page paints and works before any relay answers.
// It turns green for exactly two reasons: the wallet server shows the payment's own secret (the preimage,
// checked against the invoice), or the seller's signed private note says their wallet has it.
import { el, clear, slot, copyText, showPaid, hidePaid, formatCountdown, trustedSvg } from '../dom.js';
import { col } from '../layout.js';
import { t } from '../../i18n/en.js';
import { invoiceQr } from '../../core/qr.js';
import { unwrapNip17 } from '../../core/crypto.js';
import { decodeCheckout, saleKey } from '../../domain/checkout.js';
import { buyerNote } from '../../domain/till.js';
import { createLocalSigner } from '../../domain/identity.js';
import { checkLud21Verify } from '../../pay/lightning.js';
import { formatSats, formatCentsToFiat } from '../../core/money.js';
import { isSafeImageUrl } from '../../domain/rules.js';
import { mediaSrc, isOffline } from '../../core/host.js';
import { KIND_LISTING } from '../../domain/listing.js';
import { priceText, clockTime } from '../price.js';

const now = () => Math.floor(Date.now() / 1000);
// IndexedDB saves a moment later, and a phone can drop this page the instant a wallet opens. This one line
// has to be on disk by then.
const seen = {
  list() { try { return JSON.parse(localStorage.getItem('freeman.seen') || '[]'); } catch { return []; } },
  has(hash) { return this.list().includes(hash); },
  add(hash) { try { localStorage.setItem('freeman.seen', JSON.stringify([hash, ...this.list()].slice(0, 40))); } catch { /* private window */ } },
};
const HAND = './assets/hand-icon.png';

export function renderCheckoutView(container, app, payload) {
  clear(container);
  let c;
  try {
    c = decodeCheckout(payload);
  } catch (err) {
    container.append(el('section', { class: 'sale' },
      el('h1', {}, t('buy.bad')),
      el('p', { class: 'note warn', dataset: { testid: 'checkout-error' } }, err.message)));
    return () => {};
  }

  const seller = c.sellerName || t('buy.someone');
  const Seller = seller[0].toUpperCase() + seller.slice(1);
  const amount = c.amountSats !== null ? formatSats(c.amountSats) : priceText(c.price, c.currency);
  const uri = c.rehearsal ? '' : `lightning:${c.invoice}`;
  const relays = [...new Set([...c.relays, ...app.settings.relays])];
  const key = saleKey(c);

  let gone = false;
  const record = app.purchases[c.paymentHash]; // survives reloads and iOS throwing the page away
  let paid = record?.at ? record : null;
  // Did this phone ever see the sale unpaid? If not, somebody else paid it: a photo of an old code must
  // never turn someone's screen green.
  let witnessed = Boolean(record) || seen.has(c.paymentHash);
  let used = false;
  let paying = false;
  let help = false;
  let qr = false;
  let fiat = null;
  let photo = '';
  let slow = false;
  let timer = null;
  let checking = false;
  let sub = null;
  let helpTimer = null;

  // ---- layout, built once ----
  const thumb = el('img', { class: 'sale-photo', src: HAND, alt: '' });
  const money = slot({ class: 'sale-about' });
  const action = slot({ class: 'sale-action' });
  const status = slot({ class: 'sale-status', role: 'status', 'aria-live': 'polite' });
  const more = slot({ class: 'sale-more' });
  const strip = c.rehearsal ? t('practice.bar') : c.network !== 'bc' ? t('practice.test') : '';

  container.append(...[
    strip ? el('div', { class: 'practice-bar', dataset: { testid: c.rehearsal ? 'rehearsal-banner' : 'test-money' } }, strip) : null,
    el('section', { class: 'sale split even' },
      col('', el('div', { class: 'sale-item' },
        thumb,
        el('div', {},
          el('h1', { dataset: { testid: 'item-title' } }, c.title),
          el('p', { class: 'muted' }, t('buy.from', { seller })))),
      el('div', { class: 'sale-price', dataset: { testid: 'item-price' } }, c.currency === 'SATS' ? amount : priceText(c.price, c.currency)),
      money), col('', action, status, more)),
  ].filter(Boolean));

  const facts = { title: c.title, seller: c.sellerName, sellerPubkey: c.sellerPubkey, coord: c.coord, amount, rehearsal: c.rehearsal };
  function witness() {
    if (witnessed || used) return;
    witnessed = true;
    seen.add(c.paymentHash); // written before the wallet takes over the screen
    app.rememberPurchase(c.paymentHash, { ...facts, seenAt: now() });
  }

  function payTapped() {
    witness();
    paying = true;
    if (noteWrap.paying) app.deliver(noteWrap.paying, relays);
    clearTimeout(helpTimer);
    // A wallet that opens puts this page in the background. Still here after a moment means none did.
    helpTimer = setTimeout(() => { if (!paid && document.visibilityState === 'visible') { help = true; draw(); } }, 3500);
    draw();
    schedule(600);
  }

  function draw() {
    if (gone) return;
    const over = now() > c.expiresAt;
    money.show([fiat, c.currency, paid?.at], () => {
      if (c.currency !== 'SATS') return c.amountSats !== null ? el('p', {}, amount) : null;
      return el('p', {}, fiat ? t('buy.about', { amount: fiat }) : '\u00a0');
    });

    action.show([Boolean(paid), over, used, c.rehearsal && paying], () => {
      if (used) return el('div', { class: 'note warn', dataset: { testid: 'checkout-used' } }, el('strong', {}, t('buy.used')), el('p', {}, t('buy.usedBody', { seller })));
      if (paid) {
        return [
          el('div', { class: c.rehearsal ? 'receipt practice' : 'receipt', dataset: { testid: 'receipt' } },
            el('strong', {}, c.rehearsal ? t('practice.paid') : t('paid.title')),
            el('span', {}, clockTime(paid.at))),
          el('a', { class: 'btn primary big', href: '#/sell', dataset: { testid: 'sell-yourself-cta' } }, t('paid.sellCta')),
        ];
      }
      if (over) return el('div', { class: 'note warn', dataset: { testid: 'checkout-expired' } }, el('strong', {}, t('buy.expired')), el('p', {}, t('buy.expiredBody', { seller })));
      if (c.rehearsal) {
        return el('button', { type: 'button', class: 'practice big', disabled: paying, dataset: { testid: 'pay-btn' }, onClick: pretend }, t('practice.pay', { amount }));
      }
      return el('a', { class: 'btn primary big pay', href: uri, dataset: { testid: 'pay-btn' }, onClick: payTapped }, t('buy.pay', { amount }));
    });

    const left = c.expiresAt - now();
    const closing = !paid && !over && left < 180 ? formatCountdown(c.expiresAt) : '';
    status.show([Boolean(paid), over, used, paying, slow, isOffline(), closing], () => {
      if (paid || used) return null;
      const line = c.rehearsal ? (paying ? (slow ? t('practice.slow') : t('practice.telling')) : t('practice.explain'))
        : isOffline() ? t('buy.offline')
        : over ? (paying ? t('buy.expiredPaying') : '')
        : paying ? t('buy.waiting')
        : c.verifyUrl ? t('buy.watching') : t('buy.noConfirm', { seller: Seller });
      return [
        line ? el('p', { class: paying && !slow ? 'live' : '' }, paying && !slow ? el('span', { class: 'pulse', 'aria-hidden': 'true' }) : null, line) : null,
        closing ? el('p', { class: 'small' }, t('buy.soon', { time: closing })) : null,
      ];
    });

    more.show([Boolean(paid), over, used, help, qr, c.rehearsal], () => {
      if (paid || over || used || c.rehearsal) return null;
      return [
        el('div', { class: 'pair' },
          el('button', { type: 'button', dataset: { testid: 'copy-invoice-btn' }, onClick: async () => { witness(); await copyText(c.invoice); paying = true; draw(); schedule(1500); } }, t('buy.copy')),
          el('button', { type: 'button', 'aria-expanded': String(qr), dataset: { testid: 'invoice-qr-btn' }, onClick: () => { witness(); qr = !qr; draw(); } }, qr ? t('buy.hideQr') : t('buy.qr'))),
        qr ? el('div', { class: 'qr-box' }, trustedSvg(invoiceQr(c.invoice, t('buy.pay', { amount })))) : null,
        el('details', { class: 'help', open: help, dataset: { testid: 'wallet-help' } },
          el('summary', {}, t('buy.nothing')),
          el('p', {}, t('buy.nothingBody')),
          el('p', {}, t('buy.noWallet', { seller }))),
        el('p', { class: 'small muted' }, t('buy.direct', { seller })),
      ];
    });
  }

  // ---- finding out ----
  async function settle(by, manual = false) {
    if (paid || gone || used) return;
    if (!witnessed) { used = true; draw(); return; }
    paid = { at: now(), by, manual };
    clearTimeout(helpTimer);
    app.rememberPurchase(c.paymentHash, { ...facts, ...paid });
    draw();
    showPaid({
      amount, title: c.title, rehearsal: c.rehearsal, sound: app.soundEnabled,
      note: c.rehearsal ? t('practice.buyerNote') : manual ? t('paid.buyerManual', { seller: Seller }) : t('paid.buyerNote', { seller }),
      actions: [
        { label: t('paid.done') },
        { label: t('paid.sellCta'), secondary: true, href: '#/sell', testid: 'paid-sell-cta' },
      ],
    });
  }

  async function check() {
    if (gone || paid || used || checking || c.rehearsal || !c.verifyUrl) return;
    checking = true;
    try {
      const res = await checkLud21Verify(c.verifyUrl, {
        paymentHash: c.paymentHash, invoice: c.invoice, expectedAmountMsat: c.amountMsat, requirePreimage: true,
      });
      if (res.settled) await settle('proof');
      else if (res.status === 'waiting') witness();
    } catch { /* no signal: the timer asks again */ } finally { checking = false; }
  }

  function schedule(ms) {
    clearTimeout(timer);
    if (gone || paid || used) return;
    timer = setTimeout(async () => {
      if (document.visibilityState !== 'hidden') { await check(); draw(); }
      const over = now() - c.expiresAt;
      schedule(over > 900 ? 15000 : over > 60 ? 5000 : paying ? 1000 : 2000);
    }, ms);
  }

  async function onWrap(ev) {
    try {
      const { rumor } = await unwrapNip17(ev, createLocalSigner(key.sk));
      const tag = (n) => (rumor.tags || []).find((x) => x[0] === n)?.[1];
      if (rumor.pubkey !== c.sellerPubkey || tag('sale') !== c.paymentHash || tag('fm_action') !== 'payment_verified') return;
      await settle('seller', tag('paid_by') === 'seller_manual');
    } catch { /* not for us */ }
  }

  function pretend() {
    witness();
    paying = true;
    slow = false;
    draw();
    if (noteWrap.rehearsed) app.deliver(noteWrap.rehearsed, relays);
    setTimeout(() => { if (!paid && !gone) { slow = true; paying = false; draw(); } }, 9000);
  }

  function onWake() {
    if (gone || document.visibilityState === 'hidden') return;
    if (paying) clearTimeout(helpTimer);
    schedule(0);
    draw();
  }

  const noteWrap = {};
  draw();
  document.addEventListener('visibilitychange', onWake);
  window.addEventListener('online', onWake);
  window.addEventListener('offline', draw);
  const stopListening = app.subscribeChange((reason) => { if (reason === 'listing') pickPhoto(); });

  // ---- niceties, after the page is on screen ----
  function pickPhoto() {
    const img = app.listings.get(c.coord)?.images?.find((i) => isSafeImageUrl(i.url));
    if (!img || photo === img.url || gone) return;
    photo = img.url;
    const probe = new Image();
    probe.referrerPolicy = 'no-referrer';
    probe.onload = () => { if (!gone) { thumb.src = probe.src; thumb.classList.add('real'); } };
    const next = [...(img.fallbacks || [])];
    probe.onerror = () => { if (next.length) probe.src = mediaSrc(next.shift()); };
    probe.src = mediaSrc(img.url);
  }

  setTimeout(async () => {
    if (gone) return;
    if (!paid) {
      if (!c.rehearsal) schedule(0);
      try {
        // Built ahead of the tap, so tapping Pay never waits for cryptography.
        noteWrap.opened = await buyerNote(c, 'sale_opened');
        if (c.rehearsal) noteWrap.rehearsed = await buyerNote(c, 'sale_rehearsed');
        else noteWrap.paying = await buyerNote(c, 'sale_paying');
      } catch { /* the sale works without them */ }
      if (gone) return;
      sub = app.pool.subscribe([{ kinds: [1059], '#p': [key.pubkey] }], {
        relays,
        onEvent: onWrap,
        // A wallet with nothing to ask: once a relay has said all it knows and none of it was "paid",
        // this phone has seen the sale open.
        onEose: () => { if (!c.verifyUrl) setTimeout(witness, 400); },
      });
      if (now() < c.expiresAt && noteWrap.opened) app.pool.publish(noteWrap.opened, relays).catch(() => {});
    }
    if (!app.listings.has(c.coord)) app.fetchListingByCoord({ kind: KIND_LISTING, pubkey: c.sellerPubkey, d: c.d, relays: c.relays, facts: false }).catch(() => {});
    pickPhoto();
    if (c.currency === 'SATS' && c.amountSats !== null) {
      app.fiatFor(c.amountSats).then((f) => { if (f && f.cents > 0n) { fiat = formatCentsToFiat(f.cents, f.currency); draw(); } }).catch(() => {});
    }
  }, 30);

  return () => {
    gone = true;
    clearTimeout(timer);
    clearTimeout(helpTimer);
    sub?.close();
    stopListening();
    document.removeEventListener('visibilitychange', onWake);
    window.removeEventListener('online', onWake);
    window.removeEventListener('offline', draw);
    hidePaid();
  };
}
