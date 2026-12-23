// Audited cryptographic primitives via nostr-tools + @noble/* + Web Crypto API.
// Zero custom cryptography. All Schnorr signing, NIP-44, NIP-49, and NIP-59 operations
// delegate to pinned audited libraries.
import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  verifyEvent as nostrVerifyEvent,
  getEventHash,
  validateEvent,
} from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import * as nip49 from 'nostr-tools/nip49';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';

export function verifyEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  // Pass a fresh plain object without any cached verifiedSymbol so tampered clones never bypass verification.
  const clean = {
    id: ev.id,
    pubkey: ev.pubkey,
    created_at: ev.created_at,
    kind: ev.kind,
    tags: ev.tags,
    content: ev.content,
    sig: ev.sig,
  };
  return validateEvent(clean) && nostrVerifyEvent(clean);
}

export {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  getEventHash,
  validateEvent,
  nip19,
  nip44,
  nip49,
  bytesToHex,
  hexToBytes,
  randomBytes,
};

export function sha256Hex(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  return bytesToHex(sha256(bytes));
}

export function isHex64(s) {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}

export function randomHex(byteLen = 16) {
  return bytesToHex(randomBytes(byteLen));
}

export function npubFromHex(pubkeyHex) {
  return nip19.npubEncode(pubkeyHex);
}

export function nsecFromBytes(skBytes) {
  return nip19.nsecEncode(skBytes);
}

export function decodePubkeyInput(raw) {
  const s = String(raw || '').trim();
  if (isHex64(s.toLowerCase())) return s.toLowerCase();
  const decoded = nip19.decode(s);
  if (decoded.type === 'npub') return decoded.data;
  if (decoded.type === 'nprofile') return decoded.data.pubkey;
  throw new Error('Expected a valid npub, nprofile, or 64-hex public key');
}

export function decodeSecretInput(raw) {
  const s = String(raw || '').trim();
  if (isHex64(s.toLowerCase())) return hexToBytes(s.toLowerCase());
  const decoded = nip19.decode(s);
  if (decoded.type === 'nsec') return decoded.data;
  throw new Error('Expected a valid nsec private key');
}

export function nip44Encrypt(plaintext, skBytes, recipientPubkeyHex) {
  const convKey = nip44.getConversationKey(skBytes, recipientPubkeyHex);
  return nip44.encrypt(plaintext, convKey);
}

export function nip44Decrypt(ciphertext, skBytes, senderPubkeyHex) {
  const convKey = nip44.getConversationKey(skBytes, senderPubkeyHex);
  return nip44.decrypt(ciphertext, convKey);
}

export function nip49EncryptKey(skBytes, password, logN = 16) {
  if (!password || password.length < 4) {
    throw new Error('Choose a passphrase of at least 4 characters');
  }
  return nip49.encrypt(skBytes, password, logN);
}

export function nip49DecryptKey(ncryptsec, password) {
  return nip49.decrypt(String(ncryptsec || '').trim(), password);
}

// Randomize seal/gift-wrap timestamp up to 48 hours in the past per NIP-17 / NIP-59.
function jitteredTimestamp(nowSec = Math.floor(Date.now() / 1000)) {
  const buf = randomBytes(4);
  const rand = ((buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3]) >>> 0;
  const maxPast = 48 * 3600;
  return nowSec - (rand % maxPast);
}

/**
 * Create a NIP-17 / NIP-59 Gift Wrap (`kind:1059`) around a `kind:13` seal around an unsigned rumor.
 * Works with any signer interface ({ getPublicKey, signEvent, nip44Encrypt }).
 */
export async function wrapNip17(rumorTemplate, signer, recipientPubkey, recipientRelayHint = '') {
  const senderPubkey = await signer.getPublicKey();
  const rumor = {
    kind: rumorTemplate.kind,
    pubkey: senderPubkey,
    created_at: rumorTemplate.created_at ?? Math.floor(Date.now() / 1000),
    tags: rumorTemplate.tags || [],
    content: rumorTemplate.content ?? '',
  };
  rumor.id = getEventHash(rumor);

  const sealedContent = await signer.nip44Encrypt(recipientPubkey, JSON.stringify(rumor));
  const seal = await signer.signEvent({
    kind: 13,
    created_at: jitteredTimestamp(),
    tags: [],
    content: sealedContent,
  });

  // Ephemeral random wrapper key per message (NIP-59)
  const wrapperSk = generateSecretKey();
  const wrapContent = nip44Encrypt(JSON.stringify(seal), wrapperSk, recipientPubkey);
  const pTag = recipientRelayHint ? ['p', recipientPubkey, recipientRelayHint] : ['p', recipientPubkey];
  const wrap = finalizeEvent({
    kind: 1059,
    created_at: jitteredTimestamp(),
    tags: [pTag],
    content: wrapContent,
  }, wrapperSk);

  return { wrap, rumor };
}

