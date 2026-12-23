// January 3 "Sell in person" view:
// Pick listing -> show ONE big QR -> watch it turn PAID -> tap Next customer.
// Includes Pre-flight Readiness Check, Plan B (plain BOLT11 invoice QR), and Plan C (REHEARSAL mode).
import { el, clear, trustedSvg, copyText, showToast, showPaidCelebration } from '../dom.js';
import { t } from '../../i18n/en.js';
import { renderQrSvg } from '../../core/qr.js';
import { buildListingShareUrl } from '../../domain/listing.js';
import { ORDER_STATES } from '../../domain/order.js';
import { formatSats } from '../../core/money.js';

export function renderInPersonView(container, app) {
  let readiness = null;
  let checking = false;
  let planBInvoice = null;
  let destroyed = false;
  let wakeLock = null;

  async function acquireWakeLock() {
    if (destroyed || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch { /* optional browser capability */ }
  }
  const onVis = () => { if (document.visibilityState === 'visible') acquireWakeLock(); };
  document.addEventListener('visibilitychange', onVis);
  acquireWakeLock();

  const cleanup = () => {
    destroyed = true;
    document.removeEventListener('visibilitychange', onVis);
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    unsub();
  };

  function myActiveListings() {
    const active = app.identity.getActiveRecord();
    if (!active) return [];
    return [...app.listings.values()].filter((l) => l.pubkey === active.pubkey && l.status !== 'sold');
  }

  async function ensurePlanBInvoice(listing) {
    try {
      const amountSats = await app.resolveSatsAmount(listing);
      if (app.rehearsalMode) {
        planBInvoice = app.rehearsalWallet.createInvoice({ amountSats, description: listing.title, expirySec: 600 });
      } else if (app.nwcClient) {
        planBInvoice = await app.nwcClient.makeInvoice({ amountSats, description: listing.title, expirySec: 600 });
      } else {
        showToast('Connect a receive-only NWC wallet (or enter Plan C Rehearsal) for Plan B invoice QR.', true);
        app.inPersonState.qrMode = 'camera';
        planBInvoice = null;
        render();
        return;
      }
      render();
    } catch (err) {
      showToast(err?.message || 'Could not create Plan B invoice', true);
      app.inPersonState.qrMode = 'camera';
      render();
    }
  }

  function render() {
    if (destroyed) return;
    clear(container);

    const activeId = app.identity.getActiveRecord();
    const myListings = myActiveListings();
    if (myListings.length && (!app.inPersonState.listingCoord || !myListings.some((l) => l.coord === app.inPersonState.listingCoord))) {
      app.inPersonState.listingCoord = myListings[0].coord;
    }
    const selected = myListings.find((l) => l.coord === app.inPersonState.listingCoord) || null;
    const liveOrder = app.inPersonState.activeOrderId ? app.orders.get(app.inPersonState.activeOrderId) : null;

    if (app.rehearsalMode) {
      container.appendChild(el('div', { class: 'rehearsal-bar', dataset: { testid: 'rehearsal-banner' } },
        el('div', {}, t('inperson.rehearsalBanner'))
      ));
    }

    container.append(
      el('h1', {}, t('inperson.title')),
      el('p', { class: 'muted' }, t('inperson.subtitle'))
    );

    if (!activeId || !app.identity.isSignedInForWriting()) {
      container.appendChild(el('div', { class: 'panel stack' },
        el('h2', {}, 'Pick a name to start selling'),
        el('p', { class: 'muted' }, 'Takes 10 seconds. No email, no server, no account approval.'),
        el('a', { class: 'btn primary big', href: '#/identity' }, 'Create seller account')
      ));
      return;
    }

    if (!selected) {
      container.appendChild(el('div', { class: 'panel stack' },
        el('p', {}, t('inperson.noListings')),
        el('div', { class: 'actions' },
          el('button', {
            type: 'button',
            class: 'primary big',
            dataset: { testid: 'quick-pen-btn' },
            onClick: async () => {
              const res = await app.publishListing({
                title: 'Black Gel Pen',
                summary: 'Smooth 0.7mm pen — Bitcoin party demo',
                price: '500',
                currency: 'SATS',
                location: 'Vancouver, BC',
                category: 'office',
                condition: 'new',
                delivery: 'pickup',
                quantity: 10,
                accepts: ['lightning'],
              });
              app.inPersonState.listingCoord = res.listing.coord;
              showToast('500-sat pen listing is live!');
              render();
            },
          }, t('inperson.createPenQuick')),
          el('a', { class: 'btn', href: '#/sell' }, 'List another item')
        )
      ));
      return;
    }

    // Trigger unmistakable PAID celebration once per settled order
    if (liveOrder && liveOrder.state === ORDER_STATES.PAID && !app.inPersonState.paidHandledOrders.has(liveOrder.id)) {
      app.inPersonState.paidHandledOrders.add(liveOrder.id);
      showPaidCelebration({
        title: t('item.paidTitle'),
        subtitle: t('item.paidSellerSub'),
        detail: `${selected.title} · ${selected.priceRaw} ${selected.currency}`,
        rehearsal: app.rehearsalMode,
        manual: liveOrder.paidManual,
        soundEnabled: app.soundEnabled,
        actions: [
          {
            label: t('inperson.nextCustomer'),
            onClick: () => {
              app.inPersonState.activeOrderId = null;
              app.inPersonState.activeInvoice = null;
              planBInvoice = null;
              render();
            },
          },
        ],
      });
    }

    // Listing picker + QR stage
    const picker = el('select', {
      'aria-label': t('inperson.pickListing'),
      onChange: (e) => {
        app.inPersonState.listingCoord = e.target.value;
        app.inPersonState.activeOrderId = null;
        planBInvoice = null;
        render();
      },
    }, ...myListings.map((l) => el('option', { value: l.coord, selected: l.coord === selected.coord }, `${l.title} — ${l.priceRaw} ${l.currency} (${l.quantity} left)`)));

    const shareUrl = buildListingShareUrl(location.href, selected, app.settings.relays);
    const qrPayload = app.inPersonState.qrMode === 'wallet' && planBInvoice
      ? `lightning:${planBInvoice.invoice}`
      : shareUrl;

    const qrStage = el('section', { class: 'qr-stage', dataset: { testid: 'inperson-qr-stage' } },
      el('div', { class: 'price-big' }, `${selected.title}`),
      el('div', { class: 'price' }, selected.currency === 'SATS' ? formatSats(selected.priceUnits) : `${selected.priceRaw} ${selected.currency}`),
      el('div', { class: 'qr-box', dataset: { qrMode: app.inPersonState.qrMode } },
        trustedSvg(renderQrSvg(qrPayload, { label: `QR code for ${selected.title}` }))
      ),
      el('div', { class: 'pay-tabs' },
        el('button', {
          type: 'button',
          'aria-pressed': String(app.inPersonState.qrMode === 'camera'),
          onClick: () => { app.inPersonState.qrMode = 'camera'; render(); },
        }, t('inperson.modeCamera')),
        el('button', {
          type: 'button',
          dataset: { testid: 'plan-b-btn' },
          'aria-pressed': String(app.inPersonState.qrMode === 'wallet'),
          onClick: () => { app.inPersonState.qrMode = 'wallet'; ensurePlanBInvoice(selected); },
        }, t('inperson.modeWallet'))
      ),
      el('p', { class: 'small muted' }, app.inPersonState.qrMode === 'wallet'
        ? t('inperson.planBHint')
        : 'Point any iPhone or Android camera at this QR code—opens straight in the browser with no install.'),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'small', dataset: { testid: 'copy-share-url' }, onClick: () => copyText(shareUrl) }, 'Copy buyer link'),
        el('button', {
          type: 'button',
          class: 'small',
          dataset: { testid: 'next-customer-btn' },
          onClick: () => {
            app.inPersonState.activeOrderId = null;
            app.inPersonState.activeInvoice = null;
            planBInvoice = null;
            render();
            showToast('Ready for next customer.');
          },
        }, t('inperson.nextCustomer'))
      )
    );

    // Live order status card
    const statusCard = el('section', { class: 'panel stack', dataset: { testid: 'inperson-status' } });
    if (liveOrder && liveOrder.state === ORDER_STATES.PAID) {
      statusCard.append(
        el('div', { class: 'note ok' }, el('strong', {}, 'PAID — '), t('item.paidSellerSub')),
        el('button', {
          type: 'button',
          class: 'primary big',
          onClick: () => {
            app.inPersonState.activeOrderId = null;
            app.inPersonState.activeInvoice = null;
            render();
          },
        }, t('inperson.nextCustomer'))
      );
    } else if (liveOrder) {
      statusCard.append(
        el('p', { class: 'note' }, t('inperson.invoiceLive', { amount: `${selected.priceRaw} ${selected.currency}` })),
        el('div', { class: 'actions' },
          app.rehearsalMode && app.inPersonState.activeInvoice?.rehearsal
            ? el('button', {
              type: 'button',
              class: 'primary',
              dataset: { testid: 'simulate-pay-btn' },
              onClick: () => {
                app.rehearsalWallet.markPaid(app.inPersonState.activeInvoice.paymentHash);
                app.recheckOrderPayment(liveOrder.id);
              },
            }, t('inperson.simulatePay'))
            : null,
          el('button', {
            type: 'button',
            dataset: { testid: 'manual-paid-btn' },
            onClick: () => app.markOrderPaidManually(liveOrder.id),
          }, t('inperson.manualPaid'))
        )
      );
    } else {
      statusCard.appendChild(el('p', { class: 'muted' }, t('inperson.waitingBuyer')));
    }

    // Plan C Rehearsal & Sound Controls
    const controls = el('section', { class: 'panel stack' },
      el('label', { class: 'inline' },
        el('input', {
          type: 'checkbox',
          checked: app.soundEnabled,
          onChange: (e) => { app.soundEnabled = e.target.checked; },
        }),
        t('inperson.soundToggle')
      ),
      el('div', { class: 'actions' },
        el('button', {
          type: 'button',
          dataset: { testid: 'rehearsal-toggle-btn' },
          onClick: () => {
            app.rehearsalMode = !app.rehearsalMode;
            app.inPersonState.activeOrderId = null;
            app.inPersonState.activeInvoice = null;
            planBInvoice = null;
            render();
          },
        }, app.rehearsalMode ? t('inperson.planCExit') : t('inperson.planCStart'))
      )
    );

    // Pre-flight Readiness Check panel
    const readyPanel = el('section', { class: 'panel stack', dataset: { testid: 'readiness-panel' } },
      el('div', { class: 'row between' },
        el('h2', {}, t('inperson.readinessTitle')),
        el('button', {
          type: 'button',
          dataset: { testid: 'run-readiness-btn' },
          disabled: checking,
          onClick: async () => {
            checking = true;
            render();
            readiness = await app.runReadinessCheck();
            checking = false;
            render();
          },
        }, checking ? t('common.loading') : t('inperson.runCheck'))
      )
    );
    if (readiness) {
      readyPanel.appendChild(el('p', { class: readiness.ready ? 'note ok' : 'note warn', dataset: { testid: 'readiness-summary' } },
        readiness.ready ? t('inperson.readyAll') : t('inperson.notReady')
      ));
      readyPanel.appendChild(el('ul', { class: 'check-list' }, ...readiness.checks.map((c) =>
        el('li', {},
          el('div', {}, el('strong', {}, c.label), el('div', { class: 'small muted' }, c.detail)),
          el('span', { class: c.ok ? 'pill ok' : 'pill warn' }, c.ok ? 'OK' : (c.optionalForSats ? 'Optional' : 'Fix'))
        )
      )));
    }

    container.append(
      el('div', { class: 'panel' }, el('label', {}, t('inperson.pickListing'), picker)),
      qrStage,
      statusCard,
      readyPanel,
      controls
    );
  }

  const unsub = app.subscribeChange((reason) => {
    if (destroyed) return;
    if (reason === 'inperson' || reason === 'listing' || reason.startsWith('order:') || reason.startsWith('paid:')) {
      render();
    }
  });

  render();
  return cleanup;
}
