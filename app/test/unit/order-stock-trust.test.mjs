import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey, finalizeEvent, wrapNip17, unwrapNip17, nip44Encrypt } from '../../src/core/crypto.js';
import { createLocalSigner } from '../../src/domain/identity.js';
import {
  StockLedger,
  ORDER_STATES,
  reduceOrderEvents,
  buildOrderCreateRumor,
  buildPaymentRequestRumor,
  buildOrderActionRumor,
  buildShippingUpdateRumor,
  buildBuyerReceiptRumor,
  buildChatRumor,
} from '../../src/domain/order.js';
import { computeSellerTrustFacts, filterListingsForFeed, countLeadingZeroBits, buildBuyerNoteEventTemplate } from '../../src/domain/trust.js';

function makeRumor(tmpl, pubkey, idSuffix) {
  return { ...tmpl, pubkey, id: idSuffix.padStart(64, '0') };
}

test('Order state machine: idempotent under duplicates & out-of-order delivery, buyer cannot mark Paid', () => {
  const sellerPk = getPublicKey(generateSecretKey());
  const buyerPk = getPublicKey(generateSecretKey());
  const coord = `30402:${sellerPk}:pen-1`;
  const t0 = 1_767_000_000;

  const evCreate = makeRumor(buildOrderCreateRumor({
    orderId: 'ord-a', sellerPubkey: sellerPk, listingCoord: coord, listingTitle: 'Pen',
    quantity: 1, amountStr: '500', currency: 'SATS', delivery: 'pickup', nowSec: t0,
  }), buyerPk, '1');
  const evAccept = makeRumor(buildOrderActionRumor({
    orderId: 'ord-a', peerPubkey: buyerPk, action: 'accept', gammaStatus: 'pending', nowSec: t0 + 1,
  }), sellerPk, '2');
  const evInspect = makeRumor(buildOrderActionRumor({
    orderId: 'ord-a', peerPubkey: sellerPk, action: 'inspect_ok', nowSec: t0 + 2,
  }), buyerPk, '3');
  const evPayReq = makeRumor(buildPaymentRequestRumor({
    orderId: 'ord-a', buyerPubkey: buyerPk, amountStr: '500', currency: 'SATS',
    payments: [{ medium: 'lightning', value: 'lnbc5u1test' }], nowSec: t0 + 3,
  }), sellerPk, '4');
  // Hostile buyer attempts to spoof payment_verified! Must be REJECTED!
  const evSpoofPaid = makeRumor(buildOrderActionRumor({
    orderId: 'ord-a', peerPubkey: sellerPk, action: 'payment_verified', gammaStatus: 'confirmed', nowSec: t0 + 4,
  }), buyerPk, '5');
  const evBuyerReceipt = makeRumor(buildBuyerReceiptRumor({
    orderId: 'ord-a', sellerPubkey: sellerPk, medium: 'lightning', reference: 'lnbc5u1test', amountStr: '500', nowSec: t0 + 5,
  }), buyerPk, '6');

  // Feed scrambled + duplicated events
  const scrambled = [evBuyerReceipt, evSpoofPaid, evPayReq, evAccept, evCreate, evInspect, evPayReq, evAccept];
  const ledger = new StockLedger();
  ledger.setListingStock(coord, 1);
  const state = reduceOrderEvents(scrambled, { stockLedger: ledger });

  assert.equal(state.state, ORDER_STATES.PAYMENT_REQUESTED);
  assert.equal(state.paidVerified, false, 'Buyer spoof and kind:17 receipt must NEVER mark Paid');
  assert.equal(state.buyerClaimedPaid, true);
  assert.equal(ledger.available(coord), 0);

  // Seller verifies payment -> Paid -> Handoff -> Buyer confirms received -> Completed
  const evPaid = makeRumor(buildOrderActionRumor({
    orderId: 'ord-a', peerPubkey: buyerPk, action: 'payment_verified', gammaStatus: 'confirmed',
    extraTags: [['paid_by', 'seller_wallet_verified']], nowSec: t0 + 10,
  }), sellerPk, '7');
  const evHandoff = makeRumor(buildShippingUpdateRumor({
    orderId: 'ord-a', buyerPubkey: buyerPk, status: 'delivered', nowSec: t0 + 11,
  }), sellerPk, '8');
  const evRecv = makeRumor(buildOrderActionRumor({
    orderId: 'ord-a', peerPubkey: sellerPk, action: 'confirm_received', gammaStatus: 'completed', nowSec: t0 + 12,
  }), buyerPk, '9');

  const ledger2 = new StockLedger();
  ledger2.setListingStock(coord, 1);
  const done = reduceOrderEvents([...scrambled, evRecv, evPaid, evHandoff], { stockLedger: ledger2 });
  assert.equal(done.state, ORDER_STATES.COMPLETED);
  assert.equal(done.paidVerified, true);
  assert.equal(ledger2.available(coord), 0);
});

