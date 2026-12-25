// Multi-identity Nostr account & signer manager.
// Three entry paths (simplest first):
//  1. Browse/Buy: silent ephemeral keypair generated per distinct seller (never reused across unrelated sellers).
//  2. New seller: "Pick a name" -> local key encrypted at rest (Web Crypto AES-GCM), prompt NIP-49 backup after first listing.
//  3. Existing Nostr user: NIP-07 (window.nostr), NIP-46 (bunker:// & nostrconnect://), nsec (last resort), npub (strictly view-only).
import { lockKey, openBackup } from '../core/backup.js';
import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  verifyEvent,
  nip44Encrypt,
  nip44Decrypt,
  decodePubkeyInput,
  decodeSecretInput,
  encryptLocalSecret,
  decryptLocalSecret,
  npubFromHex,
  randomHex,
  isHex64,
  hexToBytes,
  bytesToHex,
} from '../core/crypto.js';
import { normalizeRelayUrl } from '../core/relays.js';
import { logInfo, logWarn } from '../core/log.js';

export const SIGNER_TYPES = {
  LOCAL: 'local',
  NIP07: 'nip07',
  NIP46: 'nip46',
  VIEW_ONLY: 'view_only',
};

// --- Local keypair signer ---
export function createLocalSigner(skBytes) {
  const sk = skBytes instanceof Uint8Array ? skBytes : hexToBytes(skBytes);
  const pubkey = getPublicKey(sk);
  return {
    type: SIGNER_TYPES.LOCAL,
    canSign: true,
    pubkey,
    async getPublicKey() { return pubkey; },
    async signEvent(template) {
      return finalizeEvent({
        kind: template.kind,
        created_at: template.created_at ?? Math.floor(Date.now() / 1000),
        tags: template.tags || [],
        content: template.content ?? '',
      }, sk);
    },
    async nip44Encrypt(recipientPubkey, plaintext) {
      return nip44Encrypt(plaintext, sk, recipientPubkey);
    },
    async nip44Decrypt(senderPubkey, ciphertext) {
      return nip44Decrypt(ciphertext, sk, senderPubkey);
    },
    exportRawSecret() { return new Uint8Array(sk); },
  };
}

// --- NIP-07 Browser Extension signer (window.nostr) ---
// SolCrypt gives its refusals a code. What it calls "not an order" won't change, and what nobody could answer is worth
// asking again. Any other no is a no until the page is opened again.
function noFromExtension(err) {
  if (/^SIGNER_LOST/.test(err?.message) || ['away', 'busy', 'expired', 'unavailable'].includes(err?.code)) return new Error(`SIGNER_LOST: ${String(err.message).replace(/^SIGNER_LOST: /, '')}`);
  return Object.assign(new Error(err?.message || 'Your browser signer said no.'), { signer: err?.code === 'not_an_order' ? 'not an order' : 'no' });
}

export function createNip07Signer(expectedPubkey = null) {
  const ext = () => (typeof globalThis !== 'undefined' ? globalThis.window?.nostr : null);
  return {
    type: SIGNER_TYPES.NIP07,
    canSign: true,
    expectedPubkey,
    async getPublicKey() {
      const n = ext();
      if (!n || typeof n.getPublicKey !== 'function') {
        throw new Error('Browser signer (NIP-07) is unavailable. Unlock your extension or reconnect.');
      }
      const pk = await n.getPublicKey();
      if (!isHex64(pk)) throw new Error('Browser signer returned an invalid public key.');
      if (this.expectedPubkey && pk !== this.expectedPubkey) {
        throw new Error('ACCOUNT_CHANGED: Your browser signer switched to a different Nostr account.');
      }
      this.expectedPubkey = pk;
      return pk;
    },
    async signEvent(template) {
      const n = ext();
      if (!n || typeof n.signEvent !== 'function') {
        throw new Error('SIGNER_LOST: Browser signer extension disconnected.');
      }
      await this.getPublicKey(); // Detect account switch before signing
      let signed;
      try {
        signed = await n.signEvent({
          kind: template.kind,
          created_at: template.created_at ?? Math.floor(Date.now() / 1000),
          tags: template.tags || [],
          content: template.content ?? '',
        });
      } catch (err) {
        throw new Error(`SIGNATURE_REJECTED: ${err?.message || 'Signature cancelled in browser signer.'}`);
      }
      if (!verifyEvent(signed)) throw new Error('Browser signer returned an invalid signature.');
      return signed;
    },
    async nip44Encrypt(recipientPubkey, plaintext) {
      const n = ext();
      if (!n?.nip44?.encrypt) throw new Error('Your NIP-07 extension does not support NIP-44 encryption.');
      return n.nip44.encrypt(recipientPubkey, plaintext);
    },
    async nip44Decrypt(senderPubkey, ciphertext) {
      const n = ext();
      if (!n?.nip44?.decrypt) throw noFromExtension(new Error('Your NIP-07 extension does not support NIP-44 decryption.'));
      try { return await n.nip44.decrypt(senderPubkey, ciphertext); } catch (err) { throw noFromExtension(err); }
    },
  };
}

