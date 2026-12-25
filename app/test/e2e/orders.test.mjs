// Ordering from an item's page, start to finish: a seller and buyers as whole apps with their own storage, one local
// relay between them, and a wallet server that hands out invoices but holds no money.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { FreemanApp } from '../../src/ui/app-state.js';
import { decodeBolt11 } from '../../src/core/bolt11.js';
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
after(async () => { apps.forEach(sleepApp); await Promise.all([relay.kill(), wallet.stop()]); });

async function phone(disk = new Map(), { lud16 = '' } = {}) {
  const app = new FreemanApp();
  for (const s of [app.store, app.identity.store, app.till.d.store].filter(Boolean)) {
    s.get = async (k) => (disk.has(k) ? structuredClone(disk.get(k)) : null);
    s.set = async (k, v) => { disk.set(k, structuredClone(v)); };
  }
  if (!disk.has('settings_v2')) disk.set('settings_v2', { ...app.settings, relays: [relay.url], fxSourcesOverride: { BTC: [], XMR: [] } });
  await app.init();
  if (lud16) app.wallets.lud16 = lud16;
  if (lud16) await app.persistWallets();
  app.disk = disk;
  apps.push(app);
  return app;
}
/** The phone goes in a pocket: nothing is running, only what was saved is left. */
function sleepApp(app) { app.pool.setRelays([]); app.pool.close?.(); app.activeDmSub?.close(); app.till.stop(); clearTimeout(app.outboxTimer); app.scheduleOutbox = () => {}; app.asleep = true; }

let shops = 0;
async function shop(item = {}, opts = {}) {
  const name = `apv${++shops}`;
  const s = await phone(new Map(), { lud16: wallet.address(name) });
  await s.openShop('APV');
  const { listing, sent } = await s.publishListing({ title: 'Notebook', price: '1000', currency: 'SATS', delivery: 'shipping', shippingCost: '250', location: 'Surrey, BC', terms: 'Ships in 2 days.', quantity: 1, category: 'other', ...item });
  assert.ok((await sent).ok);
  if (opts.noAddress) s.payToFor = () => '';
  return { s, listing, name };
}
const at = (app, id, state) => until(() => app.orders.get(id)?.state === state && app.orders.get(id), `${state}, is ${app.orders.get(id)?.state}`);
const everythingOnTheRelay = () => new Promise((ok) => {
  const ws = new WebSocket(relay.url);
  const got = [];
  ws.on('open', () => ws.send(JSON.stringify(['REQ', 'all', { limit: 5000 }])));
  ws.on('message', (m) => { const x = JSON.parse(String(m)); if (x[0] === 'EVENT') got.push(x[2]); if (x[0] === 'EOSE') { ws.close(); ok(got); } });
});

test('a shipped order with both phones on: two turns, shipping charged, nothing private in the clear', async () => {
  const { s, listing } = await shop();
  const b = await phone();
  const o = await b.buyerStartOrder(listing, { note: 'Hi, is the SECRETWORD one still there?' });
  assert.equal(o.amountStr, '1250');
  await at(s, o.id, 'requested');
  await until(() => s.orders.get(o.id).chat.length === 1, 'the message');
  assert.equal(s.unreadOrders(), 1);
  s.markOrderSeen(o.id);
  assert.equal(s.unreadOrders(), 0);
  await s.acceptOrder(o.id);
  const ready = await at(b, o.id, 'payment_requested'); // the yes and the invoice came together
  await b.sendOrderAction(o.id, 'send_address', { address: '100 Hidden Way, Surrey BC' });
  await until(() => s.orders.get(o.id).shippingAddress === '100 Hidden Way, Surrey BC', 'the address');
  const live = b.liveInvoice(ready);
  assert.equal(decodeBolt11(live.invoice).amountSats, 1250n);
  assert.equal(await b.checkOrderPaid(ready), false);
  wallet.pay(live.invoice);
  assert.equal(await b.checkOrderPaid(ready), true); // the buyer knows without the seller
  await Promise.all([at(s, o.id, 'paid'), at(b, o.id, 'paid')]);
  assert.equal(s.orders.get(o.id).paidManual, false);
  await until(() => s.listings.get(listing.coord).quantity === 0, 'stock');
  await s.sendOrderAction(o.id, 'handoff', { tracking: '' }); // plenty of parcels have no number
  await at(b, o.id, 'handed_off');
  await b.sendOrderAction(o.id, 'confirm_received');
  await at(s, o.id, 'completed');
  await b.sendOrderAction(o.id, 'chat', { text: 'Thanks!' }); // still talking after it's done
  await until(() => s.orders.get(o.id).chat.length === 2, 'the thanks');
  const wire = JSON.stringify(await everythingOnTheRelay());
  for (const x of ['Hidden Way', 'SECRETWORD', 'Thanks!', o.id, live.invoice]) assert.ok(!wire.includes(x), `${x} is on the relay for anyone to read`);
});

