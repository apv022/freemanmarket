// The "counter code": everything a buyer needs to pay for one item, inside the QR itself.
//
// The seller's phone asks its own wallet for an invoice, signs {item, price, invoice} with the seller's
// Nostr key, and packs it into the link. The buyer's phone needs the web page and nothing else: no relay,
// no waiting for the seller's phone to answer. Photos and seller details arrive from relays afterwards.
//
// The signature stops someone from sending a link that says "sold by APV" with their own invoice in it.
// Layout is documented in docs/PROTOCOL.md. No cryptography here: Schnorr and hashing come from crypto.js.
import { base32nopad, bech32 } from '@scure/base';
import { bytesToHex, hexToBytes, verifyEvent, sha256Hex, isHex64, getPublicKey } from '../core/crypto.js';
import { decodeBolt11 } from '../core/bolt11.js';
import { DEFAULT_RELAYS, normalizeRelayUrl } from '../core/relays.js';
import { isSafeHttpUrl } from './rules.js';
import { KIND_LISTING } from './listing.js';

export const KIND_CHECKOUT = 20402; // ephemeral range: relays do not keep it, and we never publish it
const VERSION = 1;
const FLAG_REHEARSAL = 1;
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

class Writer {
  constructor() { this.out = []; }
  byte(b) { this.out.push(b & 255); return this; }
  raw(bytes) { for (const b of bytes) this.out.push(b); return this; }
  u32(n) { return this.raw([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }
  chunk(bytes) { // length up to 65535: one byte, or 255 followed by two
    if (bytes.length < 255) this.byte(bytes.length); else this.byte(255).byte(bytes.length >> 8).byte(bytes.length);
    return this.raw(bytes);
  }
  text(s) { return this.chunk(enc.encode(String(s ?? ''))); }
  bytes() { return new Uint8Array(this.out); }
}

class Reader {
  constructor(bytes) { this.b = bytes; this.i = 0; }
  take(n) {
    if (this.i + n > this.b.length) throw new Error('This code is cut short.');
    const s = this.b.slice(this.i, this.i + n);
    this.i += n;
    return s;
  }
  byte() { return this.take(1)[0]; }
  u32() { const [a, b, c, d] = this.take(4); return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0; }
  chunk() { let n = this.byte(); if (n === 255) n = (this.byte() << 8) | this.byte(); return this.take(n); }
  text() { return dec.decode(this.chunk()); }
  get done() { return this.i === this.b.length; }
}

// A bech32 invoice is 5-bit symbols. Packing them saves over a third of the QR, and the checksum is recomputed.
function packInvoice(w, invoice) {
  const { prefix, words } = bech32.decode(invoice.toLowerCase(), 4000);
  const bytes = [];
  let acc = 0;
  let bits = 0;
  for (const x of words) {
    acc = (acc << 5) | x;
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 255); acc &= (1 << bits) - 1; }
  }
  if (bits) bytes.push((acc << (8 - bits)) & 255);
  w.text(prefix).byte(words.length >> 8).byte(words.length).raw(bytes);
}

function unpackInvoice(r) {
  const prefix = r.text();
  const count = (r.byte() << 8) | r.byte();
  const bytes = r.take(Math.ceil((count * 5) / 8));
  const words = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && words.length < count) { bits -= 5; words.push((acc >> bits) & 31); acc &= (1 << bits) - 1; }
  }
  return bech32.encode(prefix, words, 4000);
}

/** The exact Nostr event the seller signs. Both phones rebuild it from the packed fields. */
export function checkoutEventTemplate(c) {
  return {
    kind: KIND_CHECKOUT,
    created_at: c.createdAt,
    tags: [['a', `${KIND_LISTING}:${c.sellerPubkey}:${c.d}`]],
    content: JSON.stringify([
      VERSION, c.rehearsal ? 1 : 0, c.title, c.price, c.currency, c.sellerName,
      c.rehearsal ? c.paymentHash : c.invoice, c.verifyUrl || '', c.relays || [],
    ]),
  };
}

export function encodeCheckout(c, sig) {
  const w = new Writer();
  w.byte(VERSION).byte(c.rehearsal ? FLAG_REHEARSAL : 0).raw(hexToBytes(c.sellerPubkey)).raw(hexToBytes(sig)).u32(c.createdAt);
  w.text(c.d).text(c.title).text(c.price).text(c.currency).text(c.sellerName);
  if (c.rehearsal) w.raw(hexToBytes(c.paymentHash));
  else packInvoice(w, c.invoice);
  // Verify links end in the payment hash, which the invoice already carries.
  const url = c.verifyUrl || '';
  const at = url.indexOf(c.paymentHash);
  w.byte(at < 0 ? 0 : 1);
  if (at < 0) w.text(url); else w.text(url.slice(0, at)).text(url.slice(at + 64));
  w.byte((c.relays || []).length);
  for (const r of c.relays || []) w.text(r);
  return base32nopad.encode(w.bytes());
}

