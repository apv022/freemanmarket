// Ordering from an item's page with a wallet address: a stranger's iPhone, a Pixel selling, and a computer. The wallet
// server holds no money. Real Lightning is in phones.mjs; every way this can go wrong is in ../e2e/orders.test.mjs.
//   node orders.mjs [out-folder]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { startRelay, serveSite } from '../ln/stage.mjs';
import { startFakeWallet } from '../harness/fake-wallet.mjs';
import { onlyThisMachine } from './fence.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || 'shots');
fs.mkdirSync(out, { recursive: true });
const id = (x) => `[data-testid="${x}"]`;
const results = [];
const problems = [];
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const [relay, wallet, site, chrome, safari] = await Promise.all([startRelay(), startFakeWallet(), serveSite(path.resolve(here, '../../dist')), chromium.launch(), webkit.launch()]);
const base = `${site.url}?relays=${encodeURIComponent(relay.url)}`;
async function open(browser, width, height, phone = true) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone });
  ctx.setDefaultTimeout(9000);
  await onlyThisMachine(ctx);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(e.message));
  return p;
}
const go = (p, hash) => (p.url() === `${base}${hash}` ? p.reload() : p.goto(`${base}${hash}`));
const shot = (p, name, full = false) => p.waitForTimeout(280).then(() => p.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled', fullPage: full }));
async function until(fn, why) { for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 120)); } throw new Error(why); }
async function step(name, fn) {
  try { await fn(); results.push(true); console.log(`ok   ${name}`); } catch (err) {
    results.push(false);
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 3).join(' ')}`);
    for (const [i, ctx] of [...chrome.contexts(), ...safari.contexts()].entries()) for (const p of ctx.pages()) await p.screenshot({ path: path.join(out, `fail-orders-${results.length}-${i}.png`) }).catch(() => {});
  }
}
const state = (p, s) => p.locator(`${id('order-state-pill')}[data-state=${s}]`).waitFor();
const spills = (p) => p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);

const seller = await open(chrome, 412, 785);
const buyer = await open(safari, 393, 659);
const desk = await open(chrome, 1200, 860, false);
async function list(title, price, delivery, extra = async () => {}) {
  await go(seller, '#/');
  await go(seller, '#/sell');
  await seller.fill(id('sell-title'), title);
  await seller.fill(id('sell-price'), price);
  await seller.click(id('sell-delivery'));
  await seller.click(`[role=option][data-value=${delivery}]`);
  await extra();
  await seller.click(id('publish-listing-btn'));
  await seller.waitForSelector(id('listing-live-panel'));
}
let mail = '';
try {
  await step('the seller sets up and lists two things', async () => {
    await go(seller, '#/inperson');
    await seller.click(id('acct-none'));
    await seller.fill(id('setup-name'), 'APV');
    await seller.click(id('setup-name-go'));
    await seller.waitForSelector(id('lud16-input'));
    await seller.evaluate((a) => { const app = window.__FREEMAN_APP__; app.wallets.lud16 = a; return app.persistWallets(); }, wallet.address('apv'));
    await list('Leather notebook', '12000', 'shipping', async () => {
      await seller.fill(id('sell-ship-cost'), '3000');
      await seller.fill(id('sell-area'), 'Surrey, BC');
      await seller.fill(id('sell-terms'), 'Ships in 2 days, anywhere in Canada.');
      await seller.setInputFiles(id('photo-input'), path.join(here, 'pen.jpg'));
      await seller.locator(id('sell-ship-cost')).scrollIntoViewIfNeeded();
      await shot(seller, 'order-0-listing');
    });
    await list('Desk fan', '4000', 'pickup');
    await go(seller, '#/');
  });

  await step('a stranger asks, with no account, and sees what the total is', async () => {
    await go(buyer, '#/');
    await buyer.locator(id('listing-card'), { hasText: 'Leather notebook' }).click();
    await buyer.locator(id('item-shipping'), { hasText: '3,000' }).waitFor();
    await buyer.click(id('ask-seller-btn'));
    // On a slow connection the seller's name lands while they're already typing. It changes everywhere, and their words stay.
    const swap = (name) => buyer.evaluate((n) => {
      const a = window.__FREEMAN_APP__;
      const [pk] = [...a.listings.values()].filter((l) => l.title === 'Leather notebook').map((l) => l.pubkey);
      if (n) a.profiles.set(pk, window.__kept); else { window.__kept = a.profiles.get(pk); a.profiles.delete(pk); }
      a.notify('profile');
    }, name);
    const page = () => buyer.locator('#main').innerText();
    await buyer.getByText('You pay APV directly').waitFor();
    await swap('');
    await buyer.getByText('You pay the seller directly').waitFor();
    await buyer.fill(id('ask-text'), 'half a thought');
    await swap('back');
    await buyer.getByText('You pay APV directly').waitFor();
    assert(!/the seller answers|to the seller/i.test(await page()), 'the old name stayed somewhere');
    assert(await buyer.locator(id('ask-text')).inputValue() === 'half a thought', 'their words were lost');
    assert(await buyer.locator(id('ask-text')).evaluate((n) => n === document.activeElement), 'the keyboard closed');
    await buyer.fill(id('ask-text'), 'Hi, I’d like to buy this. Is it still available?');
    await buyer.locator(id('ask-send')).scrollIntoViewIfNeeded();
    await shot(buyer, 'order-1-ask');
    await buyer.click(id('ask-send'));
    await buyer.waitForSelector(id('order-detail'));
    await state(buyer, 'requested');
    assert(/15,000/.test(await buyer.locator('.order-head').innerText()), 'total');
    await shot(buyer, 'order-2-asked');
    assert(!await spills(buyer), 'spills off the side');
  });

  await step('the seller is told, wherever they are in the app, and says yes', async () => {
    await seller.locator('#news-bar', { hasText: 'Leather notebook' }).waitFor();
    assert(await seller.locator(id('orders-count')).textContent().then((x) => x.startsWith('1')), 'no count');
    assert((await seller.title()).startsWith('(1)'), 'the tab doesn’t say');
    await shot(seller, 'order-3-news');
    await seller.click('#news-bar a');
    await state(seller, 'requested');
    await shot(seller, 'order-4-answer');
    await seller.click(id('accept-order-btn'));
    await state(seller, 'payment_requested');
    await until(async () => await seller.locator(id('orders-count')).count() === 0, 'the count stays');
  });

  await step('the buyer gives an address and pays, both turn green', async () => {
    await state(buyer, 'payment_requested');
    await buyer.fill(id('shipping-address-input'), 'Sam Example\n12 Test Street\nBurnaby BC');
    await shot(buyer, 'order-5-address');
    await buyer.click(id('send-address-btn'));
    const pay = buyer.locator(id('order-pay'));
    await pay.waitFor();
    assert(/15,000/.test(await pay.innerText()), await pay.innerText());
    await shot(buyer, 'order-6-pay');
    wallet.pay((await pay.getAttribute('href')).replace('lightning:', ''));
    await Promise.all([seller, buyer].map((p) => p.locator(`#paid-overlay:not(.hidden) ${id('paid-title')}`).waitFor({ timeout: 15000 })));
    await shot(buyer, 'order-7-paid');
    await buyer.click(id('paid-done'));
    await seller.click(id('paid-next'));
  });

  await step('sent, arrived, done', async () => {
    await go(seller, '#/orders');
    await shot(seller, 'order-8-list');
    await seller.locator(id('order-row'), { hasText: 'Leather notebook' }).click();
    await seller.locator(id('shipping-address-box'), { hasText: '12 Test Street' }).waitFor();
    await shot(seller, 'order-9-send');
    await seller.fill(id('tracking-input'), 'CP 123 456');
    await seller.click(id('handoff-btn'));
    await buyer.locator(id('tracking'), { hasText: 'CP 123 456' }).waitFor();
    await shot(buyer, 'order-10-on-its-way');
    await buyer.click(id('confirm-received-btn'));
    await Promise.all([state(buyer, 'completed'), state(seller, 'completed')]);
  });

  await step('a buyer at a computer meets the seller: talk first, pay when there, with a QR', async () => {
    await go(desk, '#/');
    await desk.locator(id('listing-card'), { hasText: 'Desk fan' }).click();
    await desk.click(id('ask-seller-btn'));
    await desk.click(id('ask-send'));
    await state(desk, 'requested');
    await seller.click('#news-bar a');
    await seller.locator('.order-head h1', { hasText: 'Desk fan' }).waitFor();
    await seller.fill(id('chat-input'), 'Yes! Saturday at 2, outside the library?');
    await seller.click(id('chat-send-btn'));
    await desk.locator('.bubble', { hasText: 'Saturday' }).waitFor();
    await seller.click(id('accept-order-btn'));
    await state(desk, 'accepted');
    await desk.fill(id('chat-input'), 'half a sent'); // something new must not wipe what's being typed
    await seller.fill(id('chat-input'), 'I have a red hat');
    await seller.click(id('chat-send-btn'));
    await desk.locator('.bubble', { hasText: 'red hat' }).waitFor();
    assert(await desk.inputValue(id('chat-input')) === 'half a sent', 'typing was lost');
    await desk.click(id('get-invoice-btn'));
    await desk.waitForSelector(id('order-pay'));
    await desk.getByRole('button', { name: 'Show as QR' }).click();
    await shot(desk, 'order-11-computer', true);
    wallet.pay((await desk.locator(id('order-pay')).getAttribute('href')).replace('lightning:', ''));
    await desk.locator(`#paid-overlay:not(.hidden) ${id('paid-title')}`).waitFor({ timeout: 15000 });
    await desk.click(id('paid-done'));
    mail = await desk.evaluate(() => { const a = window.__FREEMAN_APP__; return a.orderLink([...a.orders.values()][0]); });
  });

  await step('the private link opens the order on another phone', async () => {
    const other = await open(chrome, 320, 640);
    await other.goto(`${base}${mail.slice(mail.indexOf('#'))}`);
    await other.locator(id('order-state-pill')).waitFor();
    await other.locator('.bubble', { hasText: 'red hat' }).waitFor();
    await other.getByText('From APV').waitFor(); // it has never seen this seller, so it has to go and ask
    assert(!await spills(other), 'spills off a small screen');
    await shot(other, 'order-12-other-phone', true);
  });

  await step('no script errors', async () => { assert(!problems.length, [...new Set(problems)].join(' | ')); });
} finally {
  await Promise.all([chrome.close(), safari.close()]);
  await Promise.all([relay.kill(), site.stop(), wallet.stop()]);
}
console.log(`\n${results.filter(Boolean).length} of ${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
