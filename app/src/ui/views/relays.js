// Relays and markets: add, name, test, group and limit the relays this app talks to, and inside Sol pick who sees what
// you list there. Every change is saved as it is made.
import { el, clear, slot, showToast } from '../dom.js';
import { col } from '../layout.js';
import '../../i18n/en-relays.js';
import { t } from '../../i18n/en.js';
import { host } from '../../core/host.js';
import { DEFAULT_RELAYS, normalizeRelayUrl } from '../../core/relays.js';
import { NOSTR, SOL } from '../../domain/markets.js';
import { marketName, relayName } from '../places.js';

export function renderRelaysView(container, app) {
  const m = app.markets;
  let gone = false;
  let opened = '';   // whose panel is unfolded: a relay's address or a group's id
  let asking = '';   // whose "remove?" is open
  let people = null; // null: not known yet, false: no answer
  let showing = '';  // the contact whose "show them everything?" is open
  let adding = false;
  const tests = new Map(); // address -> { busy } or { ok, wrote, latencyMs }

  clear(container);
  const markets = slot({ class: 'stack' });
  const contacts = slot();
  const relays = slot({ class: 'ui-settings', dataset: { testid: 'relay-list' } });
  const adder = slot();
  container.append(el('h1', {}, t('relays.title')), el('p', { class: 'muted' }, t('relays.lead')), el('div', { class: 'split' }, col('main', contacts, markets, relays),
    col('side', adder, el('p', { class: 'small muted' }, t(host.sol ? 'relays.seesAnchor' : 'relays.seesYou')))));

  const job = (fn) => async (e) => {
    const btn = e?.currentTarget;
    if (btn && 'disabled' in btn) btn.disabled = true;
    try { await fn(e); } catch (err) { showToast(err?.message || t('common.failed'), true); } finally { if (btn?.isConnected) btn.disabled = false; draw(); }
  };
  const fold = (id) => () => { opened = opened === id ? '' : id; asking = ''; draw(); };
  const toggle = (label, desc, on, testid, change) => el('label', { class: 'ui-setting' },
    el('span', { class: 'ui-setting-text' }, el('span', { class: 'ui-setting-title' }, label), desc ? el('span', { class: 'ui-setting-desc' }, desc) : null),
    el('input', { type: 'checkbox', role: 'switch', class: 'ui-switch', checked: on, dataset: { testid }, onChange: change }));
  const sure = (id, words, yes) => el('div', { class: 'note warn stack', dataset: { testid: 'remove-ask' } }, el('p', {}, words),
    el('div', { class: 'pair' }, el('button', { type: 'button', class: 'danger', dataset: { testid: 'remove-yes' }, onClick: job(async () => { await yes(); asking = ''; opened = ''; }) }, t('relays.yes')),
      el('button', { type: 'button', onClick: () => { asking = ''; draw(); } }, t('common.cancel'))));

  // ---- people on Sol ----
  async function loadPeople() {
    if (!host.sol) return;
    try { people = (await host.ask('people')).people; } catch { people = people || false; }
    draw();
  }
  const show = (p, on) => job(async () => { await host.ask('people', { method: 'POST', body: JSON.stringify({ person: p.id, on }) }); showing = ''; await loadPeople(); });

  function solPanel() {
    if (!host.sol) return null;
    return el('section', { class: 'ui-settings', dataset: { testid: 'sol-people' } },
      el('h2', { class: 'ui-settings-title' }, t('relays.solWho')),
      people === null ? el('p', { class: 'muted' }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('common.loading'))
        : people === false ? el('div', { class: 'row' }, el('p', { class: 'muted' }, t('relays.solOff')), el('button', { type: 'button', class: 'small', onClick: loadPeople }, t('common.retry')))
          : !people.length ? el('p', { class: 'muted' }, t('relays.solNobody'))
            : el('div', { class: 'ui-settings-group' }, ...people.map((p) => [
              el('label', { class: 'ui-setting' },
                el('span', { class: 'ui-setting-text' }, el('span', { class: 'ui-setting-title' }, p.name), el('span', { class: 'ui-setting-desc' }, [t(p.online ? 'relays.online' : 'relays.offline'), p.shows ? t('relays.shows') : ''].filter(Boolean).join(' · '))),
                el('input', { type: 'checkbox', role: 'switch', class: 'ui-switch', checked: p.sees, 'aria-label': t('relays.sees', { name: p.name }), dataset: { testid: 'sol-person', person: p.id },
                  onChange: (e) => { if (p.sees) { show(p, false)(e); return; } e.target.checked = false; showing = p.id; draw(); contacts.querySelector('[data-testid=show-yes]')?.focus(); } })),
              showing === p.id ? el('div', { class: 'note stack', dataset: { testid: 'show-ask' } }, el('p', {}, t('relays.askShow', { name: p.name })),
                el('div', { class: 'pair' }, el('button', { type: 'button', class: 'primary', dataset: { testid: 'show-yes' }, onClick: show(p, true) }, t('relays.showYes')), el('button', { type: 'button', onClick: () => { showing = ''; draw(); } }, t('common.cancel')))) : null])),
      people?.length ? el('p', { class: 'ui-settings-foot' }, t('relays.solWhoFoot')) : null);
  }

  // ---- markets ----
  const mineIn = (id) => [...app.listings.values()].filter((l) => app.isMine(l) && l.status === 'active' && m.places(l).includes(id)).length;
  function market(x) {
    const own = ![SOL, NOSTR].includes(x.id);
    const n = x.relays.length;
    const line = x.id === SOL ? t('relays.solDesc') : [x.id === NOSTR ? t('relays.nostrDesc') : '', n ? t(n === 1 ? 'relays.one' : 'relays.count', { n }) : t('relays.none')].filter(Boolean).join(' ');
    const text = el('span', { class: 'ui-setting-text' }, el('span', { class: 'ui-setting-title' }, marketName(app, x.id)), el('span', { class: 'ui-setting-desc' }, line));
    if (!own) return el('div', { class: 'ui-setting', dataset: { testid: `group-${x.id}` } }, text);
    const open = opened === x.id;
    const listed = open ? mineIn(x.id) : 0;
    const shared = x.relays.some((u) => app.settings.relays.includes(u));
    const name = el('input', { type: 'text', maxlength: '40', required: true, value: x.name, dataset: { testid: 'group-rename' } });
    return [el('button', { type: 'button', class: 'ui-setting', 'aria-expanded': String(open), dataset: { chevron: '', testid: 'group', group: x.id }, onClick: fold(x.id) }, text),
      open ? el('div', { class: 'ui-setting-panel stack' },
        shared ? el('p', { class: 'note warn' }, t('relays.publicWarn', { name: x.name })) : null,
        listed ? el('p', { class: 'small muted' }, t('relays.listed', { n: listed })) : null,
        el('form', { class: 'row name-row', onSubmit: (e) => { e.preventDefault(); job(async () => { await m.changeGroup(x.id, { name: name.value.trim().slice(0, 40) || x.name }); showToast(t('relays.saved')); })(); } }, el('label', {}, t('relays.groupName'), name), el('button', { type: 'submit' }, t('relays.rename'))),
        asking === x.id ? sure(x.id, t('relays.removeGroupAsk', { name: x.name }), () => m.removeGroup(x.id)) : el('button', { type: 'button', class: 'danger', dataset: { testid: 'remove-group' }, onClick: () => { asking = x.id; draw(); } }, t('relays.removeGroup'))) : null];
  }

  function marketsPanel() {
    const name = el('input', { type: 'text', maxlength: '40', required: true, placeholder: t('relays.groupPh'), dataset: { testid: 'group-name' } });
    return el('section', { class: 'ui-settings' }, el('h2', { class: 'ui-settings-title' }, t('relays.markets')),
      el('div', { class: 'ui-settings-group', dataset: { testid: 'market-list' } }, ...m.list().map(market)),
      el('details', { class: 'disclosure' }, el('summary', { dataset: { testid: 'new-group' } }, t('relays.newGroup')),
        el('form', { class: 'row name-row', onSubmit: (e) => { e.preventDefault(); job(async () => { const g = await m.addGroup(name.value); showToast(t('relays.groupMade')); adding = g.id; draw(); adder.querySelector('input')?.focus(); })(); } },
          el('label', {}, t('relays.groupName'), name), el('button', { type: 'submit', dataset: { testid: 'group-make' } }, t('relays.groupMake')))));
  }

  // ---- relays ----
  async function test(url) {
    tests.set(url, { busy: true });
    draw();
    const r = await app.pool.roundTrip(url, 6000);
    const up = r.ok || (await app.pool.checkRelayHealth(url)).ok;
    tests.set(url, { ok: r.ok, up, ms: r.latencyMs });
    draw();
  }

  function state(url) {
    const x = tests.get(url);
    if (x?.busy) return ['pending', t('relays.testing')];
    if (x) return x.ok ? ['success', t('relays.works', { ms: x.ms })] : x.up ? ['warning', t('relays.readsOnly')] : ['danger', t('relays.failed')];
    const s = app.pool.statusOf(url).state;
    return s === 'open' ? ['success', t('relays.connected')] : s === 'connecting' ? ['pending', t('relays.trying')] : ['', t('relays.waiting')];
  }

  function marketTicks(value) {
    const picked = new Set(value);
    const boxes = m.list().filter((x) => x.id !== SOL).map((x) => el('label', { class: 'inline' }, el('input', { type: 'checkbox', checked: picked.has(x.id), dataset: { testid: `in-${x.id}`, market: x.id }, onChange: (e) => { if (e.target.checked) picked.add(x.id); else picked.delete(x.id); } }), marketName(app, x.id)));
    return { node: el('fieldset', { class: 'ticks' }, el('legend', {}, t('relays.inMarkets')), ...boxes), picked };
  }

  function relay(url) {
    const info = m.info(url);
    const name = relayName(app, url);
    const open = opened === url;
    const [tone, words] = state(url);
    const inn = m.marketsOf(url).map((id) => marketName(app, id));
    const can = info.read && info.write ? '' : t(info.read ? 'relays.readOnly' : info.write ? 'relays.writeOnly' : 'relays.off');
    const row = el('button', { type: 'button', class: 'ui-setting', 'aria-expanded': String(open), 'aria-label': t('relays.edit', { name }), dataset: { chevron: '', testid: 'relay', url }, onClick: fold(url) },
      el('span', { class: 'ui-setting-text' }, el('span', { class: 'ui-setting-title' }, name),
        el('span', { class: 'ui-setting-desc' }, [inn.length ? inn.join(', ') : t('relays.unsorted'), can].filter(Boolean).join(' · ')),
        el('span', { class: 'ui-status', 'data-tone': tone || null, dataset: { testid: 'relay-state' } }, words)));
    if (!open) return row;
    const nick = el('input', { type: 'text', maxlength: '40', value: info.name, placeholder: relayName(app, url), dataset: { testid: 'relay-name' }, onChange: (e) => job(async () => { await m.setRelay(url, { name: e.target.value.trim() }); })() });
    const ticks = marketTicks(m.marketsOf(url));
    ticks.node.addEventListener('change', () => job(() => m.sortRelay(url, [...ticks.picked]))());
    return [row, el('div', { class: 'ui-setting-panel stack' },
      el('code', { class: 'mono small' }, url),
      el('label', {}, t('relays.nickname'), nick),
      el('div', { class: 'ui-settings-group' },
        toggle(t('relays.read'), t('relays.readDesc'), info.read, 'relay-read', (e) => job(() => m.setRelay(url, { read: e.target.checked }))()),
        toggle(t('relays.write'), t('relays.writeDesc'), info.write, 'relay-write', (e) => job(() => m.setRelay(url, { write: e.target.checked }))())),
      ticks.node,
      el('button', { type: 'button', disabled: Boolean(tests.get(url)?.busy), dataset: { testid: 'relay-test' }, onClick: () => test(url) }, t('relays.test')),
      asking === url ? sure(url, t('relays.removeAsk', { name }), () => m.removeRelay(url)) : el('button', { type: 'button', class: 'danger', dataset: { testid: 'remove-relay' }, onClick: () => { asking = url; draw(); } }, t('relays.remove')))];
  }

  function addPanel() {
    const url = el('input', { type: 'text', inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', required: true, placeholder: t('relays.addressPh'), dataset: { testid: 'add-relay-input' } });
    const name = el('input', { type: 'text', maxlength: '40', dataset: { testid: 'add-relay-name' } });
    const ticks = marketTicks([typeof adding === 'string' && m.has(adding) ? adding : m.groups.at(-1)?.id || NOSTR]);
    return el('section', { class: 'panel stack' }, el('h2', {}, t('relays.addTitle')), el('form', { class: 'stack', onSubmit: (e) => {
      e.preventDefault();
      job(async () => {
        const at = normalizeRelayUrl(/^wss?:\/\//.test(url.value.trim()) ? url.value : `wss://${url.value.trim()}`);
        if (!at) throw new Error(t(host.sol ? 'relays.addressBadSol' : 'relays.addressBad'));
        if (m.relays().includes(at)) { opened = at; throw new Error(t('relays.already')); }
        if (!ticks.picked.size) throw new Error(t('relays.needMarket'));
        await m.setRelay(at, { name: name.value.trim() || m.info(at).name });
        await m.sortRelay(at, [...ticks.picked]);
        adding = !adding;
        test(at);
      })();
    } },
    el('label', {}, t('relays.address'), url), el('label', {}, t('relays.nickname'), ' ', el('span', { class: 'muted' }, t('common.optional')), name), ticks.node,
    el('button', { type: 'submit', class: 'primary', dataset: { testid: 'add-relay-btn' } }, t('relays.add'))));
  }

  function draw() {
    if (gone) return;
    const at = document.activeElement?.dataset?.testid && container.contains(document.activeElement) ? document.activeElement : null;
    const all = m.relays();
    contacts.show([people, showing], solPanel);
    markets.show([m.list(), opened, asking, app.settings.relays], marketsPanel);
    relays.show([all, app.settings, opened, asking, all.map(state)], () => [
      el('div', { class: 'row between' }, el('h2', { class: 'ui-settings-title' }, t('relays.relays')), all.length ? el('button', { type: 'button', class: 'small', dataset: { testid: 'test-all' }, onClick: () => all.forEach(test) }, t('relays.testAll')) : null),
      all.length ? el('div', { class: 'ui-settings-group' }, ...all.map(relay)) : null,
      DEFAULT_RELAYS.every((u) => !app.settings.relays.includes(u)) ? el('button', { type: 'button', class: 'link', dataset: { testid: 'usual-relays' }, onClick: job(async () => { app.settings.relays = [...DEFAULT_RELAYS, ...app.settings.relays]; await app.persistSettings(); }) }, t('relays.usual')) : null]);
    adder.show([adding, m.list().map((x) => [x.id, x.name])], addPanel);
    if (at && !at.isConnected) { // the row was redrawn: keep a keyboard user's place
      const { testid, url, group, person } = at.dataset;
      const like = [...container.querySelectorAll(`[data-testid="${testid}"]`)];
      (like.find((x) => (url && x.dataset.url === url) || (group && x.dataset.group === group) || (person && x.dataset.person === person)) || like[0])?.focus({ preventScroll: true });
    }
  }

  const unsub = app.subscribeChange((why) => { if (['settings', 'listing'].includes(why)) draw(); });
  const off = app.pool.onStatus(() => draw());
  draw();
  loadPeople();
  return () => { gone = true; unsub(); off(); };
}