test('Atomic stock race: two buyers cannot both reserve the last item', () => {
  const sellerPk = getPublicKey(generateSecretKey());
  const buyer1 = getPublicKey(generateSecretKey());
  const buyer2 = getPublicKey(generateSecretKey());
  const coord = `30402:${sellerPk}:last-pen`;
  const ledger = new StockLedger();
  ledger.setListingStock(coord, 1);

  const r1 = ledger.tryReserve(coord, 'ord-1', 1);
  const r2 = ledger.tryReserve(coord, 'ord-2', 1);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.equal(ledger.available(coord), 0);

  // Verify reducer enforces stock lock on second accept too
  const t0 = 1_767_000_000;
  const o2 = reduceOrderEvents([
    makeRumor(buildOrderCreateRumor({ orderId: 'ord-2', sellerPubkey: sellerPk, listingCoord: coord, listingTitle: 'Pen', quantity: 1, amountStr: '500', nowSec: t0 }), buyer2, '10'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-2', peerPubkey: buyer2, action: 'accept', nowSec: t0 + 1 }), sellerPk, '11'),
  ], { stockLedger: ledger });
  assert.equal(o2.state, ORDER_STATES.REQUESTED, 'Second buyer accept must fail when stock is 0');
});

test('Shipping address rejected before accept; dispute requires mutual cancel + refund ack & never restocks unreturned parcel', () => {
  const sellerPk = getPublicKey(generateSecretKey());
  const buyerPk = getPublicKey(generateSecretKey());
  const coord = `30402:${sellerPk}:ship-1`;
  const t0 = 1_767_000_000;
  const ledger = new StockLedger();
  ledger.setListingStock(coord, 1);

  const events = [
    makeRumor(buildOrderCreateRumor({ orderId: 'ord-s', sellerPubkey: sellerPk, listingCoord: coord, listingTitle: 'Book', quantity: 1, amountStr: '1000', delivery: 'shipping', nowSec: t0 }), buyerPk, '20'),
    // Premature shipping address before seller accept -> rejected!
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: sellerPk, action: 'send_address', extraTags: [['address', '123 Maple']], nowSec: t0 + 1 }), buyerPk, '21'),
  ];
  const s1 = reduceOrderEvents(events, { stockLedger: ledger });
  assert.equal(s1.shippingAddress, null);

  // Accept -> send address -> payment -> paid -> shipped -> dispute
  events.push(
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: buyerPk, action: 'accept', nowSec: t0 + 2 }), sellerPk, '22'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: sellerPk, action: 'send_address', extraTags: [['address', '123 Maple']], nowSec: t0 + 3 }), buyerPk, '23'),
    makeRumor(buildPaymentRequestRumor({ orderId: 'ord-s', buyerPubkey: buyerPk, amountStr: '1000', payments: [{ medium: 'bitcoin', value: 'bc1qtest' }], nowSec: t0 + 4 }), sellerPk, '24'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: buyerPk, action: 'payment_verified', nowSec: t0 + 5 }), sellerPk, '25'),
    makeRumor(buildShippingUpdateRumor({ orderId: 'ord-s', buyerPubkey: buyerPk, tracking: 'CP-999', nowSec: t0 + 6 }), sellerPk, '26'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: sellerPk, action: 'dispute', content: 'Parcel missing', nowSec: t0 + 7 }), buyerPk, '27'),
    // Try cancelling without refund ack -> must stay disputed!
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: buyerPk, action: 'propose_cancel', nowSec: t0 + 8 }), sellerPk, '28'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: sellerPk, action: 'propose_cancel', nowSec: t0 + 9 }), buyerPk, '29'),
  );
  const ledger2 = new StockLedger();
  ledger2.setListingStock(coord, 1);
  const s2 = reduceOrderEvents(events, { stockLedger: ledger2 });
  assert.equal(s2.state, ORDER_STATES.DISPUTED, 'Cannot cancel paid disputed order before buyer acknowledges refund');

  // Seller reports refund, buyer acknowledges refund, both propose cancel (parcel NOT returned -> must NOT restock!)
  events.push(
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: buyerPk, action: 'report_refund', nowSec: t0 + 10 }), sellerPk, '30'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: sellerPk, action: 'ack_refund', nowSec: t0 + 11 }), buyerPk, '31'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: buyerPk, action: 'propose_cancel', nowSec: t0 + 12 }), sellerPk, '32'),
    makeRumor(buildOrderActionRumor({ orderId: 'ord-s', peerPubkey: sellerPk, action: 'propose_cancel', nowSec: t0 + 13 }), buyerPk, '33'),
  );
  const ledger3 = new StockLedger();
  ledger3.setListingStock(coord, 1);
  const s3 = reduceOrderEvents(events, { stockLedger: ledger3 });
  assert.equal(s3.state, ORDER_STATES.CANCELLED);
  assert.equal(s3.shippingAddress, null, 'Shipping address erased on cancellation');
  assert.equal(ledger3.available(coord), 0, 'Unreturned dispatched parcel must NOT re-enter stock');
});

