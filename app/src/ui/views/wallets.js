// Where the money goes. One simple question first (a Lightning address). Everything else is folded away:
// a receive-only wallet connection, Bitcoin on-chain (watch-only) and Monero (loaded only when opened).
import { el, clear, showToast } from '../dom.js';
import { col } from '../layout.js';
import { t } from '../../i18n/en.js';
import { dropdown } from '../select.js';
import { parseWatchOnlyKey, deriveBip84Address, DEFAULT_ESPLORA_SERVERS } from '../../pay/bitcoin.js';
import { lightningForm } from './inperson.js';
import { whose } from '../switch.js';

export function renderWalletsView(container, app) {
  let btcPreview = null;
  const open = { nwc: false, btc: false, xmr: false };

  function fold(key, title, note, ...body) {
    return el('details', { class: 'disclosure', open: open[key], dataset: { fold: key }, onToggle: (e) => { open[key] = e.target.open; } },
      el('summary', {}, title, note ? el('span', { class: 'pill ok' }, note) : null), ...body);
  }

  function lightning() {
    const info = app.wallets.lud16Info;
    const via = app.nwcClient ? 'nwc' : app.wallets.lud16 ? 'lud16' : '';
    return el('section', { class: 'panel stack', dataset: { testid: 'ln-panel' } },
      el('h2', {}, t('wallets.lnTitle')),
      via === 'lud16' ? el('div', { class: 'note ok', dataset: { testid: 'lud16-live' } },
        el('strong', {}, app.wallets.lud16), el('br'),
        info ? (info.confirms ? t('wallets.lnWorks') : t('wallets.lnByHand')) : '',
        info && info.minSats !== '1' ? ` ${t('wallets.lnMin', { n: info.minSats })}` : '') : null,
      via === 'nwc' ? el('p', { class: 'small muted' }, t('wallets.nwcFirst')) : null,
      lightningForm(app, () => { app.notify('wallets'); render(); }, { heading: false }),
      app.wallets.lud16 ? el('button', { type: 'button', class: 'small', onClick: async () => { app.wallets.lud16 = ''; app.wallets.lud16Info = null; await app.persistWallets(); render(); } }, t('wallets.remove')) : null);
  }

  function nwc() {
    const uri = el('input', { type: 'password', autocomplete: 'off', placeholder: 'nostr+walletconnect://…', dataset: { testid: 'nwc-input' } });
    const info = app.wallets.nwcInfo;
    const status = el('p', { class: 'small', dataset: { testid: 'nwc-status' } }, info ? t('wallets.nwcOn', { name: info.alias }) : '');
    return fold('nwc', t('wallets.nwcTitle'), app.nwcClient ? t('wallets.on') : '',
      el('p', { class: 'small muted' }, t('wallets.nwcBody')),
      el('label', {}, t('wallets.nwcLabel'), uri),
      el('div', { class: 'actions' },
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'connect-nwc-btn' },
          onClick: async (e) => {
            e.target.disabled = true;
            try {
              await app.connectNwc(uri.value);
              render();
            } catch (err) {
              status.textContent = err.message;
              status.className = 'note warn';
              e.target.disabled = false;
            }
          },
        }, t('wallets.nwcConnectBtn')),
        app.wallets.nwcUri ? el('button', {
          type: 'button',
          onClick: async () => {
            await app.disconnectNwc();
            render();
          },
        }, t('wallets.disconnect')) : null),
      status);
  }

  function btc() {
    const key = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'zpub… or bc1q…', value: app.wallets.btcWatchKey || '', dataset: { testid: 'btc-xpub-input' } });
    const net = dropdown({ label: t('wallets.btcNet'), testid: 'btc-network-select', value: app.wallets.btcNetwork || 'mainnet', options: ['mainnet', 'signet', 'testnet', 'regtest'].map((n) => [n, n]) });
    const status = el('p', { class: 'small', dataset: { testid: 'btc-status' } }, app.wallets.btcWatchKey ? t('wallets.btcSaved', { n: app.wallets.btcNextIndex || 0 }) : '');
    return fold('btc', t('wallets.btcTitle'), app.wallets.btcWatchKey ? t('wallets.on') : '',
      el('p', { class: 'small muted' }, t('wallets.btcBody')),
      el('label', {}, t('wallets.btcXpubLabel'), key),
      net,
      el('button', {
        type: 'button', dataset: { testid: 'preview-btc-btn' },
        onClick: () => {
          try {
            const parsed = parseWatchOnlyKey(key.value, net.value);
            btcPreview = { raw: key.value.trim(), network: net.value, firstAddr: deriveBip84Address(parsed, 0) };
            open.btc = true;
            render();
          } catch (err) {
            status.textContent = err.message;
            status.className = 'note warn';
          }
        },
      }, t('wallets.btcShow')),
      btcPreview ? el('div', { class: 'note ok stack', dataset: { testid: 'btc-preview-box' } },
        el('strong', {}, t('wallets.btcFirstAddrCheck')),
        el('code', { class: 'mono', dataset: { testid: 'btc-first-addr' } }, btcPreview.firstAddr),
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'confirm-btc-btn' },
          onClick: async () => {
            Object.assign(app.wallets, { btcWatchKey: btcPreview.raw, btcNetwork: btcPreview.network, btcNextIndex: 0, btcVerifiedFirstAddr: true });
            const server = DEFAULT_ESPLORA_SERVERS[btcPreview.network]?.[0]?.url;
            if (server) app.settings.esploraUrl = server;
            await app.persistWallets();
            await app.persistSettings();
            btcPreview = null;
            showToast(t('wallets.saved'));
            render();
          },
        }, t('wallets.btcVerifyMatchBtn'))) : null,
      status);
  }

  function xmr() {
    const box = fold('xmr', t('wallets.xmrTitle'), app.wallets.xmrSubaddresses.length ? t('wallets.on') : '', el('p', { class: 'small muted' }, t('wallets.xmrViewKeyWarning')));
    if (!app.moneroModule) {
      box.append(el('button', { type: 'button', dataset: { testid: 'load-xmr-btn' }, onClick: async () => { await app.loadMonero(); open.xmr = true; render(); } }, t('wallets.xmrLoadBtn')));
      return box;
    }
    const subs = el('textarea', { spellcheck: 'false', placeholder: '8…', value: (app.wallets.xmrSubaddresses || []).join('\n'), dataset: { testid: 'xmr-subaddr-input' } });
    const helper = el('input', { type: 'url', placeholder: 'http://127.0.0.1:7499/receipts', value: app.wallets.xmrHelperUrl || '', dataset: { testid: 'xmr-helper-input' } });
    const net = dropdown({ label: t('wallets.xmrNet'), testid: 'xmr-network-select', value: app.wallets.xmrNetwork || 'mainnet', options: ['mainnet', 'stagenet', 'regtest', 'testnet'].map((n) => [n, n]) });
    box.append(
      net,
      el('label', {}, t('wallets.xmrSubaddrLabel'), subs),
      el('label', {}, t('wallets.xmrHelper'), helper),
      el('button', {
        type: 'button', class: 'primary', dataset: { testid: 'save-xmr-btn' },
        onClick: async () => {
          try {
            const lines = subs.value.split('\n').map((s) => s.trim()).filter(Boolean);
            for (const line of lines) app.moneroModule.validateMoneroAddress(line, net.value);
            Object.assign(app.wallets, { xmrNetwork: net.value, xmrSubaddresses: lines, xmrHelperUrl: helper.value.trim() });
            await app.persistWallets();
            showToast(t('wallets.saved'));
            render();
          } catch (err) { showToast(err.message, true); }
        },
      }, t('common.save')));
    return box;
  }

  function render() {
    clear(container);
    container.append(el('h1', {}, t('wallets.title')), whose(app, 'wallets.as') || '', el('p', { class: 'muted' }, t('wallets.subtitle')), el('div', { class: 'split' }, col('main', lightning()), col('side', nwc(), btc(), xmr())));
  }

  let who = app.activeKey;
  render();
  return app.subscribeChange((why) => {
    if (why !== 'identity' || who === app.activeKey) return;
    who = app.activeKey;
    btcPreview = null; // it was the other account's
    render();
  });
}
