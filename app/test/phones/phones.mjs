// Two phones and a pen. The seller is a Pixel-sized Chromium, the buyer an iPhone-sized WebKit, the money
// is a real Lightning payment between two regtest nodes, and the buyer's link comes out of the QR code in
// the seller's screenshot, the way a camera would read it.
//   node phones.mjs [out-folder]     (needs FM_BTCD_BIN, FM_LND_BIN and `npx playwright install chromium webkit`)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { startStage, serveSite, startRelay } from '../ln/stage.mjs';
import { onlyThisMachine } from './fence.mjs';
import { finalizeEvent, generateSecretKey } from '../../src/core/crypto.js';
import { buildListingEventTemplate } from '../../src/domain/listing.js';

const out = path.resolve(process.argv[2] || 'shots');
fs.mkdirSync(out, { recursive: true });
const PIXEL = { viewport: { width: 412, height: 785 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, colorScheme: 'light', userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' };
const IPHONE = { viewport: { width: 393, height: 659 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: 'light', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1' };

const results = [];
const problems = [];
let stage;
let chrome;
let safari;
const id = (x) => `[data-testid="${x}"]`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function watch(page, who) {
  page.on('pageerror', (e) => problems.push(`${who}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/WebSocket|ERR_|Failed to load resource|Could not connect|network connection|access control|due to|apply a stylesheet/i.test(m.text())) problems.push(`${who}: ${m.text()}`); });
  return page;
}
async function phone(kind, opts = {}) {
  const ctx = await (kind === 'pixel' ? chrome : safari).newContext({ ...(kind === 'pixel' ? PIXEL : IPHONE), ...opts });
  ctx.setDefaultTimeout(12000);
  await onlyThisMachine(ctx);
  return watch(await ctx.newPage(), kind);
}
const shot = (page, name) => page.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled' });
function assert(ok, why) { if (!ok) throw new Error(why); }

/** Read the QR the way a camera does: from pixels. */
async function scan(page) {
  const png = PNG.sync.read(await page.locator(`${id('inperson-qr-stage')} svg`).screenshot());
  const hit = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  assert(hit, 'the QR on the seller’s screen could not be read');
  return hit.data;
}
/** On this machine the buyer's phone needs to be told where the test relays are. */
const local = (link) => link.replace('#', `?relays=${stage.relays.map((r) => encodeURIComponent(r.url)).join(',')}#`);

async function openShop(page, { name = 'APV', address = stage.wallet.address, title = 'Pen', price = '500' } = {}) {
  await page.goto(`${stage.url}#/inperson`);
  await page.click(id('acct-none'));
  await page.fill(id('setup-name'), name);
  await page.click(id('setup-name-go'));
  await page.fill(id('lud16-input'), address);
  await page.click(id('save-lud16-btn'));
  await page.fill(id('setup-title'), title);
  await page.fill(id('setup-price'), price);
  await page.click(id('setup-item-go'));
  await page.waitForSelector(id('inperson-qr-stage'));
}
const paidOn = (page, ms = 12000) => page.locator(`#paid-overlay:not(.hidden) ${id('paid-title')}`).waitFor({ timeout: ms });
const nextCustomer = async (page) => { await page.click(id('paid-next')); await page.waitForSelector(id('inperson-qr-stage')); };
const invoiceOf = async (page) => (await page.locator(id('pay-btn')).getAttribute('href')).replace('lightning:', '');
/** Tap Pay. No wallet app on this machine, so the link goes nowhere. */
async function tapPay(page) {
  await page.evaluate((sel) => document.querySelector(sel).addEventListener('click', (e) => e.preventDefault()), id('pay-btn'));
  await page.click(id('pay-btn'));
}
/** Other people's shops, straight onto a relay. */
async function post(relay, events) {
  const ws = new WebSocket(relay.url);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  const all = new Promise((ok) => { let n = 0; ws.onmessage = (m) => { if (JSON.parse(m.data)[0] === 'OK' && ++n === events.length) ok(); }; });
  for (const ev of events) ws.send(JSON.stringify(['EVENT', ev]));
  await all;
  ws.close();
}
/** A phone being locked: the page is hidden and its timers stop. */
const lock = (page) => page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
const unlock = (page) => page.evaluate(() => { delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); });

async function step(name, fn) {
  const t = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, ms: Date.now() - t, note: note || '' });
    console.log(`ok   ${name}${note ? `  (${note})` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t, note: err.message.split('\n')[0] });
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 3).join(' ')}`);
    for (const [i, ctx] of [...chrome.contexts(), ...safari.contexts()].entries()) for (const p of ctx.pages()) await p.screenshot({ path: path.join(out, `fail-${results.length}-${i}.png`) }).catch(() => {});
    // leave the table clean for the next one
    Object.assign(stage.wallet.faults, { down: false, hang: false });
    await seller.locator(id('paid-next')).click({ timeout: 800 }).catch(() => {});
  }
}

[stage, chrome, safari] = await Promise.all([startStage(), chromium.launch(), webkit.launch()]);
const seller = await phone('pixel');
let link = '';

try {
  await step('first-time setup, by thumb', async () => {
    await seller.goto(`${stage.url}#/`);
    await seller.waitForSelector(id('hero-sell'));
    await shot(seller, 'seller-0-front-page');
    const t = Date.now();
    await seller.click(id('hero-sell'));
    await seller.waitForSelector(id('acct-have'));
    await shot(seller, 'seller-1-name');
    await seller.click(id('acct-none'));
    await seller.fill(id('setup-name'), 'APV');
    await seller.click(id('setup-name-go'));
    await seller.waitForSelector(id('lud16-input'));
    await shot(seller, 'seller-2-wallet');
    await seller.fill(id('lud16-input'), stage.wallet.address);
    await seller.click(id('save-lud16-btn'));
    await seller.waitForSelector(id('setup-title'));
    await seller.setInputFiles(id('photo-input'), path.join(path.dirname(fileURLToPath(import.meta.url)), 'pen.jpg'));
    await seller.waitForSelector('.photo-grid img');
    await shot(seller, 'seller-3-item');
    await seller.click(id('setup-item-go'));
    await seller.waitForSelector(id('inperson-qr-stage'), { timeout: 20000 });
    await sleep(3400); // toast gone
    await shot(seller, 'seller-4-counter');
    return `${((Date.now() - t - 3400) / 1000).toFixed(1)} s from Start selling to a live code`;
  });

  await step('check everything', async () => {
    await seller.click(id('run-readiness-btn'));
    await seller.waitForSelector(id('readiness-summary'), { timeout: 20000 });
    await seller.locator(id('readiness-summary')).scrollIntoViewIfNeeded();
    await shot(seller, 'seller-5-check');
    const text = await seller.locator(id('readiness-summary')).innerText();
    assert(await seller.locator(id('readiness-summary')).getAttribute('data-ok') === 'true', text);
    assert(/confirm payment by itself/.test(text), text);
    assert(/3 of 3 work/.test(text), text);
    await seller.evaluate(() => window.scrollTo(0, 0));
  });

  await step('the pen sale', async () => {
    link = await scan(seller);
    assert(link.startsWith(`${stage.site.url}#p/`), link.slice(0, 80));
    const buyer = await phone('iphone');
    const t0 = Date.now();
    await buyer.goto(local(link));
    await buyer.waitForSelector(id('pay-btn'));
    const opened = Date.now() - t0;
    assert(/^500 sats$/.test((await buyer.locator(id('item-price')).innerText()).trim()), 'price');
    await seller.locator('[data-state=opened]').waitFor();
    await buyer.locator('.sale-photo.real').waitFor();
    await shot(buyer, 'buyer-1-pay');
    await shot(seller, 'seller-6-someone-looking');
    await tapPay(buyer);
    await seller.locator('[data-state=paying]').waitFor();
    await shot(seller, 'seller-7-paying');
    await buyer.locator(`${id('wallet-help')}[open]`).waitFor();
    await shot(buyer, 'buyer-2-no-wallet-opened');
    assert(await seller.locator('#paid-overlay.hidden').count() === 1, 'seller said Paid before any payment');
    const t1 = Date.now();
    const pay = await stage.ln.buyer.pay(await invoiceOf(buyer));
    assert(pay.ok, `payment failed: ${pay.reason}`);
    await Promise.all([paidOn(seller), paidOn(buyer)]);
    const both = Date.now() - t1;
    await sleep(500);
    await Promise.all([shot(seller, 'seller-8-paid'), shot(buyer, 'buyer-3-paid')]);
    await buyer.click('#paid-overlay .btn');
    await shot(buyer, 'buyer-4-receipt');
    await buyer.reload();
    await buyer.waitForSelector(id('receipt'));
    assert(await buyer.locator(id('pay-btn')).count() === 0, 'a paid page offered to pay again');
    await nextCustomer(seller);
    assert(await scan(seller) !== link, 'the next customer got the old code');
    assert(/9 left/.test(await seller.locator(id('stock-left')).innerText()), 'stock');
    await buyer.context().close();
    return `page ready ${opened} ms after the scan, both screens Paid ${both} ms after the wallet started paying`;
  });

  await step('someone else with a photo of the old code gets no bill and no green screen', async () => {
    const late = await phone('iphone');
    await late.goto(local(link));
    await late.waitForSelector(id('checkout-used'));
    assert(await late.locator('#paid-overlay.hidden').count() === 1, 'a stranger got a green screen from an old code');
    await shot(late, 'buyer-8-old-code');
    await late.context().close();
  });

  await step('backup plan: scan from inside a wallet', async () => {
    await seller.click(id('plan-b-btn'));
    await seller.locator(`${id('inperson-qr-stage')}[data-mode=wallet]`).waitFor();
    await shot(seller, 'seller-9-backup-plan');
    const code = await scan(seller);
    assert(/^LIGHTNING:LNBCRT/.test(code), code.slice(0, 30));
    const pay = await stage.ln.buyer.pay(code.slice(10).toLowerCase());
    assert(pay.ok, pay.reason);
    await paidOn(seller);
    await nextCustomer(seller);
    await seller.click(id('plan-a-btn'));
  });

  await step('every relay dies in the middle of a sale', async () => {
    const buyer = await phone('iphone');
    await buyer.goto(local(await scan(seller)));
    await buyer.waitForSelector(id('pay-btn'));
    const ports = stage.relays.map((r) => r.port);
    await Promise.all(stage.relays.map((r) => r.kill()));
    await stage.ln.buyer.pay(await invoiceOf(buyer));
    await Promise.all([paidOn(seller), paidOn(buyer)]);
    await buyer.context().close();
    await nextCustomer(seller);
    const cold = await phone('iphone'); // and a brand-new phone, with no relay in the world
    await cold.goto(local(await scan(seller)));
    await cold.waitForSelector(id('pay-btn'));
    await tapPay(cold);
    await stage.ln.buyer.pay(await invoiceOf(cold));
    await Promise.all([paidOn(seller), paidOn(cold)]);
    await cold.context().close();
    await nextCustomer(seller);
    stage.relays = await Promise.all(ports.map((p) => startRelay(p)));
  });

  await step('the seller’s phone is locked while they pay, then opened', async () => {
    const buyer = await phone('iphone');
    await buyer.goto(local(await scan(seller)));
    await buyer.waitForSelector(id('pay-btn'));
    await lock(seller);
    await seller.context().setOffline(true);
    await stage.ln.buyer.pay(await invoiceOf(buyer));
    await paidOn(buyer);
    await sleep(1500);
    assert(await seller.locator('#paid-overlay.hidden').count() === 1, 'offline phone claimed Paid');
    await seller.context().setOffline(false);
    const t = Date.now();
    await unlock(seller);
    await paidOn(seller);
    const ms = Date.now() - t;
    await buyer.context().close();
    await nextCustomer(seller);
    return `Paid ${ms} ms after unlocking`;
  });

  await step('the browser throws both pages away while they pay', async () => {
    const buyer = await phone('iphone');
    const url = local(await scan(seller));
    await buyer.goto(url);
    const inv = await invoiceOf(buyer);
    await tapPay(buyer);
    await Promise.all([seller.goto('about:blank'), buyer.goto('about:blank')]);
    await stage.ln.buyer.pay(inv);
    await sleep(1200);
    await Promise.all([seller.goto(`${stage.url}#/inperson`), buyer.goto(url)]);
    await Promise.all([paidOn(seller), paidOn(buyer)]);
    await buyer.context().close();
    await nextCustomer(seller);
  });

  await step('the wallet’s server goes down: no false Paid, says so, then catches up', async () => {
    const buyer = await phone('iphone');
    await buyer.goto(local(await scan(seller)));
    const inv = await invoiceOf(buyer);
    await tapPay(buyer);
    stage.wallet.faults.down = true;
    await stage.ln.buyer.pay(inv);
    await seller.locator('[data-state=silent]').waitFor({ timeout: 25000 });
    await shot(seller, 'seller-10-wallet-silent');
    assert(await seller.locator('#paid-overlay.hidden').count() === 1 && await buyer.locator('#paid-overlay.hidden').count() === 1, 'false Paid');
    stage.wallet.faults.down = false;
    await Promise.all([paidOn(seller, 25000), paidOn(buyer, 25000)]);
    await buyer.context().close();
    await nextCustomer(seller);
  });

  await step('marking it by hand asks first and says who decided', async () => {
    const buyer = await phone('iphone');
    await buyer.goto(local(await scan(seller)));
    await buyer.waitForSelector(id('pay-btn'));
    await seller.locator('[data-state=opened]').waitFor();
    await seller.click(id('manual-paid-btn'));
    await seller.waitForSelector(id('manual-ask'));
    await shot(seller, 'seller-11-by-hand');
    await seller.click(id('manual-yes'));
    await Promise.all([paidOn(seller), paidOn(buyer)]);
    assert(/Marked paid/.test(await seller.locator('#paid-overlay').innerText()), 'seller wording');
    assert(/could not check/.test(await buyer.locator('#paid-overlay').innerText()), 'buyer wording');
    await sleep(400);
    await shot(buyer, 'buyer-5-marked-by-hand');
    await buyer.context().close();
    await nextCustomer(seller);
  });

  await step('an old code', async () => {
    const buyer = await phone('iphone');
    await buyer.clock.install();
    await buyer.goto(local(await scan(seller)));
    await buyer.waitForSelector(id('pay-btn'));
    await buyer.clock.fastForward(700_000);
    await buyer.waitForSelector(id('checkout-expired'));
    assert(await buyer.locator(id('pay-btn')).count() === 0, 'expired page still offers Pay');
    await shot(buyer, 'buyer-6-expired');
    await buyer.context().close();
  });

  await step('a tampered code is refused', async () => {
    const url = await scan(seller);
    const at = url.length - 40;
    const bad = await phone('iphone');
    await bad.goto(local(url.slice(0, 160) + (url[160] === 'A' ? 'B' : 'A') + url.slice(161, at) + url.slice(at)));
    await bad.waitForSelector(id('checkout-error'));
    assert(await bad.locator(id('pay-btn')).count() === 0, 'tampered page offers Pay');
    await shot(bad, 'buyer-7-tampered');
    await bad.context().close();
  });

  await step('practice can’t be mistaken for the real thing', async () => {
    const paidBefore = await seller.locator(id('sales-total')).innerText();
    await seller.evaluate(() => { document.querySelector('.counter details').open = true; });
    await seller.click(id('rehearsal-toggle-btn'));
    await seller.locator('.code.practice').waitFor();
    await shot(seller, 'practice-1-seller');
    const buyer = await phone('iphone');
    await buyer.goto(local(await scan(seller)));
    await buyer.waitForSelector(id('rehearsal-banner'));
    await shot(buyer, 'practice-2-buyer');
    await buyer.click(id('pay-btn'));
    await Promise.all([paidOn(seller), paidOn(buyer)]);
    await sleep(300);
    await Promise.all([shot(seller, 'practice-3-seller-paid'), shot(buyer, 'practice-4-buyer-paid')]);
    for (const p of [seller, buyer]) {
      const bg = await p.locator('#paid-overlay').evaluate((n) => getComputedStyle(n).backgroundColor);
      assert(bg === 'rgb(255, 196, 0)', `practice screen is ${bg}`);
      assert(/^Practice/i.test((await p.locator('#paid-overlay').innerText()).trim()), 'practice wording');
    }
    await buyer.context().close();
    await seller.click(id('paid-next'));
    await seller.click(id('rehearsal-toggle-btn'));
    await seller.locator('.code:not(.practice)').waitFor();
    assert(await seller.locator(id('sales-total')).innerText() === paidBefore, 'practice changed the real total');
  });

  await step('sell something yourself, from the Paid screen', async () => {
    const buyer = await phone('iphone');
    await buyer.goto(local(await scan(seller)));
    await buyer.waitForSelector(id('pay-btn'));
    await tapPay(buyer);
    await stage.ln.buyer.pay(await invoiceOf(buyer));
    await paidOn(buyer);
    await paidOn(seller);
    const t = Date.now();
    await buyer.click(id('paid-sell-cta'));
    await buyer.click(id('acct-none'));
    await buyer.fill(id('setup-name'), 'Sam');
    await buyer.click(id('setup-name-go'));
    await buyer.waitForSelector(id('sell-title'));
    await shot(buyer, 'sell-1-form');
    await buyer.fill(id('sell-title'), 'Sticker pack');
    await buyer.fill(id('sell-price'), '2000');
    await buyer.click(id('publish-listing-btn'));
    await buyer.waitForSelector(id('listing-live-panel'));
    await shot(buyer, 'sell-2-live');
    await buyer.click(id('go-counter'));
    await buyer.fill(id('lud16-input'), stage.wallet.address);
    await buyer.click(id('save-lud16-btn'));
    await buyer.waitForSelector(id('inperson-qr-stage'));
    const ms = Date.now() - t;
    await sleep(3400);
    await shot(buyer, 'sell-3-counter');
    await buyer.context().close();
    await nextCustomer(seller);
    return `${(ms / 1000).toFixed(1)} s of machine time, 5 fields`;
  });

  await step('browse, item page, money page, dark mode', async () => {
    await sleep(500);
    await seller.locator('.counter .panel').last().scrollIntoViewIfNeeded();
    await shot(seller, 'seller-12-sales');
    const visitor = await phone('iphone');
    await visitor.goto(stage.url);
    await visitor.locator(id('listing-card')).nth(1).waitFor();
    await visitor.locator(id('listing-card')).first().scrollIntoViewIfNeeded();
    await shot(visitor, 'browse');
    await visitor.locator(id('listing-card'), { hasText: 'Pen' }).first().click();
    await visitor.waitForSelector(id('item-title'));
    await sleep(600);
    await shot(visitor, 'item-page');
    await visitor.context().close();
    await seller.goto(`${stage.url}#/wallets`);
    await seller.waitForSelector(id('ln-panel'));
    await shot(seller, 'getting-paid');
    await seller.goto(`${stage.url}#/inperson`);
    await seller.emulateMedia({ colorScheme: 'dark' });
    await seller.waitForSelector(id('inperson-qr-stage'));
    await shot(seller, 'dark-seller');
    const night = await phone('iphone', { colorScheme: 'dark' });
    await night.goto(local(await scan(seller)));
    await night.waitForSelector(id('pay-btn'));
    await sleep(500);
    await shot(night, 'dark-buyer');
    await night.context().close();
    await seller.emulateMedia({ colorScheme: 'light' });
    await seller.click('#menu-toggle');
    await sleep(200);
    await shot(seller, 'menu');
    await seller.click('#menu-toggle');
  });

  await step('front page: Freeman Market first, the rest of Nostr below, neither lost', async () => {
    const now = Math.floor(Date.now() / 1000);
    const sk = generateSecretKey();
    const strangers = Array.from({ length: 180 }, (_, i) => finalizeEvent({ kind: 30402, created_at: now - i, content: 'A plain NIP-99 listing from another app.', tags: [['d', `s${i}`], ['title', `Hat ${i + 1}`], ['price', '12', 'USD'], ['location', 'Elsewhere'], ['t', 'clothing']] }, sk));
    const ours = ['Pen', 'Sticker pack'].map((title, i) => finalizeEvent(buildListingEventTemplate({ title, price: '500', currency: 'SATS', quantity: 3, condition: 'new', category: 'other', delivery: 'pickup' }, { nowSec: now - 90000 - i }), generateSecretKey()));
    const [busy, quiet, silent] = await Promise.all([startRelay(), startRelay(), startRelay()]);
    try {
      await Promise.all([post(busy, [...strangers, ...ours]), post(quiet, strangers.slice(0, 6))]);
      const home = (r) => `${stage.url.split('?')[0]}?relays=${encodeURIComponent(r.url)}#/`;
      const top = (p) => p.locator(`${id('browse-grid')} ${id('listing-card')}`);
      const below = (p) => p.locator(`${id('browse-more')} ${id('listing-card')}`);
      const p = await phone('iphone');
      await p.goto(home(busy));
      await top(p).nth(1).waitFor(); // two old listings, behind 180 newer ones from other apps
      await below(p).nth(20).waitFor();
      assert((await top(p).allTextContents()).every((x) => /Pen|Sticker/.test(x)), 'a stranger’s listing got into the top');
      assert(!(await below(p).allTextContents()).some((x) => /Pen|Sticker/.test(x)), 'ours is listed twice');
      const [a, b] = [await top(p).last().boundingBox(), await p.locator(`${id('browse-more')} h2`).boundingBox()];
      assert(b.y > a.y + a.height, 'the rest of Nostr is not below');
      await p.locator('h2', { hasText: 'For sale' }).evaluate((n) => { n.scrollIntoView(); scrollBy(0, -80); });
      await shot(p, 'front-1-both');
      await p.fill('input[type=search]', 'hat 7');
      await below(p).first().waitFor();
      assert(await top(p).count() === 0 && !await p.locator(id('browse-empty')).count(), 'search left an empty box on top');
      await p.fill('input[type=search]', 'zeppelin');
      await p.locator(id('browse-empty'), { hasText: 'Nothing matches' }).waitFor();
      await p.fill('input[type=search]', '');
      await below(p).first().click();
      await p.locator(id('item-title'), { hasText: 'Hat' }).waitFor(); // other apps' listings still open
      await p.context().close();
      const q = await phone('pixel');
      await q.goto(home(quiet));
      await q.locator(id('browse-empty'), { hasText: 'Yours could be the first' }).waitFor();
      await below(q).nth(5).waitFor();
      await q.locator('h2', { hasText: 'For sale' }).evaluate((n) => { n.scrollIntoView(); scrollBy(0, -80); });
      await shot(q, 'front-2-none-of-ours');
      await q.goto('about:blank');
      await silent.kill();
      await q.context().close();
      const none = await phone('pixel');
      await none.goto(home(silent));
      await none.locator(id('browse-empty'), { hasText: 'Yours could be the first' }).waitFor(); // never stuck on "looking"
      await none.context().close();
    } finally {
      await Promise.all([busy, quiet, silent].map((r) => r.kill())); // a relay left running would keep the log open for ever
    }
  });

  await step('sold out, then restocked', async () => {
    // Sell whatever is left. How many that is depends on the steps before, and one can lose a count (TASKS.md).
    await seller.evaluate(() => { const a = window.__FREEMAN_APP__; const c = a.inPersonState.listingCoord; const n = a.listings.get(c).quantity; if (n) a.takeFromStock(c, -n); });
    await seller.waitForSelector(id('restock-btn'));
    await shot(seller, 'seller-14-sold-out');
    await seller.click(id('restock-btn'));
    await seller.locator(id('stock-left'), { hasText: '10 left' }).waitFor();
    await seller.waitForSelector(id('inperson-qr-stage'));
  });

  await step('order from the item page while standing there', async () => {
    const buyer = await phone('iphone');
    await buyer.goto(stage.url);
    await buyer.locator(id('listing-card'), { hasText: 'Pen' }).first().click();
    await buyer.click(id('pay-btn'));
    const inv = (await buyer.locator(id('open-wallet-link')).getAttribute('href')).replace('lightning:', '');
    await stage.ln.buyer.pay(inv);
    await Promise.all([paidOn(seller), paidOn(buyer)]);
    await buyer.context().close();
    await nextCustomer(seller);
  });

  await step('reopens with no signal at all', async () => {
    await seller.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await seller.reload();
    await seller.waitForSelector(id('inperson-qr-stage'));
    await seller.context().setOffline(true);
    await seller.reload();
    await seller.waitForSelector('.counter');
    await sleep(1500);
    await shot(seller, 'seller-13-no-signal');
    await seller.context().setOffline(false);
    await seller.waitForSelector(id('inperson-qr-stage'), { timeout: 25000 });
  });

  await step('works from a subfolder too', async () => {
    const sub = await serveSite(path.resolve('../../dist'), '/freeman/');
    const p = await phone('pixel');
    await p.goto(`${sub.url}?relays=${encodeURIComponent(stage.relays[0].url)}#/inperson`);
    await p.waitForSelector(id('acct-have'));
    assert(await p.locator('.setup-art').evaluate((n) => n.complete && n.naturalWidth > 0), 'picture did not load');
    await p.context().close();
    await sub.stop();
  });

  await step('no script errors on either phone', async () => { assert(!problems.length, [...new Set(problems)].join(' | ')); });
} finally {
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ results, problems }, null, 2));
  await Promise.all([chrome.close(), safari.close()]);
  await stage.stop();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} passed`);
process.exit(failed.length ? 1 : 0);
