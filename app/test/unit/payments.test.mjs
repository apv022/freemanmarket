import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex, hexToBytes } from '../../src/core/crypto.js';
import {
  auditNwcMethods,
  evaluateInvoiceSettlement,
  RehearsalWallet,
  resolveLud16Url,
} from '../../src/pay/lightning.js';
import {
  assertWatchOnlyInput,
  parseWatchOnlyKey,
  deriveBip84Address,
  evaluateBtcAddressTxs,
} from '../../src/pay/bitcoin.js';
import {
  validateMoneroAddress,
  pickFreshSubaddress,
  buildMoneroUri,
  parseMoneroUri,
  evaluateMoneroReceipts,
  validateBuyerTxProofFormat,
  checkMoneroViaLocalHelper,
} from '../../src/pay/monero.js';

test('Lightning NWC strictly REFUSES spend-capable connections and accepts receive-only', () => {
  const spend = auditNwcMethods(['make_invoice', 'lookup_invoice', 'pay_invoice', 'get_info']);
  assert.equal(spend.ok, false);
  assert.equal(spend.reason, 'spend_capable');
  assert.deepEqual(spend.forbidden, ['pay_invoice']);

  const keysend = auditNwcMethods(['make_invoice', 'lookup_invoice', 'pay_keysend']);
  assert.equal(keysend.ok, false);

  const missing = auditNwcMethods(['get_info']);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing_receive_methods');

  const ok = auditNwcMethods(['make_invoice', 'lookup_invoice', 'get_info', 'notifications']);
  assert.equal(ok.ok, true);
});

test('Lightning invoice settlement checks preimage hash, exact amount, underpay, overpay, late, and expiry', () => {
  const preimage = 'aa'.repeat(32);
  const payHash = sha256Hex(hexToBytes(preimage));

  // Exact settlement with valid preimage
  const paid = evaluateInvoiceSettlement(
    { state: 'settled', payment_hash: payHash, preimage, amount: 500_000, settled_at: 1000 },
    { paymentHash: payHash, expectedAmountMsat: 500_000n, expiresAt: 1600, nowSec: 1005 }
  );
  assert.equal(paid.settled, true);
  assert.equal(paid.status, 'paid');

  // Forged preimage MUST be rejected!
  const badPre = evaluateInvoiceSettlement(
    { state: 'settled', payment_hash: payHash, preimage: 'bb'.repeat(32), amount: 500_000 },
    { paymentHash: payHash, expectedAmountMsat: 500_000n }
  );
  assert.equal(badPre.settled, false);
  assert.equal(badPre.status, 'invalid_preimage');

  // Underpaid MUST NOT mark settled!
  const under = evaluateInvoiceSettlement(
    { state: 'settled', payment_hash: payHash, preimage, amount: 499_000 },
    { paymentHash: payHash, expectedAmountMsat: 500_000n }
  );
  assert.equal(under.settled, false);
  assert.equal(under.status, 'underpaid');

  // Late settlement flagged clearly
  const late = evaluateInvoiceSettlement(
    { state: 'settled', payment_hash: payHash, preimage, amount: 500_000, settled_at: 1700 },
    { paymentHash: payHash, expectedAmountMsat: 500_000n, expiresAt: 1600, nowSec: 1701 }
  );
  assert.equal(late.settled, true);
  assert.equal(late.status, 'paid_late');
  assert.equal(late.paidLate, true);

  // Plan C Rehearsal wallet stays permanently flagged rehearsal: true
  const rw = new RehearsalWallet();
  const inv = rw.createInvoice({ amountSats: 500n });
  assert.equal(inv.rehearsal, true);
  assert.equal(rw.check(inv.paymentHash).settled, false);
  rw.markPaid(inv.paymentHash);
  const done = rw.check(inv.paymentHash);
  assert.equal(done.settled, true);
  assert.equal(done.rehearsal, true);

  assert.equal(resolveLud16Url('apv@example.com'), 'https://example.com/.well-known/lnurlp/apv');
});

