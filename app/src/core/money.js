// Integer-only monetary arithmetic (BigInt) for millisats, sats, piconero, and fiat minor units.
// Floating point is strictly forbidden for all amount parsing, conversion, and verification.

export const MSAT_PER_SAT = 1000n;
export const SAT_PER_BTC = 100_000_000n;
export const MSAT_PER_BTC = 100_000_000_000n;
export const PICONERO_PER_XMR = 1_000_000_000_000n;

export const CURRENCIES = {
  SATS: { code: 'SATS', decimals: 0, symbol: 'sats', kind: 'crypto' },
  BTC: { code: 'BTC', decimals: 8, symbol: 'BTC', kind: 'crypto' },
  XMR: { code: 'XMR', decimals: 12, symbol: 'XMR', kind: 'crypto' },
  CAD: { code: 'CAD', decimals: 2, symbol: 'C$', kind: 'fiat' },
  USD: { code: 'USD', decimals: 2, symbol: 'US$', kind: 'fiat' },
  EUR: { code: 'EUR', decimals: 2, symbol: '€', kind: 'fiat' },
};

const DECIMAL_RE = /^([0-9]+)(?:\.([0-9]+))?$/;

/**
 * Parse a decimal string into integer minor units (BigInt) with zero floating point.
 * Rejects negative numbers, scientific notation, commas, whitespace-only, or excess decimals.
 */
export function parseDecimalToUnits(raw, decimals) {
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'bigint') {
    throw new Error('Invalid amount');
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error('Numeric amounts must be non-negative safe integers');
    }
    raw = String(raw);
  }
  const s = String(raw).trim();
  const m = DECIMAL_RE.exec(s);
  if (!m) throw new Error('Amount must be a non-negative decimal number');
  const intPart = m[1];
  const fracPart = m[2] || '';
  if (fracPart.length > decimals) {
    throw new Error(`At most ${decimals} decimal places allowed`);
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const combined = (intPart + paddedFrac).replace(/^0+(?=\d)/, '');
  const units = BigInt(combined || '0');
  if (units < 0n) throw new Error('Negative amount not allowed');
  return units;
}

/**
 * Format integer minor units (BigInt) back to an exact canonical decimal string.
 */
export function formatUnitsToDecimal(units, decimals, trimTrailingZeros = false) {
  const n = typeof units === 'bigint' ? units : BigInt(units);
  if (n < 0n) throw new Error('Negative units not supported');
  if (decimals === 0) return n.toString();
  const s = n.toString().padStart(decimals + 1, '0');
  const intPart = s.slice(0, -decimals);
  let fracPart = s.slice(-decimals);
  if (trimTrailingZeros) {
    fracPart = fracPart.replace(/0+$/, '');
    return fracPart ? `${intPart}.${fracPart}` : intPart;
  }
  return `${intPart}.${fracPart}`;
}

export function satsToMsat(sats) {
  const n = typeof sats === 'bigint' ? sats : BigInt(sats);
  if (n < 0n) throw new Error('Negative sats');
  return n * MSAT_PER_SAT;
}

export function msatToSatsExact(msat) {
  const n = typeof msat === 'bigint' ? msat : BigInt(msat);
  if (n < 0n) throw new Error('Negative msats');
  return n / MSAT_PER_SAT;
}

export function satsToBtcDecimal(sats) {
  return formatUnitsToDecimal(BigInt(sats), 8, true);
}

export function parseBtcToSats(btcStr) {
  return parseDecimalToUnits(btcStr, 8);
}

export function parseXmrToPiconero(xmrStr) {
  return parseDecimalToUnits(xmrStr, 12);
}

export function formatPiconeroToXmr(piconero, trim = true) {
  return formatUnitsToDecimal(BigInt(piconero), 12, trim);
}

export function parseFiatToCents(fiatStr) {
  return parseDecimalToUnits(fiatStr, 2);
}

export function formatCentsToFiat(cents, currency = 'CAD') {
  const info = CURRENCIES[currency.toUpperCase()] || { symbol: `${currency} `, decimals: 2 };
  const dec = formatUnitsToDecimal(BigInt(cents), info.decimals, false);
  return `${info.symbol}${dec}`;
}

/**
 * Convert fiat cents to sats using an integer BTC price in fiat cents (e.g. C$130,000.00 -> 13000000n cents).
 * Rounds up by 1 sat when remainder > 0 so seller is never underpaid by rounding dust.
 */
export function fiatCentsToSats(fiatCents, btcPriceInFiatCents) {
  const fc = BigInt(fiatCents);
  const rate = BigInt(btcPriceInFiatCents);
  if (fc < 0n || rate <= 0n) throw new Error('Invalid conversion inputs');
  if (fc === 0n) return 0n;
  const num = fc * SAT_PER_BTC;
  return (num + rate - 1n) / rate;
}

/**
 * Convert sats to fiat cents using an integer BTC price in fiat cents (rounded to nearest cent).
 */
export function satsToFiatCents(sats, btcPriceInFiatCents) {
  const s = BigInt(sats);
  const rate = BigInt(btcPriceInFiatCents);
  if (s < 0n || rate <= 0n) throw new Error('Invalid conversion inputs');
  const num = s * rate;
  return (num + SAT_PER_BTC / 2n) / SAT_PER_BTC;
}

/**
 * Convert fiat cents to piconero using an integer XMR price in fiat cents.
 * Rounds up to protect seller from dust shortfall.
 */
export function fiatCentsToPiconero(fiatCents, xmrPriceInFiatCents) {
  const fc = BigInt(fiatCents);
  const rate = BigInt(xmrPriceInFiatCents);
  if (fc < 0n || rate <= 0n) throw new Error('Invalid XMR conversion inputs');
  if (fc === 0n) return 0n;
  const num = fc * PICONERO_PER_XMR;
  return (num + rate - 1n) / rate;
}

export function formatSats(sats) {
  const n = BigInt(sats);
  const digits = n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${digits} sats`;
}

/**
 * Compute integer spread in basis points (100 bps = 1%) between min and max BigInt prices.
 */
export function spreadBps(values) {
  if (!values.length) throw new Error('No prices');
  const sorted = values.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lo = sorted[0];
  const hi = sorted[sorted.length - 1];
  if (lo <= 0n) throw new Error('Non-positive price');
  return ((hi - lo) * 10000n) / lo;
}

export function medianBigInt(values) {
  if (!values.length) throw new Error('Empty price list');
  const sorted = values.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2n;
}
