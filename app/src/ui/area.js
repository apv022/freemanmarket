// Where is it? Type a town, tap one you used before, or ask for the nearest. Always a town, never a spot on a map.
import { el, slot, showToast } from './dom.js';
import { t } from '../i18n/en.js';
import { suggestBox } from './select.js';
import { iconSvg } from './shell.js';
import { fold, parseTowns, findTowns, nearestTowns, townGeohash } from '../domain/area.js';

let towns = null;
/** Fetched the first time someone needs it, and never on a buyer's page. */
function loadTowns() {
  towns = towns || fetch('./towns.txt').then((r) => { if (!r.ok) throw new Error(t('area.noList')); return r.text(); }).then((text) => {
    let names = null;
    try { names = new Intl.DisplayNames(['en'], { type: 'region' }); } catch { /* codes will do */ }
    return parseTowns(text, (c) => { try { return names?.of(c) || c; } catch { return c; } });
  }).catch((err) => { towns = null; throw err; });
  return towns;
}

export async function rememberArea(app, area) {
  if (!area.label) return;
  const old = await recentAreas(app);
  await app.store.set('areas_v1', [area, ...old.filter((a) => a.label !== area.label)].slice(0, 4));
}
const recentAreas = async (app) => { const list = await app.store.get('areas_v1'); return Array.isArray(list) ? list : []; };

/** @returns {{ node, value: { label, geohash } }}  geohash is undefined when the text hasn't been touched */
export function areaField(app, { value = '', geohash, optional = true } = {}) {
  const input = el('input', { type: 'text', maxlength: '80', placeholder: t('sell.areaPlaceholder'), value, 'aria-label': t('sell.areaLabel'), dataset: { testid: 'sell-area' } });
  const set = (label, hash) => { input.value = label; geohash = hash; };
  input.addEventListener('focus', () => loadTowns().catch(() => {}), { once: true });
  input.addEventListener('input', () => {
    geohash = '';
    const typed = fold(input.value); // typed out in full is as good as tapped
    towns?.then((list) => { const hit = list.find((x) => fold(x.label) === typed); if (hit && fold(input.value) === typed) geohash = townGeohash(hit); }, () => {});
  });
  const pop = suggestBox({ input, find: async (q) => findTowns(await loadTowns(), q), onPick: (town) => set(town.label, townGeohash(town)) });

  const near = el('button', {
    type: 'button', class: 'near', dataset: { testid: 'area-near' },
    onClick: async () => {
      near.disabled = true;
      try {
        const [list, pos] = await Promise.all([loadTowns(), here()]);
        const close = nearestTowns(list, pos.coords.latitude, pos.coords.longitude);
        if (!close.length) throw new Error(t('area.farOut'));
        set(close[0].label, townGeohash(close[0]));
        offer('near', close.map((x) => ({ label: x.label, geohash: townGeohash(x) })));
      } catch (err) { showToast(err.code === 1 ? t('area.refused') : err.code ? t('area.noFix') : err.message, true); } finally { near.disabled = false; }
    },
  }, iconSvg('place'), t('area.near'));

  const chips = slot({ class: 'chips' });
  const offer = (why, list) => chips.show([why, list], () => list.map((a) => el('button', { type: 'button', class: 'chip', dataset: { testid: `area-${why}-chip` }, onClick: () => set(a.label, a.geohash) }, a.label)));
  recentAreas(app).then((list) => offer('recent', list.filter((a) => a.label !== input.value))).catch(() => {});

  return {
    node: el('div', { class: 'field' }, el('span', { class: 'field-label', onClick: () => input.focus() }, t('sell.areaLabel'), optional ? el('span', { class: 'muted' }, ` ${t('common.optional')}`) : null),
      el('div', { class: 'with-near' }, el('div', { class: 'suggest-wrap' }, input, pop), near), chips,
      el('p', { class: 'small muted' }, t('area.note'), ' ', el('a', { href: 'https://www.geonames.org', target: '_blank', rel: 'noreferrer' }, t('area.credit')))),
    get value() { return { label: input.value.trim(), geohash }; },
  };
}

const here = () => new Promise((ok, no) => {
  if (!navigator.geolocation) { no(new Error(t('area.noFix'))); return; }
  navigator.geolocation.getCurrentPosition(ok, no, { enableHighAccuracy: false, maximumAge: 600000, timeout: 12000 });
});
