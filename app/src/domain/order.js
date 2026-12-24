// Ported Freeman Market order state machine + Gamma Markets NIP-17 (kinds 14, 16, 17)
// encoder/decoder + idempotent, out-of-order-safe reducer + atomic stock reservation.
import { randomHex } from '../core/crypto.js';
import { LIMITS, validateText } from './rules.js';

export const KIND_DM_CHAT = 14;
export const KIND_ORDER = 16;
export const KIND_PAYMENT_RECEIPT = 17;

export const ORDER_STATES = {
  REQUESTED: 'requested',
  ACCEPTED: 'accepted',
  PAYMENT_REQUESTED: 'payment_requested',
  PAID: 'paid',
  HANDED_OFF: 'handed_off',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  DISPUTED: 'disputed',
};

const ACTIVE_STATES = new Set([
  ORDER_STATES.ACCEPTED,
  ORDER_STATES.PAYMENT_REQUESTED,
  ORDER_STATES.PAID,
  ORDER_STATES.HANDED_OFF,
  ORDER_STATES.DISPUTED,
]);

export function isOrderActive(order) {
  return Boolean(order && ACTIVE_STATES.has(order.state));
}

function tagVal(tags, name) {
  const row = (tags || []).find((t) => Array.isArray(t) && t[0] === name);
  return row ? row[1] : undefined;
}

function tagRows(tags, name) {
  return (tags || []).filter((t) => Array.isArray(t) && t[0] === name);
}

/**
 * Atomic stock ledger preventing two concurrent buyers from claiming the last unit.
 * Tracks reserved quantity per listing coord across all active orders.
 */
export class StockLedger {
  constructor() {
    this.baseStock = new Map(); // coord -> total listed stock
    this.reservations = new Map(); // coord -> Map<orderId, qty>
  }

  setListingStock(coord, stock) {
    this.baseStock.set(coord, Math.max(0, Math.floor(Number(stock) || 0)));
  }

  reservedFor(coord) {
    const m = this.reservations.get(coord);
    if (!m) return 0;
    let sum = 0;
    for (const q of m.values()) sum += q;
    return sum;
  }

  available(coord) {
    const base = this.baseStock.get(coord) ?? 0;
    return Math.max(0, base - this.reservedFor(coord));
  }

  tryReserve(coord, orderId, qty) {
    const q = Math.floor(Number(qty) || 0);
    if (q < 1) return { ok: false, error: 'Quantity must be at least 1' };
    let m = this.reservations.get(coord);
    if (!m) {
      m = new Map();
      this.reservations.set(coord, m);
    }
    if (m.has(orderId)) return { ok: true, alreadyReserved: true, remaining: this.available(coord) };
    if (this.available(coord) < q) {
      return { ok: false, error: 'Not enough stock left—another buyer reserved the last unit' };
    }
    m.set(orderId, q);
    return { ok: true, remaining: this.available(coord) };
  }

  release(coord, orderId) {
    const m = this.reservations.get(coord);
    if (m) m.delete(orderId);
  }

  commitSold(coord, orderId) {
    const m = this.reservations.get(coord);
    if (!m || !m.has(orderId)) return;
    const q = m.get(orderId);
    m.delete(orderId);
    const base = this.baseStock.get(coord) ?? 0;
    this.baseStock.set(coord, Math.max(0, base - q));
  }
}

// --- Gamma Markets + Freeman NIP-17 Rumor Builders ---

export function buildOrderCreateRumor({
  orderId = `ord-${randomHex(6)}`,
  sellerPubkey,
  listingCoord,
  listingTitle,
  quantity = 1,
  amountStr,
  currency = 'SATS',
  delivery = 'pickup',
  shippingStr = '', // part of amountStr, not on top of it
  inPerson = false,
  note = '',
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!validateText(note, LIMITS.chatMax, false)) throw new Error('Order note too long');
  return {
    kind: KIND_ORDER,
    created_at: nowSec,
    tags: [
      ['p', sellerPubkey],
      ['subject', `Order ${orderId}`],
      ['type', '1'],
      ['order', orderId],
      ['amount', String(amountStr)],
      ['currency', String(currency).toUpperCase()],
      ['item', listingCoord, String(quantity)],
      ['title', String(listingTitle || '').slice(0, LIMITS.titleMax)],
      ['delivery', delivery],
      ...(shippingStr ? [['shipping_cost', String(shippingStr)]] : []),
      ...(inPerson ? [['mode', 'in_person']] : []),
      ['fm_action', 'create_order'],
    ],
    content: note.trim(),
  };
}

