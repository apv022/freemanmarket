// The face at the top of every page. Tap it to switch account, add one, or manage them.
import { el, slot, showToast } from './dom.js';
import { t } from '../i18n/en.js';
import { avatar } from './avatar.js';
import { iconSvg } from './shell.js';

export function accountsMenu(app, button) {
  let open = false;
  const face = slot({ class: 'account-face' });
  const list = slot({ class: 'stack' });
  const shade = el('div', { class: 'dd-shade hidden', onClick: () => show(false) });
  const sheet = el('div', { class: 'dd-sheet account-sheet hidden', id: 'account-menu', role: 'group', 'aria-label': t('identity.title'), dataset: { testid: 'account-menu' } }, el('div', { class: 'dd-head', 'aria-hidden': 'true' }, t('identity.title')), list);
  button.append(face);
  button.after(shade, sheet);

  const mine = () => app.identity.identities.filter((r) => app.identity.canSign(r));

  function show(next, focus = true) {
    open = next;
    if (open) {
      const box = button.getBoundingClientRect();
      sheet.style.setProperty('--at', `${Math.round(box.bottom + 8)}px`);
    }
    for (const n of [shade, sheet]) n.classList.toggle('hidden', !open);
    button.setAttribute('aria-expanded', String(open));
    if (open) sheet.querySelector('button, a')?.focus(); else if (focus) button.focus();
  }
  button.setAttribute('aria-controls', 'account-menu');
  button.addEventListener('click', () => {
    if (!mine().length) { location.hash = '#/identity'; return; }
    show(!open);
  });
  document.addEventListener('keydown', (e) => { if (open && e.key === 'Escape') { e.preventDefault(); show(false); } });
  document.addEventListener('focusin', (e) => { if (open && !sheet.contains(e.target) && e.target !== button) show(false, false); });
  document.addEventListener('pointerdown', (e) => { if (open && !sheet.contains(e.target) && !button.contains(e.target) && e.target !== shade) show(false, false); }, true);
  window.addEventListener('hashchange', () => { if (open) show(false, false); });

  function draw() {
    if (document.documentElement.dataset.page === 'pay') return; // a buyer has no use for it
    const recs = mine();
    const cur = recs.find((r) => r.id === app.identity.activeId);
    const looks = recs.map((r) => [r.id, r.name, app.profiles.get(r.pubkey)?.picture || r.picture]);
    face.show([cur?.id, looks], () => (cur ? [avatar(app, cur), el('span', { class: 'account-name' }, cur.name)] : [iconSvg('identity'), el('span', { class: 'account-name' }, t('identity.signIn'))]));
    button.setAttribute('aria-label', cur ? t('identity.menuLabel', { name: cur.name }) : t('identity.signIn'));
    if (cur) button.setAttribute('aria-expanded', String(open)); else button.removeAttribute('aria-expanded');
    const inside = open && sheet.contains(document.activeElement);
    list.show([app.identity.activeId, looks], () => [
      ...recs.map((r) => el('button', {
        type: 'button', class: 'account-row', 'aria-current': r === cur ? 'true' : null, dataset: { testid: 'menu-account', npub: r.npub },
        onClick: async () => { show(false); if (r === cur) return; await app.useAccount(r.id); showToast(t('account.hello', { name: r.name })); },
      }, avatar(app, r), el('span', { class: 'account-text' }, el('strong', {}, r.name), el('span', { class: 'small muted mono' }, `${r.npub.slice(0, 14)}…`)), r === cur ? iconSvg('check') : null)),
      el('a', { class: 'account-row', href: '#/identity/add', dataset: { testid: 'menu-add' } }, el('span', { class: 'avatar plain' }, iconSvg('sell')), t('account.another')),
      el('a', { class: 'account-row', href: '#/identity', dataset: { testid: 'menu-manage' } }, el('span', { class: 'avatar plain' }, iconSvg('identity')), t('identity.manageAll')),
    ]);
    if (inside && !sheet.contains(document.activeElement)) sheet.querySelector('button, a')?.focus(); // redrawn under them
  }
  app.subscribeChange((why) => { if (/^(identity|profile|init)$/.test(why)) draw(); });
  return { draw };
}
