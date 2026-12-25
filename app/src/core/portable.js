// Everything one copy of the app keeps, in one locked file that any other copy can open: a website, a phone, another
// Anchor. A random key locks the data with AES-256-GCM, and that key is locked with the owner's password as NIP-49
// does it for account keys. Nothing here is new cryptography, and nobody can open the file without the password.
import { randomBytes, bytesToHex, hexToBytes, getPublicKey, decryptLocalSecret, encryptLocalSecret, isHex64, verifyEvent } from './crypto.js';
import { host } from './host.js';
import { lockKey, openBackup } from './backup.js';
import { SIGNER_TYPES, createLocalSigner } from '../domain/identity.js';
import { emptyWallet } from '../domain/belongings.js';
import { normalizeRelayUrl, withUsualRelays, DEFAULT_RELAYS } from './relays.js';

export const VERSION = 1;
const MAX_FILE = 24 * 1024 * 1024;

const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const aes = (raw, use) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [use]);
const about = (h) => new TextEncoder().encode(`freeman-backup:${h.freeman_backup}:${h.made}:${h.lock}`);

export async function lockFile(data, password) {
  if (String(password || '').length < 8) throw new Error('Choose a password of at least 8 characters.');
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const head = { freeman_backup: VERSION, made: Math.floor(Date.now() / 1000), lock: await lockKey(key, password) };
  const plain = new TextEncoder().encode(JSON.stringify(data));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: about(head) }, await aes(key, 'encrypt'), plain));
  key.fill(0);
  return JSON.stringify({ ...head, iv: bytesToHex(iv), data: b64(ct) });
}

export async function openFile(text, password) {
  let f;
  try { f = JSON.parse(String(text).slice(0, MAX_FILE)); } catch { throw new Error('That isn’t a Freeman Market backup.'); }
  if (!f?.freeman_backup || typeof f.lock !== 'string' || typeof f.data !== 'string') throw new Error('That isn’t a Freeman Market backup.');
  if (f.freeman_backup > VERSION) throw new Error('A newer Freeman Market made this backup. Update this copy first.');
  let key;
  try { key = await openBackup(f.lock, password); } catch { throw new Error('That password doesn’t open this backup.'); }
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(f.iv), additionalData: about(f) }, await aes(key, 'decrypt'), unb64(f.data));
    return { made: f.made, ...JSON.parse(new TextDecoder().decode(plain)) };
  } catch { throw new Error('This backup is damaged. Try another copy of the file.'); } finally { key.fill(0); }
}

/** What goes in: who you are, what you sell, your orders, your wallets' receive settings, relays and lists. */
export async function gather(app) {
  const { identity, belongings, markets } = app;
  const accounts = [];
  for (const rec of identity.identities) {
    const { vault, ...rest } = rec;
    if (rec.type === SIGNER_TYPES.LOCAL) {
      const signer = identity.unlockedSigners.get(rec.id);
      if (!signer?.exportRawSecret) continue;
      const sk = signer.exportRawSecret();
      rest.sk = bytesToHex(sk);
      sk.fill(0);
    }
    accounts.push(rest);
  }
  const keep = await Promise.all(['order_events_v2', 'inbox_done_v1'].map((k) => app.store.get(k)));
  return {
    sol: host.me, accounts, active: identity.activeId,
    buyerKeys: Object.fromEntries(identity.buyerEphemeralBySeller),
    settings: { ...app.settings, fxSourcesOverride: null },
    wallets: Object.fromEntries(belongings.walletEntries()),
    lists: Object.fromEntries(Object.entries(belongings.lists).map(([who, l]) => [who, Object.fromEntries(Object.entries(l).map(([k, v]) => [k, [...v]]))])),
    counter: belongings.counter,
    orders: keep[0] || {}, inboxDone: keep[1] || null,
    orderBy: app.orderBy, orderPay: app.orderPay, ordersSeen: app.ordersSeen, orderVia: markets.via,
    purchases: app.purchases, takenDown: app.takenDown,
    listings: [...app.listings.values()].filter((l) => app.isMine(l)).map((l) => l.raw),
    placed: markets.placed, known: markets.known,
  };
}

/** What a file holds, for a look before anything changes. */
export function summary(d) {
  return {
    made: d.made, accounts: (d.accounts || []).map((a) => String(a.name || '').slice(0, 60)), listings: (d.listings || []).length,
    orders: Object.keys(d.orders || {}).length, groups: (d.settings?.markets || []).length, wallets: Object.keys(d.wallets || {}).length,
  };
}

const plainObject = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});

/**
 * Bring it in beside whatever is here. Nothing that is here already is replaced: an account, an order or a wallet that
 * both have stays as this copy has it, except that anything only the file knows is added. `settings` also takes the
 * file's relays and choices, which is what a new copy wants.
 */
