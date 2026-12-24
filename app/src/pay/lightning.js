// Lightning payment engine:
//  1. Receive-only Nostr Wallet Connect (NIP-47 + NWC-02 notifications):
//     STRICTLY REFUSES any connection with spend capabilities (pay_invoice, pay_keysend, etc.).
//  2. Lightning Address (LUD-16 / LUD-06) with LUD-21 `verify` + SHA-256(preimage) check.
//  3. Optional, OFF-BY-DEFAULT NIP-57 zap request (never used as sole proof of payment).
//  4. Plan C Rehearsal fake wallet (permanently tagged rehearsal: true).
import {
  getPublicKey,
  finalizeEvent,
  verifyEvent,
  nip44Encrypt,
  nip44Decrypt,
  sha256Hex,
  hexToBytes,
  isHex64,
  randomHex,
} from '../core/crypto.js';
import { decodeBolt11, isBolt11Expired } from '../core/bolt11.js';
import { satsToMsat, MSAT_PER_SAT } from '../core/money.js';
import { normalizeRelayUrl } from '../core/relays.js';
import { isSafeHttpUrl } from '../domain/rules.js';
import { logInfo, logWarn } from '../core/log.js';

export const FORBIDDEN_SPEND_METHODS = [
  'pay_invoice',
  'multi_pay_invoice',
  'pay_keysend',
  'multi_pay_keysend',
  'pay_bolt12_offer',
  'make_hold_invoice', // can lock a buyer's money instead of just receiving it
  'create_connection', // can mint a new connection that spends
];

export const REQUIRED_RECEIVE_METHODS = ['make_invoice', 'lookup_invoice'];

export function parseNwcUri(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('nostr+walletconnect://')) {
    throw new Error('NWC URI must start with nostr+walletconnect://');
  }
  const u = new URL(s.replace(/^nostr\+walletconnect:\/\//, 'https://'));
  const walletPubkey = u.hostname.toLowerCase();
  if (!isHex64(walletPubkey)) throw new Error('Invalid wallet pubkey in NWC URI');
  const relays = u.searchParams.getAll('relay').map(normalizeRelayUrl).filter(Boolean);
  if (!relays.length) throw new Error('NWC URI must include at least one relay');
  const secret = (u.searchParams.get('secret') || '').trim().toLowerCase();
  if (!isHex64(secret)) throw new Error('Invalid 32-byte hex secret in NWC URI');
  const lud16 = (u.searchParams.get('lud16') || '').trim();
  return {
    walletPubkey,
    relays,
    secret,
    clientPubkey: getPublicKey(hexToBytes(secret)),
    lud16,
  };
}

/**
 * Audit granted NWC methods against the receive-only policy.
 * Refuses ANY connection that grants spending permissions.
 */
export function auditNwcMethods(methods) {
  const list = [...new Set((methods || []).map((m) => String(m).trim().toLowerCase()).filter(Boolean))];
  const forbidden = list.filter((m) => FORBIDDEN_SPEND_METHODS.includes(m));
  if (forbidden.length > 0) {
    return {
      ok: false,
      reason: 'spend_capable',
      forbidden,
      methods: list,
      error: `Refused spend-capable wallet connection (grants: ${forbidden.join(', ')}). Create a receive-only connection with ONLY make_invoice, lookup_invoice, get_info, and notifications.`,
    };
  }
  const missing = REQUIRED_RECEIVE_METHODS.filter((m) => !list.includes(m));
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'missing_receive_methods',
      missing,
      methods: list,
      error: `Wallet connection is missing required receive methods: ${missing.join(', ')}.`,
    };
  }
  return { ok: true, methods: list };
}

export class ReceiveOnlyNwcClient {
  constructor(uriOrParsed, pool) {
    this.cfg = typeof uriOrParsed === 'string' ? parseNwcUri(uriOrParsed) : uriOrParsed;
    this.sk = hexToBytes(this.cfg.secret);
    this.pool = pool;
    this.info = null;
    this.encryption = 'nip44_v2';
    this.pending = new Map();
    this.sub = null;
    this.notifListeners = new Set();
  }

  startListening() {
    if (this.sub || !this.pool) return;
    this.sub = this.pool.subscribe(
      [{ kinds: [23195, 23197], '#p': [this.cfg.clientPubkey], since: Math.floor(Date.now() / 1000) - 60 }],
      {
        relays: this.cfg.relays,
        onEvent: (ev) => this.handleEvent(ev),
      }
    );
  }

