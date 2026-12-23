// Lazy-loaded Monero payment module (imported via dynamic import() so first load pays 0 bytes).
// Supports:
//  - Fresh subaddress per order (pool or local seller helper — never reuses a subaddress)
//  - Strict refusal of private spend keys, 25-word seeds, or uploading private view keys
//  - Standard monero:<subaddress>?tx_amount=<xmr>&tx_description=<text> URI
//  - Optional local seller receipt helper (cmd/receipts seam), buyer tx-proof structure check,
//    and clearly labeled manual confirmation with 10-block unlock status.
import { formatPiconeroToXmr, parseXmrToPiconero } from '../core/money.js';
import { isSafeHttpUrl } from '../domain/rules.js';

export const XMR_UNLOCK_CONFS = 10;

// Base58 alphabet used by Monero addresses (standard 95 chars, integrated 106 chars)
const XMR_MAINNET_STD_OR_SUB = /^[48][0-9AB][1-9A-HJ-NP-Za-km-z]{93}$/;
const XMR_STAGENET_STD_OR_SUB = /^[57][0-9AB][1-9A-HJ-NP-Za-km-z]{93}$/;
const XMR_TESTNET_STD_OR_SUB = /^[9B][0-9AB][1-9A-HJ-NP-Za-km-z]{93}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;

export function assertNoMoneroSecret(raw) {
  const s = String(raw || '').trim();
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length >= 16 && words.length <= 25 && words.every((w) => /^[a-z]{3,14}$/i.test(w))) {
    throw new Error('REFUSED: That looks like a Monero seed phrase (16–25 words). Never enter seeds in Freeman Market.');
  }
  if (HEX64_RE.test(s)) {
    throw new Error('REFUSED: Raw 64-hex key detected. Never paste private spend or view keys into Freeman Market—use fresh receiving subaddresses or run the local receipt helper on your own computer.');
  }
}

export function validateMoneroAddress(addr, network = 'mainnet') {
  assertNoMoneroSecret(addr);
  const s = String(addr || '').trim();
  if (network === 'stagenet') {
    if (!XMR_STAGENET_STD_OR_SUB.test(s)) throw new Error('Invalid Monero stagenet address or subaddress');
    return { network: 'stagenet', isSubaddress: s.startsWith('7'), address: s };
  }
  if (network === 'testnet') {
    if (!XMR_TESTNET_STD_OR_SUB.test(s)) throw new Error('Invalid Monero testnet address or subaddress');
    return { network: 'testnet', isSubaddress: s.startsWith('B'), address: s };
  }
  // Note: Monero regtest uses mainnet-format addresses (4... / 8...)
  if (!XMR_MAINNET_STD_OR_SUB.test(s)) {
    throw new Error('Invalid Monero address or subaddress (expected 95-character 4... or 8... address)');
  }
  return { network, isSubaddress: s.startsWith('8'), address: s };
}

/**
 * Manage a seller's pool of pre-generated fresh Monero subaddresses so every order gets a unique destination.
 */
export function pickFreshSubaddress(poolList, usedSet = new Set(), network = 'mainnet') {
  for (const raw of poolList || []) {
    const s = String(raw || '').trim();
    if (!s || usedSet.has(s)) continue;
    validateMoneroAddress(s, network);
    return s;
  }
  throw new Error('No unused Monero subaddresses left. Add fresh subaddresses from your Monero wallet in Wallets.');
}

/**
 * Build a standard `monero:` URI compatible with Cake Wallet, Stack Wallet, Monerujo, and Feather.
 */
export function buildMoneroUri({ address, amountPiconero = null, description = '', recipientName = '', network = 'mainnet' }) {
  validateMoneroAddress(address, network);
  const params = new URLSearchParams();
  if (amountPiconero !== null && amountPiconero !== undefined) {
    const pico = BigInt(amountPiconero);
    if (pico <= 0n) throw new Error('Monero amount must be positive');
    params.set('tx_amount', formatPiconeroToXmr(pico, true));
  }
  if (recipientName) params.set('recipient_name', String(recipientName).slice(0, 60));
  if (description) params.set('tx_description', String(description).slice(0, 120));
  const q = params.toString();
  return q ? `monero:${address}?${q}` : `monero:${address}`;
}

export function parseMoneroUri(uri, network = 'mainnet') {
  const s = String(uri || '').trim();
  if (!/^monero:/i.test(s)) throw new Error('Not a monero: URI');
  const body = s.slice(7);
  const qIdx = body.indexOf('?');
  const address = qIdx >= 0 ? body.slice(0, qIdx) : body;
  const query = qIdx >= 0 ? body.slice(qIdx + 1) : '';
  validateMoneroAddress(address, network);
  const params = new URLSearchParams(query);
  const amountPiconero = params.has('tx_amount') ? parseXmrToPiconero(params.get('tx_amount')) : null;
  return {
    address,
    amountPiconero,
    description: params.get('tx_description') || '',
    recipientName: params.get('recipient_name') || '',
  };
}

