// Bitcoin on-chain watch-only engine:
//  - Strict refusal of private keys, xprv/zprv/tprv, WIF, and BIP-39 seed phrases
//  - On-device BIP-32/84 Bech32 (P2WPKH) derivation from xpub/zpub/tpub/vpub or wpkh(...) descriptor
//  - BIP-21 & BIP-321 unified URI builder (optional Lightning + on-chain in one QR)
//  - User-selectable Esplora/Mempool address watcher + optional local cmd/receipts seam
import { HDKey } from '@scure/bip32';
import { base58check, bech32, bech32m } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { satsToBtcDecimal, parseBtcToSats } from '../core/money.js';
import { isSafeHttpUrl } from '../domain/rules.js';

const b58c = base58check(sha256);

export const DEFAULT_ESPLORA_SERVERS = {
  mainnet: [
    { name: 'mempool.space', url: 'https://mempool.space/api' },
    { name: 'Blockstream', url: 'https://blockstream.info/api' },
  ],
  signet: [
    { name: 'mempool.space Signet', url: 'https://mempool.space/signet/api' },
  ],
  testnet: [
    { name: 'mempool.space Testnet', url: 'https://mempool.space/testnet/api' },
  ],
  regtest: [
    { name: 'Local Esplora / Receipts', url: 'http://127.0.0.1:3000' },
  ],
};

// SLIP-132 version bytes mapped to standard BIP-32 xpub/tpub versions + network HRP
const EXT_PUB_VERSIONS = {
  0x0488b21e: { bip32: 0x0488b21e, network: 'mainnet', hrp: 'bc' },   // xpub
  0x04b24746: { bip32: 0x0488b21e, network: 'mainnet', hrp: 'bc' },   // zpub (BIP-84)
  0x049d7cb2: { bip32: 0x0488b21e, network: 'mainnet', hrp: 'bc' },   // ypub
  0x043587cf: { bip32: 0x043587cf, network: 'testnet', hrp: 'tb' },   // tpub
  0x045f1cf6: { bip32: 0x043587cf, network: 'testnet', hrp: 'tb' },   // vpub (BIP-84 testnet/signet)
};

const PRIVATE_PREFIX_RE = /\b(xprv|yprv|zprv|tprv|uprv|vprv)[1-9A-HJ-NP-Za-km-z]{30,}\b/i;
const WIF_RE = /^[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}$/;
const HEX_PRIV_RE = /^[0-9a-f]{64}$/i;

/**
 * Strictly reject anything that looks like a spending private key or seed phrase.
 */
export function assertWatchOnlyInput(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('Enter a watch-only xpub, zpub, wpkh(...) descriptor, or single Bitcoin address.');
  if (PRIVATE_PREFIX_RE.test(s)) {
    throw new Error('REFUSED: Extended private key (xprv/zprv/tprv) detected. Never put spending keys in Freeman Market.');
  }
  if (WIF_RE.test(s) || HEX_PRIV_RE.test(s)) {
    throw new Error('REFUSED: That looks like a private key. Freeman Market accepts watch-only public keys only.');
  }
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length >= 12 && words.length <= 24 && words.every((w) => /^[a-z]{3,10}$/i.test(w))) {
    throw new Error('REFUSED: That looks like a wallet recovery seed phrase. Never type your seed into any web app.');
  }
}

/**
 * Extract an extended public key from either bare xpub/zpub/tpub/vpub or a `wpkh(...)` output descriptor.
 */
