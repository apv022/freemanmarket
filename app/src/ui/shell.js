// Shared monochrome navigation rail and browser-local System/Light/Dark appearance controls.
import { el, clear, trustedSvg } from './dom.js';
import { t } from '../i18n/en.js';

const THEME_KEY = 'freeman.appearance';
const THEMES = ['system', 'light', 'dark'];

const ICON_PATHS = {
  sell: 'M12 5v14M5 12h14',
  inperson: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v6h-6v-2h4z',
  listings: 'M20.5 13 13 20.5a2 2 0 0 1-2.8 0L3 13.3V3h10.3l7.2 7.2a2 2 0 0 1 0 2.8ZM7.8 7.8h.01',
  browse: 'M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v6H3z M14 15h7v6h-7z',
  orders: 'm12 2 9 5v10l-9 5-9-5V7Zm0 10 9-5M3 7l9 5v10M7.5 4.5l9 5',
  wallets: 'M20 8H6a2 2 0 0 1 0-4h12v4M4 6v12a2 2 0 0 0 2 2h14V8m0 4h-5v4h5',
  identity: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 7 0 0 1 16 0',
  settings: 'M10 14l4-4m-5 1-3 3a3.5 3.5 0 0 0 5 5l3-3m1-3 3-3a3.5 3.5 0 0 0-5-5l-3 3',
  system: 'M2 4h20v13H2z M12 17v3m-4 0h8',
  light: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  dark: 'M21 14a9.5 9.5 0 0 1-11-11 9.5 9.5 0 1 0 11 11Z',
  check: 'm5 12.8 4.6 4.6L19.4 7.4',
  place: 'M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21ZM14.5 9.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  home: 'm4 11 8-7 8 7v9h-5v-6H9v6H4z',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M5 5l14 14M5 19 19 5',
};

export function iconSvg(name) {
  const d = ICON_PATHS[name] || ICON_PATHS.browse;
  return trustedSvg(`<svg xmlns="http://www.w3.org/2000/svg" class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`);
}

export function applyTheme(value) {
  const mode = THEMES.includes(value) ? value : 'system';
  document.documentElement.dataset.theme = mode;
  const radio = document.querySelector(`#appearance input[value="${mode}"]`);
  if (radio) radio.checked = true;
}

