import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, finalizeEvent, verifyEvent } from '../../src/core/crypto.js';
import {
  buildListingEventTemplate,
  parseListingEvent,
  buildDeleteListingTemplate,
  splitByMarket,
  buildListingEditTemplate,
  buildStockTemplate,
  encodeListingNaddr,
  decodeListingNaddr,
  buildSignedListingFallbackUrl,
  decodeSignedListingFallback,
} from '../../src/domain/listing.js';
import { RelayPool, VerifiedEventStore } from '../../src/core/relays.js';

test('NIP-99 + Gamma listing round-trip, naddr with relay hints, and zero-relay signed link', () => {
  const sk = generateSecretKey();
  const tmpl = buildListingEventTemplate({
    d: 'pen-jan3',
    title: 'Black Gel Pen',
    summary: 'Pilot G2 0.7mm pen',
    price: '500',
    currency: 'SATS',
    location: 'Vancouver, BC',
    geohash: 'c2b2n8z9',
    category: 'office',
    condition: 'new',
    delivery: 'pickup',
    quantity: 3,
    accepts: ['lightning', 'btc', 'xmr'],
  });
  const ev = finalizeEvent(tmpl, sk);
  const parsed = parseListingEvent(ev);
  assert.ok(parsed);
  assert.equal(parsed.title, 'Black Gel Pen');
  assert.equal(parsed.priceUnits, 500n);
  assert.equal(parsed.currency, 'SATS');
  assert.equal(parsed.quantity, 3);
  assert.equal(parsed.geohash, 'c2b2n'); // clamped to coarse precision!
  assert.deepEqual(parsed.accepts, ['lightning', 'btc', 'xmr']);

  // naddr carries relay hints for fresh phones
  const naddr = encodeListingNaddr(parsed, ['wss://relay.damus.io', 'wss://nos.lol']);
  const dec = decodeListingNaddr(naddr);
  assert.equal(dec.pubkey, ev.pubkey);
  assert.equal(dec.d, 'pen-jan3');
  assert.deepEqual(dec.relays, ['wss://relay.damus.io', 'wss://nos.lol']);

  // Zero-relay sovereignty link verifies without any public catalog relay
  const fallbackUrl = buildSignedListingFallbackUrl('https://shop.example/', ev, ['wss://clarinets.example']);
  const hashPart = fallbackUrl.split('#signed/')[1];
  const decoded = decodeSignedListingFallback(hashPart);
  assert.equal(verifyEvent(decoded.event), true);
  assert.equal(parseListingEvent(decoded.event).title, 'Black Gel Pen');
  assert.deepEqual(decoded.relays, ['wss://clarinets.example']);
});

test('Interoperability with Shopstr NIP-99 listings (both directions)', () => {
  // Direction 1: A listing made by Freeman Market satisfies Shopstr's canonical 30402 parser expectations
  // (required d, title, price[amount, currency], status, quantity, image[url], t, published_at, location, shipping)
  const sk = generateSecretKey();
  const fmEv = finalizeEvent(buildListingEventTemplate({
    title: 'Handcrafted Maple Cutting Board',
    price: '45.00',
    currency: 'CAD',
    location: 'Surrey, BC',
    delivery: 'shipping',
    shippingCost: '10.00',
    terms: 'Ships within 3 business days across Canada. 14-day return if damaged.',
    quantity: 5,
    images: [{ url: 'https://blossom.primal.net/aabbcc.jpg', dimensions: '800x600' }],
  }), sk);

  const tagMap = new Map();
  for (const [k, ...vals] of fmEv.tags) {
    if (!tagMap.has(k)) tagMap.set(k, []);
    tagMap.get(k).push(vals);
  }
  assert.ok(tagMap.get('d')?.[0]?.[0], 'Shopstr requires d tag');
  assert.equal(tagMap.get('title')?.[0]?.[0], 'Handcrafted Maple Cutting Board');
  assert.deepEqual(tagMap.get('price')?.[0], ['45.00', 'CAD']);
  assert.equal(tagMap.get('quantity')?.[0]?.[0], '5');
  assert.equal(tagMap.get('stock')?.[0]?.[0], '5');
  assert.equal(tagMap.get('status')?.[0]?.[0], 'active');
  assert.equal(tagMap.get('location')?.[0]?.[0], 'Surrey, BC');
  assert.equal(tagMap.get('image')?.[0]?.[0], 'https://blossom.primal.net/aabbcc.jpg');
  assert.deepEqual(tagMap.get('shipping')?.[0], ['Added Cost', '10.00', 'CAD']);

  // Direction 2: A Shopstr-produced NIP-99 event (with Shopstr-specific tags like quantity/shipping/restrictions) opens cleanly in Freeman Market
  const shopstrSellerSk = generateSecretKey();
  const shopstrEv = finalizeEvent({
    kind: 30402,
    created_at: Math.floor(Date.now() / 1000),
    content: 'Vintage Bb clarinet in hard case, fresh pads.',
    tags: [
      ['d', 'shopstr-clarinet-99'],
      ['title', 'Vintage Bb Clarinet'],
      ['summary', 'Ready to play'],
      ['price', '210000', 'sats'],
      ['quantity', '1'],
      ['location', 'Montreal, QC'],
      ['shipping', 'Worldwide', '15000', 'sats'],
      ['condition', 'good'],
      ['t', 'music'],
      ['t', 'shopstr'],
      ['image', 'https://image.nostr.build/clarinet.jpg'],
    ],
  }, shopstrSellerSk);

  const parsed = parseListingEvent(shopstrEv);
  assert.ok(parsed);
  assert.equal(parsed.title, 'Vintage Bb Clarinet');
  assert.equal(parsed.priceUnits, 210000n);
  assert.equal(parsed.currency, 'SATS');
  assert.equal(parsed.delivery, 'shipping');
  assert.equal(parsed.shippingCostUnits, 15000n);
  assert.equal(parsed.category, 'music');
  assert.equal(parsed.images[0].url, 'https://image.nostr.build/clarinet.jpg');
});

