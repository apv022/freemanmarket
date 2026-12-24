// My listings: everything you're selling, from every account on this phone and any Nostr app you listed it with.
import { el, clear, slot, showToast } from '../dom.js';
import { t } from '../../i18n/en.js';
import { accountPicker } from '../account.js';
import { listingPrice } from '../price.js';
import { encodeListingNaddr } from '../../domain/listing.js';
import { isSafeImageUrl } from '../../domain/rules.js';
import { CURRENCIES } from '../../core/money.js';

export function renderListingsView(container, app) {
  let gone = false;
  let state = 'looking'; // 'looking' | 'done' | 'missed'
  let asking = '';       // the listing whose "take down?" is open

  clear(container);
  const root = slot();
  const list = slot({ class: 'stack', dataset: { testid: 'my-listings' } });
  const line = slot({ role: 'status' });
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

  function row(l) {
    const here = `#item/${encodeListingNaddr(l, app.settings.relays)}`;
    const url = l.images.find((i) => isSafeImageUrl(i.url))?.url;
    const thumb = el('span', { class: 'thumb' });
    if (url) {
      const img = el('img', { src: url, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => img.remove());
      thumb.append(img);
    }
    const draft = l.kind !== 30402;
    const sold = l.status === 'sold';
    const label = draft ? t('mine.draft') : l.status === 'paused' ? t('mine.hidden') : sold ? t('item.soldBadge') : t('counter.left', { n: l.quantity });
    const many = app.myPubkeys().length > 1;
    const canCode = !draft && !sold && l.status !== 'paused' && Boolean(CURRENCIES[l.currency]);
    return el('section', { class: 'panel stack mine', dataset: { testid: 'my-listing', coord: l.coord } },
      el('a', { class: 'mine-head', href: here }, thumb,
        el('span', { class: 'mine-text' },
          el('strong', {}, l.title),
          el('span', {}, listingPrice(l)),
          many ? el('span', { class: 'small muted' }, t('mine.as', { name: app.identity.recordFor(l.pubkey)?.name || '' })) : null),
        el('span', { class: sold ? 'pill sold' : 'pill', dataset: { testid: 'my-listing-state' } }, label)),
      asking === l.coord
        ? el('div', { class: 'note warn stack', dataset: { testid: 'take-down-ask' } }, el('p', {}, t('mine.downAsk', { title: l.title })),
          el('div', { class: 'pair' },
            el('button', { type: 'button', class: 'danger', dataset: { testid: 'take-down-yes' }, onClick: job(async () => { const { ok } = await app.takeDownListing(l); asking = ''; showToast(t(ok ? 'mine.downDone' : 'mine.downLater')); }) }, t('mine.downYes')),
            el('button', { type: 'button', onClick: () => { asking = ''; draw(); } }, t('mine.keep'))))
        : [canCode ? el('a', { class: 'btn primary', href: '#/inperson', dataset: { testid: 'my-code' }, onClick: () => app.setCounterItem(l.coord) }, t('mine.code')) : null,
          el('div', { class: 'pair' },
            el('a', { class: 'btn', href: `#/edit/${encodeURIComponent(l.coord)}`, dataset: { testid: 'edit-listing' } }, t('mine.edit')),
            draft ? null : el('button', { type: 'button', dataset: { testid: 'mark-sold' }, onClick: job(() => app.setListingStock(l, sold || l.status === 'paused' ? Math.max(1, l.quantity) : 0)) }, t(sold || l.status === 'paused' ? 'mine.relist' : 'mine.sold')),
            el('button', { type: 'button', dataset: { testid: 'take-down' }, onClick: () => { asking = l.coord; draw(); } }, t('mine.down')))]);
  }

  /** Never just blank: say whose list this is, and how to get to the other one. */
  function nothing() {
    const picker = slot();
    return el('section', { class: 'panel stack', dataset: { testid: 'no-listings' } },
      el('strong', {}, t('mine.none', { name: app.identity.getActiveRecord()?.name || '' })),
      el('p', { class: 'muted' }, t('mine.elsewhere')),
      el('button', { type: 'button', dataset: { testid: 'bring-account' }, onClick: (e) => { e.currentTarget.remove(); picker.show('bring', () => accountPicker(app, { onDone: look, screen: 'bring' })); } }, t('mine.bring')),
      picker);
  }

  function draw() {
    if (gone) return;
    const mine = app.myListings();
    if (!app.myPubkeys().length) {
      root.show('who', () => el('div', { class: 'setup' }, el('h1', {}, t('mine.title')), el('p', { class: 'muted' }, t('mine.signIn')), accountPicker(app, { onDone: look })));
      return;
    }
    root.show('list', () => [el('h1', {}, t('mine.title')), el('a', { class: 'btn', href: '#/sell', dataset: { testid: 'add-listing' } }, t('mine.add')), line, list]);
    line.show([state, mine.length], () => (state === 'looking' ? el('p', { class: 'muted small' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('mine.looking'))
      : state === 'missed' ? el('p', { class: 'muted small' }, t('mine.missed')) : null));
    list.show([asking, state === 'looking', app.myPubkeys(), mine.map((l) => [l.id, app.identity.recordFor(l.pubkey)?.name])], () => (mine.length ? mine.map(row)
      : state === 'looking' ? null : nothing()));
  }

  const unsub = app.subscribeChange((why) => { if (['listing', 'identity', 'profile'].includes(why)) draw(); });
  if (app.myPubkeys().length) look(); else draw();
  return () => { gone = true; unsub(); };
}