  handleEvent(ev) {
    if (!ev || ev.pubkey !== this.cfg.walletPubkey || !verifyEvent(ev)) return;
    let plain;
    try {
      plain = nip44Decrypt(ev.content, this.sk, this.cfg.walletPubkey);
    } catch {
      return;
    }
    let msg;
    try { msg = JSON.parse(plain); } catch { return; }

    if (ev.kind === 23195) {
      const eTag = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === 'e')?.[1];
      const entry = eTag ? this.pending.get(eTag) : null;
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(eTag);
      if (msg.error) entry.reject(new Error(`${msg.error.code || 'NWC_ERROR'}: ${msg.error.message || 'Wallet error'}`));
      else entry.resolve(msg.result);
    } else if (ev.kind === 23197) {
      // NWC-02 payment_received notification
      if (msg.notification_type === 'payment_received' && msg.notification) {
        for (const fn of this.notifListeners) {
          try { fn(msg.notification); } catch { /* ignore */ }
        }
      }
    }
  }

  onPaymentReceived(fn) {
    this.startListening();
    this.notifListeners.add(fn);
    return () => this.notifListeners.delete(fn);
  }

  async call(method, params = {}, timeoutMs = 8000) {
    if (FORBIDDEN_SPEND_METHODS.includes(method)) {
      throw new Error(`Blocked spend method ${method}: Freeman Market is strictly receive-only.`);
    }
    this.startListening();
    const content = nip44Encrypt(JSON.stringify({ method, params }), this.sk, this.cfg.walletPubkey);
    const reqEv = finalizeEvent({
      kind: 23194,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', this.cfg.walletPubkey], ['encryption', 'nip44_v2']],
      content,
    }, this.sk);

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqEv.id);
        reject(new Error('Wallet service did not respond in time. Check that your wallet is online.'));
      }, timeoutMs);
      this.pending.set(reqEv.id, { resolve, reject, timer });
    });

    const pub = await this.pool.publish(reqEv, this.cfg.relays, timeoutMs);
    if (!pub.ok) {
      const p = this.pending.get(reqEv.id);
      if (p) { clearTimeout(p.timer); this.pending.delete(reqEv.id); }
      throw new Error('Could not reach the wallet NWC relay.');
    }
    return promise;
  }

  /**
   * Connect and strictly verify that the wallet connection CANNOT spend funds.
   * Checks BOTH kind:13194 info event and `get_info` RPC response.
   */
  async verifyReceiveOnly(timeoutMs = 6000) {
    const infoEvents = await this.pool.queryOnce(
      [{ kinds: [13194], authors: [this.cfg.walletPubkey], limit: 1 }],
      { relays: this.cfg.relays, timeoutMs: Math.min(3000, timeoutMs) }
    );
    const infoEv = infoEvents[0] || null;
    if (infoEv) {
      const encTag = (infoEv.tags || []).find((t) => t[0] === 'encryption')?.[1] || '';
      if (encTag && !encTag.split(/\s+/).includes('nip44_v2')) {
        throw new Error('Wallet service only advertises legacy NIP-04. Upgrade to NIP-44 NWC.');
      }
      const advertised = String(infoEv.content || '').trim().split(/\s+/).filter(Boolean);
      const preAudit = auditNwcMethods(advertised);
      if (!preAudit.ok) {
        logWarn('nwc', `refused connection from 13194: ${preAudit.reason}`);
        throw new Error(preAudit.error);
      }
    }

    const res = await this.call('get_info', {}, timeoutMs);
    const methods = Array.isArray(res?.methods) ? res.methods : [];
    const audit = auditNwcMethods(methods);
    if (!audit.ok) {
      logWarn('nwc', `refused connection from get_info: ${audit.reason}`);
      throw new Error(audit.error);
    }
    this.info = {
      alias: String(res?.alias || 'Connected Wallet'),
      network: String(res?.network || 'mainnet'),
      methods: audit.methods,
      notifications: Array.isArray(res?.notifications) ? res.notifications : [],
    };
    logInfo('nwc', `verified receive-only wallet (${this.info.network})`);
    return this.info;
  }

  async makeInvoice({ amountSats, description = 'Freeman Market', expirySec = 600 }) {
    const amountMsat = satsToMsat(amountSats);
    const res = await this.call('make_invoice', {
      amount: Number(amountMsat),
      description: String(description).slice(0, 200),
      expiry: Math.max(60, Math.min(3600, Math.floor(expirySec))),
    });
    if (!res?.invoice) throw new Error('Wallet did not return a BOLT11 invoice');
    const decoded = decodeBolt11(res.invoice);
    if (decoded.amountMsat !== amountMsat) {
      throw new Error(`Wallet returned wrong invoice amount (expected ${amountMsat} msat, got ${decoded.amountMsat})`);
    }
    if (res.payment_hash && res.payment_hash.toLowerCase() !== decoded.paymentHash) {
      throw new Error('Wallet payment_hash does not match BOLT11 invoice');
    }
    return {
      source: 'nwc',
      invoice: decoded.raw,
      paymentHash: decoded.paymentHash,
      amountMsat,
      amountSats: BigInt(amountSats),
      expiresAt: decoded.expiresAt,
      createdAt: decoded.timestamp,
      network: decoded.network,
    };
  }

  async lookupInvoice({ paymentHash, invoice = '', expectedAmountMsat = null, expiresAt = null }) {
    const res = await this.call('lookup_invoice', {
      payment_hash: paymentHash,
      ...(invoice ? { invoice } : {}),
    });
    return evaluateInvoiceSettlement(res, { paymentHash, expectedAmountMsat, expiresAt });
  }

  close() {
    if (this.sub) { this.sub.close(); this.sub = null; }
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('NWC client closed'));
    }
    this.pending.clear();
  }
}

