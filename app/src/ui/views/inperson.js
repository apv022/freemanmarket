// The counter. One code, one line that says what is happening, one Paid moment, next customer.
//
// The first-time setup (name, where the money goes, what you sell) happens here too, one question at a
// time, so nobody has to find three different pages before their first sale.
import { el, clear, slot, trustedSvg, copyText, showToast } from '../dom.js';
import { t } from '../../i18n/en.js';
import { checkoutQr, invoiceQr } from '../../core/qr.js';
import { checkoutUrl } from '../../domain/checkout.js';
import { SALE } from '../../domain/till.js';
import { formatSats } from '../../core/money.js';
import { listingPrice, clockTime } from '../price.js';
import { photoPicker } from '../photo.js';
import { runReadiness } from '../readiness.js';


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
  const root = slot({ class: 'counter' });
  container.append(root);

  // ---- which screen ----
  const me = () => app.identity.isSignedInForWriting() && app.identity.getActiveRecord();
  const mine = () => [...app.listings.values()].filter((l) => l.pubkey === me()?.pubkey && l.status !== 'paused').sort((a, b) => b.createdAt - a.createdAt);
  function selected() {
    const all = mine();
    const cur = all.find((l) => l.coord === app.inPersonState.listingCoord) || all.find((l) => l.status !== 'sold') || all[0] || null;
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
      root.show(['setup', step], () => setup(step));
      return;
    }
    root.show(['counter'], counter);
    for (const p of parts) p();
  }

  // ---- setup ----
  function setup(step) {
    const head = [
      el('p', { class: 'muted small' }, t('setup.step', { n: step })),
      el('div', { class: 'steps', 'aria-hidden': 'true' }, ...[1, 2, 3].map((n) => el('span', { class: n <= step ? 'on' : '' }))),
    ];
    if (step === 1) {
      const name = el('input', { type: 'text', name: 'nickname', autocomplete: 'nickname', required: true, maxlength: '40', placeholder: t('setup.namePh'), 'aria-label': t('setup.name'), dataset: { testid: 'setup-name' } });
      return el('form', { class: 'setup', onSubmit: busy(async () => { await app.openShop(name.value); draw(); }) },
        el('img', { class: 'setup-art', src: './assets/hand.webp', alt: '', width: '600', height: '600' }),
        el('h1', {}, t('setup.title')), el('p', { class: 'muted' }, t('setup.lead')), head,
        el('label', {}, t('setup.name'), name),
        el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'setup-name-go' } }, t('setup.nameGo')),
        el('p', { class: 'small' }, el('a', { href: '#/identity' }, t('setup.haveNostr'))));
    }
    if (step === 2) return el('div', { class: 'setup' }, head, lightningForm(app, draw),
      el('div', { class: 'actions' },
        el('button', { type: 'button', dataset: { testid: 'setup-practice' }, onClick: () => practise(true) }, t('setup.practice'))));
    const title = el('input', { type: 'text', required: true, maxlength: '80', value: 'Pen', 'aria-label': t('setup.item'), dataset: { testid: 'setup-title' } });
    const price = el('input', { type: 'text', inputmode: 'decimal', required: true, value: '500', 'aria-label': t('sell.priceLabel'), dataset: { testid: 'setup-price' } });
    const cur = el('select', { 'aria-label': t('sell.currencyLabel') }, el('option', { value: 'SATS' }, 'sats'), el('option', { value: 'CAD' }, 'CAD'), el('option', { value: 'USD' }, 'USD'));
    const photo = photoPicker(app);
    return el('form', {
      class: 'setup',
      onSubmit: busy(async () => {
        const { listing } = await app.publishListing({ title: title.value, price: price.value, currency: cur.value, quantity: 10, condition: 'new', category: 'other', delivery: 'pickup', accepts: ['lightning'], images: await photo.images() });
        app.setCounterItem(listing.coord);
        draw();
      }),
    }, head, el('h1', {}, t('setup.item')), photo.node, el('label', {}, t('sell.titleLabel'), title),
    el('div', { class: 'price-row' }, el('label', {}, t('sell.priceLabel'), price), el('label', {}, t('sell.currencyLabel'), cur)),
    el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'setup-item-go' } }, t('setup.itemGo')));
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
          const link = checkoutUrl(location.href, s.payload);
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
        const list = app.till.list().filter((s) => (s.paidAt || s.createdAt) * 1000 >= start.getTime() && s.rehearsal === app.rehearsalMode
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
      () => more.show([app.rehearsalMode, checking, ready, app.soundEnabled, mine().map((l) => [l.coord, l.title, l.priceRaw, l.quantity]), app.inPersonState.listingCoord, Boolean(sale())], () => [
        el('button', { type: 'button', class: 'big', disabled: checking, dataset: { testid: 'run-readiness-btn' }, onClick: check }, checking ? t('counter.checking') : t('counter.check')),
        ready ? readinessPanel(ready) : null,
        el('details', { class: 'disclosure', open: app.inPersonState.moreOpen, onToggle: (e) => { app.inPersonState.moreOpen = e.target.open; } },
          el('summary', {}, t('counter.more')),
          el('label', {}, t('counter.pick'), el('select', { dataset: { testid: 'item-picker' }, onChange: (e) => { app.setCounterItem(e.target.value); draw(); } },
            ...mine().map((l) => el('option', { value: l.coord, selected: l.coord === app.inPersonState.listingCoord }, `${l.title}, ${listingPrice(l)}`)))),
          el('div', { class: 'stack' },
            el('a', { class: 'btn', href: '#/sell' }, t('counter.add')),
            el('button', { type: 'button', onClick: act(() => app.takeFromStock(selected().coord, 10)) }, t('counter.restock')),
            el('button', { type: 'button', disabled: !sale(), dataset: { testid: 'copy-share-url' }, onClick: () => copyText(checkoutUrl(location.href, sale().payload)) }, t('counter.copy')),
            el('button', { type: 'button', dataset: { testid: 'rehearsal-toggle-btn' }, onClick: () => practise(!app.rehearsalMode) }, app.rehearsalMode ? t('practice.stop') : t('practice.start'))),
          el('label', { class: 'inline' }, el('input', { type: 'checkbox', checked: app.soundEnabled, onChange: (e) => { app.soundEnabled = e.target.checked; } }), t('counter.sound'))),
      ]),
    ];
    return [bar, head, code, mode, line, buttons, more, sales];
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
  heading ? el('p', { class: 'small' }, el('a', { href: '#/wallets' }, t('setup.payOther'))) : null);
  return form;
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