// --- NIP-46 Remote Signer (bunker:// and nostrconnect://) ---
export function parseBunkerUri(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('bunker://')) throw new Error('Bunker URI must start with bunker://');
  const u = new URL(s.replace(/^bunker:\/\//, 'https://'));
  const remotePubkey = u.hostname.toLowerCase();
  if (!isHex64(remotePubkey)) throw new Error('Invalid remote signer pubkey in bunker:// URI');
  const relays = u.searchParams.getAll('relay').map(normalizeRelayUrl).filter(Boolean);
  if (!relays.length) throw new Error('bunker:// URI requires at least one wss:// relay');
  const secret = u.searchParams.get('secret') || '';
  return { remotePubkey, relays, secret };
}

export function buildNostrConnectSession({ relays, name = 'Freeman Market', url = '' }) {
  const clientSk = generateSecretKey();
  const clientPubkey = getPublicKey(clientSk);
  const secret = randomHex(12);
  const perms = [
    'nip44_encrypt',
    'nip44_decrypt',
    'sign_event:0',
    'sign_event:5',
    'sign_event:13',
    'sign_event:20402',
    'sign_event:22242',
    'sign_event:1984',
    'sign_event:10002',
    'sign_event:10050',
    'sign_event:24242',
    'sign_event:30402',
    'sign_event:30403',
    'sign_event:30078',
    'sign_event:31555',
  ].join(',');
  const cleanRelays = (relays || []).map(normalizeRelayUrl).filter(Boolean).slice(0, 3);
  const params = new URLSearchParams();
  for (const r of cleanRelays) params.append('relay', r);
  params.set('secret', secret);
  params.set('perms', perms);
  params.set('name', name);
  if (url) params.set('url', url);
  return {
    clientSkHex: bytesToHex(clientSk),
    clientPubkey,
    secret,
    relays: cleanRelays,
    uri: `nostrconnect://${clientPubkey}?${params.toString()}`,
  };
}

// A signer app puts each request in front of a person, who has to switch apps, read and tap. Give them time, and tell
// the page how many are waiting, so it can say so and offer a way out.
export const APPROVAL_MS = 180000;
const waitingOn = new Set();
let onApprovals = () => {};
export function watchApprovals(fn) { onApprovals = fn; }
export function stopWaitingForSigner() { for (const giveUp of [...waitingOn]) giveUp(); }

export class Nip46Signer {
  constructor({ clientSkHex, remotePubkey, relays, userPubkey = null, pool }) {
    this.type = SIGNER_TYPES.NIP46;
    this.canSign = true;
    this.clientSk = hexToBytes(clientSkHex);
    this.clientPubkey = getPublicKey(this.clientSk);
    this.remotePubkey = remotePubkey;
    this.relays = [...relays];
    this.userPubkey = userPubkey;
    this.pool = pool;
    this.pending = new Map();
    this.sub = null;
  }

  startListening() {
    if (this.sub || !this.pool) return;
    this.sub = this.pool.subscribe(
      [{ kinds: [24133], '#p': [this.clientPubkey], since: Math.floor(Date.now() / 1000) - 60 }],
      {
        relays: this.relays,
        onEvent: (ev) => this.handleResponse(ev),
      }
    );
  }

  handleResponse(ev) {
    if (!ev || ev.kind !== 24133) return;
    if (this.remotePubkey && ev.pubkey !== this.remotePubkey) return;
    try {
      const plain = nip44Decrypt(ev.content, this.clientSk, ev.pubkey);
      const msg = JSON.parse(plain);
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const no = /denied|reject|cancel/i.test(msg.error);
        entry.reject(Object.assign(new Error(`SIGNATURE_REJECTED: ${no ? 'You said no in your signer app.' : `Your signer app won’t do that (${String(msg.error).slice(0, 60)}).`}`), { signer: String(msg.error) }));
      }
      else entry.resolve(msg.result);
    } catch { /* ignore undecryptable */ }
  }

  async rpc(method, params = [], timeoutMs = 20000, person = false) {
    if (!this.pool) throw new Error('SIGNER_LOST: No relay pool available for remote signer.');
    this.startListening();
    const id = randomHex(8);
    const payload = JSON.stringify({ id, method, params });
    const encrypted = nip44Encrypt(payload, this.clientSk, this.remotePubkey);
    const reqEv = finalizeEvent({
      kind: 24133,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', this.remotePubkey]],
      content: encrypted,
    }, this.clientSk);

    const responsePromise = new Promise((resolve, reject) => {
      const giveUp = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        done();
        reject(new Error('SIGNER_LOST: No answer from your signer app. Open it, then try again.'));
      };
      const timer = setTimeout(giveUp, timeoutMs);
      // Some apps answer by themselves in a moment. Only speak up if this one seems to be asking somebody.
      const slow = person ? setTimeout(() => { waitingOn.add(giveUp); onApprovals(waitingOn.size); }, 1500) : null;
      const done = () => { clearTimeout(slow); if (waitingOn.delete(giveUp)) onApprovals(waitingOn.size); };
      this.pending.set(id, { resolve: (x) => { done(); resolve(x); }, reject: (x) => { done(); reject(x); }, timer });
    });
    responsePromise.catch(() => {}); // it can be given up on while the request is still being sent

    const pubRes = await this.pool.publish(reqEv, this.relays);
    if (!pubRes.ok) {
      const p = this.pending.get(id);
      const lost = new Error('SIGNER_LOST: Could not reach your signer app. Check your signal and try again.');
      if (p) { clearTimeout(p.timer); this.pending.delete(id); p.reject(lost); }
      throw lost;
    }
    return responsePromise;
  }

  async connect(secret = '', clientMeta = { name: 'Freeman Market' }) {
    const params = [this.remotePubkey, secret || '', '', JSON.stringify(clientMeta)];
    await this.rpc('connect', params);
    const pk = await this.rpc('get_public_key', []);
    if (!isHex64(pk)) throw new Error('Remote signer returned invalid user public key');
    this.userPubkey = pk;
    // Per NIP-46: ask if remote signer wants to switch relays
    try {
      const nextRelays = await this.rpc('switch_relays', [], 4000);
      if (Array.isArray(nextRelays) && nextRelays.length) {
        const clean = nextRelays.map(normalizeRelayUrl).filter(Boolean);
        if (clean.length) {
          this.relays = clean;
          this.close();
          this.startListening();
        }
      }
    } catch { /* switch_relays optional on older signers */ }
    return pk;
  }

  /**
   * Client-initiated NIP-46 (`nostrconnect://`) handshake (e.g. Amber on Android or mobile signers):
   * Waits for remote signer's connect response, validates the random `secret` to prevent spoofing,
   * learns `remotePubkey` from the response author, and fetches `userPubkey`.
   */
  async waitForNostrConnectResponse(expectedSecret, timeoutMs = APPROVAL_MS) {
    if (!expectedSecret) throw new Error('nostrconnect:// requires a non-empty secret');
    if (!this.pool) throw new Error('No relay pool available for nostrconnect');
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sub.close();
        reject(new Error('Timed out waiting for mobile signer approval.'));
      }, timeoutMs);

      const sub = this.pool.subscribe(
        [{ kinds: [24133], '#p': [this.clientPubkey], since: Math.floor(Date.now() / 1000) - 30 }],
        {
          relays: this.relays,
          onEvent: async (ev) => {
            if (settled || !ev || ev.kind !== 24133 || !verifyEvent(ev)) return;
            let msg;
            try {
              const plain = nip44Decrypt(ev.content, this.clientSk, ev.pubkey);
              msg = JSON.parse(plain);
            } catch {
              return; // ignore unrelated or invalid payloads
            }
            if (!msg || msg.error) return;
            // Per NIP-46: client MUST validate returned secret to prevent connection spoofing!
            if (msg.result !== expectedSecret) return;
            settled = true;
            clearTimeout(timer);
            sub.close();
            this.remotePubkey = ev.pubkey;
            this.startListening();
            // Coming back from the signer app can drop the connection, and the first answer with it. Ask again.
            for (let left = 3; ; left--) {
              try { resolve(await this.getPublicKey()); return; } catch (err) {
                if (left > 1) continue;
                this.close();
                reject(err);
                return;
              }
            }
          },
        }
      );
    });
  }

  async getPublicKey() {
    if (this.userPubkey) return this.userPubkey;
    this.userPubkey = await this.rpc('get_public_key', []);
    return this.userPubkey;
  }

  async signEvent(template) {
    const raw = await this.rpc('sign_event', [JSON.stringify({
      kind: template.kind,
      created_at: template.created_at ?? Math.floor(Date.now() / 1000),
      tags: template.tags || [],
      content: template.content ?? '',
    })], ...(template.kind === 22242 ? [] : [APPROVAL_MS, true])); // nobody asked for a relay login, so nobody waits for one
    const signed = JSON.parse(raw);
    if (!verifyEvent(signed)) throw new Error('Remote signer returned invalid event signature');
    return signed;
  }

  async nip44Encrypt(recipientPubkey, plaintext) {
    return this.rpc('nip44_encrypt', [recipientPubkey, plaintext], APPROVAL_MS, true);
  }

  async nip44Decrypt(senderPubkey, ciphertext) {
    return this.rpc('nip44_decrypt', [senderPubkey, ciphertext], APPROVAL_MS, true);
  }

  async logout() {
    try { await this.rpc('logout', [], 3000); } catch { /* courtesy hint per NIP-46 */ }
    this.close();
  }

  close() {
    if (this.sub) { this.sub.close(); this.sub = null; }
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('SIGNER_LOST: The signer app was disconnected.'));
    }
    this.pending.clear();
  }
}

