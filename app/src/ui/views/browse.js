// Browse, search, filter by category/area/"near me", WoT vs All (includes newcomers),
// saved items, and streaming multi-relay updates.
import { host } from '../../core/host.js';
import { el, clear, slot } from '../dom.js';
import { listingCard, shopCard } from '../card.js';
import { t } from '../../i18n/en.js';
import { CATEGORIES, titled } from '../../domain/rules.js';
import { splitByMarket } from '../../domain/listing.js';
import { dropdown } from '../select.js';
import { filterListingsForFeed } from '../../domain/trust.js';
import { marketSwitch } from '../places.js';
import { NOSTR, SOL } from '../../domain/markets.js';

const EACH = 4; // places one seller gets on the front page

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
    const market = app.markets.current;
    const base = [...app.listings.values()].filter((l) => l.status !== 'paused' && l.visibility !== 'hidden' && app.markets.shows(l, market));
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

  /**
   * This is a market of small sellers, so on the front page nobody gets more than a few places in a row. Someone with
   * more has a card that opens their shop. Searching or filtering shows everything.
   */
  function cards(list, narrowed) {
    if (narrowed) return list.map((l) => listingCard(app, l));
    const total = new Map();
    for (const l of list) total.set(l.pubkey, (total.get(l.pubkey) || 0) + 1);
    const used = new Map();
    return list.flatMap((l) => {
      const all = total.get(l.pubkey);
      const n = (used.get(l.pubkey) || 0) + 1;
      used.set(l.pubkey, n);
      if (all <= EACH || n < EACH) return listingCard(app, l);
      return n === EACH ? shopCard(app, l.pubkey, all - EACH + 1) : [];
    });
  }

  /** Freeman Market first, then the rest of Nostr under its own heading. Same filters for both. */
  function render() {
    const market = app.markets.current;
    const found = splitByMarket(filteredListings());
    // Only the open market has strangers in it to put further down.
    const { ours, others } = market === NOSTR ? found : { ours: [...found.ours, ...found.others], others: [] };
    switcher.show([app.markets.list(), market, app.settings.relayInfo], () => marketSwitch(app));
    const narrowed = Boolean(query.trim() || areaQuery.trim() || category || scope !== 'all');
    grid.replaceChildren(...cards(ours, narrowed));
    if (!ours.length && !(narrowed && others.length)) {
      const looking = !narrowed && !settled();
      grid.append(el('div', { class: 'panel stack grid-full', dataset: { testid: 'browse-empty' } },
        el('p', { role: 'status' }, t(narrowed ? 'browse.noMatch' : looking ? 'browse.looking' : market === SOL ? 'market.solEmpty' : market === NOSTR ? 'browse.empty' : 'market.groupEmpty')),
        narrowed || looking ? null : el('div', { class: 'actions' },
          el('a', { class: 'btn primary', href: '#/sell' }, t('browse.sellPrompt')),
          market === NOSTR ? null : el('button', { type: 'button', dataset: { testid: 'see-nostr' }, onClick: () => app.lookAt(NOSTR) }, t('market.seeNostr')))));
    }
    more.classList.toggle('hidden', !others.length);
    moreGrid.replaceChildren(...cards(others, narrowed));
  }

  clear(container);
  const switcher = slot();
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
    value: areaQuery,
    onInput: (e) => { areaQuery = e.target.value; render(); },
  });
  const catSelect = dropdown({
    label: t('sell.categoryLabel'), testid: 'filter-category', options: [['', t('browse.allCategories')], ...CATEGORIES.map((c) => [c, titled(c)])],
    onChange: (v) => { category = v; render(); },
  });
  const scopeSelect = dropdown({
    label: t('browse.scope'), testid: 'filter-scope', options: [['all', t('browse.filterAll')], ['wot', t('browse.filterWot')], ['saved', t('browse.filterSaved')]],
    onChange: (v) => { scope = v; render(); },
  });

  const filters = el('details', { class: 'disclosure' }, el('summary', {}, t('browse.filters')), el('div', { class: 'two' }, el('label', { class: 'field' }, t('browse.area'), areaInput), catSelect), scopeSelect);
  const visitor = !app.identity.isSignedInForWriting();

  container.append(...[
    visitor && host.sol ? switcher : null, // whose things these are comes first there
    visitor ? el('section', { class: 'hero-band' },
      el('img', { src: './assets/hand.webp', alt: '', width: '600', height: '600' }),
      el('div', {},
        el('h1', {}, t('browse.heroTitle')),
        el('p', {}, t('browse.heroBody')),
        el('a', { class: 'btn big', href: '#/inperson', dataset: { testid: 'hero-sell' } }, t('browse.heroSell')))) : null,
    visitor ? el('h2', {}, t('browse.title')) : el('h1', {}, t('browse.title')),
    visitor && host.sol ? null : switcher, el('div', { class: 'browse-tools' }, searchInput, filters), grid, more,
  ].filter(Boolean));

  render();

  const unsub = app.subscribeChange((reason) => {
    if (destroyed) return;
    if (reason === 'market' || reason === 'settings') { render(); return; }
    if (reason === 'listing' || reason === 'profile' || reason === 'eose' || reason === 'muted' || reason === 'saved' || reason === 'identity') {
      if (!drawTimer) drawTimer = setTimeout(() => { drawTimer = null; if (!destroyed) render(); }, 250);
    }
  });

  return cleanup;
}