export function buildPaymentRequestRumor({
  orderId,
  buyerPubkey,
  amountStr,
  currency = 'SATS',
  amountSats = null,
  payments = [], // [{ medium: 'lightning'|'bitcoin'|'monero', value: string, extra?: string }]
  payTo = '',    // the seller's Lightning address, so the buyer can get a fresh invoice while the seller is asleep
  answers = '',  // id of the buyer's "ask_invoice" this is for
  expiresAt,
  note = '',
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const tags = [
    ['p', buyerPubkey],
    ['subject', 'order-payment'],
    ['type', '2'],
    ['order', orderId],
    ['amount', String(amountStr)],
    ['currency', String(currency).toUpperCase()],
    ...(amountSats !== null ? [['amount_sats', String(amountSats)]] : []),
    ...payments.map((p) => ['payment', p.medium, p.value, ...(p.extra ? [p.extra] : [])]),
    ...(payTo ? [['pay_to', payTo]] : []),
    ...(answers ? [['for', answers]] : []),
    ...(expiresAt ? [['expiration', String(Math.floor(expiresAt))]] : []),
    ['fm_action', 'request_payment'],
  ];
  return {
    kind: KIND_ORDER,
    created_at: nowSec,
    tags,
    content: String(note || '').slice(0, LIMITS.chatMax),
  };
}

export function buildOrderActionRumor({
  orderId,
  peerPubkey,
  action,
  gammaStatus = null,
  extraTags = [],
  content = '',
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!validateText(content, LIMITS.chatMax, false)) throw new Error('Message too long');
  const tags = [
    ['p', peerPubkey],
    ['subject', 'order-info'],
    ['type', '3'],
    ['order', orderId],
    ...(gammaStatus ? [['status', gammaStatus]] : []),
    ['fm_action', action],
    ...extraTags,
  ];
  return {
    kind: KIND_ORDER,
    created_at: nowSec,
    tags,
    content: content.trim(),
  };
}

export function buildShippingUpdateRumor({
  orderId,
  buyerPubkey,
  status = 'shipped',
  tracking = '',
  carrier = '',
  note = '',
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!validateText(tracking, LIMITS.trackingMax, false)) throw new Error('Tracking reference too long');
  const tags = [
    ['p', buyerPubkey],
    ['subject', 'shipping-info'],
    ['type', '4'],
    ['order', orderId],
    ['status', status],
    ...(tracking ? [['tracking', tracking.trim()]] : []),
    ...(carrier ? [['carrier', carrier.trim().slice(0, 80)]] : []),
    ['fm_action', 'handoff'],
  ];
  return {
    kind: KIND_ORDER,
    created_at: nowSec,
    tags,
    content: String(note || '').slice(0, LIMITS.chatMax),
  };
}

export function buildBuyerReceiptRumor({
  orderId,
  sellerPubkey,
  medium,
  reference,
  proof = '',
  verifyUrl = '',
  amountStr,
  note = '',
  nowSec = Math.floor(Date.now() / 1000),
}) {
  return {
    kind: KIND_PAYMENT_RECEIPT,
    created_at: nowSec,
    tags: [
      ['p', sellerPubkey],
      ['subject', 'order-receipt'],
      ['order', orderId],
      ['payment', medium, reference, proof],
      ['amount', String(amountStr)],
      ...(verifyUrl ? [['verify', verifyUrl]] : []),
      ['fm_action', 'buyer_sent'],
    ],
    content: String(note || '').slice(0, LIMITS.chatMax),
  };
}

export function buildChatRumor({ orderId, peerPubkey, text, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!validateText(text, LIMITS.chatMax, true)) {
    throw new Error(`Message is required and must be under ${LIMITS.chatMax} characters.`);
  }
  return {
    kind: KIND_DM_CHAT,
    created_at: nowSec,
    tags: [
      ['p', peerPubkey],
      ['subject', orderId],
    ],
    content: text.trim(),
  };
}

const CAUSAL_STAGE = {
  create_order: 0,
  accept: 1,
  inspect_ok: 2,
  send_address: 2,
  request_payment: 3,
  ask_invoice: 3.5,
  buyer_sent: 4,
  payment_verified: 5,
  handoff: 6,
  confirm_received: 7,
  dispute: 8,
  report_return: 9,
  ack_return: 10,
  report_refund: 11,
  ack_refund: 12,
  propose_resume: 13,
  propose_cancel: 14,
  cancel: 15,
  decline_inspection: 15,
};

function eventCausalRank(ev) {
  if (ev.kind === KIND_PAYMENT_RECEIPT) return CAUSAL_STAGE.buyer_sent;
  if (ev.kind === KIND_DM_CHAT) return 50;
  const action = tagVal(ev.tags, 'fm_action') || inferActionFromGamma(tagVal(ev.tags, 'type'), tagVal(ev.tags, 'status'));
  return CAUSAL_STAGE[action] ?? 40;
}

/**
 * Deterministic, idempotent, out-of-order-safe order state reducer.
 * Replays all verified NIP-17 rumors for a given `orderId` sorted by `(created_at, causalRank, id)`
 * so duplicate, late, rapid same-second, or reordered deliveries always converge cleanly.
 */
export function reduceOrderEvents(events, { stockLedger = null, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const unique = new Map();
  for (const ev of events || []) {
    if (!ev || !ev.id) continue;
    unique.set(ev.id, ev);
  }
  const ordered = [...unique.values()].sort((a, b) => {
    const aCreate = a.kind === KIND_ORDER && tagVal(a.tags, 'type') === '1' ? 0 : 1;
    const bCreate = b.kind === KIND_ORDER && tagVal(b.tags, 'type') === '1' ? 0 : 1;
    if (aCreate !== bCreate) return aCreate - bCreate;
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    const ra = eventCausalRank(a);
    const rb = eventCausalRank(b);
    if (ra !== rb) return ra - rb;
    return a.id < b.id ? -1 : 1;
  });

  const createEv = ordered.find((e) => e.kind === KIND_ORDER && tagVal(e.tags, 'type') === '1');
  if (!createEv) return null;

  const orderId = tagVal(createEv.tags, 'order');
  const sellerPubkey = tagVal(createEv.tags, 'p');
  const buyerPubkey = createEv.pubkey;
  const itemRow = tagRows(createEv.tags, 'item')[0] || [];
  const listingCoord = itemRow[1] || '';
  const quantity = Math.max(1, parseInt(itemRow[2] || '1', 10) || 1);
  const delivery = tagVal(createEv.tags, 'delivery') || 'pickup';
  const inPerson = tagVal(createEv.tags, 'mode') === 'in_person';

  const state = {
    id: orderId,
    buyerPubkey,
    sellerPubkey,
    listingCoord,
    listingTitle: tagVal(createEv.tags, 'title') || 'Item',
    quantity,
    amountStr: tagVal(createEv.tags, 'amount') || '0',
    shippingStr: tagVal(createEv.tags, 'shipping_cost') || '',
    currency: (tagVal(createEv.tags, 'currency') || 'SATS').toUpperCase(),
    delivery,
    inPerson,
    state: ORDER_STATES.REQUESTED,
    beforeDispute: null,
    inspected: false,
    shippingAddress: null,
    addressErased: false,
    paymentRequest: null,
    payTo: '',
    invoiceAsk: null, // { id, at } while the buyer waits for a fresh invoice
    answered: [],
    cancelledBy: '',
    cancelReason: '',
    buyerClaimedPaid: false,
    buyerReceipt: null,
    paidVerified: false,
    paidMethod: null,
    paidManual: false,
    paymentHash: null,
    tracking: '',
    carrier: '',
    returnClaimed: false,
    returnAcked: false,
    refundClaimed: false,
    refundAcked: false,
    disputeProposal: null, // { action: 'resume'|'cancel', by: 'buyer'|'seller' }
    reviewed: false,
    chat: [],
    timeline: [],
    appliedEventIds: [],
    rejectedTransitions: [],
    createdAt: createEv.created_at,
    updatedAt: createEv.created_at,
  };

  if (createEv.content) {
    state.chat.push({ id: createEv.id, from: 'buyer', text: createEv.content, createdAt: createEv.created_at });
  }
  state.appliedEventIds.push(createEv.id);
  state.timeline.push({ action: 'create_order', by: 'buyer', at: createEv.created_at });

  for (const ev of ordered) {
    if (ev.id === createEv.id) continue;
    const isSeller = ev.pubkey === sellerPubkey;
    const isBuyer = ev.pubkey === buyerPubkey;
    if (!isSeller && !isBuyer) {
      state.rejectedTransitions.push({ id: ev.id, reason: 'unauthorized_actor' });
      continue;
    }
    const actor = isSeller ? 'seller' : 'buyer';

    // Kind 14: regular encrypted chat message
    if (ev.kind === KIND_DM_CHAT) {
      if (state.chat.length < 200 && ev.content) {
        state.chat.push({ id: ev.id, from: actor, text: ev.content.slice(0, LIMITS.chatMax), createdAt: ev.created_at });
        state.appliedEventIds.push(ev.id);
        state.updatedAt = Math.max(state.updatedAt, ev.created_at);
      }
      continue;
    }

    // Kind 17: buyer payment receipt claim (NEVER turns order paid on its own!)
    if (ev.kind === KIND_PAYMENT_RECEIPT) {
      if (!isBuyer || ![ORDER_STATES.ACCEPTED, ORDER_STATES.PAYMENT_REQUESTED, ORDER_STATES.CANCELLED].includes(state.state)) {
        state.rejectedTransitions.push({ id: ev.id, reason: 'invalid_receipt_state' });
        continue;
      }
      const payRow = tagRows(ev.tags, 'payment')[0] || [];
      state.buyerClaimedPaid = true;
      state.buyerReceipt = {
        medium: payRow[1] || '',
        reference: payRow[2] || '',
        proof: payRow[3] || '',
        verifyUrl: tagVal(ev.tags, 'verify') || '',
        at: ev.created_at,
      };
      state.appliedEventIds.push(ev.id);
      state.timeline.push({ action: 'buyer_sent', by: 'buyer', at: ev.created_at });
      state.updatedAt = Math.max(state.updatedAt, ev.created_at);
      continue;
    }

    if (ev.kind !== KIND_ORDER) continue;

    const msgType = tagVal(ev.tags, 'type');
    const action = tagVal(ev.tags, 'fm_action') || inferActionFromGamma(msgType, tagVal(ev.tags, 'status'));

    const ok = applyTransition(state, { ev, actor, isSeller, isBuyer, action, stockLedger, nowSec });
    if (ok) {
      state.appliedEventIds.push(ev.id);
      state.updatedAt = Math.max(state.updatedAt, ev.created_at);
    } else {
      state.rejectedTransitions.push({ id: ev.id, action, actor, state: state.state });
    }
  }

  return state;
}

function inferActionFromGamma(type, gammaStatus) {
  if (type === '2') return 'request_payment';
  if (type === '4') return 'handoff';
  if (type === '3') {
    if (gammaStatus === 'pending') return 'accept';
    if (gammaStatus === 'confirmed') return 'payment_verified';
    if (gammaStatus === 'completed') return 'confirm_received';
    if (gammaStatus === 'cancelled') return 'cancel';
  }
  return '';
}

function applyTransition(state, { ev, actor, isSeller, isBuyer, action, stockLedger }) {
  switch (action) {
    case 'accept': {
      if (!isSeller || state.state !== ORDER_STATES.REQUESTED) return false;
      if (stockLedger) {
        const res = stockLedger.tryReserve(state.listingCoord, state.id, state.quantity);
        if (!res.ok) return false;
      }
      state.state = ORDER_STATES.ACCEPTED;
      state.payTo = tagVal(ev.tags, 'pay_to') || '';
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'ask_invoice': {
      if (!isBuyer || (state.state !== ORDER_STATES.ACCEPTED && state.state !== ORDER_STATES.PAYMENT_REQUESTED)) return false;
      if (!state.answered.includes(ev.id)) state.invoiceAsk = { id: ev.id, at: ev.created_at };
      return true;
    }
    case 'inspect_ok': {
      if (!isBuyer || state.state !== ORDER_STATES.ACCEPTED || state.delivery !== 'pickup' || state.inspected) return false;
      state.inspected = true;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'decline_inspection': {
      if (!isBuyer || state.state !== ORDER_STATES.ACCEPTED || state.delivery !== 'pickup' || state.paymentRequest) return false;
      if (stockLedger) stockLedger.release(state.listingCoord, state.id);
      state.state = ORDER_STATES.CANCELLED;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'send_address': {
      // Only after the seller says yes, so nobody's address goes to a seller who can't sell. Changeable until it ships.
      if (!isBuyer || state.delivery !== 'shipping' || ![ORDER_STATES.ACCEPTED, ORDER_STATES.PAYMENT_REQUESTED, ORDER_STATES.PAID].includes(state.state)) return false;
      const addr = (tagVal(ev.tags, 'address') || ev.content || '').trim();
      if (!validateText(addr, LIMITS.addressMax, true)) return false;
      state.shippingAddress = addr;
      state.addressErased = false;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'request_payment': {
      // In-person instant mode can transition directly from requested -> accepted -> payment_requested
      if (!isSeller) return false;
      if (state.state === ORDER_STATES.REQUESTED && state.inPerson) {
        if (stockLedger) {
          const res = stockLedger.tryReserve(state.listingCoord, state.id, state.quantity);
          if (!res.ok) return false;
        }
        state.state = ORDER_STATES.ACCEPTED;
      }
      if (state.state !== ORDER_STATES.ACCEPTED && state.state !== ORDER_STATES.PAYMENT_REQUESTED) return false;

      const payments = tagRows(ev.tags, 'payment').map((r) => ({
        medium: r[1] || '',
        value: r[2] || '',
        extra: r[3] || '',
      })).filter((p) => p.medium && p.value);
      if (!payments.length) return false;
      const exp = tagVal(ev.tags, 'expiration');
      state.paymentRequest = {
        eventId: ev.id,
        amountStr: tagVal(ev.tags, 'amount') || state.amountStr,
        currency: (tagVal(ev.tags, 'currency') || state.currency).toUpperCase(),
        amountSats: tagVal(ev.tags, 'amount_sats') || null,
        payments,
        expiresAt: exp ? parseInt(exp, 10) : ev.created_at + 600,
        createdAt: ev.created_at,
      };
      state.payTo = tagVal(ev.tags, 'pay_to') || state.payTo;
      const answers = tagVal(ev.tags, 'for');
      if (answers) state.answered.push(answers);
      if (!state.invoiceAsk || state.invoiceAsk.id === answers || !answers) state.invoiceAsk = null;
      state.state = ORDER_STATES.PAYMENT_REQUESTED;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'payment_verified': {
      // ONLY seller can verify payment (after checking seller's own wallet). Money that lands after a cancel still counts.
      if (!isSeller || ![ORDER_STATES.PAYMENT_REQUESTED, ORDER_STATES.ACCEPTED, ORDER_STATES.CANCELLED].includes(state.state)) return false;
      state.paidVerified = true;
      state.paidMethod = tagVal(ev.tags, 'paid_method') || 'lightning';
      state.paidManual = tagVal(ev.tags, 'paid_by') === 'seller_manual';
      state.paymentHash = tagVal(ev.tags, 'payment_hash') || null;
      state.state = ORDER_STATES.PAID;
      state.timeline.push({ action, by: actor, at: ev.created_at, manual: state.paidManual });
      return true;
    }
    case 'handoff': {
      if (!isSeller || state.state !== ORDER_STATES.PAID) return false;
      const tracking = (tagVal(ev.tags, 'tracking') || '').trim();
      const carrier = (tagVal(ev.tags, 'carrier') || '').trim();
      if (!validateText(tracking, LIMITS.trackingMax, false)) return false;
      state.tracking = tracking;
      state.carrier = carrier;
      state.state = ORDER_STATES.HANDED_OFF;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'confirm_received': {
      if (!isBuyer || (state.state !== ORDER_STATES.HANDED_OFF && !(state.inPerson && state.state === ORDER_STATES.PAID))) return false;
      if (stockLedger) stockLedger.commitSold(state.listingCoord, state.id);
      state.state = ORDER_STATES.COMPLETED;
      state.shippingAddress = null;
      state.addressErased = true;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'cancel': {
      if (![ORDER_STATES.REQUESTED, ORDER_STATES.ACCEPTED, ORDER_STATES.PAYMENT_REQUESTED].includes(state.state)) return false;
      if (state.state !== ORDER_STATES.REQUESTED && stockLedger) {
        stockLedger.release(state.listingCoord, state.id);
      }
      state.state = ORDER_STATES.CANCELLED;
      state.cancelledBy = actor;
      state.cancelReason = tagVal(ev.tags, 'reason') || '';
      state.shippingAddress = null;
      state.addressErased = true;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'dispute': {
      if (![ORDER_STATES.ACCEPTED, ORDER_STATES.PAYMENT_REQUESTED, ORDER_STATES.PAID, ORDER_STATES.HANDED_OFF].includes(state.state)) {
        return false;
      }
      state.beforeDispute = state.state;
      state.state = ORDER_STATES.DISPUTED;
      state.disputeProposal = null;
      state.timeline.push({ action, by: actor, at: ev.created_at, reason: ev.content || '' });
      return true;
    }
    case 'report_return': {
      if (!isBuyer || state.state !== ORDER_STATES.DISPUTED || state.beforeDispute !== ORDER_STATES.HANDED_OFF || state.returnClaimed) return false;
      state.returnClaimed = true;
      state.disputeProposal = null;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'ack_return': {
      if (!isSeller || state.state !== ORDER_STATES.DISPUTED || !state.returnClaimed || state.returnAcked) return false;
      state.returnAcked = true;
      state.disputeProposal = null;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'report_refund': {
      if (!isSeller || state.state !== ORDER_STATES.DISPUTED || !state.paidVerified || state.refundClaimed) return false;
      state.refundClaimed = true;
      state.disputeProposal = null;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'ack_refund': {
      if (!isBuyer || state.state !== ORDER_STATES.DISPUTED || !state.refundClaimed || state.refundAcked) return false;
      state.refundAcked = true;
      state.disputeProposal = null;
      state.timeline.push({ action, by: actor, at: ev.created_at });
      return true;
    }
    case 'propose_resume': {
      if (state.state !== ORDER_STATES.DISPUTED || state.refundClaimed || state.returnClaimed) return false;
      if (state.disputeProposal && state.disputeProposal.action === 'resume' && state.disputeProposal.by !== actor) {
        state.state = state.beforeDispute || ORDER_STATES.ACCEPTED;
        state.beforeDispute = null;
        state.disputeProposal = null;
        state.timeline.push({ action: 'resumed', by: actor, at: ev.created_at });
      } else {
        state.disputeProposal = { action: 'resume', by: actor };
        state.timeline.push({ action, by: actor, at: ev.created_at });
      }
      return true;
    }
    case 'propose_cancel': {
      if (state.state !== ORDER_STATES.DISPUTED) return false;
      // After verified payment, cancellation requires buyer's refund acknowledgement first
      if (state.paidVerified && !state.refundAcked) return false;
      if (state.disputeProposal && state.disputeProposal.action === 'cancel' && state.disputeProposal.by !== actor) {
        // Never restock a dispatched parcel unless seller acknowledged its return
        const canRestock = state.beforeDispute !== ORDER_STATES.HANDED_OFF || state.returnAcked;
        if (stockLedger) {
          if (canRestock) stockLedger.release(state.listingCoord, state.id);
          else stockLedger.commitSold(state.listingCoord, state.id);
        }
        state.state = ORDER_STATES.CANCELLED;
        state.beforeDispute = null;
        state.disputeProposal = null;
        state.shippingAddress = null;
        state.addressErased = true;
        state.timeline.push({ action: 'cancelled_mutually', by: actor, at: ev.created_at, restocked: canRestock });
      } else {
        state.disputeProposal = { action: 'cancel', by: actor };
        state.timeline.push({ action, by: actor, at: ev.created_at });
      }
      return true;
    }
    default:
      return false;
  }
}