// --- View-only npub (NEVER looks like a sign-in, refuses all signing) ---
export function createViewOnlyIdentity(pubkeyHex) {
  return {
    type: SIGNER_TYPES.VIEW_ONLY,
    canSign: false,
    pubkey: pubkeyHex,
    async getPublicKey() { return pubkeyHex; },
    async signEvent() { throw new Error('View-only npub cannot sign or publish. Sign in with a signer or create a seller account.'); },
    async nip44Encrypt() { throw new Error('View-only npub cannot encrypt messages.'); },
    async nip44Decrypt() { throw new Error('View-only npub cannot decrypt messages.'); },
  };
}

/**
 * IdentityManager manages:
 *  - Multiple named identities (local encrypted vault, NIP-07, NIP-46, view-only npub)
 *  - Separate silent ephemeral buyer keys per distinct seller pubkey (never reused across unrelated sellers)
 *  - Backup tracking (prompts seller right after first listing)
 *  - Existing-identity warning (warns before publishing listings from an imported/public Nostr identity)
 */
export class IdentityManager {
  constructor(store) {
    this.store = store;
    this.identities = [];
    this.activeId = null;
    this.unlockedSigners = new Map(); // identityId -> signer
    this.pool = null; // set by the app; signer apps answer over relays
    this.buyerEphemeralBySeller = new Map(); // sellerPubkey -> { skHex, pubkey }
  }

