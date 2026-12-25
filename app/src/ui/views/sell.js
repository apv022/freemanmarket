// "Sell something yourself": one page from nothing to a live listing. A newcomer types a name, a thing and
// a price, and is standing in front of their own code a minute later.
import { el, clear, slot, showToast } from '../dom.js';
import { col, art } from '../layout.js';
import { t } from '../../i18n/en.js';
import { CATEGORIES, CONDITIONS, titled } from '../../domain/rules.js';
import { CURRENCIES, formatUnitsToDecimal } from '../../core/money.js';
import { encodeListingNaddr } from '../../domain/listing.js';
import { listingPrice } from '../price.js';
import { photoPicker } from '../photo.js';
import { dropdown } from '../select.js';
import { areaField, rememberArea } from '../area.js';
import { avatar } from '../avatar.js';
import { accountPicker } from '../account.js';
import { busy } from './inperson.js';
import { placesField, whereLine } from '../places.js';
import { NOSTR, SOL } from '../../domain/markets.js';

/**
 * `param` is for a seller with more than one thing. "copy/<listing>" fills in everything but the photos. "next/<listing>"
 * keeps only how it's sold (area, shipping, category), because the next thing has its own name and price.
 */
export function renderSellView(container, app, param = '') {
  const [how, coord = ''] = [param.split('/')[0], decodeURIComponent(param.split('/').slice(1).join('/'))];
  const like = ['copy', 'next'].includes(how) ? app.listings.get(coord) : null;
  const from = like && app.isMine(like) ? like : null;
  const start = () => { clear(container); container.append(listingForm(app, { from, copy: how === 'copy', onSaved: (l) => showLive(container, app, l) })); window.scrollTo(0, 0); };
  if (app.identity.isSignedInForWriting()) { start(); return () => {}; }
  // Whose listing is it? Ask before they fill anything in.
  clear(container);
  container.append(el('div', { class: 'setup split even' }, art(), col('', el('h1', {}, t('sell.title')), el('p', { class: 'muted' }, t('sell.subtitle')), accountPicker(app, { onDone: start }))));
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
    container.append(listingForm(app, { editing: l, onSaved: () => { showToast(t('mine.saved')); location.hash = l.pubkey === app.activeKey ? '#/listings' : `#item/${encodeListingNaddr(l, app.markets.hints(l))}`; } }));
  })().catch((err) => { if (!gone) { clear(container); container.append(el('p', { class: 'note warn' }, err.message)); } });
  return () => { gone = true; };
}

