// Multi-source fiat <-> BTC/XMR price quote engine.
// Integer-only cents/sats/piconero arithmetic. Halts checkout if independent sources
// disagree beyond MAX_SPREAD_BPS (2%) or are stale (>5 minutes).
import {
  parseDecimalToUnits,
  medianBigInt,
  spreadBps,
  fiatCentsToSats,
  satsToFiatCents,
  fiatCentsToPiconero,
} from './money.js';

export const MAX_SPREAD_BPS = 200n; // 2.00% maximum disagreement across sources
export const QUOTE_TTL_MS = 10 * 60 * 1000; // 10 minutes visible expiry
export const MAX_STALE_MS = 5 * 60 * 1000;

export const DEFAULT_BTC_SOURCES = [
  {
    name: 'Coinbase',
    url: (fiat) => `https://api.coinbase.com/v2/prices/BTC-${fiat.toUpperCase()}/spot`,
    parseCents: (json) => parseDecimalToUnits(String(json?.data?.amount || ''), 2),
  },
  {
    name: 'Kraken',
    url: (fiat) => `https://api.kraken.com/0/public/Ticker?pair=XBT${fiat.toUpperCase()}`,
    parseCents: (json) => {
      const pair = json?.result && Object.values(json.result)[0];
      const raw = pair?.c?.[0];
      if (!raw) throw new Error('missing kraken rate');
      // Kraken returns up to 5 decimals; truncate safely to 2 cents via integer string split
      const [ip, fp = ''] = String(raw).split('.');
      return parseDecimalToUnits(`${ip}.${fp.slice(0, 2)}`, 2);
    },
  },
  {
    name: 'CoinGecko',
    url: (fiat) => `https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=${fiat.toLowerCase()}`,
    parseCents: (json, fiat) => {
      const val = json?.bitcoin?.[fiat.toLowerCase()];
      if (val === undefined || val === null) throw new Error('missing coingecko rate');
      const [ip, fp = ''] = String(val).split('.');
      return parseDecimalToUnits(`${ip}.${fp.slice(0, 2)}`, 2);
    },
  },
];

export const DEFAULT_XMR_SOURCES = [
  {
    name: 'Kraken',
    url: (fiat) => `https://api.kraken.com/0/public/Ticker?pair=XMR${fiat.toUpperCase()}`,
    parseCents: (json) => {
      const pair = json?.result && Object.values(json.result)[0];
      const raw = pair?.c?.[0];
      if (!raw) throw new Error('missing kraken xmr rate');
      const [ip, fp = ''] = String(raw).split('.');
      return parseDecimalToUnits(`${ip}.${fp.slice(0, 2)}`, 2);
    },
  },
  {
    name: 'CoinGecko',
    url: (fiat) => `https://api.coingecko.com/api/v3/simple/price?ids=monero&vs_currencies=${fiat.toLowerCase()}`,
    parseCents: (json, fiat) => {
      const val = json?.monero?.[fiat.toLowerCase()];
      if (val === undefined || val === null) throw new Error('missing coingecko xmr rate');
      const [ip, fp = ''] = String(val).split('.');
      return parseDecimalToUnits(`${ip}.${fp.slice(0, 2)}`, 2);
    },
  },
];

/**
 * Evaluate raw observations [{ source, rateCents, timestampMs }] with strict safety checks:
 *  - At least 2 fresh independent sources required
 *  - No source older than MAX_STALE_MS
 *  - Spread between min and max <= maxSpreadBps
 */
export function evaluateQuotes(observations, { nowMs = Date.now(), maxSpreadBps = MAX_SPREAD_BPS, minSources = 2 } = {}) {
  const valid = [];
  for (const obs of observations || []) {
    if (!obs || typeof obs.rateCents !== 'bigint' || obs.rateCents <= 0n) continue;
    if (obs.timestampMs && nowMs - obs.timestampMs > MAX_STALE_MS) continue;
    valid.push(obs);
  }
  if (valid.length < minSources) {
    return {
      ok: false,
      reason: 'insufficient_sources',
      error: `Need at least ${minSources} independent fresh price sources (got ${valid.length})`,
      sources: valid,
    };
  }
  const rates = valid.map((v) => v.rateCents);
  const spread = spreadBps(rates);
  if (spread > maxSpreadBps) {
    return {
      ok: false,
      reason: 'disagreement',
      error: `Price sources disagreed by ${(Number(spread) / 100).toFixed(2)}% (limit ${(Number(maxSpreadBps) / 100).toFixed(2)}%)`,
      spreadBps: spread,
      sources: valid,
    };
  }
  const medianCents = medianBigInt(rates);
  return {
    ok: true,
    rateCents: medianCents,
    spreadBps: spread,
    fetchedAt: nowMs,
    expiresAt: nowMs + QUOTE_TTL_MS,
    sources: valid.map((v) => ({ source: v.source, rateCents: v.rateCents })),
  };
}

export async function fetchMultiSourceRate(asset = 'BTC', fiat = 'CAD', {
  fetchImpl = globalThis.fetch,
  sources = null,
  timeoutMs = 3500,
  nowMs = Date.now(),
  maxSpreadBps = MAX_SPREAD_BPS,
} = {}) {
  const list = sources || (asset.toUpperCase() === 'XMR' ? DEFAULT_XMR_SOURCES : DEFAULT_BTC_SOURCES);
  const settled = await Promise.all(
    list.map(async (src) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await fetchImpl(src.url(fiat), { signal: ac.signal, headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const rateCents = src.parseCents(json, fiat);
        return { source: src.name, rateCents, timestampMs: nowMs };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    })
  );
  return evaluateQuotes(settled.filter(Boolean), { nowMs, maxSpreadBps });
}

export function buildFiatCheckoutQuote(fiatCents, fiatCurrency, rateResult, asset = 'BTC') {
  if (!rateResult || !rateResult.ok) {
    return { ok: false, error: rateResult?.error || 'Price quote unavailable', reason: rateResult?.reason || 'unavailable' };
  }
  if (asset.toUpperCase() === 'XMR') {
    const piconero = fiatCentsToPiconero(fiatCents, rateResult.rateCents);
    return {
      ok: true,
      asset: 'XMR',
      fiatCurrency: fiatCurrency.toUpperCase(),
      fiatCents: BigInt(fiatCents),
      piconero,
      rateCents: rateResult.rateCents,
      spreadBps: rateResult.spreadBps,
      sources: rateResult.sources,
      fetchedAt: rateResult.fetchedAt,
      expiresAt: rateResult.expiresAt,
    };
  }
  const sats = fiatCentsToSats(fiatCents, rateResult.rateCents);
  return {
    ok: true,
    asset: 'BTC',
    fiatCurrency: fiatCurrency.toUpperCase(),
    fiatCents: BigInt(fiatCents),
    sats,
    rateCents: rateResult.rateCents,
    spreadBps: rateResult.spreadBps,
    sources: rateResult.sources,
    fetchedAt: rateResult.fetchedAt,
    expiresAt: rateResult.expiresAt,
  };
}

export function displayFiatFromSats(sats, rateResult, fiatCurrency = 'CAD') {
  if (!rateResult || !rateResult.ok) return null;
  return {
    cents: satsToFiatCents(sats, rateResult.rateCents),
    currency: fiatCurrency.toUpperCase(),
  };
}
