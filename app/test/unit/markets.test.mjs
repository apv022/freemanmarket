// Where things go: browsing never lists, a private listing never leaves its market, and a backup opens elsewhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FreemanApp } from '../../src/ui/app-state.js';
import { RelayPool, SOL_ONLY_TAGS, isSolOnly, DEFAULT_RELAYS, withUsualRelays } from '../../src/core/relays.js';
import { NOSTR } from '../../src/domain/markets.js';
import { generateSecretKey, finalizeEvent } from '../../src/core/crypto.js';
import { gather, lockFile, openFile, summary, bringIn } from '../../src/core/portable.js';

const OPEN = 'wss://open.example/';
const CLUB = 'wss://club.example/';
const norm = (u) => u.replace(/\/$/, '');

/** An app that writes down what it would have sent, and to whom. */
async function seller(name = 'Ann') {
  const app = new FreemanApp();
  await app.init({ light: true }).catch(async () => {});
  app.sent = [];
  app.pool.publish = async (ev, relays) => { app.sent.push({ kind: ev.kind, id: ev.id, tags: ev.tags, to: (relays ?? app.pool.defaults?.write ?? ['the usual ones']).map(norm) }); return { ok: true, okCount: 1 }; };
  app.pool.subscribe = () => ({ close() {} });
  app.settings.relays = [OPEN];
  await app.identity.createNewSeller(name);
  const club = await app.markets.addGroup('Pen club', [CLUB]);
  app.sent.length = 0;
  return { app, club: club.id };
}
const item = (title, over = {}) => ({ title, price: '500', currency: 'SATS', delivery: 'pickup', category: 'other', condition: 'new', ...over });
const reached = (app, id) => [...new Set(app.sent.filter((s) => s.id === id).flatMap((s) => s.to))];

test('a listing goes to the markets that were picked and to no other relay, and so does everything after it', async () => {
  const { app, club } = await seller();
  const made = await app.publishListing(item('Club pen'), { places: [club] });
  await made.sent;
  assert.deepEqual(reached(app, made.event.id), [norm(CLUB)]);
  app.sent.length = 0;
  await (await app.setListingStock(app.listings.get(made.listing.coord), 0))?.sent;
  await app.takeDownListing(app.listings.get(made.listing.coord));
  assert.ok(app.sent.length >= 2);
  assert.deepEqual([...new Set(app.sent.flatMap((s) => s.to))], [norm(CLUB)], 'sold and taken down stay in the club');
});

test('looking at another market sends nothing and moves nothing', async () => {
  const { app, club } = await seller();
  const made = await app.publishListing(item('Club pen'), { places: [club] });
  await made.sent;
  app.sent.length = 0;
  for (const m of [NOSTR, club, NOSTR]) await app.lookAt(m);
  app.sendMissing();
  await app.flushOutbox();
  assert.deepEqual(app.sent, []);
  assert.deepEqual(app.markets.places(made.listing), [club]);
  assert.equal(app.markets.shows(made.listing, NOSTR), false);
});

test('nowhere picked means nobody gets it, not the usual relays', async () => {
  const { app } = await seller();
  const made = await app.publishListing(item('Shelf pen'), { places: [] });
  await made.sent;
  assert.deepEqual(app.sent, []);
  assert.equal(app.markets.isOpen(made.listing), false);
});

test('an empty group sends to nobody, and a relay for reading only is never written to', async () => {
  const { app, club } = await seller();
  await app.markets.setRelay(app.markets.get(club).relays[0], { write: false });
  const made = await app.publishListing(item('Club pen'), { places: [club] });
  await made.sent;
  assert.deepEqual(app.sent.filter((s) => s.id === made.event.id), []);
});

test('moving a listing to another market takes it down where it was', async () => {
  const { app, club } = await seller();
  const made = await app.publishListing(item('Mover'), { places: [club] });
  await made.sent;
  app.sent.length = 0;
  const l = app.listings.get(made.listing.coord);
  const r = await app.editListing(l, item('Mover'), { places: [NOSTR] });
  await r.sent;
  await new Promise((ok) => setTimeout(ok, 20));
  assert.deepEqual([...new Set(app.sent.filter((s) => s.kind === 5).flatMap((s) => s.to))], [norm(CLUB)]);
  assert.deepEqual([...new Set(app.sent.filter((s) => s.kind === 30402).flatMap((s) => s.to))], [norm(OPEN)]);
});

test('the pool refuses to put a Sol-only listing on a relay, whoever asks', async () => {
  const pool = new RelayPool();
  const ev = finalizeEvent({ kind: 30402, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['d', 'x'], ['title', 'Private pen'], ...SOL_ONLY_TAGS] }, generateSecretKey());
  assert.equal(isSolOnly(ev), true);
  const asked = [];
  const real = globalThis.WebSocket;
  globalThis.WebSocket = class { constructor(u) { asked.push(u); throw new Error('no'); } };
  const r = await pool.publish(ev, [OPEN]).catch(() => ({ ok: false }));
  globalThis.WebSocket = real;
  assert.equal(r.ok, false);
  assert.deepEqual(asked, [], 'it didn’t even connect');
});