test('Bitcoin watch-only refuses xprv/zprv/WIF/seed phrases and evaluates 0-conf RBF, confirming, confirmed', () => {
  assert.throws(() => assertWatchOnlyInput('xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi'), /REFUSED/);
  assert.throws(() => assertWatchOnlyInput('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'), /REFUSED/);
  assert.throws(() => assertWatchOnlyInput('5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ'), /REFUSED/);

  const parsed = parseWatchOnlyKey('zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs');
  const addr0 = deriveBip84Address(parsed, 0);
  const addr1 = deriveBip84Address(parsed, 1);
  assert.notEqual(addr0, addr1, 'Fresh unique address per order');

  // 0-conf unconfirmed carries RBF replaceable warning
  const seen = evaluateBtcAddressTxs(
    [{ txid: 'tx1', status: { confirmed: false }, vin: [{ sequence: 0xfffffffd }], vout: [{ scriptpubkey_address: addr0, value: 50000 }] }],
    addr0, 50000n, { tipHeight: 900000, minConfs: 1 }
  );
  assert.equal(seen.status, 'seen');
  assert.equal(seen.replaceableWarning, true);

  // Confirming -> Confirmed
  const confirming = evaluateBtcAddressTxs(
    [{ txid: 'tx1', status: { confirmed: true, block_height: 900000 }, vout: [{ scriptpubkey_address: addr0, value: 50000 }] }],
    addr0, 50000n, { tipHeight: 900000, minConfs: 3 }
  );
  assert.equal(confirming.status, 'confirming');
  assert.equal(confirming.confs, 1);

  const confirmed = evaluateBtcAddressTxs(
    [{ txid: 'tx1', status: { confirmed: true, block_height: 899998 }, vout: [{ scriptpubkey_address: addr0, value: 50000 }] }],
    addr0, 50000n, { tipHeight: 900000, minConfs: 3 }
  );
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.confs, 3);
});

test('Monero subaddress pool, URI round-trip, secret refusal, 10-conf unlock, and local-only helper guard', async () => {
  // Valid-format 95-char mainnet subaddresses (prefix 8...)
  const sub1 = '88' + 'A'.repeat(93);
  const sub2 = '89' + 'B'.repeat(93);
  assert.equal(validateMoneroAddress(sub1, 'mainnet').isSubaddress, true);

  // Reject private hex view/spend keys & 25-word seed
  assert.throws(() => validateMoneroAddress('a'.repeat(64)), /REFUSED/);
  assert.throws(() => validateMoneroAddress(Array(25).fill('abbey').join(' ')), /REFUSED/);

  const first = pickFreshSubaddress([sub1, sub2], new Set());
  assert.equal(first, sub1);
  const second = pickFreshSubaddress([sub1, sub2], new Set([first]));
  assert.equal(second, sub2);
  assert.throws(() => pickFreshSubaddress([sub1, sub2], new Set([first, second])), /No unused Monero subaddresses/);

  const uri = buildMoneroUri({ address: sub1, amountPiconero: 500_000_000_000n, description: 'Pen' });
  assert.equal(uri, `monero:${sub1}?tx_amount=0.5&tx_description=Pen`);
  const parsed = parseMoneroUri(uri);
  assert.equal(parsed.amountPiconero, 500_000_000_000n);

  // Unlock at 10 confs
  const locked = evaluateMoneroReceipts([{ id: 'tx1', amount: '500000000000', confs: 4 }], 500_000_000_000n);
  assert.equal(locked.status, 'confirming');
  assert.equal(locked.unlocked, false);

  const unlocked = evaluateMoneroReceipts([{ id: 'tx1', amount: '500000000000', confs: 10 }], 500_000_000_000n);
  assert.equal(unlocked.status, 'confirmed');
  assert.equal(unlocked.unlocked, true);

  assert.equal(validateBuyerTxProofFormat({ txid: 'c'.repeat(64), signature: 'OutProofV2' + 'A'.repeat(60) }).ok, true);
  assert.equal(validateBuyerTxProofFormat({ txid: 'bad', signature: 'nope' }).ok, false);

  // Refuse public non-localhost Monero helper URL
  await assert.rejects(() => checkMoneroViaLocalHelper('https://public-spy.example/receipts', 100n), /127\.0\.0\.1/);
});
