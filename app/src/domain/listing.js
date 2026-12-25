// NIP-99 (kind:30402 / draft 30403) + Gamma Markets listing builder, parser, naddr short links,
// NIP-09 deletion requests, and Shopstr-compatible tag interoperability.
import { nip19, randomHex, isHex64 } from '../core/crypto.js';
import { CURRENCIES, parseDecimalToUnits, formatUnitsToDecimal } from '../core/money.js';
import {
  CATEGORIES,
  CONDITIONS,
  DELIVERY_MODES,
  LIMITS,
  isLawfulOffer,
  validateText,
  checkCoarseLocation,
  clampCoarseGeohash,
  isSafeImageUrl,
  isSafeMediaUrl,
  looksLikeVideo,
} from './rules.js';
import { isEventExpired, normalizeRelayUrl } from '../core/relays.js';

export const KIND_LISTING = 30402;
/** The ordinary NIP-99 `t` tag this app puts on what it lists. It only sorts the front page: anyone can use it, and it says nothing about trust. */
export const MARKET_TAG = 'freemanmarket';
export const KIND_LISTING_DRAFT = 30403;
export const KIND_DELETION = 5;

function getTag(tags, name) {
  const row = (tags || []).find((t) => Array.isArray(t) && t[0] === name);
  return row ? row.slice(1) : null;
}

function getAllTags(tags, name) {
  return (tags || []).filter((t) => Array.isArray(t) && t[0] === name).map((t) => t.slice(1));
}

function getSpecMap(tags) {
  const map = {};
  for (const row of getAllTags(tags, 'spec')) {
    if (row[0]) map[String(row[0]).toLowerCase()] = String(row[1] ?? '');
  }
  return map;
}

/**
 * Validate and build an unsigned NIP-99 + Gamma Markets listing event template.
 * Compatible with Shopstr's canonical 30402 parser and Gamma Markets clients.
 */