test('NIP-09 deletion removes only matching author listing; forged deletion by stranger is ignored', () => {
  const sellerSk = generateSecretKey();
  const attackerSk = generateSecretKey();
  const store = new VerifiedEventStore();

  const ev = finalizeEvent(buildListingEventTemplate({
    d: 'desk-1',
    title: 'Oak Desk',
    price: '40.00',
    currency: 'CAD',
    location: 'Surrey, BC',
  }), sellerSk);
  assert.equal(store.accept(ev).ok, true);
  const listing = parseListingEvent(ev);

  // Stranger tries to delete seller's listing -> MUST NOT delete it!
  const fakeDel = finalizeEvent(buildDeleteListingTemplate(listing, 'hijack'), attackerSk);
  store.accept(fakeDel);
  assert.ok(store.getAddressable(30402, ev.pubkey, 'desk-1'));

  // Seller deletes own listing -> removed!
  const realDel = finalizeEvent(buildDeleteListingTemplate(listing, 'sold elsewhere', ev.created_at + 5), sellerSk);
  store.accept(realDel);
  assert.equal(store.getAddressable(30402, ev.pubkey, 'desk-1'), null);
});

test('Front page order: Freeman Market first, other NIP-99 shops after, none dropped', () => {
  const at = (sec, tags) => parseListingEvent(finalizeEvent({ kind: 30402, created_at: sec, tags: [['d', String(sec)], ['title', `Item ${sec}`], ['price', '5', 'USD'], ...tags], content: '' }, generateSecretKey()));
  const mine = parseListingEvent(finalizeEvent(buildListingEventTemplate({ title: 'Pen', price: '500', currency: 'SATS', quantity: 1, condition: 'new', category: 'other', delivery: 'pickup' }, { nowSec: 1000 }), generateSecretKey()));
  const list = [at(3000, [['t', 'clothing']]), mine, at(4000, []), at(2000, [['t', 'FreemanMarket']])];
  const { ours, others } = splitByMarket(list);
  assert.deepEqual(ours.map((l) => l.title), ['Item 2000', 'Pen']);
  assert.deepEqual(others.map((l) => l.title), ['Item 4000', 'Item 3000']);
});

test('A busy feed: picked events are checked first, and "that is all" comes after every event', async () => {
  const pool = new RelayPool({ relays: [] });
  const sk = generateSecretKey();
  const ev = (d, t) => finalizeEvent({ kind: 30402, created_at: 1000, tags: [['d', d], ['title', d], ['t', t]], content: '' }, sk);
  const seen = [];
  await new Promise((done) => {
    const sub = { bulk: (e) => e.tags.some((x) => x[1] === 'freemanmarket'), onEvent: (e) => seen.push(e.tags[0][1]), onEose: () => { seen.push('end'); done(); } };
    for (const e of [ev('hat', 'clothing'), ev('sock', 'clothing'), ev('pen', 'freemanmarket')]) pool.enqueueBulk(e, sub, 'ws://x');
    pool.enqueueBulk(null, sub, 'ws://x');
  });
  assert.deepEqual(seen, ['pen', 'hat', 'sock', 'end']);
  pool.closeAll();
});

