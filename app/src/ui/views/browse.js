// Browse, search, filter by category/area/"near me", WoT vs All (includes newcomers),
// saved items, and streaming multi-relay updates.
import { el, clear } from '../dom.js';
import { t } from '../../i18n/en.js';
import { CATEGORIES, isSafeImageUrl } from '../../domain/rules.js';
import { encodeListingNaddr } from '../../domain/listing.js';
import { filterListingsForFeed } from '../../domain/trust.js';
import { formatSats, formatCentsToFiat, CURRENCIES } from '../../core/money.js';

export function renderBrowseView(container, app) {
  let query = '';
  let category = '';
  let areaQuery = '';
  let scope = 'all'; // 'all' | 'wot' | 'saved'
  let destroyed = false;

  const cleanup = () => {
    destroyed = true;
    unsub();
  };

  function formatListingPrice(l) {
    if (l.currency === 'SATS') return formatSats(l.priceUnits);
    if (CURRENCIES[l.currency]?.kind === 'fiat') return formatCentsToFiat(l.priceUnits, l.currency);
    return `${l.priceRaw} ${l.currency}`;
  }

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
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }

  function renderCards(grid) {
    clear(grid);
    const items = filteredListings();
    if (!items.length) {
      grid.appendChild(el('div', { class: 'panel stack', style: 'grid-column:1/-1' },
        el('p', {}, t('browse.empty')),
        el('div', { class: 'actions' },
          el('a', { class: 'btn primary', href: '#/sell' }, t('browse.sellPrompt')),
          el('a', { class: 'btn', href: '#/inperson' }, t('nav.inperson'))
        )
      ));
      return;
    }

    for (const l of items) {
      const naddr = encodeListingNaddr(l, app.settings.relays);
      const cover = el('div', { class: 'cover' });
      if (l.images.length && isSafeImageUrl(l.images[0].url)) {
        const img = el('img', { src: l.images[0].url, alt: l.title, loading: 'lazy', referrerpolicy: 'no-referrer' });
        img.addEventListener('error', () => img.replaceWith(el('span', { class: 'small' }, t('browse.noPhoto'))));
        cover.appendChild(img);
      } else {
        cover.appendChild(el('span', { class: 'small' }, t('browse.noPhoto')));
      }

      const sellerName = app.profiles.get(l.pubkey)?.name || 'Seller';
      const card = el('a', { class: 'card', href: `#item/${naddr}`, dataset: { testid: 'listing-card' } },
        cover,
        el('div', { class: 'body' },
          el('div', { class: 'price' }, formatListingPrice(l)),
          el('div', { class: 'title' }, l.title),
          el('div', { class: 'small muted' }, [l.location || l.delivery, sellerName].filter(Boolean).join(' · ')),
          l.status === 'sold' ? el('span', { class: 'pill sold' }, t('item.soldBadge')) : null
        )
      );
      grid.appendChild(card);
    }
  }

  clear(container);
  const grid = el('div', { class: 'grid', dataset: { testid: 'browse-grid' } });

  const searchInput = el('input', {
    type: 'search',
    placeholder: t('browse.searchPlaceholder'),
    'aria-label': t('browse.searchPlaceholder'),
    value: query,
    onInput: (e) => { query = e.target.value; renderCards(grid); },
  });
  const areaInput = el('input', {
    type: 'text',
    placeholder: t('browse.nearMePlaceholder'),
    'aria-label': 'Filter by town or area',
    value: areaQuery,
    onInput: (e) => { areaQuery = e.target.value; renderCards(grid); },
  });
  const catSelect = el('select', {
    'aria-label': 'Category',
    onChange: (e) => { category = e.target.value; renderCards(grid); },
  },
    el('option', { value: '' }, t('browse.allCategories')),
    ...CATEGORIES.map((c) => el('option', { value: c }, c))
  );
  const scopeSelect = el('select', {
    'aria-label': 'Seller network filter',
    onChange: (e) => { scope = e.target.value; renderCards(grid); },
  },
    el('option', { value: 'all' }, t('browse.filterAll')),
    el('option', { value: 'wot' }, t('browse.filterWot')),
    el('option', { value: 'saved' }, t('browse.filterSaved'))
  );

  const openRelays = app.pool.getStatus().filter((r) => r.state === 'open').length;

  container.append(
    el('div', { class: 'row between' },
      el('h1', {}, t('browse.title')),
      el('a', { class: 'btn primary', href: '#/inperson' }, t('nav.inperson'))
    ),
    el('div', { class: 'panel stack' },
      searchInput,
      el('div', { class: 'two' },
        areaInput,
        catSelect
      ),
      el('div', { class: 'row between' },
        scopeSelect,
        el('span', { class: 'small muted' }, `${openRelays}/${app.settings.relays.length} relays connected`)
      )
    ),
    grid
  );

  renderCards(grid);

  const unsub = app.subscribeChange((reason) => {
    if (destroyed) return;
    if (reason === 'listing' || reason === 'profile' || reason === 'eose' || reason === 'muted' || reason === 'saved') {
      renderCards(grid);
    }
  });

  return cleanup;
}
