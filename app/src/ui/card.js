// One listing in a grid: on the front page, in a shop, or under another item from the same seller.
import { el } from './dom.js';
import { t } from '../i18n/en.js';
import { isSafeImageUrl } from '../domain/rules.js';
import { encodeListingNaddr } from '../domain/listing.js';
import { listingPrice } from './price.js';
import { avatar } from './avatar.js';
import { mediaSrc } from '../core/host.js';

export const sellerName = (app, pubkey) => app.profiles.get(pubkey)?.name || app.identity.recordFor(pubkey)?.name || '';

/** `inShop` leaves out the seller's name, which is already at the top. */
export function listingCard(app, l, { inShop = false } = {}) {
  const cover = el('div', { class: 'cover' });
  const none = () => el('span', { class: 'small' }, t('browse.noPhoto'));
  if (l.images.length && isSafeImageUrl(l.images[0].url)) {
    const img = el('img', { src: mediaSrc(l.images[0].url), alt: l.title, loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(none()));
    cover.append(img);
  } else cover.append(none());
  return el('a', { class: 'card', href: `#item/${encodeListingNaddr(l, app.markets.hints(l))}`, dataset: { testid: 'listing-card' } },
    cover,
    el('div', { class: 'body' },
      el('div', { class: 'price' }, listingPrice(l)),
      el('div', { class: 'title' }, l.title),
      el('div', { class: 'small muted' }, [l.location || t(`sell.${l.delivery}`), inShop ? '' : sellerName(app, l.pubkey) || t('shop.seller')].filter(Boolean).join(' · ')),
      l.status === 'sold' ? el('span', { class: 'pill sold' }, t('item.soldBadge')) : null));
}

/** Stands in for the rest of a shop on the front page, so one busy seller can't fill it. */
export function shopCard(app, pubkey, hidden) {
  const name = sellerName(app, pubkey) || t('shop.seller');
  return el('a', { class: 'card shop-card', href: app.shopHash(pubkey), dataset: { testid: 'shop-card' } },
    avatar(app, { pubkey }, 'lg'), el('strong', {}, t('shop.moreFrom', { name })), el('span', { class: 'small muted' }, t('shop.moreCount', { n: hidden })));
}