/**
 * Evaluate a wallet's invoice lookup response strictly:
 * Checks payment_hash, settled state, exact amount (detects under/over), and late settlement.
 */
export function evaluateInvoiceSettlement(resp, { paymentHash, expectedAmountMsat = null, expiresAt = null, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!resp || typeof resp !== 'object') return { status: 'waiting', settled: false };
  if (resp.payment_hash && paymentHash && resp.payment_hash.toLowerCase() !== paymentHash.toLowerCase()) {
    return { status: 'mismatch', settled: false, error: 'Payment hash mismatch from wallet' };
  }
  // If preimage is provided, cryptographically verify SHA-256(preimage) === paymentHash
  if (resp.preimage && paymentHash) {
    const cleanPre = String(resp.preimage).trim().toLowerCase();
    if (isHex64(cleanPre)) {
      const hashed = sha256Hex(hexToBytes(cleanPre));
      if (hashed !== paymentHash.toLowerCase()) {
        return { status: 'invalid_preimage', settled: false, error: 'Preimage does not match invoice payment hash' };
      }
    }
  }
  const isSettled = resp.state === 'settled' || resp.settled === true || (typeof resp.settled_at === 'number' && resp.settled_at > 0);
  if (!isSettled) {
    if (resp.state === 'expired' || (expiresAt && nowSec >= expiresAt)) {
      return { status: 'expired', settled: false };
    }
    return { status: 'waiting', settled: false };
  }

  if (expectedAmountMsat !== null && resp.amount !== undefined && resp.amount !== null) {
    const got = BigInt(resp.amount);
    const want = BigInt(expectedAmountMsat);
    if (got < want) {
      return { status: 'underpaid', settled: false, amountMsat: got, error: 'Received less than requested invoice amount' };
    }
    if (got > want) {
      return { status: 'overpaid', settled: true, amountMsat: got, preimage: resp.preimage || null, warning: 'Buyer sent more than requested' };
    }
  }

  const paidLate = Boolean(expiresAt && resp.settled_at && resp.settled_at > expiresAt);
  return {
    status: paidLate ? 'paid_late' : 'paid',
    settled: true,
    paidLate,
    preimage: resp.preimage || null,
    settledAt: resp.settled_at || nowSec,
  };
}

// --- LUD-16 / LUD-06 / LUD-21 Lightning Address + verify ---

export function resolveLud16Url(lud16) {
  const s = String(lud16 || '').trim();
  // Allow explicit loopback URL in isolated automated tests only
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(s)) return s;
  const parts = s.split('@');
  if (parts.length !== 2) throw new Error('Lightning Address must look like name@domain.com');
  const [user, domain] = parts;
  if (!/^[a-z0-9._+-]+$/i.test(user) || !/^[a-z0-9.-]+(:\d+)?$/i.test(domain)) {
    throw new Error('Invalid Lightning Address characters');
  }
  const proto = domain.endsWith('.onion') || domain.startsWith('127.0.0.1') || domain.startsWith('localhost') ? 'http' : 'https';
  return `${proto}://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`;
}

