// Account: which ones are on this phone, a backup for the ones made here, and the way to sign in or switch.
// Signing in itself lives in ../account.js, so every page asks the same question.
import { el, clear, slot, copyText, showToast } from '../dom.js';
import { t } from '../../i18n/en.js';
import { SIGNER_TYPES } from '../../domain/identity.js';
import { accountPicker } from '../account.js';

export function renderIdentityView(container, app) {
  let exportedBackup = '';

  function render() {
    clear(container);
    const active = app.identity.getActiveRecord();

    container.append(
      el('h1', {}, t('identity.title')),
      app.identity.identities.length ? '' : el('p', { class: 'muted' }, t('identity.browseNote'))
    );

    // Current active identities switcher
    if (app.identity.identities.length) {
      const list = el('div', { class: 'stack' });
      for (const rec of app.identity.identities) {
        const isCur = active && active.id === rec.id;
        list.appendChild(el('div', { class: 'row between list-divider' },
          el('div', {},
            el('strong', {}, rec.name),
            ' ',
            rec.type === SIGNER_TYPES.VIEW_ONLY
              ? el('span', { class: 'pill warn', dataset: { testid: 'view-only-badge' } }, t('identity.viewOnlyBadge'))
              : null,
            el('button', { type: 'button', class: 'link small mono', onClick: () => copyText(rec.npub) }, `${rec.npub.slice(0, 18)}…`)
          ),
          isCur
            ? el('span', { class: 'pill ok' }, t('identity.inUse'))
            : el('button', {
              type: 'button', class: 'small',
              onClick: async () => {
                await app.identity.switchActive(rec.id);
                app.restartDmSubscription();
                showToast(`Switched to ${rec.name}`);
                render();
              },
            }, t('identity.use'))
        ));
      }
      container.appendChild(el('section', { class: 'panel stack' },
        el('h2', {}, t('identity.identitiesTitle')),
        list
      ));
    }

    // NIP-49 Encrypted Backup for local accounts
    if (active && active.type === SIGNER_TYPES.LOCAL) {
      const passIn = el('input', { type: 'password', autocomplete: 'new-password', minlength: '8', placeholder: '', dataset: { testid: 'backup-pass-input' } });
      container.appendChild(el('section', { class: 'panel stack' },
        el('h2', {}, t('identity.backupTitle')),
        el('p', { class: 'small muted' }, t('sell.backupPromptBody')),
        el('label', {}, t('identity.backupPassLabel'), passIn),
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'export-backup-btn' },
          onClick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = t('identity.locking');
            try {
              exportedBackup = await app.identity.exportNip49Backup(passIn.value);
              render();
            } catch (err) {
              btn.disabled = false;
              btn.textContent = t('identity.exportBackupBtn');
              showToast(err.message, true);
            }
          },
        }, t('identity.exportBackupBtn')),
        exportedBackup
          ? el('div', { class: 'note ok stack', dataset: { testid: 'exported-ncryptsec' } },
            el('strong', {}, t('identity.backupReady')),
            el('code', { class: 'mono small' }, exportedBackup),
            el('div', { class: 'pair' },
              el('button', { type: 'button', onClick: () => copyText(exportedBackup) }, t('common.copy')),
              el('button', { type: 'button', onClick: () => saveFile(`freeman-backup-${active.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.txt`, exportedBackup) }, t('identity.saveFile')))
          )
          : null,
        el('p', { class: 'small muted' }, t('identity.storageHonesty'))
      ));
    }

    const npubIn = el('input', { type: 'text', placeholder: 'npub1…', dataset: { testid: 'npub-input' } });
    // Sign in or make one. The same question as everywhere else.
    const madeHere = active && active.type === SIGNER_TYPES.LOCAL && !active.isExistingPublicProfile;
    const done = () => { exportedBackup = ''; render(); };
    const picker = slot();
    if (!active) picker.show('ask', () => accountPicker(app, { onDone: done }));
    container.append(
      !active ? el('section', { class: 'panel' }, picker)
        : madeHere ? el('section', { class: 'panel stack', dataset: { testid: 'switch-panel' } },
          el('h2', {}, t('account.switchTitle')), el('p', { class: 'muted' }, t('account.switchBody')),
          el('button', { type: 'button', class: 'primary', dataset: { testid: 'use-own' }, onClick: (e) => { e.currentTarget.remove(); picker.show('ways', () => accountPicker(app, { onDone: done, screen: 'ways' })); } }, t('account.switchGo')), picker)
          : el('details', { class: 'disclosure', dataset: { testid: 'another-panel' }, onToggle: (e) => { if (e.target.open) picker.show('ask', () => accountPicker(app, { onDone: done })); } },
            el('summary', {}, t('account.another')), picker),
      el('details', { class: 'disclosure' },
        el('summary', {}, t('identity.lookTitle')),
        el('label', {}, t('identity.npubLabel'), npubIn),
        el('button', {
          type: 'button', dataset: { testid: 'open-npub-btn' },
          onClick: async () => {
            try {
              await app.identity.openViewOnly(npubIn.value);
              showToast('Opened view-only profile (cannot sign or sell).');
              render();
            } catch (err) { showToast(err.message, true); }
          },
        }, t('identity.npubBtn'))
      )
    );
  }

  render();
  return () => {};
}

function saveFile(name, text) {
  const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
