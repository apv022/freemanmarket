// Network, Relays, Blossom, Esplora, Spam/Moderation controls, and Static Build Integrity view.
import { el, clear, showToast } from '../dom.js';
import { t } from '../../i18n/en.js';
import { normalizeRelayUrl } from '../../core/relays.js';
import { decodePubkeyInput } from '../../core/crypto.js';
import { isSafeHttpUrl } from '../../domain/rules.js';

export function renderSettingsView(container, app) {
  let buildMeta = null;
  let destroyed = false;

  fetch('./BUILD_HASH.json')
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => { buildMeta = j; if (!destroyed) render(); })
    .catch(() => {});

  function render() {
    clear(container);
    container.appendChild(el('h1', {}, t('settings.title')));

    // Relays
    const relayIn = el('input', { type: 'url', placeholder: 'wss://your-relay.example', dataset: { testid: 'add-relay-input' } });
    const statuses = app.pool.getStatus();
    const relayList = el('ul', { class: 'check-list' }, ...statuses.map((r) =>
      el('li', {},
        el('div', {}, el('code', {}, r.url), el('div', { class: 'small muted' }, r.state === 'open' ? `Connected (${r.latencyMs ?? 0}ms)` : (r.lastError || r.state))),
        el('button', {
          type: 'button', class: 'small danger',
          onClick: async () => {
            app.settings.relays = app.settings.relays.filter((x) => x !== r.url);
            await app.persistSettings();
            render();
          },
        }, 'Remove')
      )
    ));

    const relaysPanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('settings.relaysTitle')),
      el('p', { class: 'note' }, t('settings.relaysDisclosure')),
      relayList,
      el('div', { class: 'row' },
        relayIn,
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'add-relay-btn' },
          onClick: async () => {
            const norm = normalizeRelayUrl(relayIn.value);
            if (!norm) { showToast('Enter a valid wss:// relay URL.', true); return; }
            if (!app.settings.relays.includes(norm)) {
              app.settings.relays.push(norm);
              await app.persistSettings();
              app.startFeedSubscription();
              app.restartDmSubscription();
            }
            relayIn.value = '';
            render();
          },
        }, 'Add relay')
      )
    );

    // Blossom & Esplora
    const blossomIn = el('textarea', { value: (app.settings.blossomServers || []).join('\n') });
    const esploraIn = el('input', { type: 'url', value: app.settings.esploraUrl || '' });
    const infraPanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('settings.blossomTitle')),
      el('label', {}, 'Blossom servers (one https:// URL per line)', blossomIn),
      el('h2', {}, t('settings.esploraTitle')),
      el('p', { class: 'small muted' }, t('settings.esploraDisclosure')),
      el('label', {}, 'Esplora / Mempool API base URL', esploraIn),
      el('button', {
        type: 'button',
        onClick: async () => {
          const bl = blossomIn.value.split('\n').map((s) => s.trim()).filter(isSafeHttpUrl);
          if (bl.length) app.settings.blossomServers = bl;
          if (isSafeHttpUrl(esploraIn.value.trim())) app.settings.esploraUrl = esploraIn.value.trim();
          await app.persistSettings();
          showToast('Servers saved.');
        },
      }, t('common.save'))
    );

    // Spam & Moderation
    const powIn = el('input', { type: 'number', min: '0', max: '24', value: String(app.settings.minPowForStrangers || 0) });
    const modIn = el('input', { type: 'text', placeholder: 'npub1… of a community moderator' });
    const spamPanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('settings.spamTitle')),
      el('label', {}, t('settings.powLabel'), powIn),
      el('button', {
        type: 'button',
        onClick: async () => {
          app.settings.minPowForStrangers = Math.max(0, Math.min(24, Number(powIn.value) || 0));
          await app.persistSettings();
          showToast('Spam threshold saved.');
        },
      }, 'Update PoW filter'),
      el('label', {}, t('settings.modListLabel'), modIn),
      el('button', {
        type: 'button',
        onClick: async () => {
          try {
            const pk = decodePubkeyInput(modIn.value);
            await app.subscribeModerationList(pk);
            showToast('Subscribed to moderation list.');
            modIn.value = '';
            render();
          } catch (err) { showToast(err.message, true); }
        },
      }, 'Subscribe to list'),
      el('p', { class: 'small muted' }, `Muted sellers: ${app.mutedPubkeys.size} · Subscribed moderation lists: ${app.settings.moderationLists.length}`)
    );

    // Static build integrity & self-hosting honesty
    const integrityPanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('settings.buildTitle')),
      el('p', { class: 'note warn' }, t('common.hostHonesty')),
      buildMeta
        ? el('p', { class: 'small mono' }, `Build SHA-256: ${buildMeta.buildHash}`)
        : el('p', { class: 'small muted' }, 'Run npm run build to generate BUILD_HASH.json.'),
      el('p', { class: 'small muted' }, 'License: AGPL-3.0-only. Static files—anyone can copy and host.')
    );

    container.append(relaysPanel, infraPanel, spamPanel, integrityPanel);
  }

  render();
  return () => { destroyed = true; };
}
