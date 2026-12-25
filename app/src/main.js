// Freeman Market entry point: routes, the Paid screen for the seller, resume hooks, offline shell.
import { onSol, isOffline } from './core/host.js';
import { FreemanApp } from './ui/app-state.js';
import { stopWaitingForSigner } from './domain/identity.js';
import { mountShell } from './ui/shell.js';
import { accountsMenu } from './ui/accounts-menu.js';
import { primeAudio, showPaid, playNudge } from './ui/dom.js';
import { t } from './i18n/en.js';
import { formatSats } from './core/money.js';
import { renderBrowseView } from './ui/views/browse.js';
import { renderCheckoutView } from './ui/views/checkout.js';
import { renderItemView } from './ui/views/item.js';
import { renderInPersonView } from './ui/views/inperson.js';
import { renderShopView } from './ui/views/shop.js';
import { renderSellView, renderEditView } from './ui/views/sell.js';
import { renderListingsView } from './ui/views/listings.js';
import { renderOrdersView, renderKeepView, orderLabel } from './ui/views/orders.js';
import { renderWalletsView } from './ui/views/wallets.js';
import { renderIdentityView } from './ui/views/identity.js';
import { renderSettingsView } from './ui/views/settings.js';

const shell = mountShell();

// Inside Sol, everything below reaches the network through the Anchor. It has to be in place before anything connects.
if (onSol) window.addEventListener('sol-home', (e) => shell.setHome(e.detail));
if (onSol) await import('./core/solnet.js').then((x) => x.startSolNet());

const app = new FreemanApp();
const accounts = accountsMenu(app, document.getElementById('account-btn'));
const main = document.getElementById('main');
const LOCAL = ['127.0.0.1', 'localhost'].includes(location.hostname);
let leave = null;

if (LOCAL) window.__FREEMAN_APP__ = app; // tests only

const ROUTES = {
  '': ['browse', () => renderBrowseView(main, app)],
  p: ['pay', (x) => renderCheckoutView(main, app, x)],
  item: ['item', (x) => renderItemView(main, app, x)],
  signed: ['item', (x) => renderItemView(main, app, x, { isSignedPayload: true })],
  inperson: ['inperson', () => renderInPersonView(main, app)],
  sell: ['sell', (x) => renderSellView(main, app, x)],
  shop: ['browse', (x) => renderShopView(main, app, x)],
  listings: ['listings', () => renderListingsView(main, app)],
  edit: ['edit', (x) => renderEditView(main, app, decodeURIComponent(x))],
  orders: ['orders', () => renderOrdersView(main, app, null)],
  order: ['order', (x) => renderOrdersView(main, app, decodeURIComponent(x))],
  keep: ['order', (x) => renderKeepView(main, app, x)],
  wallets: ['wallets', () => renderWalletsView(main, app)],
  identity: ['identity', (x) => renderIdentityView(main, app, x)],
  settings: ['settings', () => renderSettingsView(main, app)],
  relays: ['settings', later(() => import('./ui/views/relays.js'), (x) => x.renderRelaysView(main, app))],
  move: ['settings', later(() => import('./ui/views/move.js'), (x) => x.renderMoveView(main, app))],
};

/** Pages few people open come when they are asked for. They are part of the offline copy all the same. */
function later(load, draw) {
  return () => {
    let gone = false;
    let end = null;
    main.replaceChildren();
    load().then((x) => { if (!gone) end = draw(x); }, () => { if (!gone) main.textContent = t('common.failed'); });
    return () => { gone = true; end?.(); };
  };
}

