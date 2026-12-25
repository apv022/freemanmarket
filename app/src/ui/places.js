// Which market you're looking at, and where a listing goes. Two different things, so they are two different controls:
// the first one only changes what you see.
import { el, slot } from './dom.js';
import { t } from '../i18n/en.js';
import { host } from '../core/host.js';
import { NOSTR, SOL } from '../domain/markets.js';

export const marketName = (app, id) => (id === SOL ? t('market.sol') : id === NOSTR ? t('market.nostr') : app.markets.get(id)?.name || '');
export const relayName = (app, url) => app.markets.info(url).name || String(url).replace(/^wss?:\/\//, '');
const some = (app, urls) => `${urls.slice(0, 2).map((u) => relayName(app, u)).join(', ')}${urls.length > 2 ? ` +${urls.length - 2}` : ''}`;

/** The switch on the front page. Without a second market there is nothing to switch. */
export function marketSwitch(app) {
  const list = app.markets.list();
  if (list.length < 2) return null;
  const now = app.markets.current;
  const note = now === SOL ? t('market.solNote') : now === NOSTR ? t('market.nostrNote') : t('market.groupNote', { relays: some(app, app.markets.readable(now)) || t('places.noRelays') });
  return el('div', { class: 'market-switch' },
    el('div', { class: 'ui-segmented', 'data-block': true, role: 'group', 'aria-label': t('market.label'), dataset: { testid: 'market-switch' } },
      ...list.map((m) => el('button', { type: 'button', 'aria-pressed': String(m.id === now), dataset: { testid: `market-${m.id}`, market: m.id }, onClick: () => app.lookAt(m.id) }, marketName(app, m.id)))),
    el('p', { class: 'small muted', role: 'status', dataset: { testid: 'market-note' } }, note, ' ', el('a', { href: '#/relays' }, t('market.manage'))));
}

/**
 * The tick boxes on the form. `was` is where the listing already is. What is ticked is exactly where it goes, and the
 * line underneath says it in words.
 */
export function placesField(app, { value, was = null, onChange = () => {} }) {
  const picked = new Set(value);
  const say = slot({ role: 'status', class: 'small', dataset: { testid: 'places-say' } });
  const who = el('span', { class: 'small muted' }, t('places.sol'));
  if (host.sol) {
    host.ask('people').then(({ people }) => {
      const n = people.filter((p) => p.sees).length;
      who.replaceChildren(n ? t(n === 1 ? 'places.solOne' : 'places.solMany', { n }) : t('places.solNobody'), ' ', el('a', { href: '#/relays' }, t('places.pick')));
    }).catch(() => {});
  }
  const about = (m) => {
    if (m.id === SOL) return who;
    const out = app.markets.writable(m.id);
    const text = !m.relays.length ? t('places.noRelays') : !out.length ? t('places.noWrite') : m.id === NOSTR ? t('places.nostr') : t('places.group', { relays: some(app, out) });
    return el('span', { class: 'small muted' }, text);
  };
  const tell = () => {
    const gone = (was || []).filter((id) => !picked.has(id) && app.markets.has(id));
    say.show([[...picked], gone], () => [
      el('p', { class: picked.has(NOSTR) ? 'is-public' : '' }, t(!picked.size ? 'places.none' : picked.has(NOSTR) ? 'places.public' : 'places.private')),
      ...gone.map((id) => el('p', {}, t('places.leaving', { name: marketName(app, id) })))]);
    onChange([...picked]);
  };
  const node = el('fieldset', { class: 'places', dataset: { testid: 'places' } },
    el('legend', {}, t('places.title')),
    el('div', { class: 'ui-settings-group' }, ...app.markets.list().map((m) => el('label', { class: 'ui-setting' },
      el('span', { class: 'ui-setting-text' }, el('span', { class: 'ui-setting-title' }, marketName(app, m.id)), about(m)),
      el('input', {
        type: 'checkbox', checked: picked.has(m.id), disabled: !app.markets.writable(m.id).length && !picked.has(m.id), dataset: { testid: `place-${m.id}` },
        onChange: (e) => { if (e.target.checked) picked.add(m.id); else picked.delete(m.id); tell(); },
      })))),
    say,
    app.markets.groups.length ? null : el('a', { class: 'small', href: '#/relays' }, t('places.addGroup')));
  tell();
  return { node, get value() { return app.markets.list().map((m) => m.id).filter((id) => picked.has(id)); } };
}

/** "On Sol, Nostr (still sending)": on each of your own listings, once there is more than one place it could be. */
export function whereLine(app, l, { waiting = true } = {}) {
  if (app.markets.list().length < 2) return null;
  const ids = app.markets.places(l);
  if (!ids.length) return el('span', { class: 'small muted', dataset: { testid: 'my-listing-places' } }, t('places.here'));
  const words = ids.map((id) => { const name = marketName(app, id) || t('market.label'); return !waiting || app.markets.isThere(l, id) ? name : t('places.waiting', { name }); });
  return el('span', { class: 'small muted', dataset: { testid: 'my-listing-places' } }, t('places.on', { places: words.join(' · ') }));
}