function listingForm(app, { editing: was = null, from = null, copy = false, onSaved }) {
  const base = was || from;            // how it's sold
  const same = was || (copy ? from : null); // what it is
  const input = (testid, attrs) => el('input', { type: 'text', dataset: { testid }, ...attrs });
  const sellable = !base || Boolean(CURRENCIES[base.currency]);
  // Where it goes. A copy of something starts where the first one was; anything new starts where that's least public.
  const had = base ? app.markets.places(base).filter((id) => app.markets.has(id)) : null;
  const rules = slot();
  const places = placesField(app, { value: had || app.markets.usual(), was: was ? had : null, onChange: (ids) => rules.show(ids.includes(NOSTR), () => el('p', { class: 'small muted' }, t(ids.includes(NOSTR) ? 'sell.rules' : 'sell.rulesPrivate'))) });
  const photosTo = () => { const ids = places.value; return ids.some((id) => id !== SOL) ? 'web' : ids.length ? 'sol' : ''; };
  const photo = photoPicker(app, { videos: true, to: photosTo, ...(was ? { current: was, signer: () => app.identity.signerFor(was.pubkey) } : {}) });
  const title = input('sell-title', { required: true, maxlength: '120', placeholder: t('sell.titlePlaceholder'), value: same?.title || '' });
  const price = input('sell-price', { required: true, inputmode: 'decimal', placeholder: '500', value: same && sellable ? same.priceRaw : '' });
  const currency = dropdown({ label: t('sell.currencyLabel'), testid: 'sell-currency', value: sellable ? base?.currency : undefined, options: Object.keys(CURRENCIES).map((c) => [c, c === 'SATS' ? 'sats' : c]) });
  const terms = el('textarea', { maxlength: '800', placeholder: t('sell.termsPh'), dataset: { testid: 'sell-terms' }, value: base?.terms || '' });
  const cents = base && CURRENCIES[base.currency]?.decimals;
  const shipCost = input('sell-ship-cost', { inputmode: 'decimal', placeholder: '0', value: base?.shippingCostUnits > 0n && cents !== undefined ? formatUnitsToDecimal(base.shippingCostUnits, cents, cents > 2) : '' });
  let area = null; // kept when they change their mind about shipping
  const extra = slot({ class: 'slot-stack' });
  const delivery = dropdown({ label: t('sell.deliveryLabel'), testid: 'sell-delivery', value: base?.delivery, options: ['pickup', 'shipping', 'digital'].map((m) => [m, t(`sell.${m}`)]), onChange: () => showExtra() });
  const showExtra = () => extra.show(delivery.value, () => {
    const mode = delivery.value;
    area = areaField(app, { value: area ? area.value.label : base?.location || '', geohash: area ? area.value.geohash : from?.geohash, optional: mode !== 'shipping' });
    return [mode !== 'digital' || was?.location ? area.node : null, mode === 'shipping' ? el('div', { class: 'field' }, el('label', {}, t('sell.shipCost'), ' ', el('span', { class: 'muted' }, t('common.optional')), shipCost), el('p', { class: 'small muted' }, t('sell.shipCostNote'))) : null,
      mode === 'shipping' || base?.terms ? el('label', {}, t('sell.termsLabel'), terms) : null];
  });
  showExtra();
  const qty = el('input', { type: 'number', inputmode: 'numeric', min: was ? '0' : '1', max: '100000', value: String(was?.quantity ?? 1), dataset: { testid: 'sell-qty' } });
  const category = dropdown({ label: t('sell.categoryLabel'), testid: 'sell-category', value: base?.category || 'other', options: CATEGORIES.map((c) => [c, titled(c)]) });
  const condition = dropdown({ label: t('sell.conditionLabel'), testid: 'sell-condition', value: base?.condition || 'good', options: CONDITIONS.map((c) => [c, titled(c)]) });
  const about = el('textarea', { maxlength: '5000', placeholder: t('sell.aboutPh'), dataset: { testid: 'sell-desc' }, value: same && same.description !== same.title ? same.description : '' });
  const coins = [['lightning', 'Lightning', true], ['btc', 'Bitcoin', Boolean(app.wallets.btcWatchKey)], ['xmr', 'Monero', app.wallets.xmrSubaddresses.length > 0]]
    .map(([id, label, on]) => [id, label, base ? base.accepts.includes(id) && (was || on) : on, on])
    .map(([id, label, on, can]) => ({ id, box: el('input', { type: 'checkbox', checked: on, disabled: id !== 'lightning' && !can }), label }));

  // Kept true if they switch accounts halfway: it says whose name the listing will carry.
  const as = slot();
  const sayWho = () => {
    const rec = was ? app.identity.recordFor(was.pubkey) : app.identity.getActiveRecord();
    as.show([rec?.id, rec?.name, app.myPubkeys().length], () => (rec && app.myPubkeys().length > 1 ? sellingAs(app, rec) : null));
  };
  sayWho();
  const unsub = app.subscribeChange((why) => { if (why === 'identity') { if (as.isConnected) sayWho(); else unsub(); } });

  return el('form', {
    class: 'setup split',
    onSubmit: busy(async () => {
      const where = area.value;
      const sameArea = was && where.label === was.location;
      const fields = {
        title: title.value, price: price.value, currency: currency.value, location: where.label, delivery: delivery.value,
        ...(sameArea ? {} : { geohash: where.geohash || '' }),
        category: category.value, condition: condition.value, quantity: Number(qty.value || 1), description: about.value, terms: terms.value,
        ...(delivery.value === 'shipping' ? { shippingCost: shipCost.value.trim() || '0' } : {}),
        accepts: coins.filter((c) => c.box.checked).map((c) => c.id), ...(await photo.media()),
      };
      if (!sameArea) rememberArea(app, where).catch(() => {});
      if (was) { onSaved((await app.editListing(app.listings.get(was.coord) || was, { ...fields, status: was.status === 'paused' ? 'paused' : undefined }, { places: places.value })).listing); return; }
      const res = await app.publishListing(fields, { places: places.value });
      app.setCounterItem(res.listing.coord);
      onSaved(res.listing);
    }),
  },
  el('h1', {}, t(was ? 'mine.editTitle' : 'sell.title')), el('p', { class: 'muted' }, t(was ? 'mine.editNote' : from ? (copy ? 'sell.copyNote' : 'sell.nextNote') : 'sell.subtitle')),
  sellable ? null : el('p', { class: 'note warn' }, t('mine.otherCurrency', { cur: base.currency })),
  !was && app.identity.needsPublicIdentityWarning() ? el('div', { class: 'note warn', dataset: { testid: 'public-identity-warning' } },
    el('p', {}, t('sell.publicIdentityWarn')),
    el('div', { class: 'actions' }, el('a', { class: 'btn small', href: '#/identity' }, t('identity.addSeparateBtn')),
      el('button', { type: 'button', class: 'small', onClick: async (e) => { await app.identity.dismissPublicIdentityWarning(); e.target.closest('.note').remove(); } }, t('sell.warnOk')))) : null,
  as,
  col('main', col('wide-card', photo.node, el('label', {}, t('sell.titleLabel'), title)),
    col('wide-card', el('div', { class: 'price-row' }, el('label', {}, t('sell.priceLabel'), price), currency),
      was ? el('label', {}, t('sell.qtyLabel'), qty) : null),
    col('wide-card', delivery, extra),
  el('details', { class: 'disclosure' }, el('summary', {}, t('sell.moreOptions')),
    was ? condition : el('div', { class: 'two' }, el('label', {}, t('sell.qtyLabel'), qty), condition),
    category,
    el('label', {}, t('sell.descriptionLabel'), about),
    el('div', {}, ...coins.map((c) => el('label', { class: 'inline' }, c.box, c.label))))),
  col('side', places.node,
  photo.waiting,
  el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'publish-listing-btn' } }, t(was ? 'mine.save' : 'sell.publishBtn')),
  was ? el('a', { class: 'btn', href: '#/listings' }, t('common.cancel')) : rules));
}

