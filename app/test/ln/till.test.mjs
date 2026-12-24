// The counter against real Lightning nodes: every way a sale can go wrong, with no browser in the way.
//   FM_BTCD_BIN=… FM_LND_BIN=… npm run test:ln
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { regtestAvailable } from './regtest.mjs';
import { startStage } from './stage.mjs';
import { Till, SALE, buyerNote } from '../../src/domain/till.js';
import { decodeCheckout } from '../../src/domain/checkout.js';
import { createLocalSigner } from '../../src/domain/identity.js';
import { generateSecretKey, unwrapNip17 } from '../../src/core/crypto.js';
import { checkLud21Verify, probeLightningAddress } from '../../src/pay/lightning.js';

const skip = regtestAvailable() ? false : 'needs FM_BTCD_BIN and FM_LND_BIN';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 9000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`waited too long for ${fn}`); await sleep(50); } }

let stage;
const signer = createLocalSigner(generateSecretKey());
const PEN = { pubkey: signer.pubkey, coord: '30402:x:pen', d: 'pen', title: 'Pen', priceRaw: '500', priceUnits: 500n, currency: 'SATS' };

function seller({ disk = new Map(), skew = 0, rehearsal = false } = {}) {
  const log = [];
  const clock = { skew };
  const store = { get: async (k) => structuredClone(disk.get(k)), set: async (k, v) => { disk.set(k, structuredClone(v)); } };
  const till = new Till({
    store, getSigner: (l) => (l.pubkey === signer.pubkey ? signer : null), // asked by key: a phone can hold several accounts
    resolveSats: async (l) => l.priceUnits, relays: () => [], sellerName: () => 'APV',
    getWallet: (_seller, { real } = {}) => ({ kind: rehearsal && !real ? 'rehearsal' : 'lud16', lud16: stage.wallet.address }),
    deliver: async (w) => log.push(['wrap', w]), onPaid: (s) => log.push(['paid', s.id, { ...s }]), onChange: () => {},
    now: () => Math.floor(Date.now() / 1000) + clock.skew,
  });
  return { till, disk, log, clock, paid: () => log.filter((x) => x[0] === 'paid') };
}
async function ready(s, listing = PEN) { await s.till.load(); s.till.arm(listing); const sale = await until(() => s.till.current()); return [sale, decodeCheckout(sale.payload)]; }
/** What the buyer's page does: ask the wallet server itself and insist on the secret. */
const buyerSees = (c) => checkLud21Verify(c.verifyUrl, { paymentHash: c.paymentHash, invoice: c.invoice, expectedAmountMsat: c.amountMsat, requirePreimage: true });

before(async () => { if (!skip) stage = await startStage({ relays: 0 }); }, { timeout: 90000 });
after(async () => { await stage?.stop(); });

test('address check makes a real invoice and learns that it can confirm', { skip }, async () => {
  const p = await probeLightningAddress(stage.wallet.address);
  assert.equal(p.confirms, true);
  assert.equal(p.minSats, 1n);
});

test('a pen sale: both phones learn it from the wallet, and only after it is paid', { skip }, async () => {
  const s = seller();
  const [sale, c] = await ready(s);
  assert.equal(c.amountSats, 500n);
  assert.equal(c.sellerName, 'APV');
  assert.equal((await buyerSees(c)).settled, false);
  assert.equal(sale.state, SALE.WAITING);
  const t0 = Date.now();
  assert.equal((await stage.ln.buyer.pay(c.invoice)).ok, true);
  await until(() => s.paid().length === 1);
  console.log(`    seller saw it ${Date.now() - t0} ms after the buyer started paying`);
  const b = await buyerSees(c);
  assert.equal(b.settled, true);
  assert.equal(s.till.sales.get(sale.id).manual, false);
  // the next customer's code is ready without a tap
  const next = await until(() => s.till.current());
  assert.notEqual(next.id, sale.id);
  s.till.stop();
});

