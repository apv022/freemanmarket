// Rough areas for listings. The town list travels with the app, so typing a town or asking for the nearest one
// tells no server anything, and a position from the phone is turned into a town here and thrown away.
import { clampCoarseGeohash } from './rules.js';

const CANADA = { '01': 'AB', '02': 'BC', '03': 'MB', '04': 'NB', '05': 'NL', '07': 'NS', '08': 'ON', '09': 'PE', '10': 'QC', '11': 'SK', '12': 'YT', '13': 'NT', '14': 'NU' };
const NEAR_KM = 60; // further than this from any town we know, say so instead of naming the wrong one

/** @returns {{ label, search, lat, lon }[]} biggest first */
export function parseTowns(text, countryName = (c) => c) {
  return text.split('\n').filter(Boolean).map((line) => {
    const [name, where, lat, lon] = line.split('|');
    const country = where.slice(0, 2);
    const region = country === 'CA' ? CANADA[where.slice(2)] : where.slice(2);
    return { label: `${name}, ${region || countryName(country)}`, search: fold(name), lat: lat / 100, lon: lon / 100 };
  });
}

export const fold = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Towns whose name starts with what was typed, then towns with a later word that does. "surrey, b" works too. */
export function findTowns(towns, typed, max = 6) {
  const [name, ...rest] = fold(typed).split(',');
  const tail = rest.join(',').trim();
  const q = name.trim();
  if (!q) return [];
  const ok = (t) => !tail || fold(t.label.slice(t.label.indexOf(',') + 1)).startsWith(tail);
  const first = [];
  const later = [];
  for (const t of towns) {
    if (t.search.startsWith(q)) { if (ok(t)) first.push(t); } else if (t.search.includes(` ${q}`) && ok(t)) later.push(t);
    if (first.length >= max) break;
  }
  return [...first, ...later].slice(0, max);
}

/** The closest few, nearest first. A town's middle can be further off than the next town's, so offer more than one. */
export function nearestTowns(towns, lat, lon, max = 4) {
  const near = [];
  for (const t of towns) {
    const x = (((t.lon - lon + 540) % 360) - 180) * Math.cos((lat * Math.PI) / 180);
    const d = Math.hypot(x, t.lat - lat) * 111.2;
    if (d <= NEAR_KM) near.push([d, t]);
  }
  return near.sort((a, b) => a[0] - b[0]).slice(0, max).map((x) => x[1]);
}

/** NIP-52 style `g` tag for the middle of the town, never for where someone is standing. About 5 km across. */
export function townGeohash(town) {
  const abc = '0123456789bcdefghjkmnpqrstuvwxyz';
  let [a, b, c, d] = [-90, 90, -180, 180];
  let out = '';
  let even = true;
  while (out.length < 5) {
    let n = 0;
    for (let i = 0; i < 5; i++) {
      if (even) { const m = (c + d) / 2; if (town.lon >= m) { n = n * 2 + 1; c = m; } else { n *= 2; d = m; } } else { const m = (a + b) / 2; if (town.lat >= m) { n = n * 2 + 1; a = m; } else { n *= 2; b = m; } }
      even = !even;
    }
    out += abc[n];
  }
  return clampCoarseGeohash(out);
}
