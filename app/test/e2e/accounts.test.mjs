// Several accounts on one phone. What one of them lists, sells, follows, or gets paid with never shows up under
// another, and a sale made under one still comes through while another is in use.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { FreemanApp } from '../../src/ui/app-state.js';
import { emptyWallet } from '../../src/domain/belongings.js';
import { startRelay } from '../ln/stage.mjs';
import { startFakeWallet } from '../harness/fake-wallet.mjs';

globalThis.WebSocket ??= WebSocket;
globalThis.location ??= { href: 'https://shop.example/#/', hash: '' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, why, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`waited too long: ${why}`); await sleep(40); } }

let relay;
let wallet;
const apps = [];
before(async () => { [relay, wallet] = await Promise.all([startRelay(), startFakeWallet()]); });
after(async () => { apps.forEach(off); await Promise.all([relay.kill(), wallet.stop()]); });

async function phone(disk = new Map()) {
  const app = new FreemanApp();
  for (const s of new Set([app.store, app.identity.store, app.till.d.store])) {
    s.get = async (k) => (disk.has(k) ? structuredClone(disk.get(k)) : null);
    s.set = async (k, v) => { disk.set(k, structuredClone(v)); };
  }
  if (!disk.has('settings_v2')) disk.set('settings_v2', { ...app.settings, relays: [relay.url], fxSourcesOverride: { BTC: [], XMR: [] } });
  await app.init();
  app.disk = disk;
  apps.push(app);
  return app;
}
function off(app) { app.pool.setRelays([]); app.pool.close?.(); app.activeDmSub?.close(); app.till.stop(); clearTimeout(app.outboxTimer); clearTimeout(app.cacheTimer); app.scheduleOutbox = () => {}; }
async function reload(app) { await app.persistCachedListings(); off(app); return phone(app.disk); }
const pen = { title: 'Pen', price: '500', currency: 'SATS', delivery: 'pickup', quantity: 5, category: 'other' };
const titles = (app) => app.myListings().map((l) => l.title);
const STRANGER = 'ab'.repeat(32);
const XPUB = 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs'; // the published BIP-84 example

test('switch to a new account, reload, and switch back: each has only its own', async () => {
  let a = await phone();
  const old = await a.openShop('Old');
  a.wallets.lud16 = wallet.address('old');
  await a.persistWallets();
  await a.publishListing(pen);
  await a.publishListing({ ...pen, title: 'Hat' }, { draft: true });
  await a.toggleFollowSeller(STRANGER);
  await a.toggleSaveListing('30402:x:y');
  await a.mutePubkey('cd'.repeat(32));
  a.setCounterItem(a.myListings()[0].coord);
  await a.rememberPurchase('h1', { title: 'Tea', at: 5 });

  const fresh = await a.openShop('New');
  const blank = (x) => {
    assert.deepEqual(titles(x), []);
    assert.equal(x.wallets.lud16, '');
    assert.equal(x.hasLightning(), false);
    assert.equal(x.counterItem, null);
    assert.deepEqual([x.myFollows.size, x.savedCoords.size, x.mutedPubkeys.size, x.myOrders().length, x.myPurchases().length], [0, 0, 0, 0, 0]);
    assert.deepEqual(x.elsewhere((k) => [...x.listings.values()].filter((l) => l.pubkey === k).length).map((e) => [e.rec.name, e.n]), [['Old', 2]]);
  };
  blank(a);
  a = await reload(a);
  assert.equal(a.activeKey, fresh.pubkey);
  blank(a);
  await a.fetchMyListings(); // the relay sends everybody's, and still only one account's are shown
  blank(a);

  await a.useAccount(old.id);
  const whole = (x) => {
    assert.deepEqual(titles(x).sort(), ['Hat', 'Pen']);
    assert.equal(x.wallets.lud16, wallet.address('old'));
    assert.ok(x.counterItem);
    assert.deepEqual([x.myFollows.size, x.savedCoords.size, x.mutedPubkeys.size, x.myPurchases().length], [1, 1, 1, 1]);
  };
  whole(a);
  a = await reload(a);
  assert.equal(a.activeKey, old.pubkey);
  whole(a);
});