export async function bringIn(app, d, { settings = true } = {}) {
  const { identity, belongings, markets } = app;
  const added = { accounts: 0, orders: 0 };
  for (const a of Array.isArray(d.accounts) ? d.accounts : []) {
    if (!isHex64(a?.pubkey) || a.id !== (a.type === SIGNER_TYPES.VIEW_ONLY ? `view:${a.pubkey}` : a.pubkey) || !Object.values(SIGNER_TYPES).includes(a.type) || identity.identities.some((i) => i.id === a.id)) continue;
    if (a.type === SIGNER_TYPES.NIP46 && !(a.nip46?.clientSkHex && isHex64(a.nip46.remotePubkey) && Array.isArray(a.nip46.relays))) continue;
    const { sk, ...rec } = a;
    if (rec.type === SIGNER_TYPES.LOCAL) {
      const raw = hexToBytes(sk);
      if (getPublicKey(raw) !== rec.pubkey) continue;
      rec.vault = await encryptLocalSecret(raw);
      await decryptLocalSecret(rec.vault); // sure it opens again before relying on it
      identity.unlockedSigners.set(rec.id, createLocalSigner(raw));
    }
    identity.identities.push({ ...rec, backedUp: true });
    added.accounts += 1;
  }
  identity.activeId = identity.activeId || (identity.identities.some((i) => i.id === d.active) ? d.active : identity.identities[0]?.id || null);
  await identity.persist();
  for (const [slot, rec] of Object.entries(plainObject(d.buyerKeys))) {
    if (!/^[0-9a-f]{64}$/.test(rec?.skHex) || identity.buyerRecordByPubkey(rec.pubkey) || getPublicKey(hexToBytes(rec.skHex)) !== rec.pubkey) continue;
    identity.buyerEphemeralBySeller.set(identity.buyerEphemeralBySeller.has(slot) ? `${slot.split(':')[0]}:${rec.pubkey.slice(0, 8)}` : slot, rec);
  }
  await identity.persistBuyerEphemeral();

  for (const [who, w] of Object.entries(plainObject(d.wallets))) {
    const mine = belongings.wallet(who);
    const have = belongings.walletEntries().some(([k]) => k === who);
    if (!have) belongings.wallets[who] = { ...emptyWallet(), ...w };
    else { // one address must never be handed out twice, whichever copy did it first
      if (mine.btcWatchKey === w.btcWatchKey) mine.btcNextIndex = Math.max(mine.btcNextIndex || 0, w.btcNextIndex || 0);
      mine.xmrUsed = [...new Set([...(mine.xmrUsed || []), ...(w.xmrUsed || [])])];
    }
  }
  await belongings.saveWallets();
  for (const [who, l] of Object.entries(plainObject(d.lists))) for (const k of ['saved', 'follows', 'muted']) for (const x of l?.[k] || []) belongings.list(k, who).add(x);
  await belongings.saveLists();
  belongings.counter = { ...plainObject(d.counter), ...belongings.counter };
  await app.store.set('account_counter_v1', belongings.counter);

  if (settings && d.settings) {
    const s = withUsualRelays(plainObject(d.settings));
    const urls = (list) => (Array.isArray(list) ? list : []).map(normalizeRelayUrl).filter(Boolean);
    const mine = app.settings;
    const groups = (Array.isArray(s.markets) ? s.markets : []).map((g) => ({ id: String(g.id), name: String(g.name || '').slice(0, 40), relays: urls(g.relays) })).filter((g) => /^g[0-9a-f]{8}$/.test(g.id) && g.name);
    const untouched = String(mine.relays) === String(DEFAULT_RELAYS);
    app.settings = {
      ...mine, ...Object.fromEntries(['blossomServers', 'esploraUrl', 'esploraNetwork', 'minPowForStrangers', 'moderationLists', 'fiatCurrency', 'linkBase'].filter((k) => k in s).map((k) => [k, s[k]])),
      relays: untouched ? urls(s.relays) : [...new Set([...mine.relays, ...urls(s.relays)])],
      relayInfo: { ...plainObject(s.relayInfo), ...mine.relayInfo },
      markets: [...mine.markets, ...groups.filter((g) => !mine.markets.some((x) => x.id === g.id))],
    };
  }

  const merge = (theirs, ours) => ({ ...plainObject(theirs), ...ours });
  app.takenDown = merge(d.takenDown, app.takenDown);
  app.orderBy = merge(d.orderBy, app.orderBy);
  app.orderPay = merge(d.orderPay, app.orderPay);
  app.ordersSeen = merge(d.ordersSeen, app.ordersSeen);
  app.purchases = merge(d.purchases, app.purchases);
  markets.placed = merge(d.placed, markets.placed);
  markets.known = merge(d.known, markets.known);
  markets.via = merge(d.orderVia, markets.via);
  if (d.sol !== host.me) { // another person's Sol, or none: what was listed there has to be listed here before it's here
    for (const p of Object.values(plainObject(d.placed))) if (p?.s) delete p.s.sol;
    for (const k of Object.values(plainObject(d.known))) { delete k.l; delete k.linked; if (k.m) delete k.m.sol; }
  }
  const put = { taken_down_v1: app.takenDown, order_by_v1: app.orderBy, order_pay_v1: app.orderPay, orders_seen_v1: app.ordersSeen, purchases_v1: app.purchases, placed_v1: markets.placed, introduced_v1: markets.known, order_via_v1: markets.via };
  for (const [k, v] of Object.entries(put)) await app.store.set(k, v);

  for (const ev of Array.isArray(d.listings) ? d.listings : []) if (verifyEvent(ev)) { app.pool.store.accept(ev); app.ingestEvent(ev); }
  await app.persistCachedListings();
  for (const [id, list] of Object.entries(plainObject(d.orders))) {
    const had = app.orderEvents.has(id);
    const m = app.orderEvents.get(id) || new Map();
    for (const ev of Array.isArray(list) ? list : []) if (ev?.id && !m.has(ev.id)) m.set(ev.id, ev);
    app.orderEvents.set(id, m);
    if (app.recomputeOrder(id) && !had) added.orders += 1;
  }
  await app.persistOrderEvents();
  if (d.inboxDone && !(await app.store.get('inbox_done_v1'))) await app.store.set('inbox_done_v1', d.inboxDone);
  await app.persistSettings();
  app.wakeWallets();
  return added;
}