  async load() {
    const saved = await this.store.get('identities_v2');
    if (saved && Array.isArray(saved.list)) {
      this.identities = saved.list;
      this.activeId = saved.activeId || (this.identities[0]?.id ?? null);
    }
    const eph = await this.store.get('buyer_ephemeral_v2');
    if (eph && typeof eph === 'object') {
      for (const [sellerPk, rec] of Object.entries(eph)) {
        if (isHex64(sellerPk.split(':')[0]) && rec?.skHex) {
          this.buyerEphemeralBySeller.set(sellerPk, rec);
        }
      }
    }
    // Auto-unlock device-key local vaults so seller stays ready across reloads
    for (const rec of this.identities) {
      if (rec.type === SIGNER_TYPES.LOCAL && rec.vault?.mode === 'device') {
        try {
          const sk = await decryptLocalSecret(rec.vault);
          this.unlockedSigners.set(rec.id, createLocalSigner(sk));
        } catch {
          logWarn('identity', `could not auto-unlock device vault ${rec.id.slice(0, 8)}`);
        }
      } else if (rec.type === SIGNER_TYPES.NIP07) {
        this.unlockedSigners.set(rec.id, createNip07Signer(rec.pubkey));
      } else if (rec.type === SIGNER_TYPES.VIEW_ONLY) {
        this.unlockedSigners.set(rec.id, createViewOnlyIdentity(rec.pubkey));
      }
    }
  }

