// Receiving Wallets setup view:
//  - Lightning: Receive-only NWC (strictly refuses spend permissions!) + LUD-16/21 Lightning Address
//  - Bitcoin on-chain: Watch-only xpub/zpub/descriptor/address (refuses private keys/seeds!) + Address #0 verification + Esplora picker
//  - Monero: Lazy-loaded module on demand (fresh subaddress pool + local cmd/receipts helper + view-key warning)
//  - Honest Wallet Guide
import { el, clear, showToast } from '../dom.js';
import { t } from '../../i18n/en.js';
import { fetchLud16Metadata, HONEST_WALLET_GUIDE } from '../../pay/lightning.js';
import { parseWatchOnlyKey, deriveBip84Address, DEFAULT_ESPLORA_SERVERS } from '../../pay/bitcoin.js';

export function renderWalletsView(container, app) {
  let pendingBtcPreview = null;
  let moneroLoaded = Boolean(app.moneroModule);

  function render() {
    clear(container);
    container.append(
      el('h1', {}, t('wallets.title')),
      el('p', { class: 'muted' }, t('wallets.subtitle'))
    );

    // 1. Bitcoin Lightning
    const nwcIn = el('input', {
      type: 'password',
      placeholder: 'nostr+walletconnect://…',
      value: app.wallets.nwcUri || '',
      dataset: { testid: 'nwc-input' },
    });
    const nwcStatus = el('p', { class: 'small', dataset: { testid: 'nwc-status' } },
      app.wallets.nwcInfo
        ? `Connected receive-only: ${app.wallets.nwcInfo.alias} (${app.wallets.nwcInfo.network}) — methods: ${app.wallets.nwcInfo.methods.join(', ')}`
        : 'Not connected.');
    const ludIn = el('input', {
      type: 'text',
      placeholder: 'you@getalby.com',
      value: app.wallets.lud16 || '',
      dataset: { testid: 'lud16-input' },
    });

    const lnPanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('wallets.lnTitle')),
      el('label', {}, t('wallets.nwcLabel'), nwcIn),
      el('div', { class: 'actions' },
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'connect-nwc-btn' },
          onClick: async () => {
            try {
              const info = await app.connectNwc(nwcIn.value);
              showToast(`Receive-only wallet verified: ${info.alias}`);
              render();
            } catch (err) {
              nwcStatus.textContent = err.message;
              nwcStatus.className = 'note warn';
              showToast(err.message, true);
            }
          },
        }, t('wallets.nwcConnectBtn')),
        app.wallets.nwcUri
          ? el('button', {
            type: 'button', class: 'danger',
            onClick: async () => {
              if (app.nwcClient) { app.nwcClient.close(); app.nwcClient = null; }
              app.wallets.nwcUri = '';
              app.wallets.nwcInfo = null;
              await app.persistWallets();
              render();
            },
          }, 'Disconnect NWC')
          : null
      ),
      nwcStatus,
      el('label', {}, t('wallets.lud16Label'), ludIn),
      el('button', {
        type: 'button', dataset: { testid: 'save-lud16-btn' },
        onClick: async () => {
          try {
            await fetchLud16Metadata(ludIn.value);
            app.wallets.lud16 = ludIn.value.trim();
            await app.persistWallets();
            showToast('Lightning Address verified & saved.');
            render();
          } catch (err) {
            showToast(err.message, true);
          }
        },
      }, t('wallets.lud16SaveBtn'))
    );

    // 2. Bitcoin On-Chain (Watch-only)
    const btcIn = el('input', {
      type: 'text',
      placeholder: 'zpub… or wpkh(xpub…/0/*) or bc1q…',
      value: app.wallets.btcWatchKey || '',
      dataset: { testid: 'btc-xpub-input' },
    });
    const btcNetSel = el('select', { dataset: { testid: 'btc-network-select' } },
      ...['mainnet', 'signet', 'testnet', 'regtest'].map((n) =>
        el('option', { value: n, selected: n === (app.wallets.btcNetwork || 'mainnet') }, n)
      )
    );
    const btcErr = el('p', { class: 'small', dataset: { testid: 'btc-status' } },
      app.wallets.btcWatchKey
        ? `Saved (${app.wallets.btcNetwork}), next fresh index: #${app.wallets.btcNextIndex || 0}`
        : 'Not configured.');

    const btcPanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('wallets.btcTitle')),
      el('label', {}, t('wallets.btcXpubLabel'), btcIn),
      el('label', {}, 'Bitcoin network', btcNetSel),
      el('button', {
        type: 'button', dataset: { testid: 'preview-btc-btn' },
        onClick: () => {
          try {
            const parsed = parseWatchOnlyKey(btcIn.value, btcNetSel.value);
            const firstAddr = deriveBip84Address(parsed, 0);
            pendingBtcPreview = { raw: btcIn.value.trim(), network: btcNetSel.value, firstAddr, mode: parsed.mode };
            render();
          } catch (err) {
            btcErr.textContent = err.message;
            btcErr.className = 'note warn';
            showToast(err.message, true);
          }
        },
      }, 'Derive Address #0 to verify'),
      pendingBtcPreview
        ? el('div', { class: 'note ok stack', dataset: { testid: 'btc-preview-box' } },
          el('strong', {}, t('wallets.btcFirstAddrCheck')),
          el('code', { class: 'mono', dataset: { testid: 'btc-first-addr' } }, pendingBtcPreview.firstAddr),
          el('button', {
            type: 'button', class: 'primary', dataset: { testid: 'confirm-btc-btn' },
            onClick: async () => {
              app.wallets.btcWatchKey = pendingBtcPreview.raw;
              app.wallets.btcNetwork = pendingBtcPreview.network;
              app.wallets.btcNextIndex = 0;
              app.wallets.btcVerifiedFirstAddr = true;
              const defEsp = DEFAULT_ESPLORA_SERVERS[pendingBtcPreview.network]?.[0]?.url;
              if (defEsp) app.settings.esploraUrl = defEsp;
              await app.persistWallets();
              await app.persistSettings();
              pendingBtcPreview = null;
              showToast('Watch-only Bitcoin wallet saved.');
              render();
            },
          }, t('wallets.btcVerifyMatchBtn'))
        )
        : null,
      btcErr
    );

    // 3. Monero (Lazy-loaded on demand!)
    const xmrPanel = el('section', { class: 'panel stack', dataset: { testid: 'xmr-panel' } },
      el('h2', {}, t('wallets.xmrTitle')),
      el('p', { class: 'note warn' }, t('wallets.xmrViewKeyWarning'))
    );
    if (!moneroLoaded) {
      xmrPanel.appendChild(el('button', {
        type: 'button', dataset: { testid: 'load-xmr-btn' },
        onClick: async () => {
          await app.loadMonero();
          moneroLoaded = true;
          render();
        },
      }, t('wallets.xmrLoadBtn')));
    } else {
      const subIn = el('textarea', {
        placeholder: 'Paste fresh 8… (or 7… stagenet) Monero subaddresses, one per line',
        value: (app.wallets.xmrSubaddresses || []).join('\n'),
        dataset: { testid: 'xmr-subaddr-input' },
      });
      const helperIn = el('input', {
        type: 'url',
        placeholder: 'Optional local helper: http://127.0.0.1:7499/receipts',
        value: app.wallets.xmrHelperUrl || '',
        dataset: { testid: 'xmr-helper-input' },
      });
      const xmrNetSel = el('select', { dataset: { testid: 'xmr-network-select' } },
        ...['mainnet', 'stagenet', 'regtest', 'testnet'].map((n) =>
          el('option', { value: n, selected: n === (app.wallets.xmrNetwork || 'mainnet') }, n)
        )
      );
      xmrPanel.append(
        el('p', { class: 'small muted' }, app.moneroModule.MONERO_ARCHITECTURE_NOTES.wasmComparison),
        el('label', {}, 'Monero network', xmrNetSel),
        el('label', {}, t('wallets.xmrSubaddrLabel'), subIn),
        el('label', {}, 'Optional local receipt helper URL (127.0.0.1 only)', helperIn),
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'save-xmr-btn' },
          onClick: async () => {
            try {
              const lines = subIn.value.split('\n').map((s) => s.trim()).filter(Boolean);
              for (const line of lines) app.moneroModule.validateMoneroAddress(line, xmrNetSel.value);
              app.wallets.xmrNetwork = xmrNetSel.value;
              app.wallets.xmrSubaddresses = lines;
              app.wallets.xmrHelperUrl = helperIn.value.trim();
              await app.persistWallets();
              showToast(`Saved ${lines.length} Monero subaddress(es).`);
              render();
            } catch (err) {
              showToast(err.message, true);
            }
          },
        }, 'Save Monero settings')
      );
    }

    // 4. Honest Wallet Guide
    const guidePanel = el('section', { class: 'panel stack' },
      el('h2', {}, t('wallets.guideTitle')),
      ...HONEST_WALLET_GUIDE.map((w) => el('div', { class: 'note' },
        el('strong', {}, `${w.name} — ${w.custody}`),
        el('div', { class: 'small muted' }, `Fresh install receive: ${w.freshReceive}. ${w.note}`)
      ))
    );

    container.append(lnPanel, btcPanel, xmrPanel, guidePanel);
  }

  render();
  return () => {};
}