test('double tap pays once', { skip }, async () => {
  const s = seller();
  const [, c] = await ready(s);
  const [a, b] = await Promise.all([stage.ln.buyer.pay(c.invoice), stage.ln.buyer.pay(c.invoice)]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  await until(() => s.paid().length === 1);
  await sleep(2500);
  assert.equal(s.paid().length, 1);
  s.till.stop();
});

test('wallet offline: says so, never says unpaid or paid, and catches up by itself', { skip }, async () => {
  const s = seller();
  const [sale, c] = await ready(s);
  stage.wallet.faults.down = true;
  assert.equal((await stage.ln.buyer.pay(c.invoice)).ok, true);
  await until(() => s.till.walletSilent(sale), 20000);
  assert.equal(s.paid().length, 0);
  assert.equal(sale.state, SALE.WAITING);
  stage.wallet.faults.down = false;
  s.till.wake();
  await until(() => s.paid().length === 1);
  s.till.stop();
});

test('wallet offline before the first code: keeps trying and recovers', { skip }, async () => {
  const s = seller();
  stage.wallet.faults.down = true;
  await s.till.load();
  s.till.arm(PEN);
  await until(() => s.till.problem);
  assert.equal(s.till.current(), null);
  stage.wallet.faults.down = false;
  await until(() => s.till.current(), 15000);
  assert.equal(s.till.problem, '');
  s.till.stop();
});

test('the wallet server lying about settled is not enough', { skip }, async () => {
  const s = seller();
  const [, c] = await ready(s);
  stage.wallet.faults.badPreimage = true;
  assert.equal((await buyerSees(c)).settled, false);
  await sleep(2600);
  assert.equal(s.paid().length, 0);
  stage.wallet.faults.badPreimage = false;
  stage.wallet.faults.lieSettled = true;
  assert.equal((await buyerSees(c)).settled, false); // the buyer's page wants the secret itself
  stage.wallet.faults.lieSettled = false;
  s.till.stop();
});

test('an invoice for the wrong amount never reaches the screen', { skip }, async () => {
  const s = seller();
  stage.wallet.faults.wrongAmount = 5000;
  await s.till.load();
  s.till.arm(PEN);
  await until(() => s.till.problem);
  assert.equal(s.till.current(), null);
  stage.wallet.faults.wrongAmount = 0;
  s.till.stop();
});

test('paid while both pages are closed: the seller sees it on reopening', { skip }, async () => {
  const s = seller();
  const [sale, c] = await ready(s);
  s.till.stop(); // phone in a pocket, browser threw the page away
  assert.equal((await stage.ln.buyer.pay(c.invoice)).ok, true);
  await sleep(500);
  assert.equal(s.disk.get('sales_v1').find((x) => x.id === sale.id).state, SALE.WAITING);
  const again = seller({ disk: s.disk });
  await again.till.load();
  await until(() => again.paid().length === 1);
  assert.equal(again.paid()[0][1], sale.id);
  assert.equal((await buyerSees(c)).settled, true);
  again.till.stop();
  const third = seller({ disk: s.disk }); // and it does not celebrate twice
  await third.till.load();
  await sleep(700);
  assert.equal(third.paid().length, 0);
  third.till.stop();
});

test('expired unpaid: goes away quietly, and the wallet refuses a late payment', { skip }, async () => {
  stage.wallet.faults.expirySec = 100; // shown for ten seconds, then swapped
  const s = seller();
  const [sale, c] = await ready(s);
  s.till.disarm();
  s.clock.skew = 400;
  await until(() => s.till.sales.get(sale.id).state === SALE.EXPIRED, 20000);
  assert.equal(s.paid().length, 0);
  stage.wallet.faults.expirySec = 1;
  const inv = await stage.ln.seller.createInvoice({ amountSats: 500, expirySec: 1 });
  await sleep(1600);
  assert.equal((await stage.ln.buyer.pay(inv.invoice)).ok, false);
  stage.wallet.faults.expirySec = 600;
  assert.ok(c.expiresAt > 0);
  s.till.stop();
});

test('paid at the last second, found after expiry: marked late, still paid', { skip }, async () => {
  const s = seller();
  const [sale, c] = await ready(s);
  s.till.stop();
  assert.equal((await stage.ln.buyer.pay(c.invoice)).ok, true);
  const later = seller({ disk: s.disk, skew: 3600 });
  await later.till.load();
  await until(() => later.paid().length === 1);
  assert.equal(later.paid()[0][2].late, true);
  assert.equal(later.paid()[0][1], sale.id);
  later.till.stop();
});

test('next customer: the code that left the screen is still watched', { skip }, async () => {
  const s = seller();
  const [sale, c] = await ready(s);
  await s.till.next();
  const other = await until(() => s.till.current());
  assert.notEqual(other.id, sale.id);
  await stage.ln.buyer.pay(c.invoice);
  await until(() => s.paid().some((p) => p[1] === sale.id), 12000);
  assert.equal(s.till.current().id, other.id);
  s.till.stop();
});

test('a wallet that cannot confirm: never guesses, one tap marks it and says who did', { skip }, async () => {
  stage.wallet.faults.noVerify = true;
  const s = seller();
  const [sale, c] = await ready(s);
  assert.equal(c.verifyUrl, '');
  assert.equal(s.till.confirms(sale), false);
  await stage.ln.buyer.pay(c.invoice);
  await sleep(2500);
  assert.equal(s.paid().length, 0);
  await s.till.markByHand(sale.id);
  assert.equal(s.paid()[0][2].manual, true);
  stage.wallet.faults.noVerify = false;
  s.till.stop();
});

test('private notes: only the phone that saw the code can send them, and they never mean paid', { skip }, async () => {
  const s = seller();
  const [sale, c] = await ready(s);
  const note = async (from, action) => (await unwrapNip17(await buyerNote(from, action), signer)).rumor;
  assert.equal(s.till.onBuyerNote(await note(c, 'sale_opened')), true);
  assert.equal(sale.buyer, 'opened');
  s.till.onBuyerNote(await note(c, 'sale_paying'));
  assert.equal(sale.buyer, 'paying');
  s.till.onBuyerNote(await note(c, 'sale_rehearsed'));
  s.till.onBuyerNote(await note(c, 'payment_verified'));
  assert.equal(sale.state, SALE.WAITING);
  assert.equal(s.till.onBuyerNote(await note({ ...c, sig: 'ab'.repeat(64) }, 'sale_paying')), false);
  s.till.stop();
});

test('practice never touches the wallet and can only become practice paid', { skip }, async () => {
  const before = stage.wallet.made.size;
  const s = seller({ rehearsal: true });
  const [sale, c] = await ready(s);
  assert.equal(c.rehearsal, true);
  assert.equal(c.invoice, undefined);
  assert.equal(stage.wallet.made.size, before);
  s.till.onBuyerNote((await unwrapNip17(await buyerNote(c, 'sale_rehearsed'), signer)).rumor);
  await until(() => s.paid().length === 1);
  assert.equal(s.paid()[0][2].rehearsal, true);
  assert.equal(s.till.markByHand(sale.id), null);
  s.till.stop();
});