  async persist() {
    await this.store.set('identities_v2', {
      list: this.identities,
      activeId: this.activeId,
    });
  }

  async persistBuyerEphemeral() {
    const obj = {};
    for (const [k, v] of this.buyerEphemeralBySeller.entries()) obj[k] = v;
    await this.store.set('buyer_ephemeral_v2', obj);
  }

  getActiveRecord() {
    return this.identities.find((i) => i.id === this.activeId) || null;
  }

  /** The account on this phone with this key that can sign, whether or not it's the one in use. */
  recordFor(pubkey) {
    return this.identities.find((i) => i.pubkey === pubkey && this.canSign(i)) || null;
  }

  canSign(rec) {
    return Boolean(rec && rec.type !== SIGNER_TYPES.VIEW_ONLY && (rec.type === SIGNER_TYPES.NIP46 || this.unlockedSigners.has(rec.id)));
  }

  signerFor(pubkey) {
    const rec = this.recordFor(pubkey);
    return rec ? this.signerOf(rec) : null;
  }

  getActiveSigner(pool = null) {
    const rec = this.getActiveRecord();
    return rec ? this.signerOf(rec, pool) : null;
  }

  signerOf(rec, pool = this.pool) {
    pool = pool || this.pool;
    if (this.unlockedSigners.has(rec.id)) return this.unlockedSigners.get(rec.id);
    if (rec.type === SIGNER_TYPES.NIP46 && pool) {
      const s = new Nip46Signer({
        clientSkHex: rec.nip46.clientSkHex,
        remotePubkey: rec.nip46.remotePubkey,
        relays: rec.nip46.relays,
        userPubkey: rec.pubkey,
        pool,
      });
      this.unlockedSigners.set(rec.id, s);
      return s;
    }
    return null;
  }

  isSignedInForWriting() {
    return this.canSign(this.getActiveRecord()); // a signer app counts after a reload too
  }

  needsPublicIdentityWarning() {
    const rec = this.getActiveRecord();
    return Boolean(rec && rec.isExistingPublicProfile && !rec.publicWarningDismissed);
  }

  async dismissPublicIdentityWarning() {
    const rec = this.getActiveRecord();
    if (rec) {
      rec.publicWarningDismissed = true;
      await this.persist();
    }
  }

  /**
   * Silent per-seller ephemeral key for buyers who have not signed in.
   * Guarantees unrelated sellers NEVER receive the same ephemeral buyer pubkey.
   */
  async getOrCreateBuyerSignerForSeller(sellerPubkey) {
    if (!isHex64(sellerPubkey)) throw new Error('Invalid seller pubkey');
    const active = this.getActiveRecord();
    if (active && active.type !== SIGNER_TYPES.VIEW_ONLY && this.unlockedSigners.has(active.id) && active.pubkey !== sellerPubkey) {
      // If user explicitly signed in as a different account, still allow using it;
      // otherwise buyers without an account get a dedicated ephemeral key per seller.
      return { signer: this.unlockedSigners.get(active.id), ephemeral: false };
    }
    let rec = this.buyerEphemeralBySeller.get(sellerPubkey);
    if (!rec) {
      const sk = generateSecretKey();
      rec = { skHex: bytesToHex(sk), pubkey: getPublicKey(sk), createdAt: Math.floor(Date.now() / 1000) };
      this.buyerEphemeralBySeller.set(sellerPubkey, rec);
      await this.persistBuyerEphemeral();
    }
    return { signer: createLocalSigner(hexToBytes(rec.skHex)), ephemeral: true };
  }

  /** The buyer's key for one order, whoever is signed in by now. */
  buyerRecordByPubkey(pubkey) { return [...this.buyerEphemeralBySeller.values()].find((r) => r?.pubkey === pubkey) || null; }

  buyerSignerFor(pubkey) {
    const rec = this.buyerRecordByPubkey(pubkey);
    return rec ? createLocalSigner(hexToBytes(rec.skHex)) : this.signerFor(pubkey);
  }