export function mountShell() {
  const head = document.querySelector('.top');
  const nav = document.getElementById('main-nav');
  const more = document.getElementById('menu-toggle');
  const appearance = document.getElementById('appearance');

  const items = [
    ['inperson', t('nav.inperson'), '#/inperson'],
    ['listings', t('nav.listings'), '#/listings'],
    ['sell', t('nav.sell'), '#/sell'],
    ['browse', t('nav.browse'), '#/'],
    ['orders', t('nav.orders'), '#/orders'],
    ['wallets', t('nav.wallets'), '#/wallets'],
    ['identity', t('nav.identity'), '#/identity'],
    ['settings', t('nav.settings'), '#/settings'],
  ];

  clear(nav);
  for (const [id, label, href] of items) {
    nav.appendChild(el('a', { href, dataset: { route: id } }, iconSvg(id), label));
  }

  const setOpen = (open) => {
    head.classList.toggle('expanded', open);
    more.setAttribute('aria-expanded', String(open));
    more.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    clear(more);
    more.appendChild(iconSvg(open ? 'close' : 'menu'));
  };
  setOpen(false);
  more.addEventListener('click', () => setOpen(!head.classList.contains('expanded')));
  nav.addEventListener('click', () => setOpen(false));
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && head.classList.contains('expanded')) {
      setOpen(false);
      more.focus();
    }
  });

  // Appearance switcher (System / Light / Dark)
  clear(appearance);
  appearance.appendChild(el('legend', { class: 'sr-only' }, t('appearance.legend')));
  for (const mode of THEMES) {
    const input = el('input', { type: 'radio', name: 'appearance', value: mode });
    appearance.appendChild(el('label', {}, input, iconSvg(mode), t(`appearance.${mode}`)));
  }

  let initial = 'system';
  try { initial = localStorage.getItem(THEME_KEY) || 'system'; } catch { /* ignore */ }
  applyTheme(initial);

  appearance.addEventListener('change', (e) => {
    applyTheme(e.target.value);
    try { localStorage.setItem(THEME_KEY, document.documentElement.dataset.theme); } catch { /* ignore */ }
  });
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY || e.key === null) applyTheme(e.newValue);
  });

  // Native 1-tap PWA install prompt on Android Chrome / Edge / Brave (iOS uses Share > Add to Home Screen)
  let deferredInstall = null;
  const installBtn = el('button', {
    type: 'button',
    class: 'small install-btn hidden',
    dataset: { testid: 'install-pwa-btn' },
    onClick: async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      try { await deferredInstall.userChoice; } catch { /* ignore */ }
      deferredInstall = null;
      installBtn.classList.add('hidden');
    },
  }, t('common.installApp'));
  head.appendChild(installBtn);

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    installBtn.classList.remove('hidden');
  });
  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    installBtn.classList.add('hidden');
  });

  return {
    setRoute(route) {
      document.documentElement.dataset.page = route;
      const mapped = route === 'item' ? 'browse' : route === 'order' ? 'orders' : route === 'edit' ? 'listings' : route;
      for (const a of nav.children) {
        if (a.dataset.route === mapped) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      }
    },
    /** Inside Sol: the way back to it, last in the menu. */
    setHome(href) {
      nav.querySelector('[data-route=sol]')?.remove();
      nav.append(el('a', { href, dataset: { route: 'sol' } }, iconSvg('home'), t('nav.sol')));
    },
    setFooterIdentity(label) {
      const slot = document.getElementById('foot-id');
      if (slot) slot.textContent = label || '';
    },
    /** How many orders have something new: beside Orders, on the menu button, in the tab's name and on the app's icon. */
    setOrderCount(n) {
      const link = nav.querySelector('[data-route=orders]');
      link?.querySelector('.count')?.remove();
      if (n) link?.append(el('span', { class: 'count', dataset: { testid: 'orders-count' } }, String(n), el('span', { class: 'sr-only' }, ` ${t('orders.new')}`)));
      more.classList.toggle('has-news', n > 0);
      document.title = document.title.replace(/^\(\d+\) /, '').replace(/^/, n ? `(${n}) ` : '');
      if (n) navigator.setAppBadge?.(n).catch?.(() => {}); else navigator.clearAppBadge?.().catch?.(() => {});
    },
    setNews(message, link = null) {
      const box = document.getElementById('news-bar');
      if (!box) return;
      clear(box);
      box.classList.toggle('hidden', !message);
      if (message) box.append(el('span', {}, message), el('a', { class: 'btn small', href: link.href }, link.label), el('button', { type: 'button', class: 'news-x', 'aria-label': t('common.close'), onClick: () => box.classList.add('hidden') }, '×'));
    },
    /** A signer app is asking about something, and this page can't go on until somebody answers there. */
    setApprovals(n, onStop) {
      const box = document.getElementById('signer-bar');
      if (!box) return;
      box.classList.toggle('hidden', !n);
      clear(box);
      if (n) box.append(el('span', {}, t(n > 1 ? 'account.approveMany' : 'account.approveOne', { n })), el('button', { type: 'button', class: 'btn small', dataset: { testid: 'signer-stop' }, onClick: onStop }, t('account.approveStop')));
    },
    setNetworkBanner(message, action = null) {
      const box = document.getElementById('net-banner');
      if (!box) return;
      clear(box);
      if (!message) {
        box.classList.add('hidden');
        return;
      }
      box.appendChild(el('span', {}, message));
      if (action) {
        box.appendChild(document.createTextNode(' '));
        box.appendChild(el('button', { type: 'button', class: 'small', onClick: action.onClick }, action.label));
      }
      box.classList.remove('hidden');
    },
  };
}