test('an order for one account is answered and paid to that account while another is in use', async () => {
  const s = await phone();
  const one = await s.openShop('One');
  s.wallets.lud16 = wallet.address('one');
  await s.persistWallets();
  const { listing, sent } = await s.publishListing({ ...pen, delivery: 'shipping', shippingCost: '0', location: 'Surrey, BC', terms: 'Ships in 2 days.' });
  assert.ok((await sent).ok);
  await s.openShop('Two');
  s.wallets.lud16 = wallet.address('two');
  await s.persistWallets();

  const b = await phone();
  const o = await b.buyerStartOrder(listing);
  await until(() => s.orders.get(o.id), 'the order');
  assert.equal(s.myOrders().length, 0, 'the other account’s order is not in this list');
  assert.equal(s.unreadOrders(), 1, 'but nobody misses it');
  assert.deepEqual(s.elsewhere((k) => s.unreadOrders(k)).map((e) => [e.rec.name, e.n]), [['One', 1]]);
  await s.acceptOrder(o.id);
  const ready = await until(() => b.orders.get(o.id)?.paymentRequest && b.orders.get(o.id), 'the invoice');
  assert.equal(ready.payTo, wallet.address('one'), 'paid to the wrong account');
  wallet.pay(b.liveInvoice(ready).invoice);
  await until(() => s.orders.get(o.id).state === 'paid', 'paid, with the other account in use', 15000);
  await s.useAccount(one.id);
  assert.equal(s.myOrders().length, 1);
});

test('an account with nowhere to get paid says so, and never borrows another’s address', async () => {
  const s = await phone();
  const one = await s.openShop('One');
  s.wallets.lud16 = wallet.address('lender');
  await s.persistWallets();
  const two = await s.openShop('Two');
  await assert.rejects(s.till.createInvoice({ seller: two.pubkey, amountSats: 5n, memo: 'x' }), { code: 'no_wallet' });
  assert.ok((await s.till.createInvoice({ seller: one.pubkey, amountSats: 5n, memo: 'x' })).invoice);
  await s.sameWalletAs(one.pubkey); // they tapped it
  assert.equal(s.wallets.lud16, wallet.address('lender'));
});

test('a phone from before accounts were kept apart: whoever was selling keeps the wallet', async () => {
  let a = await phone();
  const seller = await a.openShop('Seller');
  await a.publishListing(pen);
  await a.openShop('Later');
  await a.persistCachedListings();
  off(a);
  const { disk } = a;
  for (const k of ['account_wallets_v1', 'account_lists_v1', 'account_counter_v1']) disk.delete(k);
  const coord = [...a.listings.values()].find((l) => l.pubkey === seller.pubkey).coord;
  disk.set('wallets_v2', { ...emptyWallet(), lud16: 'seller@cake.cash' });
  disk.set('follows_v2', [STRANGER]);
  disk.set('counter_item_v1', coord);
  a = await phone(disk);
  assert.equal(a.wallets.lud16, '', 'the newer account inherited an address');
  assert.equal(a.myFollows.size, 0);
  await a.useAccount(seller.id);
  assert.equal(a.wallets.lud16, 'seller@cake.cash');
  assert.equal(a.myFollows.size, 1);
  assert.equal(a.counterItem, coord);
  assert.equal(disk.get('wallets_v2'), null, 'a second copy was left behind');
  a = await reload(a);
  assert.equal(a.wallets.lud16, 'seller@cake.cash');
});

test('set up before signing in: the first account takes it over, the second starts empty', async () => {
  const a = await phone();
  a.wallets.lud16 = 'me@cake.cash';
  await a.persistWallets();
  await a.toggleFollowSeller(STRANGER);
  await a.rememberPurchase('h2', { title: 'Tea', at: 5 });
  await a.openShop('First');
  assert.deepEqual([a.wallets.lud16, a.myFollows.size, a.myPurchases().length], ['me@cake.cash', 1, 1]);
  await a.openShop('Second');
  assert.deepEqual([a.wallets.lud16, a.myFollows.size, a.myPurchases().length], ['', 0, 0]);
});

test('two accounts with the same Bitcoin key never hand out the same address', async () => {
  const s = await phone();
  const given = [];
  for (const name of ['One', 'Two', 'One again']) {
    if (name === 'One again') await s.useAccount(s.identity.identities[0].id); else await s.openShop(name);
    Object.assign(s.wallets, { btcWatchKey: XPUB, btcNetwork: 'mainnet' });
    const { listing } = await s.publishListing({ ...pen, title: name, accepts: ['btc'], delivery: 'shipping', shippingCost: '0', location: 'x', terms: 'x' });
    const b = await phone();
    const o = await b.buyerStartOrder(listing);
    await until(() => s.orders.get(o.id), 'the order');
    const { payments } = await s.createSellerInvoiceForOrder(s.orders.get(o.id), { amountSats: 500n, media: ['btc'] });
    given.push(payments[0].value);
  }
  assert.equal(new Set(given).size, 3, given.join());
});

test('taking an account off the phone takes its wallet too, and leaves the other’s', async () => {
  const s = await phone();
  const one = await s.openShop('One');
  s.wallets.lud16 = 'one@cake.cash';
  await s.persistWallets();
  const two = await s.openShop('Two');
  s.wallets.lud16 = 'two@cake.cash';
  await s.persistWallets();
  await s.removeAccount(one.id);
  assert.deepEqual(Object.keys(s.disk.get('account_wallets_v1')), [two.pubkey]);
  assert.equal(s.wallets.lud16, 'two@cake.cash');
});
