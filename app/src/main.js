// Freeman Market Nostr PWA entry point & router.
// Wires offline shell service worker, iOS visibility/pageshow/online resume, and all views.
import { FreemanApp } from './ui/app-state.js';
import { mountShell } from './ui/shell.js';
import { t } from './i18n/en.js';
import { renderBrowseView } from './ui/views/browse.js';
import { renderItemView } from './ui/views/item.js';
import { renderInPersonView } from './ui/views/inperson.js';
import { renderSellView } from './ui/views/sell.js';
import { renderOrdersView } from './ui/views/orders.js';
import { renderWalletsView } from './ui/views/wallets.js';
import { renderIdentityView } from './ui/views/identity.js';
import { renderSettingsView } from './ui/views/settings.js';

const shell = mountShell();
const app = new FreemanApp();
const main = document.getElementById('main');
let activeCleanup = null;

// Expose read-only test handle for automated browser E2E (never exposes raw secrets)
window.__FREEMAN_APP__ = app;

function parseRoute() {
  const hash = (location.hash || '#/').replace(/^#\/?/, '');
  const [head, ...rest] = hash.split('/');
  const param = rest.join('/');
  switch (head) {
    case 'item': return { route: 'item', param, signed: false };
    case 'signed': return { route: 'item', param, signed: true };
    case 'inperson': return { route: 'inperson' };
    case 'sell': return { route: 'sell' };
    case 'orders': return { route: 'orders', param: null };
    case 'order': return { route: 'order', param };
    case 'wallets': return { route: 'wallets' };
    case 'identity': return { route: 'identity' };
    case 'settings': return { route: 'settings' };
    default: return { route: 'browse' };
  }
}

function renderRoute() {
  if (activeCleanup) {
    try { activeCleanup(); } catch { /* ignore */ }
    activeCleanup = null;
  }
  const { route, param, signed } = parseRoute();
  shell.setRoute(route);

  const rec = app.identity.getActiveRecord();
  shell.setFooterIdentity(rec ? `${rec.name} (${rec.npub.slice(0, 12)}…)` : 'Browsing without an account');

  if (route === 'item') activeCleanup = renderItemView(main, app, param, { isSignedPayload: signed });
  else if (route === 'inperson') activeCleanup = renderInPersonView(main, app);
  else if (route === 'sell') activeCleanup = renderSellView(main, app);
  else if (route === 'orders' || route === 'order') activeCleanup = renderOrdersView(main, app, param || null);
  else if (route === 'wallets') activeCleanup = renderWalletsView(main, app);
  else if (route === 'identity') activeCleanup = renderIdentityView(main, app);
  else if (route === 'settings') activeCleanup = renderSettingsView(main, app);
  else activeCleanup = renderBrowseView(main, app);
}

// iOS Safari suspend/resume & network reconnect hooks
function wireLifecycleHooks() {
  const onResume = () => {
    if (document.visibilityState === 'hidden') return;
    app.handleResumeFromBackground();
  };
  document.addEventListener('visibilitychange', onResume);
  window.addEventListener('pageshow', (e) => { if (e.persisted) onResume(); });
  window.addEventListener('focus', onResume);
  window.addEventListener('online', () => {
    shell.setNetworkBanner('');
    app.handleResumeFromBackground();
  });
  window.addEventListener('offline', () => {
    shell.setNetworkBanner(t('common.offlineBanner'));
  });
  if (!navigator.onLine) shell.setNetworkBanner(t('common.offlineBanner'));

  // Safe Service Worker registration: prompts reload without disrupting open orders
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', () => {
          if (sw.state === 'installed' && navigator.serviceWorker.controller) {
            shell.setNetworkBanner(t('common.updateReady'), {
              label: t('common.reloadNow'),
              onClick: () => {
                sw.postMessage({ type: 'SKIP_WAITING' });
                location.reload();
              },
            });
          }
        });
      });
    }).catch(() => {});
  }
}

window.addEventListener('hashchange', renderRoute);

app.init().then(() => {
  wireLifecycleHooks();
  renderRoute();
});