export function buildListingEventTemplate(input, { draft = false, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const title = String(input.title || '').trim();
  const summary = String(input.summary || '').trim();
  const description = String(input.description || '').trim();
  const terms = String(input.terms || '').trim();
  const currency = String(input.currency || 'SATS').trim().toUpperCase();
  const curInfo = CURRENCIES[currency];
  if (!curInfo) throw new Error(`Unsupported currency: ${currency}`);
  if (!validateText(title, LIMITS.titleMax, true)) {
    throw new Error(`Title is required (at most ${LIMITS.titleMax} characters).`);
  }
  if (!validateText(summary, LIMITS.summaryMax, false)) {
    throw new Error(`Summary must be at most ${LIMITS.summaryMax} characters.`);
  }
  if (!validateText(description, LIMITS.descriptionMax, false)) {
    throw new Error(`Description must be at most ${LIMITS.descriptionMax} characters.`);
  }
  if (!validateText(terms, LIMITS.termsMax, false)) {
    throw new Error(`Terms must be at most ${LIMITS.termsMax} characters.`);
  }
  if (!isLawfulOffer({ title, summary, description, terms })) {
    throw new Error('This offer conflicts with market rules. Lawful goods only.');
  }

  const priceUnits = parseDecimalToUnits(String(input.price ?? ''), curInfo.decimals);
  if (priceUnits <= 0n && input.category !== 'free') {
    throw new Error('Price must be greater than zero (or choose the "free" category).');
  }
  const canonicalPrice = formatUnitsToDecimal(priceUnits, curInfo.decimals, curInfo.decimals > 2);

  const delivery = DELIVERY_MODES.includes(input.delivery) ? input.delivery : 'pickup';
  if (delivery === 'shipping' && !terms) {
    throw new Error('Shipping listings must include handling time, shipping region, and return terms.');
  }

  let area = '';
  if (delivery === 'shipping' || String(input.location || '').trim()) {
    const loc = checkCoarseLocation(input.location);
    if (loc.ok) area = loc.area;
    else if (delivery !== 'digital') throw new Error(loc.error);
  }

  const category = CATEGORIES.includes(input.category) ? input.category : 'other';
  const condition = CONDITIONS.includes(input.condition) ? input.condition : 'good';
  const quantity = Math.max(0, Math.min(LIMITS.maxStock, Math.floor(Number(input.quantity ?? 1))));
  const status = ['active', 'reserved', 'sold', 'paused'].includes(input.status) ? input.status : (quantity > 0 ? 'active' : 'sold');
  const visibility = status === 'paused' ? 'hidden' : 'on-sale';
  const productFormat = delivery === 'digital' ? 'digital' : 'physical';

  const dTag = String(input.d || `fm-${randomHex(6)}`).trim().slice(0, 64);
  const publishedAt = String(input.publishedAt || nowSec);
  const accepts = (Array.isArray(input.accepts) && input.accepts.length ? input.accepts : ['lightning'])
    .filter((m) => ['lightning', 'btc', 'xmr'].includes(m));

  const tags = [
    ['d', dTag],
    ['title', title],
    ['price', canonicalPrice, currency],
    ['status', status === 'sold' ? 'sold' : 'active'],
    ['visibility', visibility],
    ['type', 'simple', productFormat],
    ['stock', String(quantity)],
    ['quantity', String(quantity)], // Shopstr compatibility
    ['published_at', publishedAt],
    ['t', category],
    ['t', MARKET_TAG],
    ['spec', 'condition', condition],
    ['spec', 'delivery', delivery],
    ['spec', 'accepts', accepts.join(',')],
    ['spec', 'fm_status', status],
  ];

  if (summary) tags.push(['summary', summary]);
  if (area) tags.push(['location', area]);
  const geohash = clampCoarseGeohash(input.geohash);
  if (geohash) tags.push(['g', geohash]);
  if (terms) tags.push(['spec', 'terms', terms]);
  if (input.expiresAt && Number(input.expiresAt) > nowSec) {
    tags.push(['expiration', String(Math.floor(Number(input.expiresAt)))]);
  }
  if (input.shippingCost && delivery === 'shipping' && parseDecimalToUnits(String(input.shippingCost), curInfo.decimals) > 0n) {
    const shipUnits = parseDecimalToUnits(String(input.shippingCost), curInfo.decimals);
    tags.push(['shipping', 'Added Cost', formatUnitsToDecimal(shipUnits, curInfo.decimals, curInfo.decimals > 2), currency]);
  } else if (delivery === 'pickup') {
    tags.push(['shipping', 'Pickup', '0', currency]);
  } else if (delivery === 'digital') {
    tags.push(['shipping', 'N/A', '0', currency]);
  }

  const images = Array.isArray(input.images) ? input.images.slice(0, LIMITS.maxPhotos) : [];
  images.forEach((img, idx) => {
    const url = typeof img === 'string' ? img : img?.url;
    if (!isSafeImageUrl(url)) return;
    const dim = typeof img === 'object' && img?.dimensions ? String(img.dimensions) : '';
    tags.push(['image', url, dim, String(idx)]);
    if (typeof img === 'object' && img?.sha256 && isHex64(img.sha256)) {
      tags.push(['imeta', `url ${url}`, `x ${img.sha256}`, ...(img.fallbacks || []).filter(isSafeImageUrl).map((f) => `fallback ${f}`)]);
    }
  });

  // Videos go in `imeta` only (NIP-92). Other shops draw every `image` tag as a picture, so one there would show up broken.
  for (const v of Array.isArray(input.videos) ? input.videos.slice(0, LIMITS.maxVideos) : []) {
    if (!isSafeMediaUrl(v?.url)) continue;
    tags.push(['imeta', `url ${v.url}`, `m ${/^video\/[a-z0-9.+-]+$/.test(v.mime || '') ? v.mime : 'video/mp4'}`,
      ...(isHex64(v.sha256) ? [`x ${v.sha256}`] : []),
      ...(/^\d+x\d+$/.test(v.dimensions || '') ? [`dim ${v.dimensions}`] : []),
      ...(isSafeMediaUrl(v.poster) ? [`image ${v.poster}`] : []),
      ...(v.fallbacks || []).filter(isSafeMediaUrl).map((f) => `fallback ${f}`)]);
  }

  if (Array.isArray(input.tags)) {
    for (const extra of input.tags.slice(0, 8)) {
      const clean = String(extra || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
      if (clean && clean !== category && clean !== MARKET_TAG) tags.push(['t', clean]);
    }
  }

  return {
    kind: draft ? KIND_LISTING_DRAFT : KIND_LISTING,
    created_at: nowSec,
    tags,
    content: description || summary || title,
  };
}

/**
 * Parse ANY NIP-99 (kind:30402/30403) listing from Freeman Market, Gamma Markets, or Shopstr.
 * Returns normalized listing object or null if invalid/unlawful.
 */
export function parseListingEvent(ev, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!ev || (ev.kind !== KIND_LISTING && ev.kind !== KIND_LISTING_DRAFT)) return null;
  if (!Array.isArray(ev.tags) || !isHex64(ev.pubkey)) return null;
  if (isEventExpired(ev, nowSec)) return null;

  const d = getTag(ev.tags, 'd')?.[0];
  const title = (getTag(ev.tags, 'title')?.[0] || '').trim();
  if (!d || !title || [...title].length > LIMITS.titleMax) return null;

  const summary = (getTag(ev.tags, 'summary')?.[0] || '').trim();
  const description = typeof ev.content === 'string' ? ev.content.trim().slice(0, LIMITS.descriptionMax) : '';
  const specs = getSpecMap(ev.tags);
  const terms = specs.terms || (getTag(ev.tags, 'restrictions')?.[0] || '').trim();

  if (!isLawfulOffer({ title, summary, description, terms })) return null;

  const priceTag = getTag(ev.tags, 'price');
  let priceRaw = '0';
  let currency = 'SATS';
  let priceUnits = 0n;
  let priceValid = false;
  if (priceTag && priceTag[0]) {
    priceRaw = String(priceTag[0]).trim();
    const rawCur = String(priceTag[1] || 'SATS').trim().toUpperCase();
    currency = rawCur === 'SAT' || rawCur === 'SATS' ? 'SATS' : rawCur;
    const info = CURRENCIES[currency];
    try {
      if (info) {
        priceUnits = parseDecimalToUnits(priceRaw, info.decimals);
        priceValid = true;
      } else {
        // Interoperate with other ISO currencies (e.g. GBP, AUD) using 2 decimals
        priceUnits = parseDecimalToUnits(priceRaw, 2);
        priceValid = true;
      }
    } catch {
      priceValid = false;
    }
  }

  const rawStatus = (specs.fm_status || getTag(ev.tags, 'status')?.[0] || 'active').toLowerCase();
  const visibility = (getTag(ev.tags, 'visibility')?.[0] || 'on-sale').toLowerCase();
  const stockTag = getTag(ev.tags, 'stock')?.[0] ?? getTag(ev.tags, 'quantity')?.[0];
  let quantity = 1;
  if (stockTag !== undefined && /^\d+$/.test(String(stockTag))) {
    quantity = Math.min(LIMITS.maxStock, parseInt(String(stockTag), 10));
  }
  let status = 'active';
  if (rawStatus === 'sold' || quantity === 0) status = 'sold';
  else if (rawStatus === 'reserved') status = 'reserved';
  else if (rawStatus === 'paused' || visibility === 'hidden' || ev.kind === KIND_LISTING_DRAFT) status = 'paused';

  const typeTag = getTag(ev.tags, 'type');
  const shipTag = getTag(ev.tags, 'shipping');
  let delivery = specs.delivery || '';
  if (!DELIVERY_MODES.includes(delivery)) {
    if (typeTag?.[1] === 'digital' || shipTag?.[0] === 'N/A') delivery = 'digital';
    else if (shipTag && /shipping|added cost|free|worldwide/i.test(String(shipTag[0]))) delivery = 'shipping';
    else delivery = 'pickup';
  }

  let shippingCostUnits = 0n;
  if (delivery === 'shipping' && shipTag && shipTag[1]) {
    try {
      const info = CURRENCIES[currency] || { decimals: 2 };
      shippingCostUnits = parseDecimalToUnits(String(shipTag[1]), info.decimals);
    } catch { shippingCostUnits = 0n; }
  }

  // Parse images + imeta fallbacks & hashes
  const imetaByUrl = new Map();
  for (const row of getAllTags(ev.tags, 'imeta')) {
    const entry = { fallbacks: [] };
    for (const part of row) {
      const [k, ...rest] = String(part).split(' ');
      const v = rest.join(' ').trim();
      if (k === 'url') entry.url = v;
      else if (k === 'x' && isHex64(v)) entry.sha256 = v;
      else if (k === 'fallback' && isSafeImageUrl(v)) entry.fallbacks.push(v);
      else if (k === 'm' && v.startsWith('video/')) entry.mime = v;
      else if (k === 'dim') entry.dimensions = v;
      else if (k === 'image' && isSafeMediaUrl(v)) entry.poster = v;
    }
    if (entry.url) imetaByUrl.set(entry.url, entry);
  }
  const isVideo = (url) => (imetaByUrl.get(url)?.mime ? true : looksLikeVideo(url));
  const pictures = getAllTags(ev.tags, 'image').filter((r) => isSafeImageUrl(r[0]));
  const videos = [...new Set([...imetaByUrl.keys(), ...pictures.map((r) => r[0])])]
    .filter((url) => isSafeMediaUrl(url) && isVideo(url))
    .slice(0, LIMITS.maxVideos)
    .map((url) => { const m = imetaByUrl.get(url) || {}; return { url, mime: m.mime || '', dimensions: m.dimensions || '', sha256: m.sha256 || '', poster: m.poster || '', fallbacks: (m.fallbacks || []).filter(isSafeMediaUrl) }; });
  const images = pictures
    .filter((r) => !isVideo(r[0]))
    .map((r, i) => {
      const meta = imetaByUrl.get(r[0]);
      return {
        url: r[0],
        dimensions: r[1] || '',
        order: r[2] !== undefined && /^\d+$/.test(r[2]) ? parseInt(r[2], 10) : i,
        sha256: meta?.sha256 || '',
        fallbacks: meta?.fallbacks || [],
      };
    })
    .sort((a, b) => a.order - b.order)
    .slice(0, LIMITS.maxPhotos);

  const location = (getTag(ev.tags, 'location')?.[0] || '').trim().slice(0, LIMITS.areaMax);
  const geohash = clampCoarseGeohash(getTag(ev.tags, 'g')?.[0] || '');
  const categories = getAllTags(ev.tags, 't').map((r) => String(r[0] || '').trim().toLowerCase()).filter(Boolean);
  const primaryCategory = categories.find((c) => CATEGORIES.includes(c)) || 'other';
  const condition = CONDITIONS.includes(specs.condition) ? specs.condition : (getTag(ev.tags, 'condition')?.[0] || 'good');
  const accepts = (specs.accepts ? specs.accepts.split(',') : ['lightning']).filter((m) => ['lightning', 'btc', 'xmr'].includes(m));
  if (!accepts.length) accepts.push('lightning');

  const expTag = getTag(ev.tags, 'expiration')?.[0];
  const expiresAt = expTag && /^\d+$/.test(expTag) ? parseInt(expTag, 10) : null;
  const pubTag = getTag(ev.tags, 'published_at')?.[0];
  const publishedAt = pubTag && /^\d+$/.test(pubTag) ? parseInt(pubTag, 10) : ev.created_at;

  return {
    id: ev.id,
    coord: `${ev.kind}:${ev.pubkey}:${d}`,
    kind: ev.kind,
    pubkey: ev.pubkey,
    d,
    title,
    summary,
    description,
    priceRaw,
    priceUnits,
    priceValid,
    currency,
    status,
    visibility,
    quantity,
    delivery,
    shippingCostUnits,
    terms,
    location,
    geohash,
    categories,
    category: primaryCategory,
    condition,
    accepts,
    images,
    videos,
    publishedAt,
    createdAt: ev.created_at,
    expiresAt,
    raw: ev,
  };
}

/** When it first went up. Selling one or fixing a typo signs a new version, and that shouldn't move it to the top. */
const listedAt = (l) => (l.publishedAt > 0 ? Math.min(l.publishedAt, l.createdAt) : l.createdAt);
export const newestFirst = (a, b) => listedAt(b) - listedAt(a) || a.title.localeCompare(b.title, undefined, { numeric: true }) || (a.coord < b.coord ? -1 : 1);

/** Freeman Market's own listings, and everyone else's, each newest first. */
export function splitByMarket(listings) {
  const ours = [];
  const others = [];
  for (const l of [...listings].sort(newestFirst)) (l.categories.includes(MARKET_TAG) ? ours : others).push(l);
  return { ours, others };
}

const later = (l) => Math.max(Math.floor(Date.now() / 1000), l.createdAt + 1);
const isSpec = (row, key) => row[0] === 'spec' && row[1] === key;

/** The same listing with another count. Works on listings from other apps, which may carry no stock tags at all. */
export function buildStockTemplate(l, n) {
  const left = Math.max(0, Math.min(LIMITS.maxStock, Math.floor(n)));
  const status = left ? 'active' : 'sold';
  const own = ['stock', 'quantity', 'status', 'visibility'];
  const tags = l.raw.tags.filter((row) => !own.includes(row[0]) && !isSpec(row, 'fm_status'));
  tags.push(['stock', String(left)], ['quantity', String(left)], ['status', status], ['visibility', 'on-sale'], ['spec', 'fm_status', status]);
  return { kind: l.kind, content: l.raw.content, tags, created_at: later(l) };
}

/**
 * An edit replaces the listing in place: same kind, key and `d`, so links and codes people already have still work.
 * Whatever this form doesn't know about, such as tags from another app, is carried over untouched.
 */
export function buildListingEditTemplate(l, input) {
  const keep = { summary: l.summary, geohash: l.geohash, expiresAt: l.expiresAt, publishedAt: l.publishedAt };
  const made = buildListingEventTemplate({ ...keep, ...input, d: l.d }, { nowSec: later(l) });
  const names = new Set(made.tags.map((row) => row[0]));
  const specs = new Set(made.tags.filter((row) => row[0] === 'spec').map((row) => row[1]));
  const newPhotos = Array.isArray(input.images); // left out means untouched; an empty list means every photo was removed
  // A photo that stays keeps everything another app wrote about it.
  const notes = new Map(getAllTags(l.raw.tags, 'imeta').map((r) => [String(r.find((x) => String(x).startsWith('url ')) || '').slice(4).trim(), ['imeta', ...r]]));
  const shown = new Set(getAllTags(made.tags, 'image').map((r) => r[0]));
  const urlOf = (row) => row[1].slice(4);
  if (newPhotos) made.tags = made.tags.flatMap((row) => (row[0] === 'imeta' ? (!notes.has(urlOf(row)) ? [row] : shown.has(urlOf(row)) ? [] : [notes.get(urlOf(row))]) : row[0] === 'image' && notes.has(row[1]) ? [row, notes.get(row[1])] : [row]));
  // An untouched way of getting it keeps its tag exactly, which another app may have written. A changed cost doesn't.
  const cost = input.shippingCost === undefined ? l.shippingCostUnits : parseDecimalToUnits(String(input.shippingCost || '0'), CURRENCIES[made.tags.find((x) => x[0] === 'price')[2]].decimals);
  const sameDelivery = l.delivery === input.delivery && (l.delivery !== 'shipping' || (cost === l.shippingCostUnits && String(input.currency || l.currency).toUpperCase() === l.currency));
  const topics = getAllTags(l.raw.tags, 't').map((row) => String(row[0]));
  const topicTags = [...new Set([input.category, ...topics.filter((x) => x.trim().toLowerCase() !== l.category)])].map((x) => ['t', x]);
  const tags = [
    ['d', l.d], // exactly as it was
    ...made.tags.filter((row) => !['d', 't'].includes(row[0]) && !(row[0] === 'shipping' && sameDelivery && getTag(l.raw.tags, 'shipping'))),
    ...topicTags,
    ...l.raw.tags.filter((row) => {
      if (['d', 't'].includes(row[0])) return false;
      if (row[0] === 'location') return false; // the form shows it, so an emptied field means empty
      if (row[0] === 'g' && input.geohash !== undefined) return false; // it belonged to the old area
      if (row[0] === 'spec') return !specs.has(row[1]) && row[1] !== 'terms';
      if (['image', 'imeta', 'thumb'].includes(row[0])) return !newPhotos;
      if (row[0] === 'shipping') return sameDelivery;
      return !names.has(row[0]);
    }),
  ];
  // Text longer than this app shows is only replaced if it was changed.
  const content = input.description === l.description ? l.raw.content : made.content;
  return { kind: l.kind, content, tags, created_at: later(l) };
}

export function buildDeleteListingTemplate(listing, reason = 'Listing removed by seller', nowSec = Math.floor(Date.now() / 1000)) {
  return {
    kind: KIND_DELETION,
    created_at: nowSec,
    tags: [
      ['a', `${listing.kind}:${listing.pubkey}:${listing.d}`],
      ...(listing.id ? [['e', listing.id]] : []),
      ['k', String(listing.kind)],
    ],
    content: String(reason || '').slice(0, 200),
  };
}

/**
 * Encode a compact NIP-19 `naddr` with up to 3 relay hints so any fresh phone can fetch the listing.
 */
export function encodeListingNaddr(listing, relays = []) {
  const cleanRelays = [...new Set((relays || []).map(normalizeRelayUrl).filter(Boolean))].slice(0, 3);
  return nip19.naddrEncode({
    kind: listing.kind || KIND_LISTING,
    pubkey: listing.pubkey,
    identifier: listing.d,
    relays: cleanRelays,
  });
}

export function decodeListingNaddr(naddrStr) {
  const decoded = nip19.decode(String(naddrStr || '').trim());
  if (decoded.type !== 'naddr') throw new Error('Expected a valid naddr listing link');
  const { kind, pubkey, identifier, relays } = decoded.data;
  if (kind !== KIND_LISTING && kind !== KIND_LISTING_DRAFT) {
    throw new Error('Link does not point to a NIP-99 listing');
  }
  return {
    kind,
    pubkey,
    d: identifier,
    relays: (relays || []).map(normalizeRelayUrl).filter(Boolean),
  };
}

export function buildListingShareUrl(baseOriginPath, listing, relays = []) {
  const naddr = encodeListingNaddr(listing, relays);
  const base = String(baseOriginPath || '').split('#')[0];
  return `${base}#item/${naddr}`;
}

function toBase64UrlBytes(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64UrlBytes(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  if (typeof atob === 'function') {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

/**
 * Zero-relay sovereignty link: embeds the seller-signed NIP-99 event + optional DM relay hints
 * directly in the URL fragment so a buyer's phone verifies the signature even if every public
 * catalog relay drops the listing.
 */
export function buildSignedListingFallbackUrl(baseOriginPath, rawEvent, dmRelays = []) {
  const payload = JSON.stringify({ ev: rawEvent, r: (dmRelays || []).map(normalizeRelayUrl).filter(Boolean).slice(0, 3) });
  const encoded = toBase64UrlBytes(new TextEncoder().encode(payload));
  const base = String(baseOriginPath || '').split('#')[0];
  return `${base}#signed/${encoded}`;
}

export function decodeSignedListingFallback(encoded) {
  const bytes = fromBase64UrlBytes(String(encoded || '').trim());
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (!parsed || !parsed.ev || typeof parsed.ev !== 'object') {
    throw new Error('Malformed signed listing payload');
  }
  return {
    event: parsed.ev,
    relays: Array.isArray(parsed.r) ? parsed.r.map(normalizeRelayUrl).filter(Boolean) : [],
  };
}

