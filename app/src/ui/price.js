// One way to write a price everywhere.
import { CURRENCIES, formatSats, formatCentsToFiat, parseDecimalToUnits } from '../core/money.js';

export function priceText(price, currency) {
  if (currency === 'SATS') return /^\d+$/.test(String(price)) ? formatSats(price) : `${price} sats`;
  if (CURRENCIES[currency]?.kind === 'fiat') {
    try { return formatCentsToFiat(parseDecimalToUnits(String(price), 2), currency); } catch { /* show it as sent */ }
  }
  return `${price} ${currency}`;
}

export const listingPrice = (l) => priceText(l.priceRaw, l.currency);

export function clockTime(sec) {
  return new Date(sec * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
