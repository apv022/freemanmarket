// A seller's shop: everything one account has for sale, on one page with one link. There is nothing to set up.
// Two things or two hundred, it is the same listings, asked for by the seller's key.
import { el, clear, slot, trustedSvg, copyText, showToast } from '../dom.js';
import { host } from '../../core/host.js';
import { t } from '../../i18n/en.js';
import { renderQrSvg } from '../../core/qr.js';
import { nip19, isHex64 } from '../../core/crypto.js';
import { normalizeRelayUrl } from '../../core/relays.js';
import { listingCard, sellerName } from '../card.js';
import { avatar } from '../avatar.js';

const MANY = 8; // from here on a search box earns its place
const PAGE = 40;

function readParam(param) {
  const raw = decodeURIComponent(param).trim();
  if (isHex64(raw)) return { pubkey: raw, relays: [] };
  const { type, data } = nip19.decode(raw);
  if (type === 'npub') return { pubkey: data, relays: [] };
  if (type === 'nprofile') return { pubkey: data.pubkey, relays: (data.relays || []).map(normalizeRelayUrl).filter(Boolean).slice(0, 4) };
  throw new Error('not a shop');
}

export function renderShopView(container, app, param) {
  clear(container);
  let who;
  try { who = readParam(param); } catch {
    container.append(el('h1', {}, t('shop.badTitle')), el('p', { class: 'note warn' }, t('shop.bad')), el('a', { class: 'btn', href: '#/' }, t('nav.browse')));
    return () => {};
  }
  const { pubkey } = who;
  let state = 'looking'; // 'looking' | 'done' | 'missed'
  let query = '';
  let qr = false;
  let shown = PAGE;
  let gone = false;

  const head = slot();
  const tools = slot();
  const line = slot({ role: 'status' });
  const grid = slot({ class: 'grid', dataset: { testid: 'shop-grid' } });
  const more = slot({ class: 'shop-more' });
  container.append(head, tools, line, grid, more);

  const url = () => `${app.linkBase()}${app.shopHash(pubkey)}`;
  /** On Sol alone, there is nothing a link could open. */
  const isOpen = () => !host.sol || app.shopListings(pubkey).some((l) => app.markets.isOpen(l));
  async function share() {
    if (!isOpen()) { showToast(t('places.onlySol'), true); return; }
    const name = sellerName(app, pubkey) || t('shop.title');
    if (navigator.share) { try { await navigator.share({ title: name, url: url() }); return; } catch (err) { if (err?.name === 'AbortError') return; } }
    await copyText(url());
  }

  async function look() {
    state = 'looking';
    draw();
    try { state = (await app.fetchShop(pubkey, who.relays)) ? 'done' : 'missed'; } catch { state = 'missed'; }
    draw();
  }

  function draw() {
    if (gone) return;
    const p = app.profiles.get(pubkey);
    const name = sellerName(app, pubkey) || t('shop.title');
    const all = app.shopListings(pubkey);
    const own = pubkey === app.activeKey && app.isMine({ pubkey });
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = all.filter((l) => { const text = `${l.title} ${l.description} ${l.categories.join(' ')}`.toLowerCase(); return words.every((w) => text.includes(w)); });

    head.show([name, p?.about, p?.picture, all.length, qr, own, app.myFollows.has(pubkey)], () => el('div', { class: 'shop-head stack' },
      el('div', { class: 'account-head' }, avatar(app, { pubkey, picture: app.identity.recordFor(pubkey)?.picture }, 'lg'),
        el('div', { class: 'account-text' }, el('h1', { dataset: { testid: 'shop-name' } }, name), all.length ? el('span', { class: 'muted' }, t(all.length === 1 ? 'shop.one' : 'shop.count', { n: all.length })) : null)),
      p?.about ? el('p', { class: 'body-text' }, p.about) : null,
      el('div', { class: 'pair' },
        el('button', { type: 'button', dataset: { testid: 'shop-share' }, onClick: share }, t('shop.share')),
        el('button', { type: 'button', 'aria-pressed': String(qr), dataset: { testid: 'shop-qr' }, onClick: () => { if (!isOpen()) { showToast(t('places.onlySol'), true); return; } qr = !qr; draw(); } }, t(qr ? 'shop.hideCode' : 'shop.code')),
        own ? el('a', { class: 'btn', href: '#/listings' }, t('mine.title')) : el('button', { type: 'button', onClick: () => app.toggleFollowSeller(pubkey) }, t(app.myFollows.has(pubkey) ? 'browse.followingSeller' : 'browse.followSeller'))),
      qr ? el('div', { class: 'stack' }, el('div', { class: 'qr-box' }, trustedSvg(renderQrSvg(url()))), el('p', { class: 'small muted center' }, t('shop.codeNote'))) : null));

    tools.show(all.length > MANY || Boolean(query), () => (all.length > MANY || query ? el('input', { type: 'search', placeholder: t('shop.search'), 'aria-label': t('shop.search'), value: query, dataset: { testid: 'shop-search' }, onInput: (e) => { query = e.target.value; shown = PAGE; draw(); } }) : null));
    line.show([state, all.length > 0, found.length > 0], () => (state === 'looking' && !all.length ? el('p', { class: 'muted' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('common.loading'))
      : !all.length ? el('div', { class: 'stack' }, el('p', { class: 'muted' }, t(state === 'missed' ? 'shop.missed' : 'shop.empty')), state === 'missed' ? el('button', { type: 'button', onClick: look }, t('common.retry')) : null)
        : !found.length ? el('p', { class: 'muted' }, t('browse.noMatch')) : null));
    const now = found.slice(0, shown);
    grid.show(now.map((l) => l.id), () => now.map((l) => listingCard(app, l, { inShop: true })));
    more.show(Math.max(0, found.length - shown), () => (found.length > shown ? el('button', { type: 'button', dataset: { testid: 'shop-more' }, onClick: () => { shown += PAGE; draw(); } }, t('shop.showMore', { n: found.length - shown })) : null));
  }

  const unsub = app.subscribeChange((why) => { if (/^(listing|profile|identity|follows|muted)$/.test(why)) draw(); });
  look();
  return () => { gone = true; unsub(); };
}
