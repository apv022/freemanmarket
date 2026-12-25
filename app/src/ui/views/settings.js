// Network, Relays, Blossom, Esplora, Spam/Moderation controls, and Static Build Integrity view.
import { el, clear, showToast } from '../dom.js';
import { col } from '../layout.js';
import { t } from '../../i18n/en.js';
import { host, PUBLIC_COPY } from '../../core/host.js';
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

    const card = (title, body, href, label, testid) => el('section', { class: 'panel stack setting' }, col('about', el('h2', {}, title), el('p', { class: 'muted' }, body)), col('', el('a', { class: 'btn', href, dataset: { testid } }, label)));
    const relaysPanel = card(t('market.manage'), t('settings.marketsBody'), '#/relays', t('market.manage'), 'open-relays');
    const movePanel = card(t('settings.moveTitle'), t('settings.moveBody'), '#/move', t('settings.moveGo'), 'open-move');

    // A link from another copy of the app opens here, with your own accounts and relays.
    const linkIn = el('input', { type: 'text', inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', required: true, placeholder: 'https://…/#item/naddr1…', 'aria-label': t('settings.openTitle'), dataset: { testid: 'open-link' } });
    const openPanel = el('form', { class: 'panel stack setting', onSubmit: (e) => {
      e.preventDefault();
      const hash = /#\/?(p|item|signed|shop|keep)\/\S+$/.exec(linkIn.value.trim())?.[0] || (/^(naddr1\w+)$/.test(linkIn.value.trim()) ? `#item/${linkIn.value.trim()}` : /^(npub1|nprofile1)\w+$/.test(linkIn.value.trim()) ? `#/shop/${linkIn.value.trim()}` : '');
      if (!hash) { showToast(t('settings.openBad'), true); return; }
      location.hash = hash;
    } }, col('about', el('h2', {}, t('settings.openTitle')), el('p', { class: 'muted' }, t('settings.openBody'))), col('', linkIn, el('button', { type: 'submit', dataset: { testid: 'open-link-go' } }, t('settings.openGo'))));

    const baseIn = el('input', { type: 'url', placeholder: PUBLIC_COPY, value: app.settings.linkBase || '', dataset: { testid: 'link-base' } });
    const linkPanel = host.sol ? el('form', { class: 'panel stack setting', onSubmit: async (e) => {
      e.preventDefault();
      const raw = baseIn.value.trim();
      if (raw && !/^https:\/\/[^\s#?]+$/.test(raw)) { showToast(t('settings.openBad'), true); return; }
      app.settings.linkBase = raw && !raw.endsWith('/') ? `${raw}/` : raw;
      await app.persistSettings();
      showToast(t('mine.saved'));
    } }, col('about', el('h2', {}, t('settings.linkTitle')), el('p', { class: 'muted' }, t('settings.linkBody'))), col('', el('label', {}, t('settings.linkLabel'), baseIn), el('button', { type: 'submit' }, t('common.save')))) : null;

    // Blossom & Esplora
    const blossomIn = el('textarea', { value: (app.settings.blossomServers || []).join('\n') });
    const esploraIn = el('input', { type: 'url', value: app.settings.esploraUrl || '' });
    const infraPanel = el('section', { class: 'panel stack setting' },
      col('about', el('h2', {}, t('settings.blossomTitle'))),
      col('', el('label', {}, 'Blossom servers (one https:// URL per line)', blossomIn)),
      col('about', el('h2', {}, t('settings.esploraTitle')),
        el('p', { class: 'small muted' }, t('settings.esploraDisclosure'))),
      col('', el('label', {}, 'Esplora / Mempool API base URL', esploraIn),
      el('button', {
        type: 'button',
        onClick: async () => {
          const bl = blossomIn.value.split('\n').map((s) => s.trim()).filter(isSafeHttpUrl);
          if (bl.length) app.settings.blossomServers = bl;
          if (isSafeHttpUrl(esploraIn.value.trim())) app.settings.esploraUrl = esploraIn.value.trim();
          await app.persistSettings();
          showToast('Servers saved.');
        },
      }, t('common.save')))
    );

    // Spam & Moderation
    const powIn = el('input', { type: 'number', min: '0', max: '24', value: String(app.settings.minPowForStrangers || 0) });
    const modIn = el('input', { type: 'text', placeholder: 'npub1… of a community moderator' });
    const spamPanel = el('section', { class: 'panel stack setting' },
      col('about', el('h2', {}, t('settings.spamTitle'))),
      col('', el('label', {}, t('settings.powLabel'), powIn),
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
      el('p', { class: 'small muted' }, `Muted sellers: ${app.mutedPubkeys.size} · Subscribed moderation lists: ${app.settings.moderationLists.length}`))
    );

    // Static build integrity & self-hosting honesty
    const integrityPanel = el('section', { class: 'panel stack setting' },
      col('about', el('h2', {}, t('settings.buildTitle'))),
      col('', el('p', { class: 'note warn' }, t('common.hostHonesty')),
      buildMeta
        ? el('p', { class: 'small mono' }, `Build SHA-256: ${buildMeta.buildHash}`)
        : el('p', { class: 'small muted' }, 'Run npm run build to generate BUILD_HASH.json.'),
      el('p', { class: 'small muted' }, 'License: AGPL-3.0-only. Static files—anyone can copy and host.'))
    );

    container.append(...[relaysPanel, movePanel, linkPanel, openPanel, infraPanel, spamPanel, integrityPanel].filter(Boolean));
  }

  render();
  return () => { destroyed = true; };
}
