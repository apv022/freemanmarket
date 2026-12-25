// My listings: everything the account in use is selling, from here and from any Nostr app it was listed with.
// Switching accounts switches the list.
import { el, clear, slot, showToast } from '../dom.js';
import { col, art } from '../layout.js';
import { t } from '../../i18n/en.js';
import { accountPicker } from '../account.js';
import { elsewhere, whose } from '../switch.js';
import { listingPrice } from '../price.js';
import { encodeListingNaddr } from '../../domain/listing.js';
import { isSafeImageUrl } from '../../domain/rules.js';
import { CURRENCIES } from '../../core/money.js';
import { mediaSrc } from '../../core/host.js';
import { whereLine } from '../places.js';

const MANY = 6; // up to here every button is in view. Past it, rows fold up and there's a search box
const PAGE = 40;

export function renderListingsView(container, app) {
  let gone = false;
  let state = 'looking'; // 'looking' | 'done' | 'missed'
  let asking = '';       // the listing whose "take down?" is open
  let opened = '';       // with many, the one whose buttons are out
  let query = '';
  let which = 'all';     // 'all' | 'active' | 'gone'
  let shown = PAGE;
  let who = app.activeKey;
  const change = new Map(); // coord -> { by, timer }: taps on + and - that haven't gone out yet

  clear(container);
  const root = slot();
  const list = slot({ class: 'stack rows', dataset: { testid: 'my-listings' } });
  const line = slot({ role: 'status' });
  const tools = slot({ class: 'stack list-tools' });
  const more = slot({ class: 'shop-more' });
  container.append(root);

  async function look() {
    state = 'looking';
    draw();
    try {
      await app.fetchMyListings();
      state = app.pool.getStatus().some((r) => r.state === 'open') ? 'done' : 'missed';
    } catch { state = 'missed'; }
    draw();
  }

  const job = (fn) => async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await fn(); } catch (err) { showToast(String(err?.message || t('common.failed')).replace(/^[A-Z_]+: /, ''), true); } finally { btn.disabled = false; draw(); }
  };

  // Several quick taps go out as one update. What's sent is the difference, so a sale in the same second still counts.
  function send(coord) {
    const c = change.get(coord);
    if (!c) return Promise.resolve();
    clearTimeout(c.timer);
    change.delete(coord);
    const l = app.listings.get(coord);
    return l && c.by ? app.setListingStock(l, Math.max(0, l.quantity + c.by)).catch((err) => showToast(err?.message || t('common.failed'), true)).then(draw) : Promise.resolve();
  }
  function count(l, by) {
    const c = change.get(l.coord) || { by: 0 };
    if (l.quantity + c.by + by < 0) return;
    clearTimeout(c.timer);
    change.set(l.coord, { by: c.by + by, timer: setTimeout(() => send(l.coord), 900) });
    draw();
    const mine = [...list.children].find((x) => x.dataset.coord === l.coord); // the row was redrawn: keep a keyboard user's place
    const [less, plus] = [...(mine?.querySelectorAll('.stepper button') || [])];
    (by < 0 && less && !less.disabled ? less : plus)?.focus({ preventScroll: true });
  }
  function stepper(l) {
    const n = l.quantity + (change.get(l.coord)?.by || 0);
    return el('div', { class: 'stepper', dataset: { testid: 'stock' } }, el('span', {}, t('mine.stock')),
      el('button', { type: 'button', 'aria-label': t('mine.less', { title: l.title }), disabled: n < 1, dataset: { testid: 'stock-less' }, onClick: () => count(l, -1) }, '−'),
      el('output', { dataset: { testid: 'stock-count' } }, String(n)),
      el('button', { type: 'button', 'aria-label': t('mine.moreOf', { title: l.title }), dataset: { testid: 'stock-more' }, onClick: () => count(l, 1) }, '+'));
  }

  function row(l, fold) {
    const here = `#item/${encodeListingNaddr(l, app.markets.hints(l))}`;
    const url = l.images.find((i) => isSafeImageUrl(i.url))?.url;
    const thumb = el('span', { class: 'thumb' });
    if (url) {
      const img = el('img', { src: mediaSrc(url), alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => img.remove());
      thumb.append(img);
    }
    const draft = l.kind !== 30402;
    const sold = l.status === 'sold';
    const label = draft ? t('mine.draft') : l.status === 'paused' ? t('mine.hidden') : sold ? t('item.soldBadge') : t('counter.left', { n: l.quantity + (change.get(l.coord)?.by || 0) });
    const canCode = !draft && !sold && l.status !== 'paused' && Boolean(CURRENCIES[l.currency]);
    return el('section', { class: 'panel stack mine', dataset: { testid: 'my-listing', coord: l.coord } },
      el('a', { class: 'mine-head', href: here }, thumb,
        el('span', { class: 'mine-text' },
          el('strong', {}, l.title),
          el('span', {}, listingPrice(l)), whereLine(app, l)),
        el('span', { class: sold ? 'pill sold' : 'pill', dataset: { testid: 'my-listing-state' } }, label)),
      fold ? el('button', { type: 'button', class: 'fold', 'aria-expanded': String(opened === l.coord), dataset: { testid: 'manage-listing' }, onClick: () => { opened = opened === l.coord ? '' : l.coord; asking = ''; draw(); } }, t('mine.manage')) : null,
      fold && opened !== l.coord ? null : asking === l.coord
        ? el('div', { class: 'note warn stack', dataset: { testid: 'take-down-ask' } }, el('p', {}, t('mine.downAsk', { title: l.title })),
          el('div', { class: 'pair' },
            el('button', { type: 'button', class: 'danger', dataset: { testid: 'take-down-yes' }, onClick: job(async () => { const { ok } = await app.takeDownListing(l); asking = ''; showToast(t(ok ? 'mine.downDone' : 'mine.downLater')); }) }, t('mine.downYes')),
            el('button', { type: 'button', onClick: () => { asking = ''; draw(); } }, t('mine.keep'))))
        : [canCode ? el('a', { class: 'btn primary', href: '#/inperson', dataset: { testid: 'my-code' }, onClick: () => app.setCounterItem(l.coord) }, t('mine.code')) : null,
          !draft && l.status === 'active' && (l.quantity > 1 || fold || change.has(l.coord)) ? stepper(l) : null,
          el('div', { class: 'pair wrap' },
            el('a', { class: 'btn', href: `#/edit/${encodeURIComponent(l.coord)}`, dataset: { testid: 'edit-listing' } }, t('mine.edit')),
            draft ? null : el('a', { class: 'btn', href: `#/sell/copy/${encodeURIComponent(l.coord)}`, dataset: { testid: 'copy-listing' } }, t('mine.copy')),
            draft ? null : el('button', { type: 'button', dataset: { testid: 'mark-sold' }, onClick: job(() => app.setListingStock(l, sold || l.status === 'paused' ? Math.max(1, l.quantity) : 0)) }, t(sold || l.status === 'paused' ? 'mine.relist' : 'mine.sold')),
            el('button', { type: 'button', dataset: { testid: 'take-down' }, onClick: () => { asking = l.coord; draw(); } }, t('mine.down')))]);
  }

  const others = () => app.elsewhere((k) => [...app.listings.values()].filter((l) => l.pubkey === k).length);

  /** Never just blank: say whose list this is, and how to get to the other one. */
  function nothing() {
    const picker = slot();
    return el('section', { class: 'panel stack', dataset: { testid: 'no-listings' } },
      el('strong', {}, t('mine.none', { name: app.identity.getActiveRecord()?.name || '' })),
      ...elsewhere(app, others(), (name, n) => t(n === 1 ? 'mine.otherOne' : 'mine.others', { name, n })),
      el('p', { class: 'muted' }, t('mine.elsewhere')),
      el('button', { type: 'button', dataset: { testid: 'bring-account' }, onClick: (e) => { e.currentTarget.remove(); picker.show('bring', () => accountPicker(app, { onDone: look, screen: 'bring' })); } }, t('mine.bring')),
      picker);
  }

  function draw() {
    if (gone) return;
    if (who !== app.activeKey) { // somebody else's list now: start it from the top
      who = app.activeKey;
      [asking, opened, query, which, shown] = ['', '', '', 'all', PAGE];
      tools.show('', () => null);
    }
    const mine = app.myListings();
    if (!app.myPubkeys().length) {
      root.show('who', () => el('div', { class: 'setup split even' }, art(), col('', el('h1', {}, t('mine.title')), el('p', { class: 'muted' }, t('mine.signIn')), accountPicker(app, { onDone: look }))));
      return;
    }
    const active = app.identity.getActiveRecord();
    const live = active ? app.shopListings(active.pubkey).length : 0;
    root.show(['list', active?.pubkey, active?.name, app.myPubkeys().length, live > 0], () => [el('div', { class: 'page-head' }, el('h1', {}, t('mine.title')), whose(app, 'mine.as'),
      el('div', { class: 'pair under-title' }, el('a', { class: 'btn', href: '#/sell', dataset: { testid: 'add-listing' } }, t('mine.add')), live ? el('a', { class: 'btn', href: app.shopHash(active.pubkey), dataset: { testid: 'my-shop' } }, t('mine.shop')) : null)),
      tools, line, list, more]);
    const fold = mine.length > MANY;
    const off = (l) => l.status !== 'active' || l.kind !== 30402;
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = !fold ? mine : mine.filter((l) => (which === 'all' || (which === 'gone') === off(l)) && words.every((w) => `${l.title} ${l.description} ${l.categories.join(' ')}`.toLowerCase().includes(w)));
    const page = hits.slice(0, shown);
    tools.show([fold, which], () => (fold ? [
      el('input', { type: 'search', placeholder: t('mine.search'), 'aria-label': t('mine.search'), value: query, dataset: { testid: 'mine-search' }, onInput: (e) => { query = e.target.value; shown = PAGE; draw(); } }),
      el('div', { class: 'segmented', role: 'group', 'aria-label': t('mine.show') }, ...[['all', 'mine.all'], ['active', 'mine.forSale'], ['gone', 'mine.gone']].map(([v, key]) => el('button', { type: 'button', 'aria-pressed': String(which === v), dataset: { testid: `mine-${v}` }, onClick: () => { which = v; shown = PAGE; draw(); } }, t(key))))] : null));
    more.show(hits.length - page.length, () => (hits.length > page.length ? el('button', { type: 'button', onClick: () => { shown += PAGE; draw(); } }, t('shop.showMore', { n: hits.length - page.length })) : null));
    line.show([state, mine.length], () => (state === 'looking' ? el('p', { class: 'muted small' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t(app.markets.usesNostr() ? 'mine.looking' : 'mine.lookingHere'))
      : state === 'missed' ? el('p', { class: 'muted small' }, t('mine.missed')) : null));
    list.show([who, asking, opened, fold, state === 'looking', page.length ? 0 : [active?.name, others().map((x) => [x.rec.id, x.rec.name, x.n])], page.map((l) => [l.id, change.get(l.coord)?.by || 0, app.markets.places(l).map((id) => [id, app.markets.isThere(l, id)])])], () => (page.length ? page.map((l) => row(l, fold))
      : mine.length ? el('p', { class: 'muted' }, t('mine.noneHere'))
      : state === 'looking' ? null : nothing()));
  }

  const unsub = app.subscribeChange((why) => { if (['listing', 'identity', 'profile', 'placed'].includes(why)) draw(); });
  if (app.myPubkeys().length) look(); else draw();
  return () => { gone = true; unsub(); for (const coord of [...change.keys()]) send(coord); };
}