test('Edit and stock changes keep the address, the other app\'s tags, and one of each tag', () => {
  const sk = generateSecretKey();
  const sign = (t) => parseListingEvent(finalizeEvent(t, sk));
  const own = sign(buildListingEventTemplate({ title: 'Pen', price: '500', currency: 'SATS', quantity: 3, condition: 'new', category: 'office', delivery: 'pickup', geohash: 'c2b2' }, { nowSec: 1000 }));
  const form = { title: 'Pen', price: '700', currency: 'SATS', quantity: 2, condition: 'new', category: 'office', delivery: 'pickup', location: '', description: '', terms: '', accepts: ['lightning'], images: [] };
  const a = sign(buildListingEditTemplate(own, form));
  assert.equal(a.coord, own.coord);
  assert.equal(a.priceRaw, '700');
  assert.equal(a.publishedAt, own.publishedAt);
  assert.ok(a.createdAt > own.createdAt && a.categories.includes('freemanmarket'));
  const b = sign(buildListingEditTemplate(a, { ...form, category: 'home', delivery: 'shipping', location: 'Surrey, BC', terms: 'Two days.', quantity: 0 }));
  assert.deepEqual([b.category, b.delivery, b.location, b.terms, b.status], ['home', 'shipping', 'Surrey, BC', 'Two days.', 'sold']);
  const c = sign(buildListingEditTemplate(b, { ...form, title: 'Better pen' }));
  assert.deepEqual([c.terms, c.location, c.description, c.status], ['', '', 'Better pen', 'active']);
  for (const l of [a, b, c]) for (const n of ['d', 'title', 'price', 'stock', 'status', 'visibility', 'location', 'shipping', 'type']) assert.ok(l.raw.tags.filter((x) => x[0] === n).length <= 1, n);
  const bare = sign({ kind: 30402, created_at: 1000, content: 'x', tags: [['d', 'k'], ['title', 'Lamp'], ['price', '9', 'GBP'], ['odd', '1']] });
  const sold = sign(buildStockTemplate(bare, 0));
  assert.deepEqual([sold.status, sold.quantity, sold.priceRaw, sold.currency], ['sold', 0, '9', 'GBP']);
  assert.ok(sold.raw.tags.some((x) => x[0] === 'odd'));
  assert.equal(sign(buildStockTemplate(sold, 4)).status, 'active');
});

test('Areas: towns are found by name, near me gives a town, and the tag is the town’s middle', async () => {
  const { parseTowns, findTowns, nearestTowns, townGeohash } = await import('../../src/domain/area.js');
  const fs = await import('node:fs');
  const towns = parseTowns(fs.readFileSync(new URL('../../public/towns.txt', import.meta.url), 'utf8'), (c) => c);
  assert.equal(findTowns(towns, 'surr')[0].label, 'Surrey, BC');
  assert.equal(findTowns(towns, 'vancouver, w')[0].label, 'Vancouver, WA');
  assert.equal(findTowns(towns, 'montreal')[0].label, 'Montréal, QC');
  assert.equal(nearestTowns(towns, 49.1101, -122.8301)[0].label, 'Surrey, BC');
  assert.deepEqual(nearestTowns(towns, 0, -150), []); // mid-ocean
  assert.equal(townGeohash({ lat: 57.64911, lon: 10.40744 }), 'u4pru');
});

test('Editing photos: untouched keeps every tag, removing one drops only that one, and a new area drops the old place tag', () => {
  const [a, b] = ['https://img.example/a.jpg', 'https://img.example/b.jpg'];
  const raw = finalizeEvent({ kind: 30402, created_at: 1000, content: 'x', tags: [['d', 'k'], ['title', 'Hat'], ['price', '5', 'CAD'], ['image', a, '10x10'], ['image', b], ['imeta', `url ${a}`, 'blurhash LEHV6', 'm image/jpeg'], ['imeta', `url ${b}`, 'alt side'], ['location', 'Delta, BC'], ['g', 'c28x']] }, generateSecretKey());
  const l = parseListingEvent(raw);
  const same = { title: 'Hat', price: '5', currency: 'CAD', quantity: 1, condition: 'good', category: 'other', delivery: 'pickup', location: 'Delta, BC', description: 'x' };
  const count = (t, n) => t.tags.filter((r) => r[0] === n).length;
  const kept = buildListingEditTemplate(l, same);
  assert.equal(count(kept, 'image'), 2); assert.equal(count(kept, 'g'), 1);
  const one = buildListingEditTemplate(l, { ...same, images: [l.images[1]] });
  assert.deepEqual(one.tags.filter((r) => r[0] === 'image').map((r) => r[1]), [b]);
  assert.deepEqual(one.tags.filter((r) => r[0] === 'imeta'), [['imeta', `url ${b}`, 'alt side']]);
  assert.equal(count(buildListingEditTemplate(l, { ...same, images: [] }), 'image'), 0);
  const moved = buildListingEditTemplate(l, { ...same, location: 'Somewhere else', geohash: '' });
  assert.equal(count(moved, 'g'), 0);
});

test('selling one, or an edit, does not move a listing to the top', async () => {
  const { newestFirst, buildStockTemplate, parseListingEvent: parse, buildListingEventTemplate: make } = await import('../../src/domain/listing.js');
  const { generateSecretKey: key, finalizeEvent: sign } = await import('../../src/core/crypto.js');
  const sk = key();
  const put = (title, nowSec) => parse(sign(make({ title, price: '5', currency: 'SATS', quantity: 3, condition: 'new', category: 'other', delivery: 'pickup' }, { nowSec }), sk));
  const old = put('Old', 1700000000);
  const fresh = put('Fresh', 1700000100);
  const sold = parse(sign(buildStockTemplate(old, 2), sk));
  assert.ok(sold.createdAt > fresh.createdAt);
  assert.deepEqual([sold, fresh].sort(newestFirst).map((l) => l.title), ['Fresh', 'Old']);
  // A date in the future buys nothing.
  assert.deepEqual([{ ...old, publishedAt: 9999999999 }, fresh].sort(newestFirst).map((l) => l.title), ['Fresh', 'Old']);
});
