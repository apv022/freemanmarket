// Everything around the counter, on the same two phones: a shipped order with an encrypted address, a
// receive-only wallet connection (and the refusal of one that can spend), hostile text in a listing,
// watch-only bitcoin, Monero, backup and restore, small screens, install and signer buttons.
// Wallet answers here come from test/harness/mock-wallets.mjs. phones.mjs does the real Lightning.
//   node more.mjs [out-folder]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { startRelay } from '../ln/stage.mjs';
import { onlyThisMachine } from './fence.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || 'shots');
fs.mkdirSync(out, { recursive: true });
const id = (x) => `[data-testid="${x}"]`;
const results = [];
const problems = [];
const hacked = [];
function assert(ok, why) { if (!ok) throw new Error(why); }

const relay = await startRelay();
const harness = spawn(process.execPath, [path.join(here, '../harness/mock-wallets.mjs')], { env: { ...process.env, TEST_RELAY_URL: relay.url }, stdio: ['ignore', 'pipe', 'inherit'] });
const h = await new Promise((r) => harness.stdout.once('data', (d) => r(JSON.parse(String(d).split('\n')[0]))));
const [chrome, safari] = await Promise.all([chromium.launch(), webkit.launch()]);

async function phone(browser, viewport, extra = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true, ...extra });
  ctx.setDefaultTimeout(9000); await onlyThisMachine(ctx);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(e.message));
  p.on('dialog', (d) => { hacked.push(d.message()); d.dismiss(); });
  return p;
}
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`ok   ${name}`); } catch (err) {
    results.push({ name, ok: false, note: err.message.split('\n')[0] });
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 3).join(' ')}`);
    await seller.screenshot({ path: path.join(out, `fail-more-${results.length}-seller.png`) }).catch(() => {});
    await buyer.screenshot({ path: path.join(out, `fail-more-${results.length}-buyer.png`) }).catch(() => {});
    await seller.locator(id('paid-next')).click({ timeout: 800 }).catch(() => {});
  }
}
const go = (p, hash) => p.goto(`${h.appUrl}${hash}`);
const paidOn = (p) => p.locator(`#paid-overlay:not(.hidden) ${id('paid-title')}`).waitFor();

const seller = await phone(chrome, { width: 412, height: 785 });
const buyer = await phone(safari, { width: 393, height: 659 });
const EVIL = 'Oak Book <img src=x onerror="alert(999)">';

