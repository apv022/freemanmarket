// "Sell something yourself": one page from nothing to a live listing. A newcomer types a name, a thing and
// a price, and is standing in front of their own code a minute later.
import { el, clear, slot, showToast } from '../dom.js';
import { t } from '../../i18n/en.js';
import { CATEGORIES, CONDITIONS, isSafeImageUrl } from '../../domain/rules.js';
import { CURRENCIES } from '../../core/money.js';
import { encodeListingNaddr } from '../../domain/listing.js';
import { listingPrice } from '../price.js';
import { photoPicker } from '../photo.js';
import { accountPicker } from '../account.js';
import { busy } from './inperson.js';

export function renderSellView(container, app) {
  const start = () => { clear(container); container.append(listingForm(app, { onSaved: (l) => showLive(container, app, l) })); window.scrollTo(0, 0); };
  if (app.identity.isSignedInForWriting()) { start(); return () => {}; }
  // Whose listing is it? Ask before they fill anything in.
  clear(container);
  container.append(el('div', { class: 'setup' }, el('h1', {}, t('sell.title')), el('p', { class: 'muted' }, t('sell.subtitle')), accountPicker(app, { onDone: start })));
  return () => {};
}

/** The same form, filled in, for one of your own listings. */
export function renderEditView(container, app, coord) {
  let gone = false;
  clear(container);
  container.append(el('p', { class: 'muted' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('common.loading')));
  (async () => {
    const [kind, pubkey, ...d] = coord.split(':');
    const l = app.listings.get(coord) || await app.fetchListingByCoord({ kind: Number(kind), pubkey, d: d.join(':') });
    if (gone) return;
    clear(container);
    if (!app.isMine(l)) {
      container.append(el('h1', {}, t('mine.editTitle')), el('p', { class: 'note warn' }, t('mine.notYours')), el('a', { class: 'btn', href: '#/listings' }, t('mine.title')));
      return;
    }
    container.append(listingForm(app, { editing: l, onSaved: () => { showToast(t('mine.saved')); location.hash = '#/listings'; } }));
  })().catch((err) => { if (!gone) { clear(container); container.append(el('p', { class: 'note warn' }, err.message)); } });
  return () => { gone = true; };
}

function listingForm(app, { editing: was = null, onSaved }) {
  const input = (testid, attrs) => el('input', { type: 'text', dataset: { testid }, ...attrs });
  const sellable = !was || Boolean(CURRENCIES[was.currency]);
  const photo = photoPicker(app, was?.images.find((i) => isSafeImageUrl(i.url))?.url || '');
  const title = input('sell-title', { required: true, maxlength: '120', placeholder: t('sell.titlePlaceholder'), value: was?.title || '' });
  const price = input('sell-price', { required: true, inputmode: 'decimal', placeholder: '500', value: was && sellable ? was.priceRaw : '' });
  const currency = el('select', { dataset: { testid: 'sell-currency' } }, ...Object.keys(CURRENCIES).map((c) => el('option', { value: c, selected: c === was?.currency }, c === 'SATS' ? 'sats' : c)));
  const terms = el('textarea', { maxlength: '800', placeholder: t('sell.termsPh'), dataset: { testid: 'sell-terms' }, value: was?.terms || '' });
  const area = input('sell-area', { maxlength: '80', placeholder: t('sell.areaPlaceholder'), value: was?.location || '' });
  const extra = slot({ class: 'slot-stack' });
  const delivery = el('select', { dataset: { testid: 'sell-delivery' }, onChange: () => showExtra() },
    ...['pickup', 'shipping', 'digital'].map((m) => el('option', { value: m, selected: m === was?.delivery }, t(`sell.${m}`))));
  const showExtra = () => extra.show(delivery.value, () => (delivery.value === 'shipping' || was?.location || was?.terms
    ? [el('label', {}, t('sell.areaLabel'), area), el('label', {}, t('sell.termsLabel'), terms)] : null));
  showExtra();
  const qty = el('input', { type: 'number', inputmode: 'numeric', min: was ? '0' : '1', max: '100000', value: String(was?.quantity ?? 1), dataset: { testid: 'sell-qty' } });
  const category = el('select', {}, ...CATEGORIES.map((c) => el('option', { value: c, selected: c === (was?.category || 'other') }, c)));
  const condition = el('select', {}, ...CONDITIONS.map((c) => el('option', { value: c, selected: c === (was?.condition || 'good') }, c)));
  const about = el('textarea', { maxlength: '5000', placeholder: t('sell.aboutPh'), dataset: { testid: 'sell-desc' }, value: was && was.description !== was.title ? was.description : '' });
  const coins = [['lightning', 'Lightning', true], ['btc', 'Bitcoin', Boolean(app.wallets.btcWatchKey)], ['xmr', 'Monero', app.wallets.xmrSubaddresses.length > 0]]
    .map(([id, label, on]) => [id, label, was ? was.accepts.includes(id) : on, on])
    .map(([id, label, on, can]) => ({ id, box: el('input', { type: 'checkbox', checked: on, disabled: id !== 'lightning' && !can }), label }));

  return el('form', {
    class: 'setup',
    onSubmit: busy(async () => {
      const fields = {
        title: title.value, price: price.value, currency: currency.value, location: area.value, delivery: delivery.value,
        category: category.value, condition: condition.value, quantity: Number(qty.value || 1), description: about.value, terms: terms.value,
        accepts: coins.filter((c) => c.box.checked).map((c) => c.id), images: await photo.images(),
      };
      if (was) { onSaved((await app.editListing(app.listings.get(was.coord) || was, { ...fields, status: was.status === 'paused' ? 'paused' : undefined })).listing); return; }
      const res = await app.publishListing(fields);
      app.setCounterItem(res.listing.coord);
      onSaved(res.listing);
    }),
  },
  el('h1', {}, t(was ? 'mine.editTitle' : 'sell.title')), el('p', { class: 'muted' }, t(was ? 'mine.editNote' : 'sell.subtitle')),
  sellable ? null : el('p', { class: 'note warn' }, t('mine.otherCurrency', { cur: was.currency })),
  !was && app.identity.needsPublicIdentityWarning() ? el('div', { class: 'note warn', dataset: { testid: 'public-identity-warning' } },
    el('p', {}, t('sell.publicIdentityWarn')),
    el('div', { class: 'actions' }, el('a', { class: 'btn small', href: '#/identity' }, t('identity.addSeparateBtn')),
      el('button', { type: 'button', class: 'small', onClick: async (e) => { await app.identity.dismissPublicIdentityWarning(); e.target.closest('.note').remove(); } }, t('sell.warnOk')))) : null,
  photo.node,
  el('label', {}, t('sell.titleLabel'), title),
  el('div', { class: 'price-row' }, el('label', {}, t('sell.priceLabel'), price), el('label', {}, t('sell.currencyLabel'), currency)),
  was ? el('label', {}, t('sell.qtyLabel'), qty) : null,
  el('label', {}, t('sell.deliveryLabel'), delivery),
  extra,
  el('details', { class: 'disclosure' }, el('summary', {}, t('sell.moreOptions')),
    was ? el('label', {}, t('sell.conditionLabel'), condition)
    : el('div', { class: 'two' }, el('label', {}, t('sell.qtyLabel'), qty), el('label', {}, t('sell.conditionLabel'), condition)),
    el('label', {}, t('sell.categoryLabel'), category),
    el('label', {}, t('sell.descriptionLabel'), about),
    el('div', {}, ...coins.map((c) => el('label', { class: 'inline' }, c.box, c.label)))),
  el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'publish-listing-btn' } }, t(was ? 'mine.save' : 'sell.publishBtn')),
  was ? el('a', { class: 'btn', href: '#/listings' }, t('common.cancel')) : el('p', { class: 'small muted' }, t('sell.rules')));
}

function showLive(container, app, l) {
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