function route() {
  const [head, ...rest] = location.hash.replace(/^#\/?/, '').split('/');
  return [ROUTES[head] || ROUTES[''], rest.join('/')];
}

const sayWho = () => shell.setFooterIdentity(app.identity.getActiveRecord()?.name || '');
app.subscribeChange((why) => { if (why === 'identity' || why === 'init') sayWho(); if (why === 'signer') shell.setApprovals(app.approvals, stopWaitingForSigner); });

function render() {
  try { leave?.(); } catch { /* the old page is gone either way */ }
  const [[name, view], param] = route();
  shell.setRoute(name);
  shell.setNews('');
  accounts.draw();
  // A buyer at the counter needs no feed and no inbox. Everyone else does.
  if (name !== 'pay') app.startNetwork();
  if (name === 'browse' || name === 'item') app.startFeedSubscription(); else app.stopFeedSubscription();
  sayWho();
  leave = view(param);
  window.scrollTo(0, 0);
}

// ---- the seller's Paid screen, whatever page they are on ----
const unseen = [];
app.subscribeChange((why) => {
  if (!why.startsWith('sale-paid:')) return;
  const sale = app.till.sales.get(why.slice(10));
  if (sale) { unseen.push(sale); celebrate(); }
});

function celebrate() {
  const last = unseen[unseen.length - 1];
  const real = unseen.filter((s) => !s.rehearsal);
  const many = real.length > 1;
  const done = () => { unseen.length = 0; };
  showPaid({
    amount: formatSats(many ? real.reduce((n, s) => n + BigInt(s.sats), 0n) : last.sats),
    title: many ? t('paid.several', { n: real.length }) : last.title,
    rehearsal: !real.length, manual: !many && last.manual, sound: app.soundEnabled,
    note: !real.length ? t('practice.sellerNote') : !many && last.manual ? t('paid.sellerManual') : t('paid.sellerNote'),
    warn: many ? '' : last.twice ? t('paid.twice') : last.late ? t('paid.late') : last.overpaid ? t('paid.over') : '',
    actions: [{ label: t('paid.next'), testid: 'paid-next', onClick: () => { done(); if (route()[0][0] !== 'inperson') location.hash = '#/inperson'; } }],
  });
}

// ---- something new on an order, whatever page they are on ----
app.subscribeChange((why) => {
  if (/^(order|orders-seen|init|identity)/.test(why)) shell.setOrderCount(app.unreadOrders());
  if (!why.startsWith('order-news:')) return;
  const order = app.orders.get(why.slice(11));
  const last = [...(app.orderEvents.get(order?.id)?.values() || [])].sort((a, b) => b.created_at - a.created_at)[0];
  const here = route();
  if (!order || here[0][0] === 'pay' || (here[0][0] === 'order' && decodeURIComponent(here[1]) === order.id && document.visibilityState === 'visible')) return;
  if (last?.kind === 17 || (last?.tags || []).some((x) => x[1] === 'ask_invoice')) return; // the green screen says those better
  const fresh = app.isSellerOf(order) && order.state === 'requested' && order.chat.length < 2;
  const text = t(fresh ? 'orders.newOrder' : last?.kind === 14 ? 'orders.newMessage' : 'orders.newState', { title: order.listingTitle, state: orderLabel(app, order) });
  playNudge({ enabled: app.soundEnabled });
  shell.setNews(text, { label: t('orders.open'), href: `#/order/${encodeURIComponent(order.id)}` });
});

// ---- phones sleep, signal drops ----
function wireLifecycle() {
  let last = 0;
  const resume = () => {
    if (document.visibilityState === 'hidden' || Date.now() - last < 800) return;
    last = Date.now();
    app.handleResumeFromBackground();
  };
  const online = () => { shell.setNetworkBanner(isOffline() && route()[0][0] !== 'pay' ? t(onSol ? 'common.anchorAway' : 'common.offlineBanner') : ''); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') app.handleHidden(); else resume(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) resume(); });
  window.addEventListener('focus', resume);
  window.addEventListener('online', () => { online(); resume(); });
  window.addEventListener('offline', online);
  online();
}

function wireOfflineShell() {
  if (!('serviceWorker' in navigator) || (location.protocol !== 'https:' && !LOCAL && !onSol)) return;
  let reloading = false;
  const had = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (had && !reloading) { reloading = true; location.reload(); }
  });
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    const offer = () => {
      // Never interrupt someone who is paying or being paid.
      if (!reg.waiting || !navigator.serviceWorker.controller || route()[0][0] === 'pay') return;
      shell.setNetworkBanner(t('common.updateReady'), { label: t('common.reloadNow'), onClick: () => reg.waiting?.postMessage({ type: 'SKIP_WAITING' }) });
    };
    offer();
    reg.addEventListener('updatefound', () => reg.installing?.addEventListener('statechange', offer));
    // An installed app can stay open for days and never load a page again, so look whenever they come back to it.
    let looked = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      offer();
      if (Date.now() - looked < 10 * 60 * 1000) return;
      looked = Date.now();
      reg.update().catch(() => {});
    });
  }).catch(() => {});
}

primeAudio();
window.addEventListener('hashchange', render);
// "Add an item" while still looking at the one just added: same address, so the browser wouldn't do anything.
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href^="#/"]');
  if (a && a.getAttribute('href') === location.hash && !e.defaultPrevented && !e.metaKey && !e.ctrlKey) render();
});

// Storage can hang in some private windows. A buyer should never wait for it.
const ready = app.init({ light: true }).catch(() => {});
Promise.race([ready, new Promise((r) => setTimeout(r, 1500))]).then(() => {
  render();
  wireLifecycle();
  setTimeout(wireOfflineShell, 1500); // after the first screen, so it never competes with it
});
