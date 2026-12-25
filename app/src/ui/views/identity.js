// Accounts: every Nostr identity on this phone, and what can be done with each. An account that was made
// somewhere else keeps the name and picture it already has; one made here can set them. Signing in itself
// lives in ../account.js, so every page asks the same question.
import { el, clear, slot, copyText, showToast } from '../dom.js';
import { col, art } from '../layout.js';
import { t } from '../../i18n/en.js';
import { SIGNER_TYPES } from '../../domain/identity.js';
import { accountPicker } from '../account.js';
import { avatar } from '../avatar.js';
import { profilePicture } from '../photo.js';

const HOW = { [SIGNER_TYPES.NIP46]: 'signer', [SIGNER_TYPES.NIP07]: 'browser', [SIGNER_TYPES.VIEW_ONLY]: 'looking' };
const madeHere = (rec) => rec.type === SIGNER_TYPES.LOCAL && !rec.isExistingPublicProfile;

export function renderIdentityView(container, app, param = '') {
  let opened = app.identity.activeId; // whose panel is unfolded
  let leaving = '';                   // whose "remove?" is open
  const backups = new Map();          // made on this visit only, never stored
  const drafts = new Map();           // names being typed

  const job = (fn, busy = '') => async (e) => {
    const btn = e.currentTarget;
    const was = btn.textContent;
    btn.disabled = true;
    if (busy) btn.textContent = busy;
    try { await fn(); } catch (err) { showToast(String(err?.message || t('common.failed')).replace(/^[A-Z_]+: /, ''), true); btn.textContent = was; } finally { btn.disabled = false; }
  };

  clear(container);
  const lead = slot({ class: 'accounts-lead' });
  const list = slot({ class: 'stack accounts', dataset: { testid: 'accounts' } });
  const adder = slot();
  container.append(el('h1', {}, t('identity.title')), lead, el('div', { class: 'split' }, col('main', list), col('side', adder, lookPanel())));

  function card(rec) {
    const inUse = rec.id === app.identity.activeId;
    const open = opened === rec.id;
    const signs = app.identity.canSign(rec);
    return el('section', { class: 'panel stack account', dataset: { testid: 'account', npub: rec.npub } },
      el('div', { class: 'account-head' }, avatar(app, rec, 'lg'),
        el('div', { class: 'account-text' }, el('strong', {}, rec.name),
          el('button', { type: 'button', class: 'link small mono', 'aria-label': t('identity.copyKey', { name: rec.name }), onClick: () => copyText(rec.npub) }, `${rec.npub.slice(0, 18)}…`),
          el('span', { class: 'small muted' }, t(`identity.how.${HOW[rec.type] || (madeHere(rec) ? 'here' : 'key')}`))),
        inUse ? el('span', { class: 'pill ok' }, t('identity.inUse')) : null),
      rec.type === SIGNER_TYPES.VIEW_ONLY ? el('span', { class: 'sr-only', dataset: { testid: 'view-only-badge' } }, t('identity.viewOnlyBadge')) : null,
      signs && !inUse ? el('button', { type: 'button', dataset: { testid: 'use-account' }, onClick: job(async () => { opened = rec.id; await app.useAccount(rec.id); showToast(t('account.hello', { name: rec.name })); }) }, t('identity.use')) : null,
      el('button', { type: 'button', class: 'fold', 'aria-expanded': String(open), dataset: { testid: 'manage-account' }, onClick: () => { opened = open ? '' : rec.id; leaving = ''; draw(); } }, t('identity.manage')),
      open ? [madeHere(rec) ? profile(rec) : rec.type === SIGNER_TYPES.VIEW_ONLY ? null : el('p', { class: 'small muted' }, t('identity.elsewhere')),
        rec.type === SIGNER_TYPES.LOCAL && signs ? backup(rec) : null, leave(rec)] : null);
  }

  function profile(rec) {
    const name = el('input', { type: 'text', maxlength: '40', required: true, value: drafts.get(rec.id) ?? rec.name, dataset: { testid: 'profile-name' }, onInput: (e) => drafts.set(rec.id, e.target.value) });
    const pick = el('input', { type: 'file', accept: 'image/*', class: 'sr-only', 'aria-label': t('identity.picture'), dataset: { testid: 'profile-picture' },
      onChange: async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        face.textContent = t('identity.pictureBusy');
        try {
          const up = await profilePicture(file, app, app.identity.signerFor(rec.pubkey));
          if (!up) throw new Error(t('sell.badPhoto'));
          await app.saveProfile(rec, { name: rec.name, picture: up.url });
          showToast(t('identity.saved'));
        } catch { showToast(t('sell.badPhoto'), true); face.textContent = t('identity.picture'); }
      } });
    const face = el('span', {}, t(rec.picture ? 'identity.pictureChange' : 'identity.picture'));
    return el('form', { class: 'stack', onSubmit: async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('[type=submit]');
      btn.disabled = true;
      try { await app.saveProfile(rec, { name: name.value.trim() }); drafts.delete(rec.id); showToast(t('identity.saved')); } catch (err) { showToast(err.message, true); } finally { btn.disabled = false; }
    } },
    el('label', {}, t('identity.name'), name),
    el('div', { class: 'pair' }, el('label', { class: 'btn file-btn' }, pick, face), el('button', { type: 'submit', dataset: { testid: 'profile-save' } }, t('identity.nameSave'))),
    el('p', { class: 'small muted' }, t('identity.public')));
  }

  function backup(rec) {
    const pass = el('input', { type: 'password', autocomplete: 'new-password', minlength: '8', dataset: { testid: 'backup-pass-input' } });
    const made = backups.get(rec.id);
    return el('div', { class: 'stack account-part' },
      el('h2', {}, t('identity.backupTitle')),
      el('p', { class: 'small muted' }, t('sell.backupPromptBody')),
      el('label', {}, t('identity.backupPassLabel'), pass),
      el('button', { type: 'button', class: 'primary', dataset: { testid: 'export-backup-btn' }, onClick: job(async () => { backups.set(rec.id, await app.identity.exportNip49Backup(pass.value, rec)); draw(); }, t('identity.locking')) }, t('identity.exportBackupBtn')),
      made ? el('div', { class: 'note ok stack', dataset: { testid: 'exported-ncryptsec' } },
        el('strong', {}, t('identity.backupReady')), el('code', { class: 'mono small' }, made),
        el('div', { class: 'pair' }, el('button', { type: 'button', onClick: () => copyText(made) }, t('common.copy')),
          el('button', { type: 'button', onClick: () => saveFile(`freeman-backup-${rec.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.txt`, made) }, t('identity.saveFile')))) : null,
      el('p', { class: 'small muted' }, t('identity.storageHonesty')));
  }

  /** Taking it off this phone is not deleting it from Nostr, except when this phone has the only copy of the key. */
  function leave(rec) {
    if (leaving !== rec.id) return el('button', { type: 'button', class: 'danger', dataset: { testid: 'remove-account' }, onClick: () => { leaving = rec.id; draw(); list.querySelector('.leave')?.focus(); } }, t('identity.remove'));
    const looking = rec.type === SIGNER_TYPES.VIEW_ONLY;
    const onlyCopy = rec.type === SIGNER_TYPES.LOCAL && !rec.backedUp;
    const { forSale, orders } = looking ? { forSale: 0, orders: 0 } : app.accountTies(rec);
    const yes = el('button', { type: 'button', class: 'danger', disabled: onlyCopy, dataset: { testid: 'remove-yes' }, onClick: job(async () => {
      await app.removeAccount(rec.id);
      leaving = '';
      opened = app.identity.activeId;
      showToast(t('identity.removed', { name: rec.name }));
      draw();
    }) }, t(onlyCopy ? 'identity.removeForever' : 'identity.remove'));
    return el('div', { class: 'note warn stack leave', tabindex: '-1', role: 'group', 'aria-label': t('identity.removeAsk', { name: rec.name }), dataset: { testid: 'remove-ask' } },
      el('strong', {}, t(onlyCopy ? 'identity.onlyCopyTitle' : 'identity.removeAsk', { name: rec.name })),
      el('p', {}, looking ? t('identity.removeLooking') : t(onlyCopy ? 'identity.onlyCopy' : rec.type === SIGNER_TYPES.LOCAL ? 'identity.removeKey' : 'identity.removeSigner')),
      forSale ? el('p', { dataset: { testid: 'remove-listings' } }, t(onlyCopy ? 'identity.listingsStuck' : 'identity.listingsStay', { n: forSale }), ' ', el('a', { href: '#/listings' }, t('mine.title'))) : null,
      orders ? el('p', { dataset: { testid: 'remove-orders' } }, t('identity.ordersOpen', { n: orders }), ' ', el('a', { href: '#/orders' }, t('nav.orders'))) : null,
      onlyCopy ? el('button', { type: 'button', class: 'primary', dataset: { testid: 'backup-first' }, onClick: () => { leaving = ''; draw(); const p = list.querySelector('[data-testid=backup-pass-input]'); p?.scrollIntoView({ block: 'center' }); p?.focus({ preventScroll: true }); } }, t('identity.backupFirst')) : null,
      onlyCopy ? el('label', { class: 'inline' }, el('input', { type: 'checkbox', dataset: { testid: 'remove-sure' }, onChange: (e) => { yes.disabled = !e.target.checked; } }), t('identity.sure')) : null,
      el('div', { class: 'pair' }, yes, el('button', { type: 'button', onClick: () => { leaving = ''; draw(); } }, t('common.cancel'))));
  }

  function draw() {
    const all = app.identity.identities;
    const active = app.identity.getActiveRecord();
    lead.show(all.length > 0, () => el('p', { class: 'muted' }, all.length ? [t('identity.lead'), ' ', el('a', { href: '#/wallets' }, t('nav.wallets'))] : t('identity.browseNote')));
    list.show([app.identity.activeId, opened, leaving, all.map((r) => [r.id, r.name, r.picture, r.backedUp, app.profiles.get(r.pubkey)?.picture]), [...backups]], () => (all.length ? all.map(card) : art()));
    const own = active && madeHere(active) && app.myPubkeys().length === 1;
    adder.show([!active, own, active?.id], () => {
      const picker = slot();
      const done = (rec) => { opened = rec?.id || app.identity.activeId; draw(); window.scrollTo(0, 0); };
      const start = (screen) => picker.show(screen, () => accountPicker(app, { onDone: done, screen }));
      if (!active) { start('ask'); return el('section', { class: 'panel' }, picker); }
      if (own) {
        if (param === 'add') start('ask');
        return el('section', { class: 'panel stack', dataset: { testid: 'switch-panel' } }, el('h2', {}, t('account.switchTitle')), el('p', { class: 'muted' }, t('account.switchBody')),
          el('button', { type: 'button', class: 'primary', dataset: { testid: 'use-own' }, onClick: (e) => { e.currentTarget.remove(); start('ways'); } }, t('account.switchGo')),
          param === 'add' ? null : el('button', { type: 'button', class: 'link', dataset: { testid: 'add-account' }, onClick: (e) => { e.currentTarget.remove(); start('ask'); } }, t('account.another')), picker);
      }
      const box = el('details', { class: 'disclosure', open: param === 'add', dataset: { testid: 'another-panel' }, onToggle: (e) => { if (e.target.open) start('ask'); } }, el('summary', {}, t('account.another')), picker);
      if (param === 'add') start('ask');
      return box;
    });
  }

  function lookPanel() {
    const npub = el('input', { type: 'text', placeholder: 'npub1…', dataset: { testid: 'npub-input' } });
    return el('details', { class: 'disclosure' }, el('summary', {}, t('identity.lookTitle')), el('label', {}, t('identity.npubLabel'), npub),
      el('button', { type: 'button', dataset: { testid: 'open-npub-btn' }, onClick: job(async () => { await app.identity.openViewOnly(npub.value); app.notify('identity'); }) }, t('identity.npubBtn')));
  }

  const unsub = app.subscribeChange((why) => { if (/^(identity|profile|init)$/.test(why)) draw(); });
  draw();
  if (param === 'add' && app.identity.identities.length) setTimeout(() => adder.scrollIntoView({ block: 'start' }), 60);
  return unsub;
}

function saveFile(name, text) {
  const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