/**
 * Evaluate incoming Monero receipts (from optional local cmd/receipts helper) against expected piconero & 10-block unlock.
 */
export function evaluateMoneroReceipts(matches, expectedPiconero, { minConfs = XMR_UNLOCK_CONFS, expiresAt = null, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const want = BigInt(expectedPiconero);
  const requiredConfs = Math.max(XMR_UNLOCK_CONFS, Math.floor(Number(minConfs) || XMR_UNLOCK_CONFS));
  let total = 0n;
  let minObserved = Infinity;
  const txids = [];
  const seen = new Set();

  for (const m of matches || []) {
    if (!m || !m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    total += BigInt(m.amount || 0);
    const c = Math.max(0, Math.floor(Number(m.confs || 0)));
    if (c < minObserved) minObserved = c;
    txids.push(m.id);
  }

  if (total === 0n) {
    if (expiresAt && nowSec >= expiresAt) return { status: 'expired', totalPiconero: 0n, confs: 0, unlocked: false, txids: [] };
    return { status: 'waiting', totalPiconero: 0n, confs: 0, unlocked: false, txids: [] };
  }
  const confs = minObserved === Infinity ? 0 : minObserved;
  if (total < want) {
    return { status: 'underpaid', totalPiconero: total, expectedPiconero: want, confs, unlocked: false, txids };
  }
  const overpaid = total > want;
  if (confs === 0) {
    return { status: 'seen', totalPiconero: total, expectedPiconero: want, overpaid, confs: 0, requiredConfs, unlocked: false, txids };
  }
  if (confs < requiredConfs) {
    return { status: 'confirming', totalPiconero: total, expectedPiconero: want, overpaid, confs, requiredConfs, unlocked: false, txids };
  }
  return { status: 'confirmed', totalPiconero: total, expectedPiconero: want, overpaid, confs, requiredConfs, unlocked: true, txids };
}

/**
 * Query optional seller-run local receipt helper (Go `cmd/receipts` HTTP bridge or loopback test fixture).
 * Never transmits any view key over the network.
 */
export async function checkMoneroViaLocalHelper(helperUrl, expectedPiconero, { minConfs = XMR_UNLOCK_CONFS, expiresAt = null, fetchImpl = globalThis.fetch } = {}) {
  if (!isSafeHttpUrl(helperUrl)) throw new Error('Invalid local Monero receipt helper URL');
  const u = new URL(helperUrl);
  const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (!isLocal) {
    throw new Error('For privacy, a Monero receipt helper must run on your own local machine (127.0.0.1 / localhost). Never send view access to a public server.');
  }
  const res = await fetchImpl(helperUrl, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Local Monero receipt helper returned HTTP ${res.status}`);
  const data = await res.json();
  const matches = Array.isArray(data?.matches) ? data.matches : (Array.isArray(data) ? data : []);
  return evaluateMoneroReceipts(matches, expectedPiconero, { minConfs, expiresAt });
}

/**
 * Validate the format of a Monero transaction proof (`OutProofV1...` or `OutProofV2...` + 64-hex txid).
 * Actual cryptographic verification requires a Monero node/wallet (e.g. Cake Wallet / Feather / local helper).
 */
export function validateBuyerTxProofFormat({ txid, signature }) {
  const id = String(txid || '').trim().toLowerCase();
  const sig = String(signature || '').trim();
  if (!HEX64_RE.test(id)) return { ok: false, error: 'Transaction ID must be 64 hexadecimal characters.' };
  if (!/^OutProofV[12][1-9A-HJ-NP-Za-km-z]{40,}$/.test(sig)) {
    return { ok: false, error: 'Expected a Monero OutProofV1 or OutProofV2 signature string.' };
  }
  return {
    ok: true,
    txid: id,
    signature: sig,
    note: 'Proof syntax valid. Verify cryptographically inside your Monero wallet (check_tx_proof) or local receipt helper before releasing goods.',
  };
}

export const MONERO_ARCHITECTURE_NOTES = {
  wasmComparison: 'Browser WASM full-scanning (e.g. monero-ts@0.11.23, 19.1 MB unpacked) drains phone battery/RAM and still exposes scan timing to a remote daemon unless self-hosted. Freeman keeps this module tiny (<5 KB) and lazy-loaded, using fresh subaddresses + monero: URIs + optional local cmd/receipts helper or manual wallet check.',
  unlockPolicy: 'Monero outputs remain locked until 10 confirmations (~20 minutes). Never promise instant finality for shipped or high-value orders.',
};
