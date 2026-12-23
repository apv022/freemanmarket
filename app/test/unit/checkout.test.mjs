// The counter code: what goes in comes out, and nothing altered gets through.
import test from 'node:test';
import assert from 'node:assert/strict';
import { base32nopad } from '@scure/base';
import { signCheckout, decodeCheckout, checkoutUrl, relayHints, saleKey } from '../../src/domain/checkout.js';
import { checkoutQr } from '../../src/core/qr.js';
import { createLocalSigner } from '../../src/domain/identity.js';
import { generateSecretKey } from '../../src/core/crypto.js';
import { decodeBolt11 } from '../../src/core/bolt11.js';
import { buildListingEventTemplate } from '../../src/domain/listing.js';

// BOLT 11's own example: 2500 micro-BTC (250,000 sats), "1 cup coffee", 60 seconds.
const INVOICE = 'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh';
const hash = decodeBolt11(INVOICE).paymentHash;
const signer = createLocalSigner(generateSecretKey());
const fields = {
  rehearsal: false, createdAt: 1700000000, d: 'fm-1', title: 'Pen “noir” ✒️', price: '250000', currency: 'SATS', sellerName: 'APV',
  invoice: INVOICE, paymentHash: hash, verifyUrl: `https://cake.cash/lnurlp/verify/${hash}`, relays: ['wss://relay.example.com'],
};

test('round trip keeps every field, invoice checksum included', async () => {
  const s = await signCheckout(fields, signer);
  const c = decodeCheckout(s.payload);
  for (const k of ['title', 'price', 'currency', 'sellerName', 'invoice', 'paymentHash', 'verifyUrl', 'createdAt', 'd']) assert.equal(c[k], fields[k], k);
  assert.equal(c.amountSats, 250000n);
  assert.equal(c.sellerPubkey, await signer.getPublicKey());
  assert.deepEqual(saleKey(c).pubkey, saleKey({ sig: s.sig, paymentHash: hash }).pubkey);
  assert.equal(decodeCheckout(s.payload.toLowerCase()).title, fields.title);
});

test('any changed byte is refused', async () => {
  const { payload } = await signCheckout(fields, signer);
  const bytes = base32nopad.decode(payload);
  for (let i = 0; i < bytes.length; i += 7) {
    const bad = Uint8Array.from(bytes);
    bad[i] ^= 4;
    assert.throws(() => decodeCheckout(base32nopad.encode(bad)), undefined, `byte ${i}`);
  }
  assert.throws(() => decodeCheckout(payload.slice(0, 200)), /whole/);
  assert.throws(() => decodeCheckout(''), /whole/);
});

test('a price that does not match the invoice is refused even when signed', async () => {
  const { payload } = await signCheckout({ ...fields, price: '500' }, signer);
  assert.throws(() => decodeCheckout(payload), /invoice asks for 250000/);
});

test('an unsafe verify link is dropped, not followed', async () => {
  const { payload } = await signCheckout({ ...fields, verifyUrl: 'javascript:alert(1)' }, signer);
  assert.equal(decodeCheckout(payload).verifyUrl, '');
});

test('practice codes carry no invoice and say so', async () => {
  const { payload } = await signCheckout({ ...fields, rehearsal: true, invoice: '', verifyUrl: '', price: '500' }, signer);
  const c = decodeCheckout(payload);
  assert.equal(c.rehearsal, true);
  assert.equal(c.invoice, undefined);
  assert.equal(c.network, 'rehearsal');
  assert.equal(c.amountSats, 500n);
});

test('the code stays coarse enough for a phone camera across a table', async () => {
  const { payload } = await signCheckout({ ...fields, relays: relayHints(['wss://nos.lol']) }, signer);
  const svg = checkoutQr(checkoutUrl('https://freeman.solarae.io/#/inperson', payload), 'x');
  const modules = Number(svg.match(/viewBox="0 0 (\d+)/)[1]) - 8;
  assert.ok(modules <= 77, `${modules} modules`);
});

test('in person needs no town, shipping does', () => {
  const base = { title: 'Pen', price: '500', currency: 'SATS' };
  assert.ok(!buildListingEventTemplate({ ...base, delivery: 'pickup' }).tags.some((x) => x[0] === 'location'));
  assert.throws(() => buildListingEventTemplate({ ...base, delivery: 'shipping', terms: 'ships' }), /area/);
});
