// Orders made from an item's page. One screen per order for both people: where it stands in a sentence, the one
// thing to do next, and the messages. Everything here travels encrypted between the two of them (NIP-17).
// A sale at the counter never comes through here (inperson.js and checkout.js).
import { el, clear, slot, showToast, copyText, showPaid, trustedSvg, formatCountdown } from '../dom.js';
import { t } from '../../i18n/en.js';
import { priceText, clockTime } from '../price.js';
import { ORDER_STATES as S } from '../../domain/order.js';
import { isSafeImageUrl } from '../../domain/rules.js';
import { mediaSrc } from '../../core/host.js';
import { MARKET_TAG, encodeListingNaddr } from '../../domain/listing.js';
import { invoiceQr, renderQrSvg } from '../../core/qr.js';
import { elsewhere, whose } from '../switch.js';
import { decodeBolt11 } from '../../core/bolt11.js';
import { buildBip21Uri } from '../../pay/bitcoin.js';
import { formatSats, formatUnitsToDecimal } from '../../core/money.js';

const now = () => Math.floor(Date.now() / 1000);
const PAID_STATES = [S.PAID, S.HANDED_OFF, S.COMPLETED];
const PAYABLE = [S.ACCEPTED, S.PAYMENT_REQUESTED];
const when = (sec) => `${new Date(sec * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clockTime(sec)}`;

/** Where an order stands, in a couple of words, for the person looking at it. */
export function orderLabel(app, o) {
  const seller = app.isSellerOf(o);
  if (!seller && !PAID_STATES.includes(o.state) && app.orderPay[o.id]?.paidAt) return t('orders.is.paid');
  if (o.state === S.PAID) return t(seller ? 'orders.is.toSend' : 'orders.is.paid');
  if (PAYABLE.includes(o.state)) return t(seller ? 'orders.is.unpaid' : 'orders.is.toPay');
  return t({ [S.REQUESTED]: seller ? 'orders.is.answer' : 'orders.is.asked', [S.HANDED_OFF]: 'orders.is.sent', [S.COMPLETED]: 'orders.is.done', [S.CANCELLED]: 'orders.is.off', [S.DISPUTED]: 'orders.is.paused' }[o.state]);
}

export function renderOrdersView(container, app, orderId = null) {
  clear(container);
  return orderId ? orderPage(container, app, orderId) : orderList(container, app);
}

function orderList(container, app) {
  const box = slot({ class: 'stack' });
  container.append(el('h1', {}, t('orders.title')), box);
  const draw = () => {
    const list = app.myOrders().filter((o) => !(o.inPerson && o.state === S.REQUESTED)).sort((a, b) => b.updatedAt - a.updatedAt);
    const bought = app.myPurchases();
    const others = app.elsewhere((k) => app.unreadOrders(k)); // a sale waiting on another account must not go unseen
    box.show([app.activeKey, app.identity.getActiveRecord()?.name, app.myPubkeys().length, others.map((x) => [x.rec.id, x.rec.name, x.n]), list.map((o) => [o.id, o.state, orderLabel(app, o), app.isUnread(o)]), bought.map(([h]) => h)], () => [
      whose(app, 'orders.as'), ...elsewhere(app, others, (name, n) => t(n === 1 ? 'orders.otherOne' : 'orders.others', { name, n })),
      list.some((o) => app.isSellerOf(o)) || app.myListings().length ? el('p', { class: 'small muted' }, t('orders.lookIn')) : null,
      list.length ? el('div', { class: 'stack rows' }, ...list.map((o) => el('a', { class: 'panel row between card-link', href: `#/order/${o.id}`, dataset: { testid: 'order-row' } },
        el('div', {}, el('strong', {}, app.isUnread(o) ? el('span', { class: 'dot', role: 'img', 'aria-label': t('orders.new') }) : null, o.listingTitle),
          el('div', { class: 'small muted facts' }, ...[t(app.isSellerOf(o) ? 'orders.selling' : 'orders.buying'), priceText(o.amountStr, o.currency), when(o.updatedAt)].map((x) => el('span', {}, x)))),
        el('span', { class: PAID_STATES.includes(o.state) ? 'pill ok' : 'pill' }, orderLabel(app, o))))) : null,
      bought.length ? el('section', { class: 'panel' }, el('h2', {}, t('orders.bought')),
        el('ul', { class: 'sales' }, ...bought.slice(0, 30).map(([, p]) => el('li', {},
          el('span', {}, p.title, el('span', { class: 'small muted' }, ` ${t('buy.from', { seller: p.seller || t('buy.someone') })}`)),
          el('span', { class: p.rehearsal ? 'pill warn' : 'pill ok' }, p.rehearsal ? t('practice.paid') : p.amount))))) : null,
      list.length || bought.length ? null : el('div', { class: 'panel' }, el('p', { class: 'muted' }, t('orders.empty'))),
    ]);
  };
  draw();
  return app.subscribeChange((why) => { if (/^(order|paid:|resume|init|identity|listing)/.test(why)) draw(); });
}