  /** From a private order link. A key already here for the same seller keeps its place; this one goes beside it. */
  async keepBuyerKey(sellerPubkey, skHex) {
    const pubkey = getPublicKey(hexToBytes(skHex));
    if (this.buyerRecordByPubkey(pubkey)) return pubkey;
    const slot = this.buyerEphemeralBySeller.has(sellerPubkey) ? `${sellerPubkey}:${pubkey.slice(0, 8)}` : sellerPubkey;
    this.buyerEphemeralBySeller.set(slot, { skHex, pubkey, createdAt: Math.floor(Date.now() / 1000) });
    await this.persistBuyerEphemeral();
    return pubkey;
  }

  /**
   * Path 2: "Pick a name" — creates a fresh local shop identity encrypted at rest.
   */
  async createNewSeller(name, passphrase = '') {
    const cleanName = String(name || '').trim().slice(0, 60);
    if (!cleanName) throw new Error('Pick a display name to start selling.');
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    const vault = await encryptLocalSecret(sk, passphrase);
    const rec = {
      id: pubkey,
      pubkey,
      npub: npubFromHex(pubkey),
      name: cleanName,
      type: SIGNER_TYPES.LOCAL,
      vault,
      backedUp: false,
      isExistingPublicProfile: false,
      publicWarningDismissed: true,
      createdAt: Math.floor(Date.now() / 1000),
    };
    this.identities = this.identities.filter((i) => i.id !== pubkey);
    this.identities.push(rec);
    this.activeId = rec.id;
    this.unlockedSigners.set(rec.id, createLocalSigner(sk));
    await this.persist();
    logInfo('identity', 'created new local seller identity');
    return rec;
  }

  /**
   * Path 3a: NIP-07 browser signer.
   */
  async connectNip07() {
    const signer = createNip07Signer();
    const pubkey = await signer.getPublicKey();
    const rec = {
      id: pubkey,
      pubkey,
      npub: npubFromHex(pubkey),
      name: 'Nostr Account',
      type: SIGNER_TYPES.NIP07,
      backedUp: true,
      isExistingPublicProfile: true,
      publicWarningDismissed: false,
      createdAt: Math.floor(Date.now() / 1000),
    };
    this.identities = this.identities.filter((i) => i.id !== pubkey);
    this.identities.push(rec);
    this.activeId = rec.id;
    this.unlockedSigners.set(rec.id, signer);
    await this.persist();
    return rec;
  }

  /**
   * Path 3b: NIP-46 bunker:// remote signer.
   */
  async connectNip46Bunker(bunkerUri, pool) {
    const { remotePubkey, relays, secret } = parseBunkerUri(bunkerUri);
    const clientSk = generateSecretKey();
    const clientSkHex = bytesToHex(clientSk);
    const signer = new Nip46Signer({ clientSkHex, remotePubkey, relays, pool });
    const pubkey = await signer.connect(secret);
    const rec = {
      id: pubkey,
      pubkey,
      npub: npubFromHex(pubkey),
      name: 'Remote Signer',
      type: SIGNER_TYPES.NIP46,
      nip46: { clientSkHex, remotePubkey, relays: signer.relays },
      backedUp: true,
      isExistingPublicProfile: true,
      publicWarningDismissed: false,
      createdAt: Math.floor(Date.now() / 1000),
    };
    this.identities = this.identities.filter((i) => i.id !== pubkey);
    this.identities.push(rec);
    this.activeId = rec.id;
    this.unlockedSigners.set(rec.id, signer);
    await this.persist();
    return rec;
  }

  /**
   * Path 3b-ii: Client-initiated NIP-46 (`nostrconnect://`) for Amber (Android) and mobile signers.
   */
  async connectNip46NostrConnect(session, pool, timeoutMs = 120000) {
    const signer = new Nip46Signer({
      clientSkHex: session.clientSkHex,
      remotePubkey: null,
      relays: session.relays,
      pool,
    });
    const pubkey = await signer.waitForNostrConnectResponse(session.secret, timeoutMs);
    const rec = {
      id: pubkey,
      pubkey,
      npub: npubFromHex(pubkey),
      name: 'Mobile Signer',
      type: SIGNER_TYPES.NIP46,
      nip46: { clientSkHex: session.clientSkHex, remotePubkey: signer.remotePubkey, relays: signer.relays },
      backedUp: true,
      isExistingPublicProfile: true,
      publicWarningDismissed: false,
      createdAt: Math.floor(Date.now() / 1000),
    };
    this.identities = this.identities.filter((i) => i.id !== pubkey);
    this.identities.push(rec);
    this.activeId = rec.id;
    this.unlockedSigners.set(rec.id, signer);
    await this.persist();
    return rec;
  }

