// Browse, search, filter by category/area/"near me", WoT vs All (includes newcomers),
// saved items, and streaming multi-relay updates.
import { el, clear } from '../dom.js';
import { listingPrice } from '../price.js';
import { t } from '../../i18n/en.js';
import { CATEGORIES, isSafeImageUrl } from '../../domain/rules.js';
import { encodeListingNaddr, splitByMarket } from '../../domain/listing.js';
import { filterListingsForFeed } from '../../domain/trust.js';

export function renderBrowseView(container, app) {
  let query = '';
  let category = '';
  let areaQuery = '';
  let scope = 'all'; // 'all' | 'wot' | 'saved'
  let destroyed = false;
  let drawTimer = null;
  let waited = false; // relays that never answer don't keep the page saying it is looking
  const settled = () => waited || app.feedSettled;
  const waitTimer = setTimeout(() => { waited = true; render(); }, 5000);

  const cleanup = () => {
    destroyed = true;
    clearTimeout(waitTimer);
    unsub();
  };

  function filteredListings() {
    const base = [...app.listings.values()].filter((l) => l.status !== 'paused' && l.visibility !== 'hidden');
    let list = filterListingsForFeed(base, {
      mutedPubkeys: app.mutedPubkeys,
      modListBlockedPubkeys: app.modListBlocked,
      myFollows: app.myFollows,
      wotOnly: scope === 'wot',
      minPowForStrangers: app.settings.minPowForStrangers,
    });
    if (scope === 'saved') {
      list = list.filter((l) => app.savedCoords.has(l.coord));
    }
    if (category) {
      list = list.filter((l) => l.category === category || l.categories.includes(category));
    }
    if (areaQuery.trim()) {
      const aq = areaQuery.trim().toLowerCase();
      list = list.filter((l) => (l.location || '').toLowerCase().includes(aq));
    }
    if (query.trim()) {
      const q = query.trim().toLowerCase();
      list = list.filter((l) =>
        l.title.toLowerCase().includes(q)
        || l.summary.toLowerCase().includes(q)
        || l.description.toLowerCase().includes(q)
        || l.location.toLowerCase().includes(q)
        || l.categories.some((c) => c.includes(q))
      );
    }
    return list;
  }

  function listingCard(l) {
    const cover = el('div', { class: 'cover' });
    if (l.images.length && isSafeImageUrl(l.images[0].url)) {
      const img = el('img', { src: l.images[0].url, alt: l.title, loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => img.replaceWith(el('span', { class: 'small' }, t('browse.noPhoto'))));
      cover.appendChild(img);
    } else {
      cover.appendChild(el('span', { class: 'small' }, t('browse.noPhoto')));
    }
    const sellerName = app.profiles.get(l.pubkey)?.name || 'Seller';
    return el('a', { class: 'card', href: `#item/${encodeListingNaddr(l, app.settings.relays)}`, dataset: { testid: 'listing-card' } },
      cover,
      el('div', { class: 'body' },
        el('div', { class: 'price' }, listingPrice(l)),
        el('div', { class: 'title' }, l.title),
        el('div', { class: 'small muted' }, [l.location || t(`sell.${l.delivery}`), sellerName].filter(Boolean).join(' · ')),
        l.status === 'sold' ? el('span', { class: 'pill sold' }, t('item.soldBadge')) : null
      )
    );
  }

  /** Freeman Market first, then the rest of Nostr under its own heading. Same filters for both. */
  function render() {
    const { ours, others } = splitByMarket(filteredListings());
    const narrowed = Boolean(query.trim() || areaQuery.trim() || category || scope !== 'all');
    grid.replaceChildren(...ours.map(listingCard));
    if (!ours.length && !(narrowed && others.length)) {
      const looking = !narrowed && !settled();
      grid.append(el('div', { class: 'panel stack grid-full', dataset: { testid: 'browse-empty' } },
        el('p', { role: 'status' }, t(narrowed ? 'browse.noMatch' : looking ? 'browse.looking' : 'browse.empty')),
        narrowed || looking ? null : el('div', { class: 'actions' },
          el('a', { class: 'btn primary', href: '#/sell' }, t('browse.sellPrompt')))));
    }
    more.classList.toggle('hidden', !others.length);
    moreGrid.replaceChildren(...others.map(listingCard));
  }

  clear(container);
  const grid = el('div', { class: 'grid', dataset: { testid: 'browse-grid' } });
  const moreGrid = el('div', { class: 'grid' });
  const more = el('section', { class: 'hidden', dataset: { testid: 'browse-more' } },
    el('h2', {}, t('browse.more')), el('p', { class: 'small muted' }, t('browse.moreNote')), moreGrid);

  const searchInput = el('input', {
    type: 'search',
    placeholder: t('browse.searchPlaceholder'),
    'aria-label': t('browse.searchPlaceholder'),
    value: query,
    onInput: (e) => { query = e.target.value; render(); },
  });
  const areaInput = el('input', {
    type: 'text',
    placeholder: t('browse.nearMePlaceholder'),
    'aria-label': 'Filter by town or area',
    value: areaQuery,
    onInput: (e) => { areaQuery = e.target.value; render(); },
  });
  const catSelect = el('select', {
    'aria-label': 'Category',
    onChange: (e) => { category = e.target.value; render(); },
  },
    el('option', { value: '' }, t('browse.allCategories')),
    ...CATEGORIES.map((c) => el('option', { value: c }, c))
  );
  const scopeSelect = el('select', {
    'aria-label': 'Seller network filter',
    onChange: (e) => { scope = e.target.value; render(); },
  },
    el('option', { value: 'all' }, t('browse.filterAll')),
    el('option', { value: 'wot' }, t('browse.filterWot')),
    el('option', { value: 'saved' }, t('browse.filterSaved'))
  );

  const filters = el('details', { class: 'disclosure' }, el('summary', {}, t('browse.filters')), el('div', { class: 'two' }, areaInput, catSelect), scopeSelect);
  const visitor = !app.identity.isSignedInForWriting();

  container.append(...[
    visitor ? el('section', { class: 'hero-band' },
      el('img', { src: './assets/hand.webp', alt: '', width: '600', height: '600' }),
      el('div', {},
        el('h1', {}, t('browse.heroTitle')),
        el('p', {}, t('browse.heroBody')),
        el('a', { class: 'btn big', href: '#/inperson', dataset: { testid: 'hero-sell' } }, t('browse.heroSell')))) : null,
    visitor ? el('h2', {}, t('browse.title')) : el('h1', {}, t('browse.title')),
    searchInput, filters, grid, more,
  ].filter(Boolean));

  render();

  const unsub = app.subscribeChange((reason) => {
    if (destroyed) return;
    if (reason === 'listing' || reason === 'profile' || reason === 'eose' || reason === 'muted' || reason === 'saved') {
      if (!drawTimer) drawTimer = setTimeout(() => { drawTimer = null; if (!destroyed) render(); }, 250);
    }
  });

  return cleanup;
}
