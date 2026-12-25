// Ported Freeman Market safety rules, input bounds, coarse location enforcement, and URL allowlists.
import { isSolMedia } from '../core/host.js';

export const CATEGORIES = [
  'office', 'electronics', 'computers', 'phones', 'furniture', 'home',
  'clothing', 'books', 'music', 'sports', 'tools', 'vehicles',
  'toys', 'art', 'garden', 'digital', 'free', 'other',
];

/** How a category or condition is written on screen. The stored word stays lower case. */
export const titled = (word) => word.charAt(0).toUpperCase() + word.slice(1);

export const CONDITIONS = ['new', 'like new', 'good', 'fair', 'for parts'];

export const DELIVERY_MODES = ['pickup', 'shipping', 'digital'];

export const LIMITS = {
  titleMax: 120,
  summaryMax: 240,
  descriptionMax: 5000,
  areaMax: 80,
  termsMax: 800,
  chatMax: 1000,
  addressMax: 400,
  trackingMax: 160,
  maxPhotos: 8,
  maxVideos: 2,
  maxVideoMB: 100,
  maxVideoSec: 90,
  maxStock: 100000,
  maxGeohashPrecision: 5, // ~4.9km x 4.9km — never publish exact street/GPS coordinates
};

// Ported from internal/market/board.go — honest first-pass English filter (never claims completeness).
const EXCLUDED_GOODS_RE = /\b(cocaine|heroin|fentanyl|methamphetamine|cannabis|opioids?|illegal drugs?|firearms?|guns?|rifles?|pistols?|grenades?|ammunition|weapons?|stolen|counterfeit|fake ids?|fraud|trafficking|exploitation|child abuse|sexual services)\b/i;

// Heuristic to catch accidental exact street addresses or postal codes in public area field.
const EXACT_STREET_RE = /^\s*\d{1,5}\s+[a-z0-9.\-']+\s+(st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|way|cres|crescent|pl|place|apt|unit|suite|#)\b/i;
const GPS_COORDS_RE = /^-?\d{1,2}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}$/;
const GEOHASH_RE = /^[0-9b-hjkmnp-z]{1,12}$/;

export function isLawfulOffer({ title = '', summary = '', description = '', terms = '' } = {}) {
  const combined = [title, summary, description, terms].join(' ');
  return !EXCLUDED_GOODS_RE.test(combined);
}

export function validateText(value, maxLen, required = false) {
  if (typeof value !== 'string') return !required;
  const trimmed = value.trim();
  if (required && trimmed.length === 0) return false;
  // Count Unicode code points cleanly
  const len = [...trimmed].length;
  return len <= maxLen;
}

export function checkCoarseLocation(area) {
  const trimmed = String(area || '').trim();
  if (!trimmed) return { ok: false, error: 'Enter a rough area (town or neighbourhood).' };
  if ([...trimmed].length > LIMITS.areaMax) {
    return { ok: false, error: `Area must be at most ${LIMITS.areaMax} characters.` };
  }
  if (EXACT_STREET_RE.test(trimmed) || GPS_COORDS_RE.test(trimmed)) {
    return {
      ok: false,
      error: 'Never publish an exact street address or GPS coordinates. Enter only a town or neighbourhood (e.g. "Vancouver, BC").',
    };
  }
  return { ok: true, area: trimmed, precision: 'coarse (~5 km / town)' };
}

export function clampCoarseGeohash(raw) {
  if (!raw) return '';
  const s = String(raw).trim().toLowerCase();
  if (!GEOHASH_RE.test(s)) return '';
  return s.slice(0, LIMITS.maxGeohashPrecision);
}

export function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s.length > 2048) return false;
  try {
    const u = new URL(s);
    const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (isLocal || u.hostname.endsWith('.onion'))) return true;
    return false;
  } catch {
    return false;
  }
}

/** A picture or video: on the web, or kept on somebody's Sol (which only opens inside Sol). */
export const isSafeMediaUrl = (raw) => isSafeHttpUrl(raw) || isSolMedia(raw);

export function isSafeImageUrl(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (s.startsWith('data:image/jpeg;base64,') || s.startsWith('data:image/webp;base64,') || s.startsWith('data:image/png;base64,')) {
    return s.length <= 24 * 1024; // Only tiny local/rehearsal thumbnails allowed inline
  }
  return isSafeMediaUrl(s);
}

/** An address that names a video file, wherever an app put it. */
export const looksLikeVideo = (url) => /\.(mp4|m4v|mov|webm)([?#]|$)/i.test(String(url || ''));

export function isSafePaymentUri(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s.length > 4096) return false;
  return /^(lightning:|bitcoin:|monero:)/i.test(s) && !/[\r\n<>"]/.test(s);
}