/** With more than one account on the phone, say whose name goes on it. */
function sellingAs(app, rec) {
  return el('p', { class: 'selling-as', dataset: { testid: 'selling-as' } }, avatar(app, rec, 'sm'), t('mine.as', { name: rec.name }));
}

function showLive(container, app, l) {
  clear(container);
  const rec = app.identity.getActiveRecord();
  container.append(...[
    el('div', { class: 'setup', dataset: { testid: 'listing-live-panel' } },
      el('h1', {}, t('sell.published')),
      el('p', {}, `${l.title}, ${listingPrice(l)}`),
      whereLine(app, l, { waiting: false }), // it has only just left
      el('a', { class: 'btn primary big', href: '#/inperson', dataset: { testid: 'go-counter' } }, app.hasLightning() ? t('sell.showCode') : t('sell.nextWallet')),
      el('a', { class: 'btn', href: `#item/${encodeListingNaddr(l, app.markets.hints(l))}` }, t('sell.seePage')),
      el('a', { class: 'btn', href: `#/sell/next/${encodeURIComponent(l.coord)}`, dataset: { testid: 'add-next' } }, t('sell.next'))),
    rec && !rec.backedUp && rec.type === 'local' ? el('div', { class: 'panel', dataset: { testid: 'backup-prompt' } },
      el('h2', {}, t('sell.backupPromptTitle')), el('p', { class: 'muted' }, t('sell.backupPromptBody')),
      el('a', { class: 'btn', href: '#/identity' }, t('sell.goBackup'))) : null,
  ].filter(Boolean));
  window.scrollTo(0, 0);
}
