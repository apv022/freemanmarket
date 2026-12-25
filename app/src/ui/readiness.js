// "Check everything": does the real thing, short of taking money. A real invoice from the real wallet,
// a message out and back through each relay, the clock, the rate, and whether the app opens offline.
import { t } from '../i18n/en.js';
import { decodeBolt11 } from '../core/bolt11.js';
import { checkLud21Verify, requestLud16Invoice } from '../pay/lightning.js';
import { formatSats } from '../core/money.js';
import { listingPrice } from './price.js';
import { host } from '../core/host.js';

export async function runReadiness(app, item) {
  const rows = await Promise.all([
    wallet(app, item), relays(app), price(app, item), offline(), page(app),
  ]);
  const flat = rows.flat();
  if (app.rehearsalMode) flat.unshift({ name: t('practice.tag'), state: 'bad', text: t('check.practice') });
  const rec = app.identity.getActiveRecord();
  if (rec?.type === 'local') flat.push({ name: t('check.backup'), state: rec.backedUp ? 'ok' : 'warn', text: rec.backedUp ? t('check.backupOk') : t('check.backupNo') });
  return { ok: !flat.some((r) => r.state === 'bad'), rows: flat, at: Date.now() };
}

async function wallet(app, item) {
  const name = t('check.wallet');
  if (!app.hasLightning()) return { name, state: 'bad', text: t('check.walletNone') };
  try {
    const sats = item ? await app.resolveSatsAmount(item) : 1n;
    const inv = app.nwcClient
      ? await app.nwcClient.makeInvoice({ amountSats: sats, description: 'Freeman Market check', expirySec: 60 })
      : await requestLud16Invoice(app.wallets.lud16, { amountSats: sats });
    let confirms = false;
    const ask = { paymentHash: inv.paymentHash, invoice: inv.invoice, expectedAmountMsat: inv.amountMsat };
    if (app.nwcClient) confirms = ['waiting', 'expired'].includes((await app.nwcClient.lookupInvoice(ask)).status);
    else if (inv.verifyUrl) confirms = (await checkLud21Verify(inv.verifyUrl, ask)).status === 'waiting';
    const amount = formatSats(sats);
    const rows = [{ name, state: confirms ? 'ok' : 'warn', text: confirms ? t('check.walletOk', { amount }) : t('check.walletHand') }];
    // The invoice carries the wallet's own time, which is what "expired" is measured against.
    const off = Math.round(Math.abs(Date.now() / 1000 - decodeBolt11(inv.invoice).timestamp));
    rows.push({ name: t('check.clock'), state: off > 60 ? 'bad' : 'ok', text: off > 60 ? t('check.clockBad', { n: off }) : t('check.clockOk') });
    return rows;
  } catch (err) {
    return { name, state: 'bad', text: err?.message || 'No answer.' };
  }
}

async function relays(app) {
  const res = await Promise.all(app.markets.writable('nostr').map((r) => app.pool.roundTrip(r)));
  const n = res.filter((r) => r.ok).length;
  return { name: t('check.relays'), state: n ? (n > 1 ? 'ok' : 'warn') : 'warn', text: n ? t('check.relaysOk', { n, all: res.length }) : t('check.relaysNone') };
}

async function price(app, item) {
  const name = t('check.price');
  if (!item || item.currency === 'SATS') return { name, state: 'ok', text: t('check.priceOk') };
  try {
    return { name, state: 'ok', text: t('check.priceFiat', { fiat: listingPrice(item), sats: formatSats(await app.resolveSatsAmount(item)) }) };
  } catch { return { name, state: 'bad', text: t('check.priceBad') }; }
}

/** Codes made on an Anchor open on a public copy. If that is down, the wallet code still works by itself. */
async function page(app) {
  if (!host.sol) return [];
  let ok = false;
  try { ok = (await fetch(`${app.linkBase()}BUILD_HASH.json`, { signal: AbortSignal.timeout(6000) })).ok; } catch { /* down */ }
  return { name: t('check.page'), state: ok ? 'ok' : 'warn', text: t(ok ? 'check.pageOk' : 'check.pageNo', { at: new URL(app.linkBase()).host }) };
}

async function offline() {
  const name = t('check.offline');
  let ok = false;
  try { ok = Boolean(navigator.serviceWorker?.controller && (await caches.match('./app.js'))); } catch { /* private window */ }
  return { name, state: ok ? 'ok' : 'warn', text: ok ? t('check.offlineOk') : t('check.offlineNo') };
}
