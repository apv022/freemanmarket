// The till: one sale per invoice, watched until the seller's own wallet answers.
//
// Rules it never breaks:
//  - Paid comes from the seller's wallet for this exact invoice, or from the seller's own tap (and says which).
//  - A sale outlives its screen. Close the app, lock the phone, tap Next customer: the invoice is still
//    watched, so a late payment is found and shown, never lost.
//  - Relays are a courtesy. If every one is down, the sale still works.
//
// Pure logic with injected clock, wallet and storage, so tests can drive it without a browser.
import { decodeBolt11 } from '../core/bolt11.js';
import { randomHex, sha256Hex, hexToBytes, wrapNip17 } from '../core/crypto.js';
import { requestLud16Invoice, checkLud21Verify } from '../pay/lightning.js';
import { signCheckout, saleKey, relayHints } from './checkout.js';
import { createLocalSigner } from './identity.js';
import { logWarn } from '../core/log.js';

const INVOICE_SECONDS = 600;
const RENEW_BEFORE = 90;      // swap the code on screen before a buyer can scan one that is about to die
const QUOTE_SECONDS = 600;    // a CAD price is only good for this long
const GRACE = 75;             // a payment already on its way can settle just after expiry
const KEEP = 200;             // finished sales kept on the phone

export const SALE = { WAITING: 'waiting', PAID: 'paid', EXPIRED: 'expired' };

/** Whose sale it is. Ones saved by older versions only say so in the listing. */
export const sellerOf = (sale) => sale.seller || String(sale.coord || '').split(':')[1] || '';

const nowSec = () => Math.floor(Date.now() / 1000);

export class Till {
  /**
   * @param {object} d  { store, getSigner, getWallet, resolveSats, deliver, onPaid, onChange, relays, sellerName }
   *   getSigner({ pubkey }) -> the signer for that seller key
   *   getWallet(seller key) -> that account's { kind: 'nwc'|'lud16'|'rehearsal'|null, nwc, lud16, rehearsal }
   *   deliver(wrap, relays) -> Promise, keeps trying until a relay takes it
   */
  constructor(d) {
    this.d = d;
    this.now = d.now || nowSec;
    this.sales = new Map();
    this.armed = null;       // the listing on screen
    this.making = false;
    this.problem = '';
    this.retryAt = 0;
    this.failures = 0;
    this.checks = new Map(); // sale id -> { next, busy, fails, lastOk }
    this.timer = null;
  }

  async load() {
    const saved = await this.d.store.get('sales_v1');
    for (const s of Array.isArray(saved) ? saved : []) if (s?.id) this.sales.set(s.id, s);
    if (this.pending().length) this.run();
  }

  async save() {
    const all = [...this.sales.values()].sort((a, b) => b.createdAt - a.createdAt);
    const keep = all.filter((s, i) => s.state === SALE.WAITING || i < KEEP);
    this.sales = new Map(keep.map((s) => [s.id, s]));
    await this.d.store.set('sales_v1', keep);
  }

  list() { return [...this.sales.values()].sort((a, b) => (b.paidAt || b.createdAt) - (a.paidAt || a.createdAt)); }
  pending() { return [...this.sales.values()].filter((s) => s.state === SALE.WAITING); }

  /** The sale whose code should be on screen now. */
  current() {
    if (!this.armed) return null;
    const mode = this.d.getWallet(this.armed.pubkey).kind === 'rehearsal';
    return this.pending()
      .filter((s) => s.coord === this.armed.coord && s.price === this.armed.priceRaw && s.currency === this.armed.currency
        && s.rehearsal === mode && !s.dismissed && !s.orderId && this.fresh(s))
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  }

  fresh(s) {
    const t = this.now();
    // Someone is mid-payment: leave their code alone until it really expires.
    const margin = s.buyer === 'paying' ? 0 : RENEW_BEFORE;
    return t < s.expiresAt - margin && (!s.quoteExpiresAt || t < s.quoteExpiresAt || s.buyer === 'paying');
  }

  /** Put a listing on the counter. Safe to call on every render. */
  arm(listing) {
    const changed = this.armed?.coord !== listing?.coord;
    this.armed = listing || null;
    if (changed) { this.problem = ''; this.retryAt = 0; this.failures = 0; }
    if (listing) this.run();
  }

  disarm() { this.armed = null; }

  /** Seller moved on. The old invoice stays watched, it just leaves the screen. */
  async next() {
    const cur = this.current();
    if (cur) { cur.dismissed = true; await this.save(); }
    this.retryAt = 0;
    this.tick();
  }