/**
 * Unwrap a NIP-17 / NIP-59 Gift Wrap (`kind:1059`).
 * Enforces all mandatory security checks:
 *  1. Gift wrap outer event signature is valid.
 *  2. Inner `kind:13` seal signature is valid.
 *  3. `seal.pubkey === rumor.pubkey` (prevents sender spoofing per NIP-17).
 *  4. Rumor hash matches `rumor.id` if present.
 */
export async function unwrapNip17(wrapEvent, signer) {
  if (!wrapEvent || wrapEvent.kind !== 1059) throw new Error('Not a NIP-59 gift wrap');
  if (!verifyEvent(wrapEvent)) throw new Error('Invalid gift wrap signature');

  const sealJson = await signer.nip44Decrypt(wrapEvent.pubkey, wrapEvent.content);
  const seal = JSON.parse(sealJson);
  if (!seal || seal.kind !== 13 || !verifyEvent(seal)) {
    throw new Error('Invalid NIP-59 seal event or signature');
  }

  const rumorJson = await signer.nip44Decrypt(seal.pubkey, seal.content);
  const rumor = JSON.parse(rumorJson);
  if (!rumor || typeof rumor !== 'object' || !isHex64(rumor.pubkey)) {
    throw new Error('Malformed NIP-17 rumor');
  }
  if (rumor.pubkey !== seal.pubkey) {
    throw new Error('NIP-17 impersonation rejected: seal pubkey does not match rumor pubkey');
  }
  const expectedId = getEventHash({
    kind: rumor.kind,
    pubkey: rumor.pubkey,
    created_at: rumor.created_at,
    tags: Array.isArray(rumor.tags) ? rumor.tags : [],
    content: typeof rumor.content === 'string' ? rumor.content : '',
  });
  if (rumor.id && rumor.id !== expectedId) {
    throw new Error('Rumor event ID mismatch');
  }
  rumor.id = expectedId;
  return { wrap: wrapEvent, seal, rumor };
}

/**
 * Local at-rest vault using Web Crypto AES-256-GCM.
 * Device-bound key (non-extractable CryptoKey stored in IndexedDB) or passphrase-derived PBKDF2 key.
 * Honest limit: protects raw IndexedDB dumps, not an attacker with code execution in the page.
 */
export async function encryptLocalSecret(secretBytes, passphrase = '') {
  const subtle = globalThis.crypto.subtle;
  const iv = randomBytes(12);
  if (passphrase) {
    const salt = randomBytes(16);
    const baseKey = await subtle.importKey(
      'raw',
      new TextEncoder().encode(passphrase.normalize('NFKC')),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const aesKey = await subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, secretBytes));
    return { v: 1, mode: 'passphrase', salt: bytesToHex(salt), iv: bytesToHex(iv), ct: bytesToHex(ct) };
  }
  // Device-key mode: generate a non-extractable AES-GCM CryptoKey that IndexedDB can store directly
  const deviceKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, deviceKey, secretBytes));
  return { v: 1, mode: 'device', deviceKey, iv: bytesToHex(iv), ct: bytesToHex(ct) };
}

export async function decryptLocalSecret(vault, passphrase = '') {
  const subtle = globalThis.crypto.subtle;
  const iv = hexToBytes(vault.iv);
  const ct = hexToBytes(vault.ct);
  if (vault.mode === 'passphrase') {
    const salt = hexToBytes(vault.salt);
    const baseKey = await subtle.importKey(
      'raw',
      new TextEncoder().encode(String(passphrase || '').normalize('NFKC')),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const aesKey = await subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct));
  }
  if (vault.mode === 'device' && vault.deviceKey) {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv }, vault.deviceKey, ct));
  }
  throw new Error('Unsupported local key vault format');
}
