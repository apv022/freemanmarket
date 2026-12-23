// "List in under a minute" view:
// Photo (on-device EXIF strip + Blossom upload), title, price, coarse area -> live!
// Includes public-identity privacy warning and immediate NIP-49 backup prompt after first listing.
import { el, clear, showToast } from '../dom.js';
import { t } from '../../i18n/en.js';
import { CATEGORIES, CONDITIONS, DELIVERY_MODES } from '../../domain/rules.js';
import { CURRENCIES } from '../../core/money.js';
import { encodeListingNaddr } from '../../domain/listing.js';
import { stripExifAndResize, uploadToBlossom } from '../../domain/media.js';

export function renderSellView(container, app) {
  let uploadedImages = [];
  let publishedListing = null;
  let uploading = false;

  function render() {
    clear(container);

    // Quick path for brand-new seller ("Sell something yourself" right after the pen!)
    if (!app.identity.isSignedInForWriting()) {
      const nameInput = el('input', {
        type: 'text',
        placeholder: t('identity.pickNamePlaceholder'),
        required: true,
        maxlength: '60',
        dataset: { testid: 'quick-seller-name' },
      });
      const form = el('form', {
        class: 'panel stack',
        onSubmit: async (e) => {
          e.preventDefault();
          try {
            const rec = await app.identity.createNewSeller(nameInput.value);
            await app.publishProfile({ name: rec.name });
            app.restartDmSubscription();
            showToast(`Welcome, ${rec.name}! Now list your item.`);
            render();
          } catch (err) {
            showToast(err?.message || 'Could not create account', true);
          }
        },
      },
        el('h2', {}, t('identity.newSellerTitle')),
        el('p', { class: 'muted' }, 'Pick a name and your key is created on this device. No sign-up form, no email.'),
        el('label', {}, t('identity.pickNameLabel'), nameInput),
        el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'quick-create-seller-btn' } }, t('identity.createAccountBtn')),
        el('p', { class: 'small muted' }, 'Already on Nostr? ', el('a', { href: '#/identity' }, 'Sign in with NIP-07, NIP-46, or nsec'))
      );
      container.append(el('h1', {}, t('sell.title')), form);
      return;
    }

    if (publishedListing) {
      const rec = app.identity.getActiveRecord();
      const naddr = encodeListingNaddr(publishedListing, app.settings.relays);
      container.append(...[
        el('div', { class: 'panel stack', dataset: { testid: 'listing-live-panel' } },
          el('h1', {}, t('sell.published')),
          el('p', {}, `${publishedListing.title} — ${publishedListing.priceRaw} ${publishedListing.currency}`),
          el('div', { class: 'actions' },
            el('a', { class: 'btn primary big', href: '#/inperson', onClick: () => { app.inPersonState.listingCoord = publishedListing.coord; } }, 'Show QR (Sell in person)'),
            el('a', { class: 'btn', href: `#item/${naddr}` }, 'Open buyer page')
          )
        ),
        rec && !rec.backedUp
          ? el('div', { class: 'panel stack', dataset: { testid: 'backup-prompt' } },
            el('h2', {}, t('sell.backupPromptTitle')),
            el('p', { class: 'note warn' }, t('sell.backupPromptBody')),
            el('a', { class: 'btn primary', href: '#/identity' }, t('sell.goBackup'))
          )
          : null,
      ].filter(Boolean));
      return;
    }

    container.append(
      el('h1', {}, t('sell.title')),
      el('p', { class: 'muted' }, t('sell.subtitle'))
    );

    if (app.identity.needsPublicIdentityWarning()) {
      container.appendChild(el('div', { class: 'note warn stack', dataset: { testid: 'public-identity-warning' } },
        el('p', {}, t('sell.publicIdentityWarn')),
        el('div', { class: 'actions' },
          el('a', { class: 'btn small', href: '#/identity' }, t('identity.addSeparateBtn')),
          el('button', {
            type: 'button',
            class: 'small',
            onClick: async () => { await app.identity.dismissPublicIdentityWarning(); render(); },
          }, 'I understand, continue with this identity')
        )
      ));
    }

    const titleIn = el('input', { type: 'text', required: true, maxlength: '120', placeholder: t('sell.titlePlaceholder'), dataset: { testid: 'sell-title' } });
    const priceIn = el('input', { type: 'text', inputmode: 'decimal', required: true, placeholder: '500', dataset: { testid: 'sell-price' } });
    const currencySel = el('select', { dataset: { testid: 'sell-currency' } },
      ...Object.keys(CURRENCIES).map((c) => el('option', { value: c, selected: c === 'SATS' }, c))
    );
    const areaIn = el('input', { type: 'text', required: true, maxlength: '80', placeholder: t('sell.areaPlaceholder'), dataset: { testid: 'sell-area' } });
    const deliverySel = el('select', { dataset: { testid: 'sell-delivery' } },
      ...DELIVERY_MODES.map((m) => el('option', { value: m }, m))
    );
    const catSel = el('select', {}, ...CATEGORIES.map((c) => el('option', { value: c, selected: c === 'office' }, c)));
    const condSel = el('select', {}, ...CONDITIONS.map((c) => el('option', { value: c, selected: c === 'new' }, c)));
    const qtyIn = el('input', { type: 'number', min: '1', max: '100000', value: '1', dataset: { testid: 'sell-qty' } });
    const descIn = el('textarea', { maxlength: '5000', placeholder: 'Condition, details, what is included…', dataset: { testid: 'sell-desc' } });
    const termsIn = el('textarea', { maxlength: '800', placeholder: 'For shipping: regions, postage, handling days, return policy…', dataset: { testid: 'sell-terms' } });

    const acceptLn = el('input', { type: 'checkbox', checked: true });
    const acceptBtc = el('input', { type: 'checkbox', checked: Boolean(app.wallets.btcWatchKey) });
    const acceptXmr = el('input', { type: 'checkbox', checked: app.wallets.xmrSubaddresses.length > 0 });

    const photoStatus = el('p', { class: 'small muted' }, t('sell.photoHint'));
    const photoInput = el('input', {
      type: 'file',
      accept: 'image/*',
      capture: 'environment',
      onChange: async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        uploading = true;
        photoStatus.textContent = 'Stripping EXIF location data & uploading to Blossom…';
        try {
          const clean = await stripExifAndResize(file);
          const signer = app.identity.getActiveSigner(app.pool);
          const up = await uploadToBlossom(clean, signer, app.settings.blossomServers);
          uploadedImages.push(up);
          photoStatus.textContent = `Photo ready (${clean.dimensions || 'resized'}, EXIF stripped, SHA-256 ${up.sha256.slice(0, 10)}…).`;
        } catch (err) {
          photoStatus.textContent = `Photo skipped: ${err?.message || 'upload failed'}. You can still publish without a photo.`;
        } finally {
          uploading = false;
        }
      },
    });

    const form = el('form', {
      class: 'panel stack',
      onSubmit: async (e) => {
        e.preventDefault();
        if (uploading) return;
        const accepts = [];
        if (acceptLn.checked) accepts.push('lightning');
        if (acceptBtc.checked) accepts.push('btc');
        if (acceptXmr.checked) accepts.push('xmr');
        if (!accepts.length) {
          showToast('Choose at least one payment method.', true);
          return;
        }
        try {
          const res = await app.publishListing({
            title: titleIn.value,
            price: priceIn.value,
            currency: currencySel.value,
            location: areaIn.value,
            delivery: deliverySel.value,
            category: catSel.value,
            condition: condSel.value,
            quantity: Number(qtyIn.value || 1),
            description: descIn.value,
            terms: termsIn.value,
            accepts,
            images: uploadedImages,
          });
          publishedListing = res.listing;
          app.inPersonState.listingCoord = res.listing.coord;
          showToast(t('sell.published'));
          render();
        } catch (err) {
          showToast(err?.message || 'Could not publish listing', true);
        }
      },
    },
      el('label', {}, t('sell.photoLabel'), photoInput),
      photoStatus,
      el('label', {}, t('sell.titleLabel'), titleIn),
      el('div', { class: 'two' },
        el('label', {}, t('sell.priceLabel'), priceIn),
        el('label', {}, t('sell.currencyLabel'), currencySel)
      ),
      el('label', {}, t('sell.areaLabel'), areaIn),
      el('div', { class: 'two' },
        el('label', {}, t('sell.deliveryLabel'), deliverySel),
        el('label', {}, t('sell.qtyLabel'), qtyIn)
      ),
      el('details', { class: 'disclosure' },
        el('summary', {}, 'More options (category, condition, description, shipping terms, accepted coins)'),
        el('div', { class: 'two' },
          el('label', {}, t('sell.categoryLabel'), catSel),
          el('label', {}, t('sell.conditionLabel'), condSel)
        ),
        el('label', {}, t('sell.descriptionLabel'), descIn),
        el('label', {}, t('sell.termsLabel'), termsIn),
        el('div', {},
          el('label', { class: 'inline' }, acceptLn, 'Lightning'),
          el('label', { class: 'inline' }, acceptBtc, 'Bitcoin on-chain'),
          el('label', { class: 'inline' }, acceptXmr, 'Monero')
        )
      ),
      el('p', { class: 'small muted' }, t('common.legalNotice')),
      el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'publish-listing-btn' } }, t('sell.publishBtn'))
    );

    container.appendChild(form);
  }

  render();
  return () => {};
}