/**
 * Read a counter code and check everything that can be checked without a network.
 * Throws with a sentence a buyer can act on. Nothing in the result comes from an unsigned source.
 */
export function decodeCheckout(payload) {
  let c;
  let sig;
  try {
    const r = new Reader(base32nopad.decode(String(payload || '').trim().toUpperCase()));
    const version = r.byte();
    if (version !== VERSION) throw new Error('newer');
    const rehearsal = (r.byte() & FLAG_REHEARSAL) !== 0;
    const sellerPubkey = bytesToHex(r.take(32));
    sig = bytesToHex(r.take(64));
    c = { rehearsal, sellerPubkey, createdAt: r.u32(), d: r.text(), title: r.text(), price: r.text(), currency: r.text(), sellerName: r.text() };
    if (rehearsal) c.paymentHash = bytesToHex(r.take(32));
    else c.invoice = unpackInvoice(r);
    const split = r.byte() === 1;
    const head = r.text();
    const tail = split ? r.text() : null;
    const inv = rehearsal ? null : decodeBolt11(c.invoice);
    if (inv) c.paymentHash = inv.paymentHash;
    c.verifyUrl = split ? head + c.paymentHash + tail : head;
    c.relays = [];
    for (let n = Math.min(r.byte(), 4); n > 0; n--) c.relays.push(r.text());
    if (!r.done) throw new Error('extra bytes');
    c.amountSats = inv ? inv.amountSats : null;
    c.amountMsat = inv ? inv.amountMsat : null;
    c.expiresAt = inv ? inv.expiresAt : c.createdAt + 1800;
    c.network = inv ? inv.network : 'rehearsal';
  } catch (err) {
    throw new Error(err?.message === 'newer'
      ? 'This code was made by a newer version. Reload the page and scan again.'
      : 'This code didn’t come through whole. Scan the seller’s screen again.');
  }
  const event = checkoutEventTemplate(c);
  if (!verifySigned(event, c.sellerPubkey, sig)) {
    throw new Error('This code was changed after the seller made it. Don’t pay it. Ask the seller for a new one.');
  }
  if (!c.rehearsal && (c.amountMsat === null || c.amountMsat % 1000n !== 0n || c.amountMsat <= 0n)) {
    throw new Error('This invoice has no fixed amount. Don’t pay it. Ask the seller for a new one.');
  }
  if (c.currency === 'SATS' && !c.rehearsal && String(c.amountSats) !== c.price) {
    throw new Error(`The price says ${c.price} sats but the invoice asks for ${c.amountSats}. Don’t pay it.`);
  }
  if (c.rehearsal) c.amountSats = c.currency === 'SATS' && /^\d+$/.test(c.price) ? BigInt(c.price) : null;
  if (c.verifyUrl && !isSafeHttpUrl(c.verifyUrl)) c.verifyUrl = '';
  c.relays = c.relays.map(normalizeRelayUrl).filter(Boolean);
  c.sig = sig;
  c.coord = `${KIND_LISTING}:${c.sellerPubkey}:${c.d}`;
  return c;
}

function verifySigned(template, pubkey, sig) {
  // Same id rule as NIP-01, through the library's own hash.
  const id = sha256Hex(JSON.stringify([0, pubkey, template.created_at, template.kind, template.tags, template.content]));
  return verifyEvent({ ...template, pubkey, id, sig });
}

/** Sign with any Nostr signer (this phone's key, Amber, a browser extension). */
export async function signCheckout(fields, signer) {
  const c = { ...fields, sellerPubkey: await signer.getPublicKey() };
  const signed = await signer.signEvent(checkoutEventTemplate(c));
  if (signed.pubkey !== c.sellerPubkey || !verifySigned(checkoutEventTemplate(c), c.sellerPubkey, signed.sig)) {
    throw new Error('Your signer changed the sale before signing it. Try again.');
  }
  return { ...c, sig: signed.sig, payload: encodeCheckout(c, signed.sig) };
}

/** Relays to mention in the code: only ones the buyer's page would not already try. */
export function relayHints(relays) {
  return (relays || []).map(normalizeRelayUrl).filter((r) => r && !DEFAULT_RELAYS.includes(r)).slice(0, 2);
}

export function checkoutUrl(baseHref, payload) {
  return `${String(baseHref).split('#')[0].split('?')[0]}#p/${payload}`;
}

/**
 * A one-sale key pair that only someone who saw this code can work out (the signature is in the QR and
 * nowhere else). The two phones use it for private messages about this sale, so the buyer needs no account
 * and relays can't link sales together.
 */
export function saleKey({ sig, paymentHash }) {
  if (!isHex64(paymentHash) || !/^[0-9a-f]{128}$/.test(sig || '')) throw new Error('Bad sale');
  const skHex = sha256Hex(`freeman-market/sale/1:${sig}:${paymentHash}`);
  const sk = hexToBytes(skHex);
  return { sk, pubkey: getPublicKey(sk) };
}
