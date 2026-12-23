// Factual trust signals (no star scores, no unexplained "verified" badges),
// Web of Trust with newcomer discovery, NIP-13 PoW check, NIP-51 mute/block,
// NIP-56 reports (kind:1984), and subscribable moderation lists.
import { isHex64 } from '../core/crypto.js';
import { LIMITS, validateText } from './rules.js';

export const KIND_FOLLOWS = 3;
export const KIND_MUTE = 10000;
export const KIND_REPORT = 1984;
export const KIND_REVIEW = 31555; // Gamma Markets review / buyer signed note
export const KIND_MOD_LIST = 30000;

export const REPORT_TYPES = ['spam', 'illegal', 'impersonation', 'malware', 'nudity', 'profanity', 'other'];

/**
 * Count leading zero bits in a 64-char hex Nostr event ID (NIP-13 Proof of Work).
 */
export function countLeadingZeroBits(hexId) {
  if (!isHex64(hexId)) return 0;
  let bits = 0;
  for (let i = 0; i < hexId.length; i++) {
    const nibble = parseInt(hexId[i], 16);
    if (nibble === 0) {
      bits += 4;
    } else {
      if (nibble < 2) bits += 3;
      else if (nibble < 4) bits += 2;
      else if (nibble < 8) bits += 1;
      break;
    }
  }
  return bits;
}

export function meetsPowDifficulty(ev, minDifficulty = 0) {
  const min = Math.max(0, Math.floor(Number(minDifficulty) || 0));
  if (min === 0) return true;
  const nonceTag = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === 'nonce');
  const committed = nonceTag && nonceTag[2] ? parseInt(nonceTag[2], 10) : 0;
  const actual = countLeadingZeroBits(ev.id);
  return actual >= min && (committed === 0 || committed >= min);
}

/**
 * Build a Gamma-compatible kind:31555 buyer note for a completed order.
 * Freeman displays these as factual signed buyer notes with context, never as star ratings.
 */
export function buildBuyerNoteEventTemplate({
  listingCoord,
  orderId,
  sellerPubkey,
  positive = true,
  note = '',
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!validateText(note, 500, true)) {
    throw new Error('Write a brief factual note (up to 500 characters).');
  }
  return {
    kind: KIND_REVIEW,
    created_at: nowSec,
    tags: [
      ['d', `a:${listingCoord}`],
      ['p', sellerPubkey],
      ['order', String(orderId || '')],
      ['rating', positive ? '1' : '0', 'thumb'],
    ],
    content: note.trim(),
  };
}

export function buildReportEventTemplate({
  targetPubkey,
  eventId = '',
  reportType = 'other',
  reason = '',
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const kind = REPORT_TYPES.includes(reportType) ? reportType : 'other';
  const tags = [['p', targetPubkey, kind]];
  if (eventId && isHex64(eventId)) tags.push(['e', eventId, kind]);
  return {
    kind: KIND_REPORT,
    created_at: nowSec,
    tags,
    content: String(reason || '').trim().slice(0, 400),
  };
}

export function buildMuteListTemplate(mutedPubkeys, nowSec = Math.floor(Date.now() / 1000)) {
  const clean = [...new Set((mutedPubkeys || []).filter(isHex64))];
  return {
    kind: KIND_MUTE,
    created_at: nowSec,
    tags: clean.map((pk) => ['p', pk]),
    content: '',
  };
}

export function parsePubkeyListFromEvent(ev) {
  if (!ev || !Array.isArray(ev.tags)) return [];
  return [...new Set(ev.tags.filter((t) => Array.isArray(t) && t[0] === 'p' && isHex64(t[1])).map((t) => t[1]))];
}

/**
 * Summarize factual trust signals for a seller without collapsing into a fakeable star score.
 */
export function computeSellerTrustFacts({
  sellerPubkey,
  eventsBySeller = [],
  myFollows = new Set(),
  secondDegreeFollows = new Map(), // pubkey -> count of my follows who follow them
  buyerNotes = [], // verified kind:31555 events targeting this seller
  reportsFromNetwork = [], // kind:1984 events from followed/subscribed accounts
  nowSec = Math.floor(Date.now() / 1000),
}) {
  let oldestSeen = null;
  for (const ev of eventsBySeller) {
    if (ev?.pubkey === sellerPubkey && typeof ev.created_at === 'number') {
      if (oldestSeen === null || ev.created_at < oldestSeen) oldestSeen = ev.created_at;
    }
  }
  const keyAgeDays = oldestSeen ? Math.max(0, Math.floor((nowSec - oldestSeen) / 86400)) : 0;
  const youFollow = myFollows.has(sellerPubkey);
  const mutualFollowers = secondDegreeFollows.get(sellerPubkey) || 0;

  // Deduplicate buyer notes by author pubkey (one note per distinct buyer; ignore self-notes!)
  const distinctNotes = new Map();
  for (const n of buyerNotes) {
    if (!n || n.pubkey === sellerPubkey) continue; // Ignore self-reviews!
    const prev = distinctNotes.get(n.pubkey);
    if (!prev || n.created_at > prev.created_at) {
      const thumb = (n.tags || []).find((t) => t[0] === 'rating' && t[2] === 'thumb')?.[1];
      distinctNotes.set(n.pubkey, {
        id: n.id,
        author: n.pubkey,
        positive: thumb !== '0',
        text: String(n.content || '').slice(0, 500),
        createdAt: n.created_at,
        fromFollowed: myFollows.has(n.pubkey),
      });
    }
  }

  const notesList = [...distinctNotes.values()].sort((a, b) => b.createdAt - a.createdAt);
  const reportCount = new Set(reportsFromNetwork.map((r) => r.pubkey)).size;

  return {
    sellerPubkey,
    keyAgeDays,
    oldestSeen,
    isNewSeller: keyAgeDays < 7 && notesList.length === 0,
    youFollow,
    mutualFollowers,
    distinctBuyerNotesCount: notesList.length,
    buyerNotes: notesList,
    networkReportCount: reportCount,
    caveat: 'Anyone can create multiple keys and write notes to themselves. Check mutual follows and meet in person.',
  };
}

/**
 * Filter listings for spam/moderation while keeping legitimate newcomers discoverable.
 */
export function filterListingsForFeed(listings, {
  mutedPubkeys = new Set(),
  modListBlockedPubkeys = new Set(),
  myFollows = new Set(),
  secondDegreeFollows = new Map(),
  wotOnly = false,
  minPowForStrangers = 0,
} = {}) {
  return (listings || []).filter((l) => {
    if (!l) return false;
    if (mutedPubkeys.has(l.pubkey)) return false;
    if (modListBlockedPubkeys.has(l.pubkey)) return false;
    const inWot = myFollows.has(l.pubkey) || (secondDegreeFollows.get(l.pubkey) || 0) > 0;
    if (wotOnly && !inWot) return false;
    if (!inWot && minPowForStrangers > 0 && l.raw && !meetsPowDifficulty(l.raw, minPowForStrangers)) {
      return false;
    }
    return true;
  });
}
