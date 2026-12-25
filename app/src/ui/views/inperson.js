// The counter. One code, one line that says what is happening, one Paid moment, next customer.
//
// The first-time setup (name, where the money goes, what you sell) happens here too, one question at a
// time, so nobody has to find three different pages before their first sale.
import { el, clear, slot, trustedSvg, copyText, showToast } from '../dom.js';
import { col, art } from '../layout.js';
import { t } from '../../i18n/en.js';
import { checkoutQr, invoiceQr } from '../../core/qr.js';
import { checkoutUrl } from '../../domain/checkout.js';
import { SALE } from '../../domain/till.js';
import { formatSats } from '../../core/money.js';
import { listingPrice, clockTime } from '../price.js';
import { photoPicker } from '../photo.js';
import { dropdown } from '../select.js';
import { accountPicker } from '../account.js';
import { CURRENCIES } from '../../core/money.js';
import { runReadiness } from '../readiness.js';
import { sellerOf } from '../../domain/till.js';
import { elsewhere, whose } from '../switch.js';


export function renderInPersonView(container, app) {
  let gone = false;
  let wakeLock = null;
  let asking = false;   // "did it arrive?" is open
  let ready = null;     // last readiness result
  let checking = false;

  async function keepAwake() {
    if (gone || document.visibilityState !== 'visible' || !('wakeLock' in navigator)) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* battery saver says no */ }
  }
  const onVisible = () => keepAwake();
  document.addEventListener('visibilitychange', onVisible);
  keepAwake();

  clear(container);
  const root = slot({ class: 'counter split even' });
  container.append(root);

  // ---- which screen ----
  const me = () => app.identity.isSignedInForWriting() && app.identity.getActiveRecord();
  // Only the account in use: its items, its wallet, its sales. A code already shown stays watched after a switch.
  const mine = () => app.myListings().filter((l) => l.status !== 'paused' && CURRENCIES[l.currency]).sort((a, b) => b.createdAt - a.createdAt);
  function selected() {
    const all = mine();
    const cur = all.find((l) => l.coord === app.counterItem) || all.find((l) => l.status !== 'sold') || all[0] || null;
    if (cur) app.setCounterItem(cur.coord);
    return cur;
  }

  function draw() {
    if (gone) return;
    const who = me();
    const item = who ? selected() : null;
    const paidHow = app.rehearsalMode || app.hasLightning();
    const step = !who ? 1 : !paidHow ? 2 : !item ? 3 : 0;
    if (step) {
      app.till.disarm();
      root.show(['setup', step, app.activeKey, step === 3 && others().map((x) => x.n)], () => setup(step));
      return;
    }
    root.show(['counter', app.activeKey], () => { asking = false; ready = null; return counter(); });
    for (const p of parts) p();
  }

  const others = () => app.elsewhere((k) => [...app.listings.values()].filter((l) => l.pubkey === k && l.status === 'active').length);

  // ---- setup ----
  function setup(step) {
    const head = [
      el('p', { class: 'muted small' }, t('setup.step', { n: step })),
      el('div', { class: 'steps', 'aria-hidden': 'true' }, ...[1, 2, 3].map((n) => el('span', { class: n <= step ? 'on' : '' }))),
    ];
    if (step === 1) {
      return el('div', { class: 'setup split even' }, art(true),
        col('', el('h1', {}, t('setup.title')), el('p', { class: 'muted' }, t('setup.lead')), head,
          accountPicker(app, { onDone: draw })));
    }
    if (step === 2) return el('div', { class: 'setup split even' }, art(), col('', head, lightningForm(app, draw),
      el('div', { class: 'actions' },
        el('button', { type: 'button', dataset: { testid: 'setup-practice' }, onClick: () => practise(true) }, t('setup.practice')))));
    const title = el('input', { type: 'text', required: true, maxlength: '80', value: 'Pen', 'aria-label': t('setup.item'), dataset: { testid: 'setup-title' } });
    const price = el('input', { type: 'text', inputmode: 'decimal', required: true, value: '500', 'aria-label': t('sell.priceLabel'), dataset: { testid: 'setup-price' } });
    const cur = dropdown({ label: t('sell.currencyLabel'), options: [['SATS', 'sats'], ['CAD', 'CAD'], ['USD', 'USD']] });
    const photo = photoPicker(app);
    return el('form', {
      class: 'setup split even',
      onSubmit: busy(async () => {
        const { listing } = await app.publishListing({ title: title.value, price: price.value, currency: cur.value, quantity: 10, condition: 'new', category: 'other', delivery: 'pickup', accepts: ['lightning'], ...(await photo.media()) });
        app.setCounterItem(listing.coord);
        draw();
      }),
    }, art(), col('', head, ...elsewhere(app, others(), (name, n) => t(n === 1 ? 'mine.otherOne' : 'mine.others', { name, n })), el('h1', {}, t('setup.item')), photo.node, el('label', {}, t('sell.titleLabel'), title),
    el('div', { class: 'price-row' }, el('label', {}, t('sell.priceLabel'), price), cur),
    el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'setup-item-go' } }, t('setup.itemGo'))));
  }

  // ---- counter ----
  let parts = [];
  function counter() {
    const bar = slot();
    const head = slot({ class: 'counter-item' });
    const code = slot({ class: 'counter-code' });
    const mode = slot();
    const line = slot({ class: 'counter-line', role: 'status', 'aria-live': 'polite', dataset: { testid: 'inperson-status' } });
    const buttons = slot();
    const sales = slot({ class: 'panel', dataset: { testid: 'sales-list' } });
    const more = slot({ class: 'counter-more' });
    const item = () => selected();
    const sale = () => app.till.current();

    parts = [
      () => {
        const test = !app.rehearsalMode && sale() && sale().network !== 'bc';
        bar.show([app.rehearsalMode, test], () => (app.rehearsalMode ? el('div', { class: 'practice-bar', dataset: { testid: 'rehearsal-banner' } }, t('practice.bar'))
          : test ? el('div', { class: 'practice-bar' }, t('practice.test')) : null));
      },
      () => {
        const l = item();
        head.show([l.title, l.priceRaw, l.currency, l.quantity], () => [
          el('h1', {}, l.title), el('div', { class: 'counter-price' }, listingPrice(l)),
          el('span', { class: 'muted small', dataset: { testid: 'stock-left' } }, l.quantity > 0 ? t('counter.left', { n: l.quantity }) : t('counter.soldOut')),
        ]);
      },
      () => {
        const l = item();
        if (l.quantity <= 0) app.till.disarm(); else app.till.arm(l);
        const s = sale();
        const wallet = app.inPersonState.qrMode === 'wallet' && s?.invoice;
        code.show([l.quantity <= 0, s?.id, wallet, s?.state], () => {
          if (l.quantity <= 0) {
            return el('div', { class: 'code-empty' }, el('p', {}, t('counter.soldOutBody', { title: l.title })),
              el('button', { type: 'button', class: 'primary', dataset: { testid: 'restock-btn' }, onClick: act(() => app.takeFromStock(l.coord, 10)) }, t('counter.restock')));
          }
          if (!s) return el('div', { class: 'code-empty' }, el('span', { class: 'pulse big', 'aria-hidden': 'true' }));
          const link = checkoutUrl(app.linkBase(), s.payload);
          return el('div', { class: s.rehearsal ? 'code practice' : 'code', dataset: { testid: 'inperson-qr-stage', mode: wallet ? 'wallet' : 'camera', link: s.payload, invoice: s.invoice } },
            trustedSvg(wallet ? invoiceQr(s.invoice, `${l.title}, ${formatSats(s.sats)}`) : checkoutQr(link, `${l.title}, ${formatSats(s.sats)}`)),
            s.rehearsal ? el('span', { class: 'code-tag' }, t('practice.qr')) : null);
        });
        const both = !app.rehearsalMode && l.quantity > 0;
        mode.show([app.inPersonState.qrMode, both], () => (both ? [
          el('div', { class: 'segmented', role: 'group', 'aria-label': 'Code type' },
            ...['camera', 'wallet'].map((m) => el('button', {
              type: 'button', 'aria-pressed': String(app.inPersonState.qrMode === m), dataset: { testid: m === 'wallet' ? 'plan-b-btn' : 'plan-a-btn' },
              onClick: () => { app.inPersonState.qrMode = m; draw(); },
            }, t(`counter.${m}`)))),
          el('p', { class: 'small muted center' }, t(app.inPersonState.qrMode === 'wallet' ? 'counter.walletHint' : 'counter.cameraHint')),
        ] : null));
      },
      () => {
        const l = item();
        const s = sale();
        const problem = !s && app.till.problem;
        const state = l.quantity <= 0 ? '' : problem ? 'problem' : !s ? 'making' : app.till.walletSilent(s) ? 'silent' : !app.till.confirms(s) ? 'byHand' : s.buyer === 'paying' ? 'paying' : s.buyer === 'opened' ? 'opened' : 'ready';
        line.show([state, problem], () => (state ? el('p', { class: `is-${state}`, dataset: { state } },
          el('span', { class: ['paying', 'opened', 'making'].includes(state) ? 'pulse' : 'dot', 'aria-hidden': 'true' }),
          el('span', {}, t(`counter.${state}`, { why: problem })),
          problem ? el('button', { type: 'button', class: 'small', onClick: () => app.till.wake() }, t('counter.again')) : null) : null));
        const canHand = s && !s.rehearsal;
        if (!canHand) asking = false;
        buttons.show([Boolean(s), canHand, asking, s?.id], () => {
          if (asking) {
            return el('div', { class: 'ask', dataset: { testid: 'manual-ask' } }, el('p', {}, t('counter.gotAsk', { amount: formatSats(s.sats) })),
              el('div', { class: 'pair' },
                el('button', { type: 'button', class: 'primary', dataset: { testid: 'manual-yes' }, onClick: () => { asking = false; app.till.markByHand(s.id); } }, t('counter.gotYes')),
                el('button', { type: 'button', onClick: () => { asking = false; draw(); } }, t('counter.gotNo'))));
          }
          return el('div', { class: 'pair' },
            canHand ? el('button', { type: 'button', dataset: { testid: 'manual-paid-btn' }, onClick: () => { asking = true; draw(); } }, t('counter.got')) : null,
            el('button', { type: 'button', disabled: !s, dataset: { testid: 'next-customer-btn' }, onClick: () => app.till.next() }, t('counter.next')));
        });
      },
      () => {
        const start = new Date(); start.setHours(0, 0, 0, 0);
        const list = app.till.list().filter((s) => (s.paidAt || s.createdAt) * 1000 >= start.getTime() && s.rehearsal === app.rehearsalMode && sellerOf(s) === app.activeKey
          && (s.state === SALE.PAID || (s.state === SALE.WAITING && s.buyer === 'paying' && s.id !== sale()?.id)));
        const paid = list.filter((s) => s.state === SALE.PAID);
        const sum = paid.reduce((n, s) => n + BigInt(s.sats), 0n);
        sales.show(list.map((s) => [s.id, s.state]), () => [
          el('div', { class: 'row between' }, el('h2', {}, t('counter.sales')), paid.length ? el('span', { class: 'small', dataset: { testid: 'sales-total' } }, t('counter.total', { n: paid.length, amount: formatSats(sum) })) : null),
          list.length ? el('ul', { class: 'sales' }, ...list.slice(0, 30).map((s) => el('li', { dataset: { sale: s.id } },
            el('span', {}, s.title, el('span', { class: 'small muted' }, ` ${clockTime(s.paidAt || s.createdAt)}`)),
            el('span', { class: s.state === SALE.PAID ? (s.rehearsal ? 'pill warn' : 'pill ok') : 'pill' }, s.state === SALE.PAID ? (s.rehearsal ? t('practice.paid') : `${t(s.manual ? 'paid.manual' : 'paid.title')} ${formatSats(s.sats)}`) : t('counter.watching')))))
            : el('p', { class: 'small muted' }, t('counter.noSales')),
        ]);
      },
      () => more.show([app.rehearsalMode, checking, ready, app.soundEnabled, mine().map((l) => [l.coord, l.title, l.priceRaw, l.quantity]), app.counterItem, Boolean(sale())], () => [
        el('button', { type: 'button', class: 'big', disabled: checking, dataset: { testid: 'run-readiness-btn' }, onClick: check }, checking ? t('counter.checking') : t('counter.check')),
        ready ? readinessPanel(ready) : null,
        el('details', { class: 'disclosure', open: app.inPersonState.moreOpen, onToggle: (e) => { app.inPersonState.moreOpen = e.target.open; } },
          el('summary', {}, t('counter.more')),
          dropdown({ label: t('counter.pick'), testid: 'item-picker', value: app.counterItem, options: mine().map((l) => [l.coord, `${l.title}, ${listingPrice(l)}`]), onChange: (v) => { app.setCounterItem(v); draw(); } }),
          el('div', { class: 'stack' },
            el('a', { class: 'btn', href: '#/sell' }, t('counter.add')),
            el('button', { type: 'button', onClick: act(() => app.takeFromStock(selected().coord, 10)) }, t('counter.restock')),
            el('button', { type: 'button', disabled: !sale(), dataset: { testid: 'copy-share-url' }, onClick: () => copyText(checkoutUrl(app.linkBase(), sale().payload)) }, t('counter.copy')),
            el('button', { type: 'button', dataset: { testid: 'rehearsal-toggle-btn' }, onClick: () => practise(!app.rehearsalMode) }, app.rehearsalMode ? t('practice.stop') : t('practice.start'))),
          el('label', { class: 'inline' }, el('input', { type: 'checkbox', checked: app.soundEnabled, onChange: (e) => { app.soundEnabled = e.target.checked; } }), t('counter.sound'))),
      ]),
    ];
    return [bar, whose(app, 'counter.as'), col('', head, code, mode), col('', line, buttons, more, sales)];
  }

  function practise(on) {
    app.rehearsalMode = on;
    asking = false;
    ready = null;
    if (on) app.inPersonState.qrMode = 'camera';
    document.documentElement.toggleAttribute('data-practice', on);
    app.notify('till');
    window.scrollTo(0, 0);
  }

  async function check() {
    checking = true;
    ready = null;
    draw();
    try { ready = await runReadiness(app, selected()); } catch (err) { showToast(err.message, true); }
    checking = false;
    draw();
  }

  const unsub = app.subscribeChange((why) => { if (/^(till|listing|wallets|identity|resume|settings|sale-paid)/.test(why)) draw(); });
  const beat = setInterval(draw, 1000);
  draw();

  return () => {
    gone = true;
    clearInterval(beat);
    unsub();
    app.till.disarm();
    document.removeEventListener('visibilitychange', onVisible);
    wakeLock?.release().catch(() => {});
  };
}