test('NIP-17 gift wrap round-trip AND impersonation attack rejection (seal.pubkey !== rumor.pubkey)', async () => {
  const buyer = createLocalSigner(generateSecretKey());
  const seller = createLocalSigner(generateSecretKey());
  const chat = buildChatRumor({ orderId: 'ord-1', peerPubkey: seller.pubkey, text: 'Meet by the coffee table' });
  const { wrap } = await wrapNip17(chat, buyer, seller.pubkey);
  const unwrapped = await unwrapNip17(wrap, seller);
  assert.equal(unwrapped.rumor.content, 'Meet by the coffee table');
  assert.equal(unwrapped.rumor.pubkey, buyer.pubkey);

  // Craft a forged gift wrap where attacker signs the seal but puts victim's pubkey inside rumor!
  const attackerSk = generateSecretKey();
  const victimPk = getPublicKey(generateSecretKey());
  const forgedRumor = { kind: 14, pubkey: victimPk, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'Spoofed!' };
  const forgedSeal = finalizeEvent({
    kind: 13,
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    content: nip44Encrypt(JSON.stringify(forgedRumor), attackerSk, seller.pubkey),
  }, attackerSk);
  const wrapperSk = generateSecretKey();
  const forgedWrap = finalizeEvent({
    kind: 1059,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['p', seller.pubkey]],
    content: nip44Encrypt(JSON.stringify(forgedSeal), wrapperSk, seller.pubkey),
  }, wrapperSk);

  await assert.rejects(() => unwrapNip17(forgedWrap, seller), /impersonation rejected/);
});

test('Trust facts ignore self-reviews, support WoT + newcomer discovery, and check NIP-13 PoW', () => {
  const sellerSk = generateSecretKey();
  const sellerPk = getPublicKey(sellerSk);
  const buyerSk = generateSecretKey();

  const selfReview = finalizeEvent(buildBuyerNoteEventTemplate({
    listingCoord: `30402:${sellerPk}:pen`, orderId: 'fake', sellerPubkey: sellerPk, note: 'Best seller ever!',
  }), sellerSk);
  const realReview = finalizeEvent(buildBuyerNoteEventTemplate({
    listingCoord: `30402:${sellerPk}:pen`, orderId: 'ord-1', sellerPubkey: sellerPk, note: 'Smooth pen pickup.',
  }), buyerSk);

  const facts = computeSellerTrustFacts({
    sellerPubkey: sellerPk,
    buyerNotes: [selfReview, realReview],
    myFollows: new Set([getPublicKey(buyerSk)]),
  });
  assert.equal(facts.distinctBuyerNotesCount, 1, 'Seller self-review must be ignored');
  assert.equal(facts.buyerNotes[0].text, 'Smooth pen pickup.');

  assert.equal(countLeadingZeroBits('000f' + 'a'.repeat(60)), 12);
  assert.equal(countLeadingZeroBits('0000' + '8'.repeat(60)), 16);

  const newcomer = { pubkey: sellerPk, raw: { id: 'f'.repeat(64), tags: [] } };
  assert.equal(filterListingsForFeed([newcomer], { wotOnly: false }).length, 1, 'Newcomers remain discoverable by default');
  assert.equal(filterListingsForFeed([newcomer], { wotOnly: true }).length, 0);
  assert.equal(filterListingsForFeed([newcomer], { mutedPubkeys: new Set([sellerPk]) }).length, 0);
});