test('paid while the seller sleeps: the buyer gets an invoice and a yes from the wallet, the seller’s phone catches up by itself', async () => {
  const { s, listing } = await shop();
  const b = await phone();
  const o = await b.buyerStartOrder(listing);
  await at(s, o.id, 'requested');
  wallet.expiry = 3; // one second is less than a busy machine needs to pass it on
  await s.acceptOrder(o.id);
  wallet.expiry = 600;
  await at(b, o.id, 'payment_requested');
  sleepApp(s);
  await until(() => !b.liveInvoice(b.orders.get(o.id)), 'the first invoice to run out');
  assert.equal(b.liveInvoice(b.orders.get(o.id)), null, 'the first invoice ran out');
  await b.freshInvoice(b.orders.get(o.id));
  const live = b.liveInvoice(b.orders.get(o.id));
  assert.equal(decodeBolt11(live.invoice).amountSats, 1250n);
  wallet.pay(live.invoice);
  assert.equal(await b.checkOrderPaid(b.orders.get(o.id)), true);
  await sleep(200);
  const awake = await phone(s.disk);
  await at(awake, o.id, 'paid');
  await at(b, o.id, 'paid');
  assert.equal(awake.orders.get(o.id).paidManual, false);
  await until(() => awake.listings.get(listing.coord).quantity === 0, 'stock');
});

test('a receipt for money that went somewhere else never turns an order paid', async () => {
  const { s, listing, name } = await shop({ quantity: 5 });
  const eve = await phone();
  const claim = async (o, x) => {
    await eve.sendOrderAction(o.id, 'buyer_sent', { receipt: { invoice: x.pr, preimage: x.preimage, verifyUrl: `http://${wallet.address('x').split('@')[1]}/verify/${decodeBolt11(x.pr).paymentHash}` } });
    await until(() => s.claims.get(o.id) && !s.claims.get(o.id).busy, 'the check');
    await sleep(100);
    return s.orders.get(o.id).state;
  };
  const order = async () => { const o = await eve.buyerStartOrder(listing); await at(s, o.id, 'requested'); await s.acceptOrder(o.id); await at(eve, o.id, 'payment_requested'); return o; };
  const fromAddress = async (who, sats) => { const r = await fetch(`http://${wallet.address('x').split('@')[1]}/pay/${who}?amount=${sats * 1000}`); return wallet.pay((await r.json()).pr); };

  const one = await order();
  assert.equal(await claim(one, await fromAddress('eve', 1250)), 'payment_requested', 'paid herself at the same wallet company');
  assert.equal(s.claims.get(one.id).why, 'not for this address');
  const two = await order();
  assert.equal(await claim(two, await fromAddress(name, 10)), 'payment_requested', 'too little');
  const three = await order();
  const real = await fromAddress(name, 1250);
  assert.equal(await claim(three, real), 'paid', 'the honest one works');
  const four = await order();
  assert.equal(await claim(four, real), 'payment_requested', 'the same payment used twice');
});