test('a backup is unreadable without its password and brings everything to another copy', async () => {
  const { app, club } = await seller();
  await app.markets.setRelay(app.markets.get(club).relays[0], { name: 'Ann’s relay', read: true, write: false });
  const made = await app.publishListing(item('Open pen'), { places: [NOSTR] });
  await made.sent;
  const file = await lockFile(await gather(app), 'pen-party-2027');
  assert.ok(!/Open pen|Pen club|relay/.test(file));
  await assert.rejects(openFile(file, 'pen-party-2026'), /password/);
  const parsed = JSON.parse(file);
  parsed.data = `${parsed.data.slice(0, 40)}${parsed.data[40] === 'A' ? 'B' : 'A'}${parsed.data.slice(41)}`;
  await assert.rejects(openFile(JSON.stringify(parsed), 'pen-party-2027'), /damaged/);
  await assert.rejects(openFile('{"freeman_backup":99,"lock":"x","data":"x"}', 'pen-party-2027'), /newer/);

  const other = new FreemanApp();
  await other.init({ light: true });
  other.pool.subscribe = () => ({ close() {} });
  const data = await openFile(file, 'pen-party-2027');
  assert.deepEqual([summary(data).accounts, summary(data).listings, summary(data).groups], [['Ann'], 1, 1]);
  assert.deepEqual(await bringIn(other, data), { accounts: 1, orders: 0 });
  assert.equal(other.identity.getActiveRecord().pubkey, app.identity.getActiveRecord().pubkey);
  assert.ok(other.identity.canSign(other.identity.getActiveRecord()));
  assert.equal(other.markets.groups[0].name, 'Pen club');
  assert.equal(Object.values(other.settings.relayInfo).some((r) => r.name === 'Ann’s relay' && r.write === false), true);
  assert.deepEqual(other.markets.places(other.listings.get(made.listing.coord)), [NOSTR]);
  assert.deepEqual(await bringIn(other, data), { accounts: 0, orders: 0 }, 'a second time adds nothing');
  assert.equal(other.identity.identities.length, 1);
});

test('a backup that lies about whose key it holds is not taken', async () => {
  const { app } = await seller();
  const data = await gather(app);
  data.accounts[0].sk = '1'.repeat(64);
  const other = new FreemanApp();
  await other.init({ light: true });
  assert.equal((await bringIn(other, data)).accounts, 0);
});

test('a new usual relay joins only a list nobody touched, and stays out once taken out', async () => {
  const four = DEFAULT_RELAYS.slice(0, 4);
  const plebeian = 'wss://relay.plebeian.market';
  assert.deepEqual(DEFAULT_RELAYS, [...four, plebeian]);
  const after = (saved) => withUsualRelays({ relays: [...four], ...saved });
  assert.deepEqual(after({}).relays, DEFAULT_RELAYS);
  assert.deepEqual(after({ markets: [{ id: 'g1', relays: [CLUB] }], relayInfo: { [CLUB]: { name: 'Club' } } }).relays, DEFAULT_RELAYS, 'an own group leaves the open list as it was');
  for (const [why, saved] of Object.entries({
    'one taken out': { relays: four.slice(1) },
    'one added': { relays: [...four, OPEN] },
    'another order': { relays: [...four].reverse() },
    'none at all': { relays: [] },
    'one made read only': { relayInfo: { [four[0]]: { read: true, write: false } } },
    'already added to a group of their own': { markets: [{ id: 'g1', relays: [plebeian] }] },
  })) assert.deepEqual(after(saved).relays, saved.relays || four, why);

  const app = new FreemanApp();
  await app.init({ light: true });
  assert.deepEqual(app.settings.relays, DEFAULT_RELAYS);
  assert.equal(app.markets.info(plebeian).name, 'Plebeian Market');
  await app.markets.removeRelay(plebeian);
  assert.deepEqual(app.settings.relays, four);
  assert.deepEqual(withUsualRelays(app.settings).relays, four, 'taken out by hand, so the next start leaves it out');
  await app.markets.setRelay(plebeian, { name: '' });
  assert.equal(app.markets.info(plebeian).name, '', 'and the name is theirs to change');
});

test('a listing for a group never goes to the usual relays', async () => {
  const { app, club } = await seller();
  app.settings.relays = [...DEFAULT_RELAYS];
  const made = await app.publishListing(item('Club pen'), { places: [club] });
  await made.sent;
  assert.deepEqual(reached(app, made.listing.id), [norm(CLUB)]);
  const open = await app.publishListing(item('Open pen'), { places: [NOSTR] });
  await open.sent;
  assert.deepEqual(reached(app, open.listing.id).sort(), [...DEFAULT_RELAYS].sort());
});
