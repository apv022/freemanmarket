// A buyer can pay while the seller's phone is asleep, with an invoice fetched straight from the seller's Lightning
// address. The seller's phone never saw that invoice, so the buyer sends it over with the payment's secret. This
// decides whether that alone may turn an order Paid. Everything here is about one trick: someone paying themselves
// and presenting the receipt as if they had paid the seller.
import { decodeBolt11 } from '../core/bolt11.js';
import { sha256Hex, hexToBytes, isHex64 } from '../core/crypto.js';

const originOf = (url) => { try { return new URL(url).origin; } catch { return ''; } };

/**
 * @param {object} claim  what the buyer sent: { invoice, preimage, verifyUrl }
 * @param {object} mine   asked just now from the seller's own address: { metadata, verifyUrl }
 * @param {object} need   { sats, since, used: Set<payment hash> }
 * @returns {{ ok: boolean, hash?: string, why?: string }}  ok still needs the wallet server's own "settled" on top
 */
export function claimHoldsUp(claim, mine, need) {
  let inv;
  try { inv = decodeBolt11(claim.invoice); } catch { return { ok: false, why: 'unreadable' }; }
  const preimage = String(claim.preimage || '').toLowerCase();
  if (!isHex64(preimage) || sha256Hex(hexToBytes(preimage)) !== inv.paymentHash) return { ok: false, why: 'no secret' };
  if (need.used.has(inv.paymentHash)) return { ok: false, why: 'already used' };
  if (inv.amountSats === null || BigInt(inv.amountSats) < BigInt(need.sats)) return { ok: false, why: 'too little' };
  if (inv.timestamp < need.since - 600) return { ok: false, why: 'too old' };
  // Made by the same server as the seller's own invoices, and for the seller's address: LUD-06 has the server put the
  // hash of that address's metadata in the invoice. A server that leaves it out can't tell two customers apart here.
  if (!mine.verifyUrl || originOf(claim.verifyUrl) !== originOf(mine.verifyUrl)) return { ok: false, why: 'another server' };
  if (!inv.descriptionHash || inv.descriptionHash !== sha256Hex(new TextEncoder().encode(mine.metadata))) return { ok: false, why: 'not for this address' };
  return { ok: true, hash: inv.paymentHash };
}