function orderPage(container, app, orderId) {
  let gone = false;
  let qr = false;
  let paying = false;   // they went to their wallet
  let asking = 0;       // when we last asked for an invoice
  let askFailed = '';
  let editing = false;  // changing the address
  let checkedAt = 0;
  let checking = false;
  const typed = {};     // half-written, kept when something new redraws the page around it
  const keep = (node) => { const k = node.dataset.testid; if (typed[k]) node.value = typed[k]; node.addEventListener('input', () => { typed[k] = node.value; }); return node; };
  const vetted = new Map(); // invoice -> '' if it asks for the right amount, or what's wrong with it

  const other = slot({ class: 'order-other' }); // it belongs to another account on this phone
  const head = slot({ class: 'order-head' });
  const say = slot({ class: 'order-say', role: 'status', 'aria-live': 'polite' });
  const act = slot({ class: 'stack', dataset: { testid: 'order-actions' } });
  const place = slot();
  const chat = slot({ class: 'chat', dataset: { testid: 'order-chat' } });
  const foot = slot({ class: 'stack' });
  const box = el('input', { type: 'text', placeholder: t('orders.write'), 'aria-label': t('orders.write'), maxlength: '1000', autocomplete: 'off', dataset: { testid: 'chat-input' } });
  const page = slot();
  const talk = el('section', { class: 'panel' }, el('h2', {}, t('orders.messages')), chat,
    el('form', { class: 'say-row', onSubmit: job(async () => { const text = box.value.trim(); if (!text) return; box.value = ''; try { await app.sendOrderAction(orderId, 'chat', { text }); } catch (err) { box.value = text; throw err; } }) },
      box, el('button', { type: 'submit', class: 'primary', dataset: { testid: 'chat-send-btn' } }, t('orders.sendMsg'))),
    el('p', { class: 'small muted' }, t('orders.nip17Notice')));
  container.append(el('p', {}, el('a', { href: '#/orders' }, `← ${t('orders.title')}`)), page);

  const get = () => app.orders.get(orderId);
  const money = (o) => priceText(o.amountStr, o.currency);
  const them = (o) => (app.isSellerOf(o) ? t('orders.buyer') : app.profiles.get(o.sellerPubkey)?.name || t('buy.someone'));
  const Them = (o) => { const s = them(o); return s[0].toUpperCase() + s.slice(1); };
  const send = (action, opts) => app.sendOrderAction(orderId, action, opts);
  const paidHere = (o) => app.orderPay[o.id]?.paidAt || 0;
  const mustSay = (o) => o.delivery === 'shipping' && !o.shippingAddress && !o.addressErased; // we still need to know where to

  // ---- the sentence ----
  function status(o, seller) {
    const who = { who: Them(o), them: them(o), amount: money(o) };
    const kind = o.delivery;
    if (o.state === S.REQUESTED) {
      const l = app.listings.get(o.listingCoord);
      if (!seller && l && (l.status === 'sold' || l.quantity < 1)) return [t('orders.say.goneTitle'), t('orders.say.goneBody', who)];
      return seller ? [t('orders.say.answerTitle'), t('orders.say.answerBody', who)] : [t('orders.say.askedTitle'), t(l && !l.categories.includes(MARKET_TAG) ? 'orders.say.askedOther' : 'orders.say.askedBody', who)];
    }
    if (o.state === S.CANCELLED) return [t('orders.say.offTitle'), t(o.cancelReason === 'sold_out' ? 'orders.say.offSold' : (o.cancelledBy === 'seller') === seller ? 'orders.say.offYou' : 'orders.say.offThem', who)];
    if (o.state === S.DISPUTED) return [t('orders.say.pausedTitle'), t('orders.say.pausedBody')];
    if (PAYABLE.includes(o.state)) {
      if (seller) return [t('orders.say.unpaidTitle'), t(kind === 'pickup' ? 'orders.say.unpaidMeet' : 'orders.say.unpaidBody', who)];
      if (paidHere(o)) return [t('paid.title'), t('orders.say.catchUp', who)];
      return [t('orders.say.yesTitle', who), t(kind === 'pickup' ? 'orders.say.yesMeet' : mustSay(o) ? 'orders.say.yesWhere' : 'orders.say.yesPay', who)];
    }
    if (o.state === S.PAID) return [t(o.paidManual ? 'paid.manual' : 'paid.title'), t(`orders.say.${seller ? 'send' : 'paid'}.${kind}`, who)];
    if (o.state === S.HANDED_OFF) return [t(kind === 'shipping' ? 'orders.say.sentTitle' : 'orders.say.givenTitle'), t(seller ? 'orders.say.sentSeller' : 'orders.say.sentBuyer', who)];
    return [t('orders.say.doneTitle'), t(seller ? 'orders.say.doneSeller' : 'orders.say.doneBuyer', who)];
  }

  function steps(o) {
    const at = { [S.REQUESTED]: 1, [S.ACCEPTED]: 2, [S.PAYMENT_REQUESTED]: 2, [S.PAID]: 3, [S.HANDED_OFF]: 4, [S.COMPLETED]: 5 }[o.state] || 0;
    const done = paidHere(o) && at === 2 ? 3 : at;
    const names = ['asked', 'yes', 'paid', o.delivery === 'shipping' ? 'sent' : 'given', 'got'];
    return at ? el('ol', { class: 'steps' }, ...names.map((n, i) => el('li', { class: i < done ? 'done' : '', 'aria-current': i === done ? 'step' : null }, t(`orders.step.${n}`)))) : null;
  }

  // ---- the buyer pays ----
  function vet(o, invoice) {
    if (vetted.has(invoice)) return vetted.get(invoice);
    let inv;
    try { inv = decodeBolt11(invoice); } catch { vetted.set(invoice, t('item.badInvoice')); return vetted.get(invoice); }
    vetted.set(invoice, null);
    app.orderSats(o).then((want) => {
      const off = inv.amountSats > want ? inv.amountSats - want : want - inv.amountSats;
      const fine = o.currency === 'SATS' ? off === 0n : off * 20n <= want; // a price in dollars moves a little between two phones
      vetted.set(invoice, fine ? '' : t('item.wrongAmount', { got: formatSats(inv.amountSats), want: money(o) }));
    }, () => vetted.set(invoice, o.currency === 'SATS' ? t('item.badInvoice') : '')).finally(draw);
    return null;
  }
  async function getInvoice() {
    if (now() - asking < 20) return;
    asking = now();
    askFailed = '';
    draw();
    try { await app.freshInvoice(get()); } catch (err) { askFailed = err.message; } finally { draw(); }
  }
  function goPay() { paying = true; checkedAt = 0; setTimeout(draw, 50); }

  function payment(o) {
    const live = app.liveInvoice(o);
    if (!live) {
      const waiting = asking && !askFailed && now() - asking < 25;
      if (!waiting && o.delivery !== 'pickup' && !asking) setTimeout(getInvoice);
      return [
        waiting ? el('p', { class: 'live' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('orders.getting'))
          : el('button', { type: 'button', class: 'primary big', dataset: { testid: 'get-invoice-btn' }, onClick: getInvoice }, t(o.delivery === 'pickup' ? 'orders.payNow' : 'orders.newInvoice', { amount: money(o) })),
        !waiting && asking ? el('p', { class: 'note' }, askFailed || t('orders.asleep', { who: Them(o) })) : null,
        o.delivery === 'pickup' && !asking ? el('p', { class: 'small muted' }, t('orders.payWhenHere')) : null,
        others(o),
      ];
    }
    if (live.invoice.startsWith('rehearsal-')) return el('p', { class: 'note warn' }, t('practice.bar'));
    const bad = vet(o, live.invoice);
    if (bad === null) return el('p', { class: 'live' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('common.loading'));
    if (bad) return el('p', { class: 'note warn', dataset: { testid: 'invoice-warning' } }, bad);
    const sats = formatSats(decodeBolt11(live.invoice).amountSats);
    return [
      el('a', { class: 'btn primary big pay', href: `lightning:${live.invoice}`, dataset: { testid: 'order-pay' }, onClick: goPay }, t('buy.pay', { amount: sats })),
      el('div', { class: 'pair' },
        el('button', { type: 'button', dataset: { testid: 'copy-invoice-btn' }, onClick: async () => { await copyText(live.invoice); goPay(); } }, t('buy.copy')),
        el('button', { type: 'button', 'aria-expanded': String(qr), onClick: () => { qr = !qr; draw(); } }, t(qr ? 'buy.hideQr' : 'buy.qr'))),
      qr ? el('div', { class: 'qr-box' }, trustedSvg(invoiceQr(live.invoice, t('buy.pay', { amount: sats })))) : null,
      el('p', { class: paying ? 'live' : 'small muted' }, paying ? el('span', { class: 'pulse', 'aria-hidden': 'true' }) : null, paying ? t('buy.waiting') : live.verifyUrl ? t('buy.watching') : t('buy.noConfirm', { seller: Them(o) })),
      live.expiresAt - now() < 180 ? el('p', { class: 'small muted' }, t('buy.soon', { time: formatCountdown(live.expiresAt) })) : null,
      el('details', { class: 'help' }, el('summary', {}, t('buy.nothing')), el('p', {}, t('buy.nothingBody')), el('p', {}, t('buy.noWallet', { seller: them(o) }))),
      el('p', { class: 'small muted' }, t('buy.direct', { seller: them(o) })),
      others(o),
    ];
  }

  /** Bitcoin and Monero addresses, if the seller takes them. Those confirm slowly, so they stay folded away. */
  function others(o) {
    const req = o.paymentRequest;
    const slow = (req?.payments || []).filter((p) => p.medium === 'bitcoin' || p.medium === 'monero');
    if (!slow.length || req.expiresAt < now()) return null;
    return el('details', { class: 'disclosure' }, el('summary', {}, t('orders.otherCoins')), ...slow.map((p) => {
      const btc = p.medium === 'bitcoin';
      const part = BigInt(p.extra || 0);
      const amount = btc ? formatSats(req.amountSats || 0) : `${formatUnitsToDecimal(part, 12, true)} XMR`;
      const uri = btc ? buildBip21Uri({ address: p.value, amountSats: part > 0n ? part : null, label: o.listingTitle }) : `monero:${p.value}${part > 0n ? `?tx_amount=${formatUnitsToDecimal(part, 12, true)}` : ''}`;
      return el('div', { class: 'stack account-part' }, el('strong', {}, `${btc ? 'Bitcoin' : 'Monero'}, ${amount}`), el('code', { class: 'mono small' }, p.value),
        el('div', { class: 'pair' }, el('a', { class: 'btn', href: uri }, t('buy.pay', { amount: btc ? 'Bitcoin' : 'Monero' })), el('button', { type: 'button', onClick: () => copyText(p.value) }, t('item.copyAddress'))),
        el('div', { class: 'qr-box' }, trustedSvg(renderQrSvg(uri))));
    }), el('button', { type: 'button', dataset: { testid: 'buyer-sent-btn' }, onClick: job(() => send('buyer_sent')) }, t(o.buyerClaimedPaid ? 'orders.told' : 'orders.sentIt')),
    el('p', { class: 'small muted' }, t('item.slowCoin')));
  }

  function whereTo(o) {
    const text = keep(el('textarea', { placeholder: t('orders.addressPh'), autocomplete: 'shipping street-address', maxlength: '400', dataset: { testid: 'shipping-address-input' } }));
    if (!text.value && o.shippingAddress) text.value = o.shippingAddress;
    return el('form', { class: 'stack', onSubmit: job(async () => {
      if (!text.value.trim()) throw new Error(t('orders.addressEmpty'));
      await send('send_address', { address: text.value });
      typed['shipping-address-input'] = '';
      editing = false;
      draw();
    }) }, el('label', {}, t('orders.addressLabel'), text), el('p', { class: 'small muted' }, t('orders.addressNote', { them: them(o) })),
    el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'send-address-btn' } }, t('orders.sendAddress')));
  }

  // ---- the one thing to do next ----
  function todo(o, seller) {
    if (o.state === S.REQUESTED) {
      if (!seller) return cancel(o, 'orders.never');
      const short = !app.hasStock(o);
      return [
        short ? el('p', { class: 'note warn', dataset: { testid: 'no-stock' } }, t('orders.noStock')) : null,
        !app.rehearsalMode && !app.canGetPaid(o.sellerPubkey) ? el('p', { class: 'note warn' }, t('orders.noWallet'), ' ', el('a', { href: '#/wallets' }, t('nav.wallets'))) : null,
        el('button', { type: 'button', class: 'primary big', disabled: short, dataset: { testid: 'accept-order-btn' }, onClick: job(() => app.acceptOrder(orderId)) }, t('orders.accept')),
        el('button', { type: 'button', dataset: { testid: 'decline-btn' }, onClick: job(() => send('cancel', { reason: short ? 'sold_out' : '' })) }, t(short ? 'orders.saySold' : 'orders.decline')),
      ];
    }
    if (PAYABLE.includes(o.state)) {
      if (!seller) {
        if (paidHere(o)) return null;
        return [mustSay(o) || editing ? whereTo(o) : payment(o), cancel(o, 'orders.cancel')];
      }
      return [
        o.buyerReceipt?.proof ? el('p', { class: 'note', dataset: { testid: 'buyer-says-paid' } }, t('orders.claims')) : o.buyerClaimedPaid ? el('p', { class: 'note' }, t('orders.saysSent')) : null,
        el('button', { type: 'button', class: 'big', dataset: { testid: 'seller-manual-paid-btn' }, onClick: job(() => app.markOrderPaidManually(orderId)) }, t('orders.manualPaid')),
        cancel(o, 'orders.cancel'),
      ];
    }
    if (o.state === S.PAID && seller) {
      const track = keep(el('input', { type: 'text', maxlength: '160', autocomplete: 'off', dataset: { testid: 'tracking-input' } }));
      return [
        mustSay(o) ? el('p', { class: 'note' }, t('orders.noAddressYet')) : null,
        o.delivery === 'shipping' ? el('label', {}, t('orders.tracking'), ' ', el('span', { class: 'muted' }, t('common.optional')), track) : null,
        el('button', { type: 'button', class: 'primary big', dataset: { testid: 'handoff-btn' }, onClick: job(() => send('handoff', { tracking: track.value.trim() })) }, t(`orders.gave.${o.delivery}`)),
      ];
    }
    if (o.state === S.PAID && !seller && mustSay(o)) return whereTo(o);
    if ((o.state === S.HANDED_OFF || (o.state === S.PAID && o.delivery !== 'shipping')) && !seller) {
      return el('button', { type: 'button', class: 'primary big', dataset: { testid: 'confirm-received-btn' }, onClick: job(() => send('confirm_received')) }, t('orders.confirmReceived'));
    }
    if (o.state === S.COMPLETED && !seller && !o.reviewed && app.noteRelays(app.listings.get(o.listingCoord), o.id).length) {
      const good = keep(el('textarea', { placeholder: t('orders.notePh'), maxlength: '500', dataset: { testid: 'buyer-note-input' } }));
      return el('details', { class: 'disclosure' }, el('summary', { dataset: { testid: 'note-fold' } }, t('orders.leaveNote')), el('label', {}, t('orders.noteLabel'), good), el('p', { class: 'small muted' }, t('orders.notePublic')),
        el('button', { type: 'button', class: 'primary', dataset: { testid: 'submit-note-btn' }, onClick: job(async () => { await app.submitBuyerNote(o, { positive: true, note: good.value }); showToast(t('orders.noteSent')); }) }, t('orders.noteSend')));
    }
    if (o.state === S.DISPUTED) return el('div', { class: 'pair' }, el('button', { type: 'button', onClick: job(() => send('propose_resume')) }, t('orders.proposeResume')), el('button', { type: 'button', onClick: job(() => send('propose_cancel')) }, t('orders.proposeCancel')));
    return null;
  }

  let sure = false;
  function cancel(o, words) {
    if (!sure) return el('button', { type: 'button', class: 'link', dataset: { testid: 'cancel-order' }, onClick: () => { sure = true; draw(); } }, t(words));
    return el('div', { class: 'note stack' }, el('p', {}, t(paying ? 'orders.cancelPaying' : 'orders.cancelSure')),
      el('div', { class: 'pair' }, el('button', { type: 'button', class: 'danger', dataset: { testid: 'cancel-yes' }, onClick: job(async () => { await send('cancel'); sure = false; }) }, t('orders.cancelYes')), el('button', { type: 'button', onClick: () => { sure = false; draw(); } }, t('orders.cancelNo'))));
  }

  function draw() {
    if (gone) return;
    const at = act.contains(document.activeElement) && document.activeElement.dataset.testid;
    const o = get();
    if (!o) {
      page.show('none', () => el('div', { class: 'panel stack' }, el('p', { class: 'live', style: null }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('orders.looking')), el('p', { class: 'small muted' }, t('orders.notHere'))));
      return;
    }
    const seller = app.isSellerOf(o);
    page.show('order', () => el('div', { class: 'stack order-page', dataset: { testid: 'order-detail' } }, other, el('section', { class: 'panel stack' }, head, say, place, act), talk, foot));
    const l = app.listings.get(o.listingCoord);
    const pic = l?.images.find((i) => isSafeImageUrl(i.url))?.url || '';
    const owner = app.identity.recordFor(app.orderOwner(o));
    other.show([owner?.name, app.activeKey], () => (owner && owner.pubkey !== app.activeKey ? elsewhere(app, [{ rec: owner }], (name) => t('orders.otherAccount', { name })) : null));
    head.show([o.listingTitle, money(o), o.shippingStr, pic, seller, Boolean(l), them(o)], () => [
      pic ? el('img', { class: 'sale-photo real', src: mediaSrc(pic), alt: '', referrerpolicy: 'no-referrer' }) : null,
      el('div', {}, el('h1', {}, l ? el('a', { href: `#item/${encodeListingNaddr(l, app.markets.hints(l))}` }, o.listingTitle) : o.listingTitle),
        el('p', { class: 'muted' }, [money(o), o.shippingStr ? t('orders.withShipping', { amount: priceText(o.shippingStr, o.currency) }) : '', seller ? '' : t('buy.from', { seller: them(o) })].filter(Boolean).join(' · ')))]);
    const [title, body] = status(o, seller);
    say.show([o.state, title, body, paidHere(o), o.tracking], () => [steps(o),
      el('h2', { dataset: { testid: 'order-state-pill', state: o.state } }, title), el('p', {}, body),
      o.tracking ? el('p', { class: 'note', dataset: { testid: 'tracking' } }, `${t('orders.trackingIs')} ${o.tracking}`) : null]);
    place.show([o.shippingAddress, o.addressErased, seller, editing, o.state], () => {
      if (!o.shippingAddress) return o.addressErased ? el('p', { class: 'small muted' }, t('orders.addressErased')) : null;
      const canChange = !seller && !editing && [S.ACCEPTED, S.PAYMENT_REQUESTED, S.PAID].includes(o.state);
      return el('div', { class: 'note stack', dataset: { testid: 'shipping-address-box' } }, el('strong', {}, t(seller ? 'orders.sendTo' : 'orders.goesTo')), el('div', { class: 'keep-lines' }, o.shippingAddress),
        el('div', { class: 'actions' }, seller ? el('button', { type: 'button', class: 'small', onClick: () => copyText(o.shippingAddress) }, t('common.copy')) : null,
          seller && [S.HANDED_OFF, S.COMPLETED].includes(o.state) ? el('button', { type: 'button', class: 'small', dataset: { testid: 'erase-address-btn' }, onClick: job(async () => { await app.eraseOrderAddressLocally(orderId); showToast(t('orders.addressErased')); }) }, t('orders.eraseAddress')) : null,
          canChange ? el('button', { type: 'button', class: 'small', onClick: () => { editing = true; draw(); } }, t('orders.changeAddress')) : null));
    });
    const live = app.liveInvoice(o);
    const waiting = asking && now() - asking < 25;
    act.show([o.state, seller, Boolean(o.shippingAddress), o.addressErased, editing, sure, qr, paying, paidHere(o), live?.invoice, live && vetted.get(live.invoice), waiting, asking, askFailed, o.buyerClaimedPaid, o.reviewed, seller && o.state === S.REQUESTED && [app.hasStock(o), app.canGetPaid(o.sellerPubkey)], live && live.expiresAt - now() < 180 ? live.expiresAt - now() : 0, o.paymentRequest?.eventId], () => todo(o, seller));
    if (at && !act.contains(document.activeElement)) act.querySelector(`[data-testid="${at}"]`)?.focus({ preventScroll: true });
    const chatKey = o.chat.map((m) => m.id);
    const fresh = chat.childElementCount !== chatKey.length;
    chat.show([chatKey, seller], () => (o.chat.length ? o.chat.map((m) => el('div', { class: (m.from === 'seller') === seller ? 'bubble mine' : 'bubble' }, el('span', { class: 'sr-only' }, `${(m.from === 'seller') === seller ? t('orders.you') : Them(o)}: `), m.text)) : el('p', { class: 'small muted' }, t('orders.noMessages'))));
    if (fresh) chat.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
    const link = !seller && ![S.CANCELLED].includes(o.state) && app.orderLink(o);
    foot.show([Boolean(link), seller, PAID_STATES.includes(o.state)], () => [
      link ? el('section', { class: 'panel stack' }, el('h2', {}, t('orders.keepTitle')), el('p', { class: 'small muted' }, t('orders.keepBody')),
        el('button', { type: 'button', dataset: { testid: 'keep-order' }, onClick: job(async () => {
          if (navigator.share) { try { await navigator.share({ title: `${o.listingTitle}, Freeman Market`, url: link }); return; } catch (err) { if (err?.name === 'AbortError') return; } }
          await copyText(link);
        }) }, t('orders.keepGo'))) : null,
      el('details', { class: 'disclosure', dataset: { testid: 'trouble' } }, el('summary', {}, t('orders.trouble')), ...(seller ? ['orders.troubleSeller1', 'orders.troubleSeller2'] : ['orders.trouble1', 'orders.trouble2', 'orders.trouble3']).map((k) => el('p', {}, t(k, { who: them(o) })))),
    ]);
    if (document.visibilityState === 'visible') app.markOrderSeen(orderId);
    celebrate(o, seller);
  }

  let was = null;
  function celebrate(o, seller) {
    const paid = PAID_STATES.includes(o.state) || Boolean(paidHere(o));
    if (was === false && paid && !seller) {
      showPaid({ amount: money(o), title: o.listingTitle, manual: o.paidManual && !paidHere(o), sound: app.soundEnabled, note: t(`orders.say.paid.${o.delivery}`, { who: Them(o), them: them(o) }), actions: [{ label: t('paid.done'), testid: 'paid-done' }] });
    }
    was = paid;
  }

  // A phone that opened a private link knows neither the seller nor the item, and the order itself arrives a moment later.
  let looked = false;
  function lookUp(o) {
    if (looked) return;
    looked = true;
    const l = app.listings.get(o.listingCoord);
    if (!app.profiles.has(o.sellerPubkey)) app.fetchSellerFacts(o.sellerPubkey, l ? app.markets.readFor(l) : app.markets.inbox()).catch(() => {});
    if (l) return;
    const [kind, pubkey, ...d] = o.listingCoord.split(':');
    app.fetchListingByCoord({ kind: Number(kind), pubkey, d: d.join(':'), facts: false }).catch(() => {});
  }

  async function beat() {
    draw();
    const o = get();
    if (o) lookUp(o);
    if (!o || checking || app.isSellerOf(o) || !PAYABLE.concat(S.CANCELLED).includes(o.state) || document.visibilityState === 'hidden') return;
    if (paidHere(o) || Date.now() - checkedAt < (paying ? 1500 : 4000)) return;
    checking = true;
    try { await app.checkOrderPaid(o); } finally { checking = false; checkedAt = Date.now(); }
  }

  const unsub = app.subscribeChange((why) => { if (why === `order:${orderId}` || /^(paid:|listing|profile|wallets|resume|identity)/.test(why)) draw(); });
  const timer = setInterval(beat, 1000);
  draw();
  if (get()) lookUp(get());
  return () => { gone = true; clearInterval(timer); unsub(); };

  function job(fn) {
    return async (e) => {
      e.preventDefault?.();
      const btn = e.currentTarget?.tagName === 'FORM' ? e.currentTarget.querySelector('[type=submit]') : e.currentTarget;
      if (btn?.disabled) return;
      if (btn) btn.disabled = true;
      try { await fn(); } catch (err) { showToast(err?.message || t('common.failed'), true); } finally { if (btn) btn.disabled = false; }
    };
  }
}

/** Opening a private order link: put its key in place, then show the order as the relays hand it over. */
export function renderKeepView(container, app, code) {
  clear(container);
  container.append(el('p', { class: 'muted' }, t('orders.looking')));
  app.openOrderLink(code).then((id) => { location.replace(`#/order/${encodeURIComponent(id)}`); }, () => { clear(container); container.append(el('h1', {}, t('orders.title')), el('p', { class: 'note warn' }, t('orders.badLink'))); });
  return () => {};
}