export function parseWatchOnlyKey(raw, preferredNetwork = null) {
  assertWatchOnlyInput(raw);
  const s = String(raw).trim();

  // Single Bitcoin address fallback
  if (/^(bc1|tb1|bcrt1)[02-9ac-hj-np-z]{14,90}$/i.test(s)) {
    const lower = s.toLowerCase();
    validateBitcoinAddress(lower);
    const network = lower.startsWith('bc1') ? 'mainnet' : lower.startsWith('bcrt1') ? 'regtest' : 'testnet';
    return { mode: 'single_address', address: lower, network };
  }

  // Output descriptor: wpkh([fingerprint/84'/0'/0']xpub.../0/*)#checksum
  let xpubStr = s;
  if (s.startsWith('wpkh(')) {
    const m = s.match(/(xpub|zpub|ypub|tpub|vpub)[1-9A-HJ-NP-Za-km-z]{60,120}/);
    if (!m) throw new Error('Could not find a watch-only public key inside wpkh(...) descriptor.');
    xpubStr = m[0];
  }

  const decoded = b58c.decode(xpubStr);
  if (decoded.length !== 78) throw new Error('Invalid extended public key length');
  const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  const version = view.getUint32(0, false);
  const info = EXT_PUB_VERSIONS[version];
  if (!info) {
    throw new Error('Unsupported extended key version (expected watch-only xpub, zpub, tpub, or vpub).');
  }
  // Normalize SLIP-132 zpub/vpub bytes to standard BIP-32 xpub/tpub for @scure/bip32
  const normalized = new Uint8Array(decoded);
  new DataView(normalized.buffer).setUint32(0, info.bip32, false);
  const normalizedXpub = b58c.encode(normalized);
  const hd = HDKey.fromExtendedKey(normalizedXpub, {
    public: info.bip32,
    private: info.network === 'mainnet' ? 0x0488ade4 : 0x04358394,
  });

  const network = preferredNetwork || info.network;
  const hrp = network === 'mainnet' ? 'bc' : network === 'regtest' ? 'bcrt' : 'tb';
  return {
    mode: 'hd',
    xpub: xpubStr,
    hd,
    network,
    hrp,
  };
}

/**
 * Derive a native SegWit (BIP-84 P2WPKH) receiving address at chain `0` (external), index `i`.
 */
export function deriveBip84Address(parsedKey, index = 0, change = 0) {
  if (parsedKey.mode === 'single_address') return parsedKey.address;
  const idx = Math.floor(Number(index));
  if (!Number.isInteger(idx) || idx < 0 || idx >= 0x80000000) {
    throw new Error('Invalid address derivation index');
  }
  const child = parsedKey.hd.deriveChild(change).deriveChild(idx);
  if (!child.publicKey) throw new Error('Failed to derive public key');
  const hash160 = ripemd160(sha256(child.publicKey));
  const words = [0, ...bech32.toWords(hash160)];
  return bech32.encode(parsedKey.hrp, words);
}

export function validateBitcoinAddress(addr) {
  const s = String(addr || '').trim();
  if (!s) throw new Error('Empty Bitcoin address');
  const lower = s.toLowerCase();
  if (lower.startsWith('bc1') || lower.startsWith('tb1') || lower.startsWith('bcrt1')) {
    if (s !== lower && s !== s.toUpperCase()) throw new Error('Mixed-case Bech32 address');
    try {
      const dec = bech32.decode(lower);
      if (dec.words[0] === 0) {
        const prog = bech32.fromWords(dec.words.slice(1));
        if (prog.length === 20 || prog.length === 32) return { hrp: dec.prefix, version: 0 };
      }
    } catch { /* try bech32m for Taproot v1 */ }
    const decM = bech32m.decode(lower);
    if (decM.words[0] >= 1 && decM.words[0] <= 16) {
      const prog = bech32m.fromWords(decM.words.slice(1));
      if (prog.length >= 2 && prog.length <= 40) return { hrp: decM.prefix, version: decM.words[0] };
    }
    throw new Error('Invalid SegWit/Taproot Bitcoin address');
  }
  // Legacy P2PKH / P2SH Base58Check
  const raw = b58c.decode(s);
  if (raw.length !== 21) throw new Error('Invalid legacy Bitcoin address');
  return { version: raw[0], legacy: true };
}

/**
 * Build a BIP-21 (or BIP-321 unified) Bitcoin payment URI.
 * Optionally includes `lightning=<bolt11>` so one QR serves both Lightning and on-chain wallets.
 */
export function buildBip21Uri({ address, amountSats = null, label = '', message = '', lightning = '' }) {
  validateBitcoinAddress(address);
  const params = new URLSearchParams();
  if (amountSats !== null && amountSats !== undefined) {
    const sats = BigInt(amountSats);
    if (sats <= 0n) throw new Error('Amount must be positive');
    params.set('amount', satsToBtcDecimal(sats));
  }
  if (label) params.set('label', String(label).slice(0, 80));
  if (message) params.set('message', String(message).slice(0, 140));
  if (lightning) params.set('lightning', String(lightning).replace(/^lightning:/i, '').toLowerCase());
  const q = params.toString();
  return q ? `bitcoin:${address}?${q}` : `bitcoin:${address}`;
}