try {
  await step('a wallet connection that can spend is refused, a receive-only one works', async () => {
    await go(seller, '#/inperson');
    await seller.click(id('acct-none'));
    await seller.fill(id('setup-name'), 'APV');
    await seller.click(id('setup-name-go'));
    await seller.waitForSelector(id('lud16-input'));
    await go(seller, '#/wallets');
    await seller.click('[data-fold=nwc] summary');
    await seller.fill(id('nwc-input'), h.spendNwcUri);
    await seller.click(id('connect-nwc-btn'));
    await seller.locator(id('nwc-status'), { hasText: 'pay_invoice' }).waitFor();
    await seller.fill(id('nwc-input'), h.recvNwcUri);
    await seller.click(id('connect-nwc-btn'));
    await seller.locator(id('nwc-status'), { hasText: 'only receive' }).waitFor();
  });
  await step('a counter sale over the wallet connection', async () => {
    await go(seller, '#/inperson');
    await seller.click(id('setup-item-go'));
    const code = seller.locator(id('inperson-qr-stage'));
    await code.waitFor();
    await go(buyer, `#p/${await code.getAttribute('data-link')}`);
    await buyer.waitForSelector(id('pay-btn'));
    await seller.locator('[data-state=opened]').waitFor();
    await buyer.waitForTimeout(600);
    await fetch(`${h.baseUrl}/api/nwc/pay`, { method: 'POST', body: JSON.stringify({ paymentHash: await seller.evaluate(() => window.__FREEMAN_APP__.till.current().id) }) });
    await Promise.all([paidOn(seller), paidOn(buyer)]); // this buyer learns it from the seller's private note
    await seller.click(id('paid-next'));
  });
  await step('private keys are refused, a watch-only key is checked first', async () => {
    await go(seller, '#/wallets');
    await seller.click('[data-fold=btc] summary');
    await seller.fill(id('btc-xpub-input'), 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi');
    await seller.click(id('preview-btc-btn'));
    await seller.locator(id('btc-status'), { hasText: 'REFUSED' }).waitFor();
    await seller.fill(id('btc-xpub-input'), 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs');
    await seller.click(id('preview-btc-btn'));
    assert(await seller.locator(id('btc-first-addr')).textContent() === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'wrong first address');
    await seller.click('[data-fold=xmr] summary');
    await seller.click(id('load-xmr-btn'));
    await seller.fill(id('xmr-subaddr-input'), `88${'A'.repeat(93)}`);
    await seller.click(id('save-xmr-btn'));
    await seller.locator('[data-fold=xmr] summary .pill').waitFor();
  });
  await step('a shipped order, start to finish, with hostile text in the title', async () => {
    await go(seller, '#/sell');
    await seller.fill(id('sell-title'), EVIL);
    await seller.fill(id('sell-price'), '1000');
    await seller.click(id('sell-delivery'));
    await seller.click('[role=option][data-value=shipping]');
    await seller.fill(id('sell-area'), 'Surrey, BC');
    await seller.fill(id('sell-terms'), 'Ships in 2 days. 14-day return.');
    await seller.click(id('publish-listing-btn'));
    await seller.waitForSelector(id('listing-live-panel'));
    await go(buyer, '#/');
    await buyer.locator(id('listing-card'), { hasText: 'Oak Book' }).first().click();
    assert(await buyer.locator(id('item-title')).textContent() === EVIL, 'title');
    await buyer.click(id('ask-seller-btn'));
    await buyer.click(id('ask-send'));
    await buyer.waitForSelector(id('order-detail'));
    await go(seller, '#/orders');
    await seller.locator('a', { hasText: 'Oak Book' }).first().click();
    await seller.click(id('accept-order-btn'));
    // The seller's yes comes in two messages, and the buttons are drawn again when the second lands. Nobody types this fast.
    await buyer.waitForFunction(() => [...window.__FREEMAN_APP__.orders.values()].some((o) => o.paymentRequest));
    await buyer.waitForTimeout(500);
    await buyer.fill(id('shipping-address-input'), 'Fictional Buyer, 100 Test Way, Surrey BC');
    await buyer.click(id('send-address-btn'));
    await seller.waitForSelector(id('shipping-address-box'));
    await seller.waitForSelector(id('seller-manual-paid-btn'));
    await buyer.waitForSelector(id('order-pay'));
    await seller.click(id('seller-manual-paid-btn'));
    await seller.locator(id('paid-next')).click().catch(() => {});
    await go(seller, '#/orders');
    await seller.locator('a', { hasText: 'Oak Book' }).first().click();
    await seller.fill(id('tracking-input'), 'CP-TEST-12345');
    await seller.click(id('handoff-btn'));
    await seller.click(id('erase-address-btn'));
    await seller.locator(id('shipping-address-box')).waitFor({ state: 'detached' });
    await buyer.click(id('paid-done'));
    await buyer.click(id('confirm-received-btn'));
    await buyer.click(id('note-fold'));
    await buyer.fill(id('buyer-note-input'), 'Arrived cleanly.');
    await buyer.click(id('submit-note-btn'));
    assert(!hacked.length, `script ran: ${hacked}`);
  });
  await step('backup made on one phone opens on another', async () => {
    await go(seller, '#/identity');
    await seller.fill(id('backup-pass-input'), 'pen-party-backup-2026');
    await seller.click(id('export-backup-btn'));
    const backup = await seller.locator(`${id('exported-ncryptsec')} code`).textContent({ timeout: 30000 });
    assert(backup.startsWith('ncryptsec1'), 'backup');
    const other = await phone(chrome, { width: 360, height: 800 });
    await go(other, '#/identity');
    await other.click(id('acct-have'));
    await other.click(`${id('restore-panel')} > summary`);
    await other.fill(id('nsec-input'), backup);
    await other.fill(id('nsec-pass-input'), 'pen-party-backup-2026');
    await other.click(id('import-secret-btn'));
    await other.waitForSelector(id('account'), { timeout: 20000 });
    await go(other, '#/');
    await other.locator(id('listing-card'), { hasText: 'Pen' }).first().waitFor();
    await go(other, '#/identity');
    await other.evaluate(() => { const e = new Event('beforeinstallprompt'); e.prompt = () => {}; e.userChoice = Promise.resolve({}); window.dispatchEvent(e); });
    assert(await other.locator(id('install-pwa-btn')).isVisible(), 'install button');
    await other.context().close();
  });
  await step('nothing spills off a 320 px screen, menu works from the keyboard', async () => {
    const small = await phone(safari, { width: 320, height: 568 });
    for (const r of ['#/', '#/sell', '#/inperson', '#/wallets', '#/identity', '#/orders', '#/listings', '#/settings', '#/relays', '#/move', `#p/${await seller.evaluate(() => [...window.__FREEMAN_APP__.till.sales.values()][0].payload)}`]) {
      await go(small, r);
      await small.waitForTimeout(250);
      const wide = await small.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(wide <= 0, `${r} is ${wide}px too wide`);
    }
    await go(small, '#/');
    await small.locator('#menu-toggle').click();
    await small.locator('#appearance input[value=dark]').check({ force: true });
    assert(await small.evaluate(() => document.documentElement.dataset.theme) === 'dark', 'theme');
    await small.keyboard.press('Escape');
    assert(await small.locator('#menu-toggle').getAttribute('aria-expanded') === 'false', 'menu stayed open');
    await small.context().close();
  });
  await step('no script errors', async () => { assert(!problems.length, [...new Set(problems)].join(' | ')); });
} finally {
  await Promise.all([chrome.close(), safari.close()]);
  harness.kill();
  await relay.kill();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} passed`);
process.exit(failed.length ? 1 : 0);