/** GET JSON with a deadline. A wallet server that never answers must not freeze a sale. */
async function getJson(url, fetchImpl, timeoutMs = 7000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let res;
    try {
      // No custom headers: anything extra makes the browser ask the server for permission first.
      res = await fetchImpl(url, { signal: ac.signal, cache: 'no-store', referrerPolicy: 'no-referrer' });
    } catch (err) {
      const e = new Error(ac.signal.aborted ? 'The wallet server took too long to answer.' : 'Could not reach the wallet server.');
      e.code = 'unreachable';
      e.cause = err;
      throw e;
    }
    if (res.status === 404) {
      const e = new Error('The wallet server does not know that address.');
      e.code = 'not_found';
      throw e;
    }
    try { return await res.json(); }
    catch { throw new Error('The wallet server sent an answer Freeman Market could not read.'); }
  } finally { clearTimeout(timer); }
}

export async function fetchLud16Metadata(lud16, { fetchImpl = globalThis.fetch } = {}) {
  const url = resolveLud16Url(lud16);
  const data = await getJson(url, fetchImpl);
  if (data?.status === 'ERROR') throw new Error(data.reason || 'LNURL error');
  if (data?.tag !== 'payRequest' || !isSafeHttpUrl(data?.callback)) {
    throw new Error('Invalid LNURL-pay endpoint response');
  }
  return {
    url,
    callback: data.callback,
    minSendable: BigInt(data.minSendable ?? 1000),
    maxSendable: BigInt(data.maxSendable ?? 100_000_000_000),
    allowsNostr: Boolean(data.allowsNostr),
    nostrPubkey: isHex64(data.nostrPubkey) ? data.nostrPubkey : null,
    metadata: data.metadata || '[]',
    commentAllowed: Math.max(0, Math.min(1000, Number(data.commentAllowed) || 0)),
  };
}

export async function requestLud16Invoice(lud16, {
  amountSats,
  comment = '',
  zapRequestEvent = null, // Optional, OFF by default!
  fetchImpl = globalThis.fetch,
} = {}) {
  const meta = await fetchLud16Metadata(lud16, { fetchImpl });
  const amountMsat = satsToMsat(amountSats);
  if (amountMsat < meta.minSendable || amountMsat > meta.maxSendable) {
    throw new Error(`Amount ${amountSats} sats is outside wallet limits (${meta.minSendable / MSAT_PER_SAT}–${meta.maxSendable / MSAT_PER_SAT} sats).`);
  }
  const cb = new URL(meta.callback);
  cb.searchParams.set('amount', amountMsat.toString());
  // Many servers refuse a comment they did not offer to take.
  if (comment && meta.commentAllowed) cb.searchParams.set('comment', String(comment).slice(0, Math.min(120, meta.commentAllowed)));
  if (zapRequestEvent && meta.allowsNostr) {
    cb.searchParams.set('nostr', JSON.stringify(zapRequestEvent));
  }
  const data = await getJson(cb.toString(), fetchImpl);
  if (data?.status === 'ERROR') throw new Error(data.reason || 'Invoice request failed');
  if (!data?.pr) throw new Error('LNURL callback did not return an invoice');

  const decoded = decodeBolt11(data.pr);
  if (decoded.amountMsat !== amountMsat) {
    throw new Error(`LNURL server returned wrong invoice amount (expected ${amountMsat} msat, got ${decoded.amountMsat})`);
  }
  if (isBolt11Expired(decoded)) {
    throw new Error('LNURL server returned an already-expired invoice');
  }
  return {
    source: 'lud16',
    invoice: decoded.raw,
    paymentHash: decoded.paymentHash,
    amountMsat,
    amountSats: BigInt(amountSats),
    expiresAt: decoded.expiresAt,
    createdAt: decoded.timestamp,
    network: decoded.network,
    verifyUrl: data.verify && isSafeHttpUrl(data.verify) ? data.verify : null,
    nostrPubkey: meta.nostrPubkey,
    metadata: meta.metadata,
  };
}

/**
 * Ask the seller's wallet server about one invoice (LUD-21).
 * `requirePreimage` is for the buyer's phone: it only believes a payment that comes with its receipt code,
 * whose SHA-256 is the payment hash inside the invoice the buyer was shown.
 */