test('NIP-46 client-initiated nostrconnect:// (Amber/Android): rejects wrong secret, completes valid handshake', async () => {
  const { buildNostrConnectSession, Nip46Signer } = await import('../../src/domain/identity.js');
  const session = buildNostrConnectSession({ relays: ['ws://127.0.0.1:9999'], name: 'Freeman Market' });
  assert.ok(session.uri.startsWith(`nostrconnect://${session.clientPubkey}?`));
  assert.ok(session.uri.includes(`secret=${session.secret}`));

  const remoteSk = generateSecretKey();
  const remotePk = getPublicKey(remoteSk);
  const attackerSk = generateSecretKey();
  const userPk = getPublicKey(generateSecretKey());

  // Lightweight in-memory mock pool dispatching kind:24133 events
  const subs = [];
  const mockPool = {
    subscribe(_filters, { onEvent }) {
      subs.push(onEvent);
      return { close: () => {} };
    },
    async publish(ev) {
      // Simulate Amber responding to get_public_key
      const plain = JSON.parse((await import('../../src/core/crypto.js')).nip44Decrypt(ev.content, remoteSk, ev.pubkey));
      if (plain.method === 'get_public_key') {
        const resp = finalizeEvent({
          kind: 24133,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['p', ev.pubkey]],
          content: nip44Encrypt(JSON.stringify({ id: plain.id, result: userPk }), remoteSk, ev.pubkey),
        }, remoteSk);
        setTimeout(() => subs.forEach((fn) => fn(resp)), 5);
      }
      return { ok: true, accepted: 1, total: 1 };
    },
  };

  const signer = new Nip46Signer({
    clientSkHex: session.clientSkHex,
    remotePubkey: null,
    relays: session.relays,
    pool: mockPool,
  });

  const waitPromise = signer.waitForNostrConnectResponse(session.secret, 2000);
  // 1. Attacker sends spoofed connect response with WRONG secret -> MUST be ignored!
  const spoofEv = finalizeEvent({
    kind: 24133,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['p', session.clientPubkey]],
    content: nip44Encrypt(JSON.stringify({ id: '1', result: 'wrong-secret' }), attackerSk, session.clientPubkey),
  }, attackerSk);
  subs.forEach((fn) => fn(spoofEv));

  // 2. Real Amber signer returns exact session.secret -> accepted & fetches userPubkey!
  const realEv = finalizeEvent({
    kind: 24133,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['p', session.clientPubkey]],
    content: nip44Encrypt(JSON.stringify({ id: '2', result: session.secret }), remoteSk, session.clientPubkey),
  }, remoteSk);
  subs.forEach((fn) => fn(realEv));

  const resolvedUserPk = await waitPromise;
  assert.equal(resolvedUserPk, userPk);
  assert.equal(signer.remotePubkey, remotePk);
  signer.close();
});


test('Orders: an ask for an invoice is answered once, whichever phone’s clock is ahead', () => {
  const sellerPk = getPublicKey(generateSecretKey());
  const buyerPk = getPublicKey(generateSecretKey());
  const t0 = 1_767_000_000;
  const pay = (id, at, answers) => makeRumor(buildPaymentRequestRumor({ orderId: 'o', buyerPubkey: buyerPk, amountStr: '5', payments: [{ medium: 'lightning', value: `lnbc${id}` }], answers, payTo: 'apv@x.example', nowSec: at }), sellerPk, id);
  const act = (id, action, by, at) => makeRumor(buildOrderActionRumor({ orderId: 'o', peerPubkey: buyerPk, action, nowSec: at }), by, id);
  const start = [
    makeRumor(buildOrderCreateRumor({ orderId: 'o', sellerPubkey: sellerPk, listingCoord: `30402:${sellerPk}:x`, listingTitle: 'X', amountStr: '5', delivery: 'pickup', nowSec: t0 }), buyerPk, '40'),
    act('41', 'accept', sellerPk, t0 + 1), act('42', 'ask_invoice', buyerPk, t0 + 5),
  ];
  const ask = start[2].id;
  assert.equal(reduceOrderEvents(start).invoiceAsk.id, ask);
  for (const at of [t0 + 3, t0 + 5, t0 + 9]) { // the seller's clock behind, level, ahead
    const s = reduceOrderEvents([...start, pay('43', at, ask)]);
    assert.deepEqual([s.state, s.invoiceAsk, s.payTo], ['payment_requested', null, 'apv@x.example']);
  }
  assert.equal(reduceOrderEvents([...start.slice(0, 2), makeRumor({ ...start[2] }, sellerPk, '44')]).invoiceAsk, null, 'only the buyer can ask');
});