  /**
   * Path 3c: Import nsec or NIP-49 ncryptsec backup (restore on a second device).
   */
  async importSecret(rawKey, { backupPassword = '', localPassphrase = '', name = 'Restored Account', isExisting = true } = {}) {
    const trimmed = String(rawKey || '').trim();
    let sk;
    if (trimmed.startsWith('ncryptsec1')) {
      if (!backupPassword) throw new Error('Enter the backup passphrase to decrypt ncryptsec.');
      sk = await openBackup(trimmed, backupPassword);
    } else {
      sk = decodeSecretInput(trimmed);
    }
    const pubkey = getPublicKey(sk);
    const vault = await encryptLocalSecret(sk, localPassphrase);
    const rec = {
      id: pubkey,
      pubkey,
      npub: npubFromHex(pubkey),
      name: String(name || 'Restored Account').slice(0, 60),
      type: SIGNER_TYPES.LOCAL,
      vault,
      backedUp: true,
      isExistingPublicProfile: Boolean(isExisting),
      publicWarningDismissed: !isExisting,
      createdAt: Math.floor(Date.now() / 1000),
    };
    this.identities = this.identities.filter((i) => i.id !== pubkey);
    this.identities.push(rec);
    this.activeId = rec.id;
    this.unlockedSigners.set(rec.id, createLocalSigner(sk));
    await this.persist();
    return rec;
  }

  /**
   * Path 3d: View-only npub (strictly read-only).
   */
  async openViewOnly(rawNpub) {
    const pubkey = decodePubkeyInput(rawNpub);
    const rec = {
      id: `view:${pubkey}`,
      pubkey,
      npub: npubFromHex(pubkey),
      name: 'View-only profile',
      type: SIGNER_TYPES.VIEW_ONLY,
      backedUp: true,
      isExistingPublicProfile: true,
      publicWarningDismissed: true,
      createdAt: Math.floor(Date.now() / 1000),
    };
    this.identities = this.identities.filter((i) => i.id !== rec.id);
    this.identities.push(rec);
    this.activeId = rec.id;
    this.unlockedSigners.set(rec.id, createViewOnlyIdentity(pubkey));
    await this.persist();
    return rec;
  }

  async unlockLocal(identityId, passphrase) {
    const rec = this.identities.find((i) => i.id === identityId);
    if (!rec || rec.type !== SIGNER_TYPES.LOCAL) throw new Error('Identity not found');
    const sk = await decryptLocalSecret(rec.vault, passphrase);
    this.unlockedSigners.set(rec.id, createLocalSigner(sk));
    return this.unlockedSigners.get(rec.id);
  }

  async exportNip49Backup(passphrase, rec = this.getActiveRecord()) {
    const signer = rec && this.signerOf(rec);
    if (!rec || rec.type !== SIGNER_TYPES.LOCAL || !signer?.exportRawSecret) {
      throw new Error('Only locally stored accounts can export an ncryptsec backup here.');
    }
    const sk = signer.exportRawSecret();
    const ncryptsec = await lockKey(sk, passphrase);
    sk.fill(0);
    rec.backedUp = true;
    await this.persist();
    return ncryptsec;
  }

  async switchActive(identityId) {
    const rec = this.identities.find((i) => i.id === identityId);
    if (!rec) throw new Error('Unknown identity');
    this.activeId = rec.id;
    await this.persist();
    return rec;
  }

  /** Forget an account on this device. For a key made here with no backup, that is the end of the key. */
  async remove(identityId) {
    try { this.unlockedSigners.get(identityId)?.close?.(); } catch { /* already gone */ }
    this.unlockedSigners.delete(identityId);
    this.identities = this.identities.filter((i) => i.id !== identityId);
    if (this.activeId === identityId) this.activeId = (this.identities.find((i) => this.canSign(i)) || this.identities[0])?.id || null;
    await this.persist();
  }

  async updateProfileMeta(identityId, { name, about, picture, lud16, profileAt }) {
    const rec = this.identities.find((i) => i.id === identityId);
    if (!rec) return;
    if (name) rec.name = String(name).slice(0, 60);
    if (about !== undefined) rec.about = String(about).slice(0, 500);
    if (picture !== undefined) rec.picture = String(picture);
    if (lud16 !== undefined) rec.lud16 = String(lud16);
    if (profileAt) rec.profileAt = profileAt;
    await this.persist();
  }
}