export async function checkLud21Verify(verifyUrl, { paymentHash, invoice = '', expectedAmountMsat = null, expiresAt = null, requirePreimage = false, fetchImpl = globalThis.fetch } = {}) {
  if (!verifyUrl || !isSafeHttpUrl(verifyUrl)) {
    return { status: 'no_verify_url', settled: false };
  }
  const data = await getJson(verifyUrl, fetchImpl);
  if (data?.status === 'ERROR') {
    return { status: 'error', settled: false, error: data.reason || 'Verify endpoint error' };
  }
  if (invoice && typeof data?.pr === 'string' && data.pr.trim().toLowerCase() !== invoice.toLowerCase()) {
    return { status: 'mismatch', settled: false, error: 'The wallet server answered about a different invoice.' };
  }
  const settled = data?.settled === true;
  if (settled && requirePreimage && !isHex64(String(data.preimage || '').trim().toLowerCase())) {
    return { status: 'no_proof', settled: false, claimed: true };
  }
  return evaluateInvoiceSettlement(
    { settled, preimage: data?.preimage || null, payment_hash: paymentHash },
    { paymentHash, expectedAmountMsat, expiresAt }
  );
}

/**
 * Try a Lightning address the way a sale will: read it, ask for a tiny invoice nobody pays, and see
 * whether the server will tell us when an invoice is paid. No money moves.
 */
export async function probeLightningAddress(lud16, { fetchImpl = globalThis.fetch } = {}) {
  const address = String(lud16 || '').trim().toLowerCase();
  const meta = await fetchLud16Metadata(address, { fetchImpl });
  const minSats = (meta.minSendable + MSAT_PER_SAT - 1n) / MSAT_PER_SAT;
  const inv = await requestLud16Invoice(address, { amountSats: minSats > 0n ? minSats : 1n, fetchImpl });
  let confirms = false;
  let reason = 'no_verify_url';
  if (inv.verifyUrl) {
    try {
      const res = await checkLud21Verify(inv.verifyUrl, { paymentHash: inv.paymentHash, invoice: inv.invoice, expectedAmountMsat: inv.amountMsat, fetchImpl });
      confirms = res.status === 'waiting';
      reason = confirms ? '' : (res.error || res.status);
    } catch (err) { reason = err.message; }
  }
  return {
    address,
    minSats,
    maxSats: meta.maxSendable / MSAT_PER_SAT,
    network: inv.network,
    invoiceSeconds: inv.expiresAt - inv.createdAt,
    confirms,
    reason,
    checkedAt: Date.now(),
  };
}

/**
 * Optional (OFF by default) NIP-57 kind:9734 zap request builder.
 * Remember: NIP-57 explicitly states a zap receipt is NOT a proof of payment.
 */
export async function buildOptionalZapRequest({ signer, sellerPubkey, listingCoord, amountSats, relays = [], comment = '' }) {
  return signer.signEvent({
    kind: 9734,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['relays', ...relays.slice(0, 4)],
      ['amount', satsToMsat(amountSats).toString()],
      ['p', sellerPubkey],
      ...(listingCoord ? [['a', listingCoord]] : []),
    ],
    content: String(comment || '').slice(0, 140),
  });
}

// --- Plan C Rehearsal Fake Wallet (NEVER real money) ---
export class RehearsalWallet {
  constructor() {
    this.rehearsal = true;
    this.invoices = new Map();
  }

  createInvoice({ amountSats, description = 'Rehearsal item', expirySec = 600 }) {
    const preimageHex = randomHex(32);
    const paymentHash = sha256Hex(hexToBytes(preimageHex));
    const now = Math.floor(Date.now() / 1000);
    // Synthesize a valid-looking regtest-tagged rehearsal placeholder string
    const rec = {
      rehearsal: true,
      source: 'rehearsal',
      invoice: `lnbcrt${amountSats * 10n}n1rehearsal${paymentHash.slice(0, 32)}`,
      paymentHash,
      preimage: preimageHex,
      amountMsat: satsToMsat(amountSats),
      amountSats: BigInt(amountSats),
      description,
      createdAt: now,
      expiresAt: now + expirySec,
      settled: false,
      settledAt: null,
    };
    this.invoices.set(paymentHash, rec);
    return rec;
  }

  markPaid(paymentHash) {
    const rec = this.invoices.get(paymentHash);
    if (!rec) throw new Error('Rehearsal invoice not found');
    rec.settled = true;
    rec.settledAt = Math.floor(Date.now() / 1000);
    return rec;
  }

  check(paymentHash) {
    const rec = this.invoices.get(paymentHash);
    if (!rec) return { status: 'waiting', settled: false, rehearsal: true };
    return {
      ...evaluateInvoiceSettlement(
        {
          settled: rec.settled,
          preimage: rec.settled ? rec.preimage : null,
          payment_hash: rec.paymentHash,
          amount: rec.amountMsat,
          settled_at: rec.settledAt,
        },
        { paymentHash: rec.paymentHash, expectedAmountMsat: rec.amountMsat, expiresAt: rec.expiresAt }
      ),
      rehearsal: true,
    };
  }
}
