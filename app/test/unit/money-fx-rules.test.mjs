import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDecimalToUnits,
  formatUnitsToDecimal,
  satsToMsat,
  msatToSatsExact,
  satsToBtcDecimal,
  parseBtcToSats,
  parseXmrToPiconero,
  formatPiconeroToXmr,
  fiatCentsToSats,
  satsToFiatCents,
  fiatCentsToPiconero,
  spreadBps,
  medianBigInt,
} from '../../src/core/money.js';
import { evaluateQuotes, buildFiatCheckoutQuote } from '../../src/core/fx.js';
import { isLawfulOffer, checkCoarseLocation, clampCoarseGeohash, isSafeHttpUrl, isSafeImageUrl, isSafePaymentUri } from '../../src/domain/rules.js';
import { redact } from '../../src/core/log.js';
import { migrateSnapshot, SCHEMA_VERSION } from '../../src/core/storage.js';

test('Integer-only money arithmetic (property checks, zero floating point)', () => {
  // Exact round-trips across wide integer magnitudes
  const satSamples = [0n, 1n, 500n, 21_000n, 100_000_000n, 2_099_999_997_690_000n];
  for (const s of satSamples) {
    assert.equal(msatToSatsExact(satsToMsat(s)), s);
    assert.equal(parseBtcToSats(satsToBtcDecimal(s)), s);
  }
  // Exact Monero 12-decimal piconero precision (would lose precision in JS Number!)
  const pico = parseXmrToPiconero('123456.123456789012');
  assert.equal(pico, 123456_123456789012n);
  assert.equal(formatPiconeroToXmr(pico, false), '123456.123456789012');

  // Fiat to sats conversion rounds up by at most 1 sat so seller is never shorted
  const btcCadCents = 130_000_00n; // C$130,000.00
  const sats = fiatCentsToSats(100n, btcCadCents); // C$1.00
  assert.equal(sats, 770n); // 100 * 1e8 / 13_000_000 = 769.23 -> 770 sats
  assert.equal(satsToFiatCents(sats, btcCadCents), 100n);

  // Fiat to piconero
  const xmrCadCents = 250_00n; // C$250.00
  assert.equal(fiatCentsToPiconero(250_00n, xmrCadCents), 1_000_000_000_000n);

  // Reject hostile / malformed amounts
  for (const bad of ['-1', '1.234', 'NaN', 'Infinity', '1e5', '1,000', '', 'abc']) {
    assert.throws(() => parseDecimalToUnits(bad, 2));
  }
  assert.throws(() => parseDecimalToUnits(0.1 + 0.2, 2)); // float rejected!
});

test('Multi-source FX quote: median on agreement, halts on >2% spread or stale feed', () => {
  const now = 1_700_000_000_000;
  const good = evaluateQuotes([
    { source: 'Coinbase', rateCents: 130_000_00n, timestampMs: now },
    { source: 'Kraken', rateCents: 130_500_00n, timestampMs: now },
    { source: 'CoinGecko', rateCents: 130_200_00n, timestampMs: now },
  ], { nowMs: now });
  assert.equal(good.ok, true);
  assert.equal(good.rateCents, 130_200_00n);
  assert.ok(good.expiresAt > now);

  const quote = buildFiatCheckoutQuote(500n, 'CAD', good, 'BTC'); // C$5.00
  assert.equal(quote.ok, true);
  assert.ok(quote.sats > 0n);

  // Disagreement >2% MUST halt checkout!
  const badSpread = evaluateQuotes([
    { source: 'A', rateCents: 100_000_00n, timestampMs: now },
    { source: 'B', rateCents: 105_000_00n, timestampMs: now },
  ], { nowMs: now });
  assert.equal(badSpread.ok, false);
  assert.equal(badSpread.reason, 'disagreement');

  // Stale quotes rejected -> insufficient fresh sources
  const stale = evaluateQuotes([
    { source: 'A', rateCents: 130_000_00n, timestampMs: now - 10 * 60_000 },
    { source: 'B', rateCents: 130_100_00n, timestampMs: now },
  ], { nowMs: now });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'insufficient_sources');

  assert.equal(spreadBps([100n, 102n]), 200n);
  assert.equal(medianBigInt([30n, 10n, 20n]), 20n);
});

test('Domain rules: unlawful goods blocked, exact street/GPS rejected, unsafe URLs rejected', () => {
  assert.equal(isLawfulOffer({ title: 'Black Gel Pen', description: 'Pilot G2 0.7mm' }), true);
  assert.equal(isLawfulOffer({ title: 'Clarinet in Bb', description: 'Buffet Crampon student woodwind' }), true);
  assert.equal(isLawfulOffer({ title: 'Stolen laptop' }), false);
  assert.equal(isLawfulOffer({ title: 'Toy', description: 'actually firearms and ammunition' }), false);

  assert.equal(checkCoarseLocation('Vancouver, BC').ok, true);
  assert.equal(checkCoarseLocation('1234 Main Street').ok, false);
  assert.equal(checkCoarseLocation('49.2827, -123.1207').ok, false);
  assert.equal(clampCoarseGeohash('c2b2n8z9q'), 'c2b2n'); // capped to 5 chars (~5km)

  assert.equal(isSafeHttpUrl('https://blossom.primal.net/abc.jpg'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeImageUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafePaymentUri('lightning:lnbc5u1abc'), true);
  assert.equal(isSafePaymentUri('javascript:alert(1)'), false);
});

test('Redacting logger strips nsec, ncryptsec, NWC URIs, invoices, and crypto addresses', () => {
  const dirty = [
    'key=nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5',
    'nwc=nostr+walletconnect://aaaa?relay=wss://r&secret=0123456789abcdef0123456789abcdef',
    'addr=bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
    'inv=lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqq',
    'priv=xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi',
  ].join(' ');
  const clean = redact(dirty);
  assert.ok(!clean.includes('nsec1vl02'));
  assert.ok(!clean.includes('nostr+walletconnect://'));
  assert.ok(!clean.includes('bc1qcr8te4'));
  assert.ok(!clean.includes('lnbc2500u1'));
  assert.ok(!clean.includes('xprv9s21'));
});

test('Storage schema upgrade (v1 -> v2) preserves identity key vault and open orders', () => {
  const v1 = {
    schemaVersion: 1,
    identity: { pubkey: 'a'.repeat(64), name: 'APV', vault: { mode: 'passphrase', ct: 'deadbeef' } },
    orders: [{ id: 'ord-1', state: 'payment_requested', amountStr: '500' }],
    settings: { relays: ['wss://relay.damus.io'] },
  };
  const v2 = migrateSnapshot(v1);
  assert.equal(v2.schemaVersion, SCHEMA_VERSION);
  assert.equal(v2.identities.length, 1);
  assert.equal(v2.identities[0].vault.ct, 'deadbeef');
  assert.equal(v2.orders['ord-1'].state, 'payment_requested');
  assert.deepEqual(v2.orders['ord-1'].appliedEventIds, []);
});
