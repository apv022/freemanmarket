// Identity & Account view:
// Simplest first:
//  1. Browse/Buy: no sign-in needed (silent per-seller ephemeral key)
//  2. New seller: "Pick a name" -> local encrypted vault + NIP-49 backup/restore
//  3. Existing Nostr user: NIP-07, NIP-46 (bunker:// & nostrconnect://), nsec (last choice), npub (strictly view-only)
//  + Multiple identities switcher
import { el, clear, copyText, showToast, trustedSvg } from '../dom.js';
import { t } from '../../i18n/en.js';
import { SIGNER_TYPES, buildNostrConnectSession } from '../../domain/identity.js';
import { renderQrSvg } from '../../core/qr.js';

export function renderIdentityView(container, app) {
  let nostrConnectSession = null;
  let exportedBackup = '';

  function render() {
    clear(container);
    const active = app.identity.getActiveRecord();

    container.append(
      el('h1', {}, t('identity.title')),
      ...(app.identity.identities.length ? [] : [el('p', { class: 'muted' }, t('identity.browseNote'))])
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

    // Path 2: New seller ("Pick a name")
    const nameIn = el('input', { type: 'text', placeholder: t('identity.pickNamePlaceholder'), maxlength: '60', dataset: { testid: 'new-seller-name' } });
    const newPanel = el('form', {
      class: 'panel stack',
      onSubmit: async (e) => {
        e.preventDefault();
        try {
          const rec = await app.openShop(nameIn.value);
          showToast(t('identity.made', { name: rec.name }));
          render();
        } catch (err) { showToast(err.message, true); }
      },
    },
      el('h2', {}, app.identity.identities.length ? t('identity.addSeparateBtn') : t('identity.newSellerTitle')),
      el('label', {}, t('identity.pickNameLabel'), nameIn),
      el('button', { type: 'submit', class: 'primary', dataset: { testid: 'create-seller-btn' } }, t('identity.createAccountBtn'))
    );

    // Path 3: Already on Nostr (NIP-07, NIP-46, nsec/ncryptsec, view-only npub)
    const bunkerIn = el('input', { type: 'text', placeholder: 'bunker://<pubkey>?relay=wss://…', dataset: { testid: 'bunker-input' } });
    const secIn = el('input', { type: 'password', placeholder: 'nsec1… or ncryptsec1…', dataset: { testid: 'nsec-input' } });
    const secPassIn = el('input', { type: 'password', placeholder: 'Passphrase (for ncryptsec backup)', dataset: { testid: 'nsec-pass-input' } });
    const npubIn = el('input', { type: 'text', placeholder: 'npub1…', dataset: { testid: 'npub-input' } });

    const existingPanel = el('details', { class: 'disclosure', open: Boolean(nostrConnectSession), dataset: { testid: 'existing-panel' } },
      el('summary', {}, t('identity.existingTitle')),
      el('div', { class: 'actions' },
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'nip07-btn' },
          onClick: async () => {
            try {
              const rec = await app.identity.connectNip07();
              app.restartDmSubscription();
              showToast(`Connected NIP-07: ${rec.npub.slice(0, 14)}…`);
              render();
            } catch (err) { showToast(err.message, true); }
          },
        }, t('identity.nip07Btn')),
        el('button', {
          type: 'button',
          dataset: { testid: 'nostrconnect-btn' },
          onClick: () => {
            const session = buildNostrConnectSession({ relays: app.settings.relays, url: location.origin });
            nostrConnectSession = session;
            render();
            app.identity.connectNip46NostrConnect(session, app.pool)
              .then((rec) => {
                if (nostrConnectSession !== session) return;
                nostrConnectSession = null;
                app.restartDmSubscription();
                showToast(`Connected mobile signer: ${rec.npub.slice(0, 14)}…`);
                render();
              })
              .catch((err) => {
                if (nostrConnectSession === session) showToast(err.message, true);
              });
          },
        }, t('identity.nip46GenerateBtn'))
      ),
      nostrConnectSession
        ? el('div', { class: 'stack center' },
          el('div', { class: 'qr-box' }, trustedSvg(renderQrSvg(nostrConnectSession.uri, { label: 'Nostr Connect QR' }))),
          el('p', { class: 'small muted' }, 'Tap Open signer app (works with Amber on Android and NIP-46 signers on iPhone) or scan this QR. Waiting for approval…'),
          el('a', { class: 'btn primary small', href: nostrConnectSession.uri }, 'Open signer app'),
          el('button', { type: 'button', class: 'small', onClick: () => copyText(nostrConnectSession.uri) }, 'Copy nostrconnect:// link')
        )
        : null,
      el('label', {}, t('identity.nip46Label'), bunkerIn),
      el('button', {
        type: 'button',
        onClick: async () => {
          try {
            const rec = await app.identity.connectNip46Bunker(bunkerIn.value, app.pool);
            app.restartDmSubscription();
            showToast(`Connected remote signer: ${rec.npub.slice(0, 14)}…`);
            render();
          } catch (err) { showToast(err.message, true); }
        },
      }, t('identity.nip46ConnectBtn')),

      el('details', { class: 'disclosure' },
        el('summary', {}, t('identity.restoreTitle')),
        el('p', { class: 'note warn' }, t('identity.nsecWarning')),
        el('label', {}, t('identity.nsecLabel'), secIn),
        el('label', {}, t('identity.nsecPasswordLabel'), secPassIn),
        el('button', {
          type: 'button', dataset: { testid: 'import-secret-btn' },
          onClick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = t('identity.unlocking');
            try {
              const rec = await app.identity.importSecret(secIn.value, { backupPassword: secPassIn.value });
              app.restartDmSubscription();
              showToast(`Restored account ${rec.npub.slice(0, 14)}…`);
              render();
            } catch (err) { btn.disabled = false; btn.textContent = t('identity.importKeyBtn'); showToast(err.message, true); }
          },
        }, t('identity.importKeyBtn'))
      ),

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

    container.append(newPanel, existingPanel);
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
