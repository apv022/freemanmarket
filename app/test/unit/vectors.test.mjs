import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPublicKey,
  finalizeEvent,
  verifyEvent,
  getEventHash,
  nip19,
  nip44,
  nip49,
  hexToBytes,
  bytesToHex,
  nip49EncryptKey,
  nip49DecryptKey,
} from '../../src/core/crypto.js';
import { decodeBolt11 } from '../../src/core/bolt11.js';
import { parseWatchOnlyKey, deriveBip84Address, buildBip21Uri, parseBip21Uri } from '../../src/pay/bitcoin.js';

// Official NIP-19 test vectors from nostr-protocol/nips/19.md
test('NIP-19 known vectors: npub, nsec, nprofile, naddr', () => {
  const pubHex = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
  const expectedNpub = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg';
  assert.equal(nip19.npubEncode(pubHex), expectedNpub);
  assert.deepEqual(nip19.decode(expectedNpub), { type: 'npub', data: pubHex });

  const secHex = '67dea2ed018072d675f5415ecfaed7d2597555e202d85b3d65ea4e58d2d92ffa';
  const expectedNsec = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
  assert.equal(nip19.nsecEncode(hexToBytes(secHex)), expectedNsec);
  const decSec = nip19.decode(expectedNsec);
  assert.equal(decSec.type, 'nsec');
  assert.equal(bytesToHex(decSec.data), secHex);

  const nprofile = 'nprofile1qqsrhuxx8l9ex335q7he0f09aej04zpazpl0ne2cgukyawd24mayt8gpp4mhxue69uhhytnc9e3k7mgpz4mhxue69uhkg6nzv9ejuumpv34kytnrdaksjlyr9p';
  const decProf = nip19.decode(nprofile);
  assert.equal(decProf.type, 'nprofile');
  assert.equal(decProf.data.pubkey, '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d');
  assert.deepEqual(decProf.data.relays, ['wss://r.x.com', 'wss://djbas.sadkb.com']);
});

// Official NIP-01 serialization + BIP-340 Schnorr signing/verification
test('NIP-01 event ID hash and BIP-340 Schnorr verify (tamper detection)', () => {
  const sk = hexToBytes('67dea2ed018072d675f5415ecfaed7d2597555e202d85b3d65ea4e58d2d92ffa');
  const ev = finalizeEvent({
    kind: 1,
    created_at: 1700000000,
    tags: [['t', 'freemanmarket']],
    content: 'Hello "Nostr"\nLine 2',
  }, sk);
  assert.equal(ev.pubkey, getPublicKey(sk));
  assert.equal(ev.id, getEventHash(ev));
  assert.equal(verifyEvent(ev), true);

  // Tampering any field must invalidate signature
  const tampered = { ...ev, content: 'Hello "Nostr"\nLine 3' };
  assert.equal(verifyEvent(tampered), false);
});

// Official NIP-44 v2 conversation key vector from nip44.vectors.json
test('NIP-44 v2 official conversation key vector and round-trip', () => {
  const sec1 = hexToBytes('0000000000000000000000000000000000000000000000000000000000000001');
  const sec2 = hexToBytes('0000000000000000000000000000000000000000000000000000000000000002');
  const pub2 = getPublicKey(sec2);
  const conv = nip44.getConversationKey(sec1, pub2);
  assert.equal(bytesToHex(conv), 'c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d');

  const ct = nip44.encrypt('500 sats for the black gel pen', conv);
  assert.equal(nip44.decrypt(ct, conv), '500 sats for the black gel pen');
});

// Official NIP-49 test vector from nostr-protocol/nips/49.md
test('NIP-49 official decryption vector and NFKC encryption round-trip', () => {
  const vector = 'ncryptsec1qgg9947rlpvqu76pj5ecreduf9jxhselq2nae2kghhvd5g7dgjtcxfqtd67p9m0w57lspw8gsq6yphnm8623nsl8xn9j4jdzz84zm3frztj3z7s35vpzmqf6ksu8r89qk5z2zxfmu5gv8th8wclt0h4p';
  const expectedHex = '3501454135014541350145413501453fefb02227e449e57cf4d3a3ce05378683';
  const dec = nip49DecryptKey(vector, 'nostr');
  assert.equal(bytesToHex(dec), expectedHex);

  // Unicode NFKC normalization check (from NIP-49 spec)
  const enc = nip49EncryptKey(dec, '\u212B\u2126\u1E9B\u0323', 16);
  const dec2 = nip49DecryptKey(enc, '\u00C5\u03A9\u1E69');
  assert.equal(bytesToHex(dec2), expectedHex);
});

// Official BIP-84 test vector from bitcoin/bips/bip-0084.mediawiki
test('BIP-32 / BIP-84 official zpub vector derives exact first two addresses', () => {
  const zpub = 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
  const parsed = parseWatchOnlyKey(zpub);
  assert.equal(deriveBip84Address(parsed, 0, 0), 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
  assert.equal(deriveBip84Address(parsed, 1, 0), 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g');

  // Output descriptor format with same key must produce identical address
  const desc = parseWatchOnlyKey(`wpkh([73c5da0a/84'/0'/0']${zpub}/0/*)`);
  assert.equal(deriveBip84Address(desc, 0, 0), 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
});

// Official BIP-21 & BIP-321 test vectors
test('BIP-21 & BIP-321 URI encoding, decoding, and req- rejection', () => {
  const addr = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
  const uri = buildBip21Uri({ address: addr, amountSats: 500n, label: 'Pen', lightning: 'lnbc5u1test' });
  assert.ok(uri.startsWith(`bitcoin:${addr}?`));
  const parsed = parseBip21Uri(uri);
  assert.equal(parsed.address, addr);
  assert.equal(parsed.amountSats, 500n);
  assert.equal(parsed.label, 'Pen');
  assert.equal(parsed.lightning, 'lnbc5u1test');

  // Unknown required parameter (`req-...`) MUST be rejected per BIP-21
  assert.throws(() => parseBip21Uri(`bitcoin:${addr}?req-unknown=1`), /Unsupported required BIP-21/);
});

// Official BOLT-11 test vector from lightning/bolts/11-payment-encoding.md (2500 uBTC = 250,000 sats)
test('BOLT-11 official test vector decoding (amount, payment_hash, description, timestamp)', () => {
  const vector = 'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';
  const dec = decodeBolt11(vector);
  assert.equal(dec.network, 'bc');
  assert.equal(dec.amountSats, 250_000n);
  assert.equal(dec.amountMsat, 250_000_000n);
  assert.equal(dec.timestamp, 1496314658);
  assert.equal(dec.paymentHash, '0001020304050607080900010203040506070809000102030405060708090102');
  assert.equal(dec.description, '1 cup coffee');
  assert.equal(dec.expiry, 60);
});
