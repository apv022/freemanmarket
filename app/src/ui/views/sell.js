// "Sell something yourself": one page from nothing to a live listing. A newcomer types a name, a thing and
// a price, and is standing in front of their own code a minute later.
import { el, clear, slot } from '../dom.js';
import { t } from '../../i18n/en.js';
import { CATEGORIES, CONDITIONS } from '../../domain/rules.js';
import { CURRENCIES } from '../../core/money.js';
import { encodeListingNaddr } from '../../domain/listing.js';
import { listingPrice } from '../price.js';
import { photoPicker } from '../photo.js';
import { busy } from './inperson.js';

export function renderSellView(container, app) {
  const known = app.identity.isSignedInForWriting();
  const input = (testid, attrs) => el('input', { type: 'text', dataset: { testid }, ...attrs });

  function form() {
    const photo = photoPicker(app);
    const name = input('quick-seller-name', { required: true, maxlength: '40', autocomplete: 'nickname', placeholder: t('setup.namePh') });
    const title = input('sell-title', { required: true, maxlength: '120', placeholder: t('sell.titlePlaceholder') });
    const price = input('sell-price', { required: true, inputmode: 'decimal', placeholder: '500' });
    const currency = el('select', { dataset: { testid: 'sell-currency' } }, ...Object.keys(CURRENCIES).map((c) => el('option', { value: c }, c === 'SATS' ? 'sats' : c)));
    const terms = el('textarea', { maxlength: '800', placeholder: t('sell.termsPh'), dataset: { testid: 'sell-terms' } });
    const area = input('sell-area', { maxlength: '80', placeholder: t('sell.areaPlaceholder') });
    const extra = slot();
    const delivery = el('select', { dataset: { testid: 'sell-delivery' }, onChange: () => showExtra() },
      ...['pickup', 'shipping', 'digital'].map((m) => el('option', { value: m }, t(`sell.${m}`))));
    const showExtra = () => extra.show(delivery.value, () => (delivery.value === 'shipping'
      ? [el('label', {}, t('sell.areaLabel'), area), el('label', {}, t('sell.termsLabel'), terms)] : null));
    const qty = el('input', { type: 'number', inputmode: 'numeric', min: '1', max: '100000', value: '1', dataset: { testid: 'sell-qty' } });
    const category = el('select', {}, ...CATEGORIES.map((c) => el('option', { value: c, selected: c === 'other' }, c)));
    const condition = el('select', {}, ...CONDITIONS.map((c) => el('option', { value: c, selected: c === 'good' }, c)));
    const about = el('textarea', { maxlength: '5000', placeholder: t('sell.aboutPh'), dataset: { testid: 'sell-desc' } });
    const coins = [['lightning', 'Lightning', true], ['btc', 'Bitcoin', Boolean(app.wallets.btcWatchKey)], ['xmr', 'Monero', app.wallets.xmrSubaddresses.length > 0]]
      .map(([id, label, on]) => ({ id, box: el('input', { type: 'checkbox', checked: on, disabled: id !== 'lightning' && !on }), label }));

    return el('form', {
      class: 'setup',
      onSubmit: busy(async () => {
        if (!known) await app.openShop(name.value);
        const res = await app.publishListing({
          title: title.value, price: price.value, currency: currency.value, location: area.value, delivery: delivery.value,
          category: category.value, condition: condition.value, quantity: Number(qty.value || 1), description: about.value, terms: terms.value,
          accepts: coins.filter((c) => c.box.checked).map((c) => c.id), images: await photo.images(),
        });
        app.setCounterItem(res.listing.coord);
        done(res.listing);
      }),
    },
    el('h1', {}, t('sell.title')), el('p', { class: 'muted' }, t('sell.subtitle')),
    app.identity.needsPublicIdentityWarning() ? el('div', { class: 'note warn', dataset: { testid: 'public-identity-warning' } },
      el('p', {}, t('sell.publicIdentityWarn')),
      el('div', { class: 'actions' }, el('a', { class: 'btn small', href: '#/identity' }, t('identity.addSeparateBtn')),
        el('button', { type: 'button', class: 'small', onClick: async (e) => { await app.identity.dismissPublicIdentityWarning(); e.target.closest('.note').remove(); } }, t('sell.warnOk')))) : null,
    photo.node,
    el('label', {}, t('sell.titleLabel'), title),
    el('div', { class: 'price-row' }, el('label', {}, t('sell.priceLabel'), price), el('label', {}, t('sell.currencyLabel'), currency)),
    known ? null : el('label', {}, t('setup.name'), name),
    el('label', {}, t('sell.deliveryLabel'), delivery),
    extra,
    el('details', { class: 'disclosure' }, el('summary', {}, t('sell.moreOptions')),
      el('div', { class: 'two' }, el('label', {}, t('sell.qtyLabel'), qty), el('label', {}, t('sell.conditionLabel'), condition)),
      el('label', {}, t('sell.categoryLabel'), category),
      el('label', {}, t('sell.descriptionLabel'), about),
      el('div', {}, ...coins.map((c) => el('label', { class: 'inline' }, c.box, c.label)))),
    el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'publish-listing-btn' } }, t('sell.publishBtn')),
    el('p', { class: 'small muted' }, t('sell.rules')),
    known ? null : el('p', { class: 'small' }, el('a', { href: '#/identity' }, t('setup.haveNostr'))));
  }

  function done(l) {
    clear(container);
    const rec = app.identity.getActiveRecord();
    container.append(...[
      el('div', { class: 'setup', dataset: { testid: 'listing-live-panel' } },
        el('h1', {}, t('sell.published')),
        el('p', {}, `${l.title}, ${listingPrice(l)}`),
        el('a', { class: 'btn primary big', href: '#/inperson', dataset: { testid: 'go-counter' } }, app.hasLightning() ? t('sell.showCode') : t('sell.nextWallet')),
        el('a', { class: 'btn', href: `#item/${encodeListingNaddr(l, app.settings.relays)}` }, t('sell.seePage'))),
      rec && !rec.backedUp && rec.type === 'local' ? el('div', { class: 'panel', dataset: { testid: 'backup-prompt' } },
        el('h2', {}, t('sell.backupPromptTitle')), el('p', { class: 'muted' }, t('sell.backupPromptBody')),
        el('a', { class: 'btn', href: '#/identity' }, t('sell.goBackup'))) : null,
    ].filter(Boolean));
    window.scrollTo(0, 0);
  }

  clear(container);
  container.append(form());
  return () => {};
}
