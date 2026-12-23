// Buyer landing view — the January 3 Pen Moment!
// Zero sign-in, no account required. Shows the pen, price (sats + fiat), seller facts,
// ONE clear Pay button, wallet launch + Copy invoice + QR fallback, live Paid celebration,
// and "Sell something yourself" CTA.
import { el, clear, trustedSvg, copyText, showToast, showPaidCelebration, formatCountdown } from '../dom.js';
import { t } from '../../i18n/en.js';
import { renderQrSvg } from '../../core/qr.js';
import { decodeBolt11, isBolt11Expired } from '../../core/bolt11.js';
import { verifyEvent, npubFromHex } from '../../core/crypto.js';
import {
  decodeListingNaddr,
  decodeSignedListingFallback,
  parseListingEvent,
  buildListingShareUrl,
  buildSignedListingFallbackUrl,
} from '../../domain/listing.js';
import { ORDER_STATES } from '../../domain/order.js';
import { computeSellerTrustFacts } from '../../domain/trust.js';
import { formatSats, formatCentsToFiat, formatUnitsToDecimal, CURRENCIES } from '../../core/money.js';
import { displayFiatFromSats } from '../../core/fx.js';
import { buildBip21Uri } from '../../pay/bitcoin.js';
import { isSafeImageUrl } from '../../domain/rules.js';