  run() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 500);
    this.timer.unref?.();
    this.tick();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  /** Look at everything right away, e.g. when the phone wakes up. */
  wake() {
    for (const c of this.checks.values()) { c.next = 0; c.fails = 0; }
    this.retryAt = 0;
    this.run();
    return this.tick();
  }

  tick() {
    const jobs = this.pending().map((s) => this.check(s));
    if (this.armed && !this.current() && !this.making && this.now() >= this.retryAt) jobs.push(this.open(this.armed));
    if (!this.armed && !this.pending().length) this.stop();
    return Promise.all(jobs);
  }

  /** Ask the seller's wallet for a fresh invoice. The only place invoices are made. */
  async createInvoice({ seller, amountSats, memo }) {
    const w = this.d.getWallet(seller);
    if (w.kind === 'rehearsal') {
      const preimage = randomHex(32);
      return { source: 'rehearsal', paymentHash: sha256Hex(hexToBytes(preimage)), expiresAt: this.now() + 1800, invoice: '', verifyUrl: '' };
    }
    if (w.kind === 'nwc') return w.nwc.makeInvoice({ amountSats, description: memo, expirySec: INVOICE_SECONDS });
    if (w.kind === 'lud16') return requestLud16Invoice(w.lud16, { amountSats, comment: memo, fetchImpl: this.d.fetchImpl });
    const e = new Error('Connect a wallet to get paid.');
    e.code = 'no_wallet';
    throw e;
  }

  async open(listing) {
    this.making = true;
    this.d.onChange?.('till');
    try {
      const signer = this.d.getSigner(listing);
      if (!signer?.canSign) throw new Error('Sign in to sell.');
      const sats = await this.d.resolveSats(listing);
      if (sats <= 0n) throw new Error('This item has no price.');
      const inv = await this.createInvoice({ seller: listing.pubkey, amountSats: sats, memo: listing.title });
      const sale = this.newSale(inv, {
        coord: listing.coord, title: listing.title, price: listing.priceRaw, currency: listing.currency, sats,
        quoteExpiresAt: listing.currency === 'SATS' ? 0 : this.now() + QUOTE_SECONDS,
      });
      const signed = await signCheckout({
        rehearsal: sale.rehearsal, createdAt: this.now(), d: listing.d, title: listing.title, price: listing.priceRaw,
        currency: listing.currency, sellerName: String(this.d.sellerName?.(listing) || '').slice(0, 40),
        invoice: inv.invoice, paymentHash: inv.paymentHash, verifyUrl: inv.verifyUrl || '', relays: relayHints(this.d.relays?.()),
      }, signer);
      sale.payload = signed.payload;
      sale.sig = signed.sig;
      sale.seller = signed.sellerPubkey;
      this.sales.set(sale.id, sale);
      await this.save();
      this.problem = '';
      this.problemCode = '';
      this.failures = 0;
    } catch (err) {
      this.failures++;
      this.problem = String(err?.message || 'Could not make an invoice.').replace(/^[A-Z_]+: /, '');
      this.problemCode = err?.code || '';
      this.retryAt = this.now() + (err?.code === 'no_wallet' ? 3600 : Math.min(20, 2 ** Math.min(this.failures, 4)));
      logWarn('till', this.problem);
    } finally {
      this.making = false;
      this.d.onChange?.('till');
    }
  }

  newSale(inv, extra) {
    return {
      id: inv.paymentHash, state: SALE.WAITING, rehearsal: inv.source === 'rehearsal', source: inv.source,
      invoice: inv.invoice || '', verifyUrl: inv.verifyUrl || '', network: inv.invoice ? decodeBolt11(inv.invoice).network : 'rehearsal',
      createdAt: this.now(), expiresAt: inv.expiresAt, buyer: '', late: false, manual: false, ...extra, sats: String(extra.sats),
    };
  }

  /** Watch an invoice that was sent inside a private order instead of shown as a code. */
  async track(inv, extra) {
    const sale = this.newSale(inv, extra);
    this.sales.set(sale.id, sale);
    await this.save();
    this.run();
    return sale;
  }

  /** Can this phone find out by itself that the sale was paid? */
  confirms(sale) { return sale.source === 'nwc' || Boolean(sale.verifyUrl) || sale.rehearsal; }

  every(sale) {
    if (sale.buyer === 'paying') return 1;
    if (this.armed && sale.coord === this.armed.coord && !sale.dismissed && this.fresh(sale)) return 2;
    return this.now() < sale.expiresAt + GRACE ? 5 : 30;
  }

  async check(sale) {
    if (sale.rehearsal) {
      if (this.now() > sale.expiresAt) await this.expire(sale);
      return;
    }
    const c = this.checks.get(sale.id) || { next: 0, busy: false, fails: 0 };
    this.checks.set(sale.id, c);
    const over = this.now() > sale.expiresAt + GRACE;
    if (!this.confirms(sale)) { if (over) await this.expire(sale); return; }
    if (c.busy || this.now() < c.next) return;
    c.busy = true;
    try {
      const ask = { paymentHash: sale.id, invoice: sale.invoice, expectedAmountMsat: BigInt(sale.sats) * 1000n, expiresAt: sale.expiresAt };
      const w = this.d.getWallet(sellerOf(sale), { real: true });
      let res;
      if (sale.source === 'nwc') {
        if (!w.nwc) throw new Error('The wallet connection for this sale was removed.');
        res = await w.nwc.lookupInvoice(ask);
      } else {
        res = await checkLud21Verify(sale.verifyUrl, { ...ask, fetchImpl: this.d.fetchImpl });
      }
      c.fails = 0;
      c.lastOk = this.now();
      sale.unsure = '';
      if (res.settled) await this.paid(sale, { late: Boolean(res.paidLate) || this.now() > sale.expiresAt + GRACE, overpaid: res.status === 'overpaid' });
      // Only call it dead once the wallet itself says so. No answer is not a no.
      else if (over && (res.status === 'expired' || res.status === 'waiting')) await this.expire(sale);
      else if (['mismatch', 'invalid_preimage', 'underpaid'].includes(res.status)) sale.unsure = res.error;
    } catch (err) {
      c.fails++;
      if (c.fails === 3) this.d.onChange?.('till');
    } finally {
      c.busy = false;
      c.next = c.again ? 0 : this.now() + this.every(sale) * (c.fails ? Math.min(6, c.fails) : 1);
      c.again = false;
    }
  }

  /** True while the wallet has not answered lately: say "can't reach your wallet", never "not paid". */
  walletSilent(sale) { return (this.checks.get(sale?.id)?.fails || 0) >= 3; }

  async expire(sale) {
    sale.state = SALE.EXPIRED;
    this.checks.delete(sale.id);
    await this.save();
    this.d.onChange?.('till');
  }

  async paid(sale, { manual = false, late = false, overpaid = false } = {}) {
    if (sale.state === SALE.PAID) return sale;
    Object.assign(sale, { state: SALE.PAID, paidAt: this.now(), manual, late, overpaid, unsure: '', offShelf: false });
    this.checks.delete(sale.id);
    await this.save(); // first of all: a crash after this line still remembers the money
    this.d.onPaid?.(sale);
    this.d.onChange?.('till');
    this.tellBuyer(sale).catch((err) => logWarn('till', err?.message || 'could not tell the buyer'));
    return sale;
  }

  markByHand(id) {
    const sale = this.sales.get(id);
    return sale && !sale.rehearsal ? this.paid(sale, { manual: true }) : null;
  }

  rehearsePayment(id) {
    const sale = this.sales.get(id);
    return sale?.rehearsal ? this.paid(sale) : null;
  }

  /** The seller's phone has a push channel to the wallet; use it to check at once. The push alone proves nothing. */
  hint(paymentHash) {
    const sale = this.sales.get(String(paymentHash || '').toLowerCase());
    if (sale?.state !== SALE.WAITING) return;
    const c = this.checks.get(sale.id) || { next: 0, busy: false, fails: 0 };
    this.checks.set(sale.id, c); // the same record a check in flight will close, never a copy: a copy would stay busy for good
    c.next = 0;
    c.again = c.busy; // that check may have asked a moment before the money came
    this.tick();
  }

  async tellBuyer(sale) {
    if (!sale.sig) return;
    const signer = this.d.getSigner({ pubkey: sale.seller }); // whoever's code it was, even if they've switched accounts since
    if (!signer?.canSign) return;
    const key = saleKey({ sig: sale.sig, paymentHash: sale.id });
    const { wrap } = await wrapNip17({
      kind: 16,
      tags: [['p', key.pubkey], ['type', '3'], ['sale', sale.id], ['status', 'confirmed'], ['paid_by', sale.manual ? 'seller_manual' : 'seller_wallet_verified'], ['fm_action', 'payment_verified']],
      content: '',
    }, signer, key.pubkey);
    await this.d.deliver?.(wrap);
  }

  /** A private note from the phone that scanned the code. It can move the screen along, never the money. */
  onBuyerNote(rumor) {
    const tag = (n) => (rumor.tags || []).find((t) => t[0] === n)?.[1];
    const sale = this.sales.get(tag('sale'));
    if (!sale || !sale.sig || rumor.pubkey !== saleKey({ sig: sale.sig, paymentHash: sale.id }).pubkey) return false;
    const action = tag('fm_action');
    if (sale.state !== SALE.WAITING) return true;
    if (action === 'sale_opened' && !sale.buyer) sale.buyer = 'opened';
    else if (action === 'sale_paying') sale.buyer = 'paying';
    else if (action === 'sale_rehearsed' && sale.rehearsal) { this.paid(sale); return true; }
    else return true;
    this.save().catch(() => {});
    this.d.onChange?.('till');
    return true;
  }
}

/** The buyer's side of the same private channel. */
export async function buyerNote(checkout, action) {
  const key = saleKey(checkout);
  const { wrap } = await wrapNip17({
    kind: 16,
    tags: [['p', checkout.sellerPubkey], ['sale', checkout.paymentHash], ['fm_action', action]],
    content: '',
  }, createLocalSigner(key.sk), checkout.sellerPubkey);
  return wrap;
}