export function parseBip21Uri(uri) {
  const s = String(uri || '').trim();
  if (!/^bitcoin:/i.test(s)) throw new Error('Not a bitcoin: URI');
  const withoutScheme = s.slice(8);
  const qIdx = withoutScheme.indexOf('?');
  const address = qIdx >= 0 ? withoutScheme.slice(0, qIdx) : withoutScheme;
  const query = qIdx >= 0 ? withoutScheme.slice(qIdx + 1) : '';
  if (address) validateBitcoinAddress(address);
  const params = new URLSearchParams(query);
  for (const key of params.keys()) {
    if (key.startsWith('req-')) {
      throw new Error(`Unsupported required BIP-21 parameter: ${key}`);
    }
  }
  let amountSats = null;
  if (params.has('amount')) {
    amountSats = parseBtcToSats(params.get('amount'));
  }
  return {
    address,
    amountSats,
    label: params.get('label') || '',
    message: params.get('message') || '',
    lightning: params.get('lightning') || '',
  };
}

/**
 * Evaluate incoming Bitcoin outputs for one fresh order address against required sats & depth.
 * Pure function shared by Esplora and local cmd/receipts observations.
 */
export function evaluateBtcAddressTxs(txs, address, expectedSats, { tipHeight = 0, minConfs = 1, expiresAt = null, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const want = BigInt(expectedSats);
  const target = address.toLowerCase();
  let totalSats = 0n;
  let minObservedConfs = Infinity;
  let anyReplaceable = false;
  const matchedTxIds = [];

  for (const tx of txs || []) {
    let txSum = 0n;
    for (const vout of tx.vout || []) {
      const a = (vout.scriptpubkey_address || vout.address || '').toLowerCase();
      if (a === target && vout.value !== undefined) {
        txSum += BigInt(vout.value);
      }
    }
    if (txSum <= 0n) continue;
    totalSats += txSum;
    matchedTxIds.push(tx.txid);
    const confirmed = Boolean(tx.status?.confirmed);
    const blockHeight = Number(tx.status?.block_height || 0);
    const confs = confirmed && tipHeight >= blockHeight && blockHeight > 0
      ? (tipHeight - blockHeight + 1)
      : (typeof tx.confs === 'number' ? tx.confs : 0);
    if (confs < minObservedConfs) minObservedConfs = confs;
    if (confs === 0) {
      // BIP-125 RBF signaling (sequence < 0xfffffffe) or full-RBF policy
      const rbf = (tx.vin || []).some((v) => typeof v.sequence === 'number' && v.sequence < 0xfffffffe);
      anyReplaceable = anyReplaceable || rbf || true; // Full-RBF is common on mainnet: always warn on 0-conf
    }
  }

  if (totalSats === 0n) {
    if (expiresAt && nowSec >= expiresAt) return { status: 'expired', totalSats, confs: 0, txids: [] };
    return { status: 'waiting', totalSats, confs: 0, txids: [] };
  }
  const confs = minObservedConfs === Infinity ? 0 : minObservedConfs;
  if (totalSats < want) {
    return { status: 'underpaid', totalSats, expectedSats: want, confs, txids: matchedTxIds };
  }
  const overpaid = totalSats > want;
  if (confs === 0) {
    return {
      status: 'seen',
      totalSats,
      expectedSats: want,
      overpaid,
      confs: 0,
      replaceableWarning: anyReplaceable,
      txids: matchedTxIds,
    };
  }
  if (confs < minConfs) {
    return { status: 'confirming', totalSats, expectedSats: want, overpaid, confs, minConfs, txids: matchedTxIds };
  }
  return { status: 'confirmed', totalSats, expectedSats: want, overpaid, confs, minConfs, txids: matchedTxIds };
}

export async function checkBtcAddressViaEsplora(esploraBaseUrl, address, expectedSats, {
  minConfs = 1,
  expiresAt = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!isSafeHttpUrl(esploraBaseUrl)) throw new Error('Invalid Esplora server URL');
  const base = esploraBaseUrl.replace(/\/$/, '');
  const [txRes, tipRes] = await Promise.all([
    fetchImpl(`${base}/address/${encodeURIComponent(address)}/txs`),
    fetchImpl(`${base}/blocks/tip/height`),
  ]);
  if (!txRes.ok) throw new Error(`Esplora error: HTTP ${txRes.status}`);
  const txs = await txRes.json();
  const tipHeight = tipRes.ok ? parseInt(await tipRes.text(), 10) || 0 : 0;
  return evaluateBtcAddressTxs(txs, address, expectedSats, { tipHeight, minConfs, expiresAt });
}
