// The same walk through an older build, for before-and-after pictures. Never fails the run.
//   node before.mjs <old app/dist> <out-folder>
import fs from 'node:fs';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { startStage } from '../ln/stage.mjs';
import { onlyThisMachine } from './fence.mjs';

const out = path.resolve(process.argv[3]);
fs.mkdirSync(out, { recursive: true });
const id = (x) => `[data-testid="${x}"]`;
const stage = await startStage({ dist: path.resolve(process.argv[2]) });
const [chrome, safari] = await Promise.all([chromium.launch(), webkit.launch()]);
const base = { deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const open = async (b, viewport) => { const c = await b.newContext({ ...base, viewport }); c.setDefaultTimeout(9000); await onlyThisMachine(c); return c.newPage(); };
const seller = await open(chrome, { width: 412, height: 785 });
const buyer = await open(safari, { width: 393, height: 659 });
const log = [];
const shot = (p, n) => p.screenshot({ path: path.join(out, `${n}.png`) });
const step = async (n, fn) => { const t = Date.now(); try { await fn(); log.push(`${n}: ${Date.now() - t} ms`); } catch (e) { log.push(`${n}: ${e.message.split('\n')[0]}`); } };
try {
  await step('front page', async () => { await seller.goto(stage.url); await seller.waitForTimeout(900); await shot(seller, 'seller-0-front-page'); });
  await step('account', async () => { await seller.goto(`${stage.url}#/identity`); await seller.fill(id('new-seller-name'), 'APV'); await shot(seller, 'seller-1-name'); await seller.click(id('create-seller-btn')); await seller.waitForTimeout(1500); });
  await step('wallet', async () => { await seller.goto(`${stage.url}#/wallets`); await shot(seller, 'seller-2-wallet'); await seller.fill(id('lud16-input'), stage.wallet.address); await seller.click(id('save-lud16-btn')); await seller.waitForTimeout(1500); });
  await step('counter', async () => { await seller.goto(`${stage.url}#/inperson`); await seller.waitForTimeout(500); await seller.click(id('quick-pen-btn')); await seller.waitForSelector(id('inperson-qr-stage')); await seller.waitForTimeout(3500); await shot(seller, 'seller-4-counter'); });
  let link = '';
  await step('buyer page', async () => {
    link = await seller.evaluate(() => { const a = window.__FREEMAN_APP__; const l = a.listings.get(a.inPersonState.listingCoord); return `${location.href.split('#')[0]}#item/${encodeURIComponent(l.coord)}`; });
    await buyer.goto(link); await buyer.waitForSelector(id('pay-btn')); await shot(buyer, 'buyer-1-pay');
  });
  await step('buyer invoice', async () => { await buyer.click(id('pay-btn')); await buyer.waitForSelector(id('open-wallet-link')); await buyer.locator(id('open-wallet-link')).scrollIntoViewIfNeeded(); await shot(buyer, 'buyer-2-invoice'); });
  await step('paid', async () => {
    const inv = (await buyer.locator(id('open-wallet-link')).getAttribute('href')).replace('lightning:', '');
    await stage.ln.buyer.pay(inv);
    await Promise.all([seller, buyer].map((p) => p.locator('#paid-overlay:not(.hidden)').waitFor()));
    await seller.waitForTimeout(400);
    await shot(seller, 'seller-8-paid'); await shot(buyer, 'buyer-3-paid');
  });
  await step('practice', async () => { await seller.reload(); await seller.click(id('rehearsal-toggle-btn')); await seller.waitForTimeout(400); await seller.evaluate(() => scrollTo(0, 0)); await shot(seller, 'practice-1-seller'); });
} finally {
  fs.writeFileSync(path.join(out, 'log.txt'), `${log.join('\n')}\n`);
  console.log(log.join('\n'));
  await Promise.all([chrome.close(), safari.close()]);
  await stage.stop();
}
process.exit(0);
