// A small shop with a real catalog, next to somebody selling one thing.
//   node shops.mjs [out-folder]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { startRelay, serveSite } from '../ln/stage.mjs';
import { onlyThisMachine } from './fence.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || 'shots');
fs.mkdirSync(out, { recursive: true });
const id = (x) => `[data-testid="${x}"]`;
const results = [];
const problems = [];
const assert = (ok, why) => { if (!ok) throw new Error(why); };

const relay = await startRelay();
const site = await serveSite(path.resolve(here, '../../dist'));
const base = `${site.url}?relays=${encodeURIComponent(relay.url)}&rehearsal=1`;
const [chrome, safari] = await Promise.all([chromium.launch(), webkit.launch()]);
const PIXEL = { viewport: { width: 412, height: 785 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const IPHONE = { viewport: { width: 393, height: 659 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESK = { viewport: { width: 1200, height: 860 } };
async function open(browser, opts) {
  const ctx = await browser.newContext(opts);
  ctx.setDefaultTimeout(9000);
  await onlyThisMachine(ctx);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(e.message));
  return p;
}
const go = (p, hash) => (p.url() === `${base}${hash}` ? p.reload() : p.goto(`${base}${hash}`));
const shot = (p, name, fullPage = false) => p.waitForTimeout(260).then(() => p.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled', fullPage }));
const spills = (p) => p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
async function until(fn, why) { for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 120)); } throw new Error(why); }
async function step(name, fn) {
  try { await fn(); results.push(true); console.log(`ok   ${name}`); } catch (err) {
    results.push(false);
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 3).join(' ')}`);
    for (const [i, ctx] of [...chrome.contexts(), ...safari.contexts()].entries()) for (const p of ctx.pages()) await p.screenshot({ path: path.join(out, `fail-shops-${results.length}-${i}.png`) }).catch(() => {});
  }
}
async function newSeller(p, name) {
  await go(p, '#/identity/add');
  await p.click(id('acct-none'));
  await p.fill(id('setup-name'), name);
  await p.click(id('setup-name-go'));
  await until(async () => (await p.evaluate(() => window.__FREEMAN_APP__.identity.getActiveRecord()?.name)) === name, `${name} was not made`);
}
const stockOf = (p, title) => p.evaluate((t) => [...window.__FREEMAN_APP__.listings.values()].find((l) => l.title === t)?.quantity, title);

const pixel = await open(chrome, PIXEL);
const small = await open(chrome, PIXEL);
const iphone = await open(safari, IPHONE);
const desk = await open(chrome, DESK);
try {
  await step('one person, one thing: nothing extra in the way', async () => {
    await newSeller(small, 'Dana');
    await go(small, '#/sell');
    await small.fill(id('sell-title'), 'Old bike');
    await small.fill(id('sell-price'), '90000');
    await small.click(id('publish-listing-btn'));
    await small.waitForSelector(id('listing-live-panel'));
    await go(small, '#/listings');
    await small.waitForSelector(id('my-listing'));
    for (const x of ['mine-search', 'manage-listing', 'stock']) assert(await small.locator(id(x)).count() === 0, `${x} shows for a single item`);
    assert(await small.locator(id('mark-sold')).isVisible(), 'mark sold is hidden');
    await shot(small, 'shops-1-one-item');
  });

  await step('add another keeps how it is sold, not what it is', async () => {
    await newSeller(pixel, 'Mira’s mugs');
    await go(pixel, '#/sell');
    await pixel.fill(id('sell-title'), 'Mug 0, blue');
    await pixel.fill(id('sell-price'), '12000');
    await pixel.click(id('sell-delivery'));
    await pixel.getByRole('option', { name: 'Shipping' }).click();
    await pixel.fill(id('sell-area'), 'Surrey, BC');
    await pixel.fill(id('sell-ship-cost'), '3000');
    await pixel.fill(id('sell-terms'), 'Ships in 2 days, anywhere in Canada.');
    await pixel.click(id('publish-listing-btn'));
    await pixel.waitForSelector(id('listing-live-panel'));
    await pixel.click(id('add-next'));
    await pixel.waitForSelector(id('sell-title'));
    assert(await pixel.inputValue(id('sell-title')) === '' && await pixel.inputValue(id('sell-price')) === '', 'name or price was carried over');
    assert(await pixel.inputValue(id('sell-ship-cost')) === '3000' && /Surrey/.test(await pixel.inputValue(id('sell-area'))), 'shipping or area was lost');
    assert(/2 days/.test(await pixel.inputValue(id('sell-terms'))), 'the shipping words were lost');
    await shot(pixel, 'shops-2-add-another');
    await pixel.fill(id('sell-title'), 'Mug 1, green');
    await pixel.fill(id('sell-price'), '13000');
    await pixel.click(id('publish-listing-btn'));
    await pixel.waitForSelector(id('listing-live-panel'));
  });

  await step('a copy is a listing of its own', async () => {
    await go(pixel, '#/listings');
    await pixel.locator(id('my-listing'), { hasText: 'Mug 1, green' }).locator(id('copy-listing')).click();
    await pixel.waitForSelector(id('sell-title'));
    assert(await pixel.inputValue(id('sell-title')) === 'Mug 1, green' && await pixel.inputValue(id('sell-price')) === '13000', 'the copy is empty');
    await pixel.fill(id('sell-title'), 'Mug 2, red');
    await pixel.click(id('publish-listing-btn'));
    await pixel.waitForSelector(id('listing-live-panel'));
    const n = await pixel.evaluate(() => window.__FREEMAN_APP__.myListings().length);
    assert(n === 3, `three expected, ${n} there: the copy replaced its original`);
  });

  await step('forty five things: fold, search, and one tap for stock', async () => {
    await pixel.evaluate(async () => {
      const a = window.__FREEMAN_APP__;
      for (let i = 3; i < 45; i++) await a.publishListing({ title: `Mug ${i}, ${['blue', 'green', 'red'][i % 3]}`, price: String(12000 + i * 100), currency: 'SATS', quantity: 5, delivery: 'shipping', shippingCost: '3000', terms: 'Ships in 2 days.', location: 'Surrey, BC', category: 'home', condition: 'new', accepts: ['lightning'] });
    });
    await go(pixel, '#/listings');
    await until(async () => (await pixel.locator(id('my-listing')).count()) === 40, 'forty at a time');
    await shot(pixel, 'shops-3-my-listings');
    await pixel.fill(id('mine-search'), 'mug 17');
    await until(async () => (await pixel.locator(id('my-listing')).count()) === 1, 'the search');
    await pixel.click(id('manage-listing'));
    for (let i = 0; i < 3; i++) await pixel.click(id('stock-more'));
    await pixel.click(id('stock-less'));
    assert(await pixel.locator(id('stock-count')).innerText() === '7', 'the count on screen');
    await shot(pixel, 'shops-4-stock');
    await until(async () => (await stockOf(pixel, 'Mug 17, red')) === 7, 'the stock was not saved');
    assert(await pixel.inputValue(id('mine-search')) === 'mug 17', 'the search was lost');
    await pixel.fill(id('mine-search'), '');
    assert(!/Mug 17/.test(await pixel.locator(id('my-listing')).first().innerText()), 'changing the count moved it to the top');
    await pixel.fill(id('mine-search'), 'mug 17');
    await pixel.click(id('mine-gone'));
    await until(async () => (await pixel.locator(id('my-listing')).count()) === 0, 'sold ones only');
    assert(!await spills(pixel), 'spills off the side');
  });

  await step('leaving the page right after a tap still saves it', async () => {
    await go(pixel, '#/listings');
    await pixel.fill(id('mine-search'), 'mug 20');
    await until(async () => (await pixel.locator(id('my-listing')).count()) === 1, 'the search');
    await pixel.click(id('manage-listing'));
    await pixel.click(id('stock-less'));
    await pixel.evaluate(() => { location.hash = '#/orders'; });
    await until(async () => (await stockOf(pixel, 'Mug 20, red')) === 4, 'the tap was lost');
  });

  await step('the front page: a big shop takes four places, and the bike is still there', async () => {
    await go(iphone, '#/');
    await iphone.locator(id('shop-card')).waitFor();
    await until(async () => (await iphone.locator(`${id('browse-grid')} ${id('listing-card')}`).count()) === 4, 'three mugs and a bike');
    assert(await iphone.locator(id('listing-card'), { hasText: 'Old bike' }).count() === 1, 'the bike was pushed out');
    await until(async () => /Mira’s mugs/.test(await iphone.locator(id('shop-card')).innerText()), 'whose shop?');
    await iphone.locator(id('shop-card')).scrollIntoViewIfNeeded();
    await shot(iphone, 'shops-5-front-page');
    await iphone.getByPlaceholder('Search items').fill('mug');
    await until(async () => (await iphone.locator(id('listing-card')).count()) > 40, 'a search shows everything');
    assert(await iphone.locator(id('shop-card')).count() === 0, 'a search still folds the shop');
  });

  let link = '';
  const npub = await pixel.evaluate(() => window.__FREEMAN_APP__.identity.getActiveRecord().npub);
  await step('the shop: all of it, a search, and a code to scan', async () => {
    await go(iphone, '#/');
    await iphone.locator(id('shop-card')).click();
    await until(async () => (await iphone.locator(id('listing-card')).count()) === 40, 'forty at first');
    assert(await iphone.locator(id('shop-name')).innerText() === 'Mira’s mugs', 'whose shop');
    await iphone.getByText('45 things for sale').waitFor();
    await shot(iphone, 'shops-6-shop');
    link = await iphone.evaluate(() => location.hash);
    await iphone.fill(id('shop-search'), 'mug red 17');
    await until(async () => (await iphone.locator(id('listing-card')).count()) === 1, 'the search');
    await iphone.fill(id('shop-search'), '');
    await iphone.click(id('shop-more'));
    await until(async () => (await iphone.locator(id('listing-card')).count()) === 45, 'the rest');
    await iphone.click(id('shop-qr'));
    await iphone.locator('.qr-box svg').waitFor();
    await shot(iphone, 'shops-7-code');
    assert(!await spills(iphone), 'spills off the side');
  });

  await step('a shared shop link opens on a computer that has never been here', async () => {
    await go(desk, link);
    await until(async () => (await desk.locator(id('listing-card')).count()) === 40, 'empty shop');
    await shot(desk, 'shops-8-computer');
    await desk.locator(id('listing-card')).first().click();
    await desk.locator(id('more-from')).waitFor();
    await desk.locator(id('seller-link')).click();
    await desk.locator(id('shop-name')).waitFor();
  });

  await step('an item shows what else they sell, below the button that buys it', async () => {
    await go(iphone, link);
    await iphone.fill(id('shop-search'), 'mug 44');
    await iphone.locator(id('listing-card'), { hasText: 'Mug 44' }).click();
    await iphone.locator(id('more-from')).waitFor();
    const [buy, rest] = await Promise.all([iphone.locator(id('ask-seller-btn')).boundingBox(), iphone.locator(id('more-from')).boundingBox()]);
    assert(buy.y < rest.y, 'the shop is above the buy button');
    await iphone.locator(id('more-from')).scrollIntoViewIfNeeded();
    await shot(iphone, 'shops-9-more-from');
  });

  await step('a broken shop link says so', async () => {
    await go(iphone, '#/shop/nprofile1broken');
    await iphone.getByText('That link isn’t complete').waitFor();
    await go(iphone, `#/shop/${npub}`); // the short form, without any relay in it
    await iphone.getByText('45 things for sale').waitFor();
  });

  await step('no script errors', async () => { assert(!problems.length, problems.slice(0, 3).join(' | ')); });
} finally {
  await Promise.all([chrome.close(), safari.close()]);
  await Promise.all([relay.kill(), site.stop()]);
}
console.log(`\n${results.filter(Boolean).length} of ${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