test('a wallet server that doesn’t say whose invoice it is: the seller has to look, and it never goes green by itself', async () => {
  const { s, listing } = await shop();
  const b = await phone();
  const o = await b.buyerStartOrder(listing);
  await at(s, o.id, 'requested');
  wallet.noHash = true;
  try {
    wallet.expiry = 3;
    await s.acceptOrder(o.id);
    await at(b, o.id, 'payment_requested');
    wallet.expiry = 600;
    await until(() => !b.liveInvoice(b.orders.get(o.id)), 'the first invoice to run out');
    await b.freshInvoice(b.orders.get(o.id));
    wallet.pay(b.liveInvoice(b.orders.get(o.id)).invoice);
    assert.equal(await b.checkOrderPaid(b.orders.get(o.id)), true);
    await until(() => s.claims.get(o.id)?.why, 'the check');
    assert.equal(s.orders.get(o.id).state, 'payment_requested');
    assert.ok(s.orders.get(o.id).buyerReceipt.proof, 'the seller is told what the buyer’s wallet says');
    await s.markOrderPaidManually(o.id);
    assert.equal((await at(b, o.id, 'paid')).paidManual, true);
  } finally { wallet.noHash = false; wallet.expiry = 600; }
});

test('no address to fall back on: the buyer asks and the seller’s phone hands over a fresh invoice, once per ask', async () => {
  const { s, listing } = await shop({ delivery: 'pickup' }, { noAddress: true });
  const b = await phone();
  const o = await b.buyerStartOrder(listing);
  await at(s, o.id, 'requested');
  await s.acceptOrder(o.id);
  const yes = await at(b, o.id, 'accepted');
  assert.equal(yes.payTo, '');
  await b.freshInvoice(yes); // tapped Pay when they met
  const inv = b.liveInvoice(await at(b, o.id, 'payment_requested'));
  assert.equal(decodeBolt11(inv.invoice).amountSats, 1000n, 'no shipping when you meet');
  const before = wallet.made.size;
  s.catchUpOrders();
  await sleep(300);
  assert.equal(wallet.made.size, before, 'answered again for nothing');
  wallet.pay(inv.invoice);
  await at(s, o.id, 'paid');
});

test('the last one: a second buyer is told it sold, and a cancel doesn’t lose money that was already on its way', async () => {
  const { s, listing } = await shop();
  const [b1, b2] = [await phone(), await phone()];
  const [o1, o2] = [await b1.buyerStartOrder(listing), await b2.buyerStartOrder(listing)];
  await Promise.all([at(s, o1.id, 'requested'), at(s, o2.id, 'requested')]);
  await s.acceptOrder(o1.id);
  await assert.rejects(s.acceptOrder(o2.id), /enough/);
  await s.sendOrderAction(o2.id, 'cancel', { reason: 'sold_out' });
  assert.equal((await at(b2, o2.id, 'cancelled')).cancelReason, 'sold_out');
  const inv = b1.liveInvoice(await at(b1, o1.id, 'payment_requested')).invoice;
  await b1.sendOrderAction(o1.id, 'cancel');
  await at(s, o1.id, 'cancelled');
  wallet.pay(inv);
  await at(s, o1.id, 'paid');
  await at(b1, o1.id, 'paid');
});

test('signing up after ordering, and coming back on another phone with the private link', async () => {
  const { s, listing } = await shop();
  const b = await phone();
  const o = await b.buyerStartOrder(listing);
  await at(s, o.id, 'requested');
  await b.openShop('Riley'); // "Sell something yourself", halfway through buying
  await s.acceptOrder(o.id);
  await at(b, o.id, 'payment_requested');
  await b.sendOrderAction(o.id, 'send_address', { address: '1 Test Rd' });
  await until(() => s.orders.get(o.id).shippingAddress, 'the address, from the key that ordered');
  const link = b.orderLink(b.orders.get(o.id));
  sleepApp(b);
  const other = await phone();
  const id = await other.openOrderLink(link.split('#/keep/')[1]);
  assert.equal(id, o.id);
  await at(other, id, 'payment_requested');
  await other.sendOrderAction(id, 'chat', { text: 'Me again' });
  await until(() => s.orders.get(o.id).chat.some((m) => m.text === 'Me again'), 'a message from the new phone');
  await assert.rejects(other.openOrderLink('nonsense'));
});