function readinessPanel(r) {
  return el('div', { class: 'panel', dataset: { testid: 'readiness-summary', ok: String(r.ok) } },
    el('h2', {}, r.ok ? t('counter.allGood') : t('counter.notReady')),
    el('ul', { class: 'checks' }, ...r.rows.map((x) => el('li', { class: x.state },
      el('span', { class: 'check-mark', 'aria-hidden': 'true' }, x.state === 'ok' ? '✓' : x.state === 'warn' ? '!' : '✕'),
      el('span', {}, el('strong', {}, x.name), el('br'), x.text)))));
}

/** The one question about money. Used here and on the Wallets page. */
export function lightningForm(app, done, { heading = true } = {}) {
  const input = el('input', {
    type: 'email', name: 'lightning-address', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', autocomplete: 'off', required: true,
    placeholder: t('setup.payPh'), value: app.wallets.lud16 || '', 'aria-label': t('setup.pay'), dataset: { testid: 'lud16-input' },
  });
  const msg = el('p', { class: 'small', role: 'status', dataset: { testid: 'lud16-status' } });
  const form = el('form', {
    class: 'stack', novalidate: true,
    onSubmit: async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      msg.className = 'small muted';
      msg.textContent = t('setup.payTesting');
      try {
        const probe = await app.connectLightningAddress(input.value);
        showToast(probe.confirms ? t('wallets.lnWorks') : t('wallets.lnByHand'));
        done?.(probe);
      } catch (err) {
        msg.className = 'note warn';
        msg.textContent = err.message;
      } finally { btn.disabled = false; }
    },
  },
  heading ? el('h1', {}, t('setup.pay')) : null,
  el('p', { class: 'muted' }, t('setup.payBody')),
  input, msg,
  el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'save-lud16-btn' } }, t('setup.payGo')),
  app.hasLightning() ? null : sameWallet(app, done),
  heading ? el('p', { class: 'small' }, el('a', { href: '#/wallets' }, t('setup.payOther'))) : null);
  return form;
}

/** Each account gets paid to its own address. Using another's takes a tap, since buyers could then link the two. */
function sameWallet(app, done) {
  const has = app.elsewhere((k) => (app.hasLightning(k) ? 1 : 0));
  return has.length ? el('div', { class: 'stack' }, ...has.map(({ rec }) => el('button', { type: 'button', dataset: { testid: 'same-wallet' }, onClick: act(async () => { await app.sameWalletAs(rec.pubkey); done?.(); }) }, t('setup.paySame', { name: rec.name }))),
    el('p', { class: 'small muted' }, t('setup.paySameNote'))) : null;
}

/** Submit handler that can't run twice and says what went wrong. */
export function busy(fn) {
  return async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try { await fn(e); } catch (err) { showToast(err?.message || 'That didn’t work. Try again.', true); } finally { if (btn) btn.disabled = false; }
  };
}

function act(fn) {
  return async () => { try { await fn(); } catch (err) { showToast(err.message, true); } };
}