export function renderItemView(container, app, param, { isSignedPayload = false } = {}) {
  clear(container);
  let listing = null;
  let activeOrderId = null;
  let selectedMedium = 'lightning';
  let showInvoiceQr = false;
  let optionalZap = false;
  let paidShown = false;
  let countdownTimer = null;
  let destroyed = false;

  const cleanup = () => {
    destroyed = true;
    if (countdownTimer) clearInterval(countdownTimer);
    unsub();
  };

  async function loadListing() {
    clear(container);
    container.appendChild(el('div', { class: 'panel' }, el('p', { class: 'muted' }, t('common.loading'))));

    try {
      if (isSignedPayload) {
        const { event, relays } = decodeSignedListingFallback(param);
        if (!verifyEvent(event)) throw new Error('Signed listing failed signature verification');
        for (const r of relays) app.pool.ensureRelay(r);
        app.pool.store.accept(event);
        app.ingestEvent(event);
        listing = parseListingEvent(event);
      } else if (param.startsWith('naddr1')) {
        const ref = decodeListingNaddr(param);
        listing = app.listings.get(`${ref.kind}:${ref.pubkey}:${ref.d}`) || await app.fetchListingByCoord(ref);
      } else {
        // Direct coord fallback (kind:pubkey:d)
        const parts = decodeURIComponent(param).split(':');
        if (parts.length >= 3) {
          const [kind, pubkey, ...rest] = parts;
          const d = rest.join(':');
          listing = app.listings.get(`${kind}:${pubkey}:${d}`)
            || await app.fetchListingByCoord({ kind: Number(kind), pubkey, d });
        }
      }
    } catch (err) {
      if (destroyed) return;
      clear(container);
      container.appendChild(el('div', { class: 'panel' },
        el('h1', {}, 'Listing unavailable'),
        el('p', { class: 'note warn' }, err?.message || t('item.notFound')),
        el('div', { class: 'actions' }, el('a', { class: 'btn', href: '#/' }, t('nav.browse')))
      ));
      return;
    }

    if (destroyed) return;
    if (!listing) {
      clear(container);
      container.appendChild(el('div', { class: 'panel' },
        el('h1', {}, 'Listing not found'),
        el('p', { class: 'note' }, t('item.notFound')),
        el('div', { class: 'actions' },
          el('button', { type: 'button', class: 'primary', onClick: loadListing }, t('common.retry')),
          el('a', { class: 'btn', href: '#/' }, t('nav.browse'))
        )
      ));
      return;
    }

    // Resume any existing open order for this listing automatically (survives Safari reload/suspension!)
    for (const o of app.orders.values()) {
      if (o.listingCoord === listing.coord && o.state !== ORDER_STATES.CANCELLED && o.state !== ORDER_STATES.COMPLETED) {
        activeOrderId = o.id;
        break;
      }
    }
    selectedMedium = listing.accepts[0] || 'lightning';
    render();
  }

  function renderPriceBlock() {
    const wrap = el('div', { class: 'stack' });
    if (listing.currency === 'SATS') {
      wrap.appendChild(el('div', { class: 'price-big', dataset: { testid: 'item-price' } }, formatSats(listing.priceUnits)));
      const fx = app.fxCache[`BTC:${app.settings.fiatCurrency}`];
      const fiatDisp = displayFiatFromSats(listing.priceUnits, fx, app.settings.fiatCurrency);
      if (fiatDisp) {
        wrap.appendChild(el('div', { class: 'small muted' }, `≈ ${formatCentsToFiat(fiatDisp.cents, fiatDisp.currency)}`));
      }
    } else if (CURRENCIES[listing.currency]?.kind === 'fiat') {
      wrap.appendChild(el('div', { class: 'price-big', dataset: { testid: 'item-price' } }, formatCentsToFiat(listing.priceUnits, listing.currency)));
    } else {
      const dec = CURRENCIES[listing.currency]?.decimals ?? 2;
      wrap.appendChild(el('div', { class: 'price-big', dataset: { testid: 'item-price' } }, `${formatUnitsToDecimal(listing.priceUnits, dec, true)} ${listing.currency}`));
    }
    return wrap;
  }

  function renderImage(img) {
    if (!img || !isSafeImageUrl(img.url)) {
      return el('div', { class: 'cover', role: 'img', 'aria-label': t('browse.noPhoto') }, el('span', {}, t('browse.noPhoto')));
    }
    const imageEl = el('img', {
      class: 'hero',
      src: img.url,
      alt: listing.title,
      referrerpolicy: 'no-referrer',
    });
    let fallbackIdx = 0;
    imageEl.addEventListener('error', () => {
      if (img.fallbacks && fallbackIdx < img.fallbacks.length) {
        imageEl.src = img.fallbacks[fallbackIdx++];
      } else {
        imageEl.replaceWith(el('div', { class: 'cover' }, el('span', {}, t('browse.noPhoto'))));
      }
    });
    return imageEl;
  }

  function renderPaymentPanel(order) {
    const panel = el('section', { class: 'panel', dataset: { testid: 'payment-panel' } });
    if (order.state === ORDER_STATES.PAID || order.state === ORDER_STATES.COMPLETED) {
      panel.append(
        el('div', { class: 'note ok' },
          el('strong', {}, `${t('item.paidTitle')}! `),
          t('item.paidBuyerSub'),
          order.paidManual ? ` (${t('item.paidManualNote')})` : ''
        ),
        el('div', { class: 'actions' },
          el('a', { class: 'btn primary big', href: '#/sell', dataset: { testid: 'sell-yourself-cta' } }, t('item.sellYourselfCta')),
          el('a', { class: 'btn', href: `#/order/${order.id}` }, 'View order')
        )
      );
      if (!paidShown) {
        paidShown = true;
        showPaidCelebration({
          title: t('item.paidTitle'),
          subtitle: t('item.paidBuyerSub'),
          detail: `${listing.title} · ${listing.priceRaw} ${listing.currency}`,
          rehearsal: app.rehearsalMode,
          manual: order.paidManual,
          soundEnabled: app.soundEnabled,
          actions: [
            { label: t('item.sellYourselfCta'), onClick: () => { location.hash = '#/sell'; } },
            { label: t('common.close'), secondary: true, onClick: () => {} },
          ],
        });
      }
      return panel;
    }

    if (!order.paymentRequest) {
      panel.append(
        el('h2', {}, 'Requesting invoice from seller…'),
        el('p', { class: 'muted' }, order.inPerson
          ? 'Your phone asked the seller’s phone for a fresh invoice for the exact amount. Keep this open…'
          : 'Your request was sent privately (NIP-17). You will get the payment request once the seller accepts.'),
        el('div', { class: 'actions' },
          el('a', { class: 'btn', href: `#/order/${order.id}` }, 'Open order & encrypted chat')
        )
      );
      return panel;
    }

    const req = order.paymentRequest;
    const nowSec = Math.floor(Date.now() / 1000);
    const expired = nowSec >= req.expiresAt;
    const availableMedia = req.payments.map((p) => p.medium);
    if (!availableMedia.includes(selectedMedium)) selectedMedium = availableMedia[0];
    const chosen = req.payments.find((p) => p.medium === selectedMedium) || req.payments[0];

    // Medium switcher if seller accepts >1 currency
    if (req.payments.length > 1) {
      const tabs = el('div', { class: 'pay-tabs', role: 'group', 'aria-label': t('item.payWith') });
      for (const p of req.payments) {
        const label = p.medium === 'lightning' ? 'Lightning' : p.medium === 'bitcoin' ? 'Bitcoin on-chain' : 'Monero';
        tabs.appendChild(el('button', {
          type: 'button',
          'aria-pressed': String(p.medium === chosen.medium),
          onClick: () => { selectedMedium = p.medium; render(); },
        }, label));
      }
      panel.appendChild(tabs);
    }

    if (expired) {
      panel.append(
        el('p', { class: 'note warn' }, t('item.invoiceExpired')),
        el('button', {
          type: 'button',
          class: 'primary big',
          onClick: async () => {
            activeOrderId = null;
            const next = await app.buyerStartOrder(listing, { inPerson: true, optionalZap });
            activeOrderId = next.id;
            render();
          },
        }, t('item.freshInvoice'))
      );
      return panel;
    }

    let payUri = '';
    let copyValue = chosen.value;
    let decodedWarning = '';
    if (chosen.medium === 'lightning') {
      payUri = `lightning:${chosen.value}`;
      // Verify BOLT11 locally when real BOLT11 (non-rehearsal)
      if (!chosen.value.includes('rehearsal')) {
        try {
          const dec = decodeBolt11(chosen.value);
          if (req.amountSats && dec.amountSats !== BigInt(req.amountSats)) {
            decodedWarning = `WARNING: Invoice amount (${dec.amountSats} sats) does not match quoted amount (${req.amountSats} sats). Do NOT pay.`;
          }
          if (isBolt11Expired(dec)) decodedWarning = t('item.invoiceExpired');
        } catch (err) {
          decodedWarning = `Invalid Lightning invoice: ${err.message}`;
        }
      }
    } else if (chosen.medium === 'bitcoin') {
      const lnAlt = req.payments.find((p) => p.medium === 'lightning')?.value || '';
      const sats = BigInt(chosen.extra || req.amountSats || '0');
      payUri = buildBip21Uri({
        address: chosen.value,
        amountSats: sats > 0n ? sats : null,
        label: listing.title,
        lightning: lnAlt && !lnAlt.includes('rehearsal') ? lnAlt : '',
      });
    } else if (chosen.medium === 'monero') {
      payUri = `monero:${chosen.value}`;
      if (chosen.extra && BigInt(chosen.extra) > 0n) {
        payUri = `monero:${chosen.value}?tx_amount=${formatUnitsToDecimal(BigInt(chosen.extra), 12, true)}`;
      }
    }

    const countdownEl = el('span', { class: 'pill' }, t('item.quoteExpires', { time: formatCountdown(req.expiresAt) }));
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(() => {
      if (destroyed) return;
      const left = req.expiresAt - Math.floor(Date.now() / 1000);
      if (left <= 0) { clearInterval(countdownTimer); render(); }
      else countdownEl.textContent = t('item.quoteExpires', { time: formatCountdown(req.expiresAt) });
    }, 1000);

    panel.appendChild(el('div', { class: 'row between' },
      el('h2', {}, 'Ready to pay'),
      countdownEl
    ));

    if (decodedWarning) {
      panel.appendChild(el('p', { class: 'note warn', dataset: { testid: 'invoice-warning' } }, decodedWarning));
      return panel;
    }

    const nodes = [
      el('a', {
        class: 'btn primary big',
        href: payUri,
        dataset: { testid: 'open-wallet-link' },
      }, `${t('item.openWallet')} (${req.amountSats ? formatSats(req.amountSats) : `${req.amountStr} ${req.currency}`})`),
      el('div', { class: 'actions' },
        el('button', {
          type: 'button',
          dataset: { testid: 'copy-invoice-btn' },
          onClick: () => copyText(copyValue),
        }, chosen.medium === 'lightning' ? t('item.copyInvoice') : t('item.copyAddress')),
        el('button', {
          type: 'button',
          onClick: () => { showInvoiceQr = !showInvoiceQr; render(); },
        }, showInvoiceQr ? t('item.hideQr') : t('item.showQr')),
        el('button', {
          type: 'button',
          onClick: async () => {
            await app.handleResumeFromBackground();
            showToast(t('item.recheckingPayment'));
          },
        }, 'Recheck status')
      ),
      showInvoiceQr
        ? el('div', { class: 'qr-stage' },
          el('div', { class: 'qr-box' }, trustedSvg(renderQrSvg(payUri, { label: 'Payment QR code' }))),
          el('p', { class: 'small muted mono' }, copyValue)
        )
        : null,
      el('p', { class: 'small muted' }, t('item.walletDidNotOpen')),
      el('p', { class: 'note' }, t('item.waitingPayment')),
    ].filter(Boolean);
    panel.append(...nodes);
    return panel;
  }

  function render() {
    if (destroyed || !listing) return;
    clear(container);

    const sellerProfile = app.profiles.get(listing.pubkey);
    const sellerName = sellerProfile?.name || `${npubFromHex(listing.pubkey).slice(0, 14)}…`;
    const activeOrder = activeOrderId ? app.orders.get(activeOrderId) : null;
    const isSold = listing.status === 'sold' || listing.quantity <= 0;
    const isSaved = app.savedCoords.has(listing.coord);
    const isFollowing = app.myFollows.has(listing.pubkey);

    const statusBadge = listing.status === 'sold' ? el('span', { class: 'pill sold' }, t('item.soldBadge'))
      : listing.status === 'reserved' ? el('span', { class: 'pill warn' }, t('item.reservedBadge'))
      : listing.status === 'paused' ? el('span', { class: 'pill' }, t('item.pausedBadge'))
      : el('span', { class: 'pill ok' }, t('item.qtyAvailable', { n: listing.quantity }));

    const deliveryLabel = listing.delivery === 'shipping' ? t('item.shippingMode')
      : listing.delivery === 'digital' ? t('item.digitalMode')
      : t('item.pickupOnly');

    if (app.rehearsalMode) {
      container.appendChild(el('div', { class: 'rehearsal-bar' }, el('div', {}, t('inperson.rehearsalBanner'))));
    }

    const heroPanel = el('article', { class: 'panel stack' },
      listing.images.length ? renderImage(listing.images[0]) : null,
      el('div', { class: 'row between' },
        el('div', { class: 'row' }, statusBadge, el('span', { class: 'pill' }, deliveryLabel)),
        el('div', { class: 'row' },
          el('button', { type: 'button', class: 'small', onClick: () => app.toggleSaveListing(listing.coord) }, isSaved ? t('browse.savedItem') : t('browse.saveItem')),
          el('button', {
            type: 'button',
            class: 'small',
            onClick: async () => {
              const url = buildListingShareUrl(location.href, listing, app.settings.relays);
              if (navigator.share) {
                try { await navigator.share({ title: listing.title, url }); return; } catch { /* fallback copy */ }
              }
              copyText(url);
            },
          }, t('common.share'))
        )
      ),
      el('h1', { dataset: { testid: 'item-title' } }, listing.title),
      renderPriceBlock(),
      el('p', { class: 'small muted' },
        `Sold by `, el('strong', {}, sellerName),
        listing.location ? ` · ${listing.location}` : ''
      ),
      listing.location ? el('p', { class: 'small muted' }, t('item.locationPrecision')) : null,
      listing.description ? el('p', {}, listing.description) : null,
      listing.terms ? el('p', { class: 'note' }, `Terms: ${listing.terms}`) : null,
      el('p', { class: 'note warn' }, t('common.honestWarning'))
    );

    if (!activeOrder && !isSold && listing.status === 'active') {
      const zapToggle = el('label', { class: 'inline small muted' },
        el('input', {
          type: 'checkbox',
          checked: optionalZap,
          onChange: (e) => { optionalZap = e.target.checked; },
        }),
        t('item.optionalZap')
      );

      // ONE main Pay button (instant in-person or direct Lightning/BTC/XMR checkout)
      const payBtn = el('button', {
        type: 'button',
        class: 'primary big',
        dataset: { testid: 'pay-btn' },
        onClick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const ord = await app.buyerStartOrder(listing, {
              inPerson: listing.delivery === 'pickup',
              optionalZap,
            });
            activeOrderId = ord.id;
            render();
          } catch (err) {
            showToast(err?.message || 'Could not start checkout', true);
            btn.disabled = false;
          }
        },
      }, listing.delivery === 'pickup' ? `${t('item.payNow')} · ${listing.priceRaw} ${listing.currency}` : t('item.requestItem'));

      const remoteBtn = listing.delivery === 'pickup'
        ? el('button', {
          type: 'button',
          dataset: { testid: 'ask-seller-btn' },
          onClick: async () => {
            const ord = await app.buyerStartOrder(listing, { inPerson: false, note: 'Hi, is this still available?' });
            location.hash = `#/order/${ord.id}`;
          },
        }, t('item.askQuestion'))
        : null;

      heroPanel.append(
        payBtn,
        el('div', { class: 'actions' },
          remoteBtn,
          el('button', { type: 'button', onClick: () => app.toggleFollowSeller(listing.pubkey) }, isFollowing ? t('browse.followingSeller') : t('browse.followSeller'))
        ),
        zapToggle
      );
    }

    container.appendChild(heroPanel);

    if (activeOrder) {
      container.appendChild(renderPaymentPanel(activeOrder));
    }

    // Factual Trust panel (no star score!)
    const trust = computeSellerTrustFacts({
      sellerPubkey: listing.pubkey,
      eventsBySeller: [...app.listings.values()].filter((x) => x.pubkey === listing.pubkey).map((x) => x.raw),
      myFollows: app.myFollows,
      buyerNotes: app.reviewsBySeller.get(listing.pubkey) || [],
      reportsFromNetwork: app.reportsByTarget.get(listing.pubkey) || [],
    });

    const trustPanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('item.trustFactsTitle')),
      el('ul', { class: 'check-list' },
        el('li', {}, el('span', {}, 'Seller key'), el('code', { class: 'small' }, `${npubFromHex(listing.pubkey).slice(0, 18)}…`)),
        el('li', {}, el('span', {}, 'Observed key history'), el('strong', {}, trust.keyAgeDays > 0 ? `${trust.keyAgeDays} days` : 'New seller')),
        el('li', {}, el('span', {}, 'Follows'), el('strong', {}, trust.youFollow ? 'You follow this seller' : `${trust.mutualFollowers} mutual follows`)),
        el('li', {}, el('span', {}, 'Signed buyer notes'), el('strong', {}, String(trust.distinctBuyerNotesCount))),
        trust.networkReportCount > 0 ? el('li', {}, el('span', {}, 'Reports seen'), el('span', { class: 'pill warn' }, String(trust.networkReportCount))) : null
      ),
      trust.buyerNotes.length
        ? el('div', { class: 'stack' }, ...trust.buyerNotes.slice(0, 5).map((n) =>
          el('div', { class: 'note' }, el('strong', {}, n.positive ? 'Positive note: ' : 'Negative note: '), n.text)
        ))
        : null,
      el('p', { class: 'small muted' }, trust.caveat),
      el('div', { class: 'actions' },
        el('button', {
          type: 'button',
          class: 'small',
          onClick: () => copyText(buildSignedListingFallbackUrl(location.href, listing.raw, app.settings.relays)),
        }, 'Copy relay-independent signed link'),
        el('button', {
          type: 'button',
          class: 'small danger',
          onClick: async () => {
            await app.reportListing(listing, 'other', 'Reported via Freeman Market');
            showToast('Report published (NIP-56).');
          },
        }, t('item.reportItem')),
        el('button', {
          type: 'button',
          class: 'small danger',
          onClick: async () => {
            await app.mutePubkey(listing.pubkey);
            showToast('Seller muted locally.');
            location.hash = '#/';
          },
        }, t('item.muteSeller'))
      )
    );
    container.appendChild(trustPanel);
  }

  const unsub = app.subscribeChange((reason) => {
    if (destroyed) return;
    if (listing && (reason === 'listing' || reason === 'profile' || reason === 'review' || reason === 'resume' || reason.startsWith('order:') || reason.startsWith('paid:'))) {
      const updated = app.listings.get(listing.coord);
      if (updated) listing = updated;
      render();
    }
  });

  loadListing();
  return cleanup;
}
