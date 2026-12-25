// Every page on a computer, in real windows: 1280, 1440 and 1920 wide. Checks that pages use the room they have, that
// nothing spills or hides behind the sidebar, and keeps a picture of what is on screen, not of a stretched page.
//   node desktop.mjs [out-folder]        DIST=other/build to look at another one, LOOK=1 for pictures only
//   PLACES=file writes where everything stands on narrower screens, to compare two builds: nothing may move there.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startRelay, serveSite } from '../ln/stage.mjs';
import { onlyThisMachine } from './fence.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || 'shots');
fs.mkdirSync(out, { recursive: true });
const id = (x) => `[data-testid="${x}"]`;
const problems = [];
const bad = [];
const relay = await startRelay();
const site = await serveSite(path.resolve(process.env.DIST || path.join(here, '../../dist')));
const base = `${site.url}?relays=${encodeURIComponent(relay.url)}&rehearsal=1`;
const chrome = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-sandbox', ...(process.env.CHROME ? ['--headless=shell'] : [])] });
const SIZES = [[1280, 800], [1440, 900], [1920, 1080]];

async function open(scheme = 'light') {
  const ctx = await chrome.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
  ctx.setDefaultTimeout(20000);
  await onlyThisMachine(ctx);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(e.message));
  await p.goto(base);
  return p;
}
async function newSeller(p, name) {
  await p.goto(`${base}#/identity/add`);
  await p.click(id('acct-none'));
  await p.fill(id('setup-name'), name);
  await p.click(id('setup-name-go'));
  await p.locator('#account-btn[aria-label*="Using"]').waitFor();
}
/** Things to sell, with pictures drawn here so nothing is fetched from anywhere. */
const stock = (p, things) => p.evaluate(async ([list, home]) => {
  const app = window.__FREEMAN_APP__;
  for (const [title, price, hue, more = {}] of list) {
    const c = Object.assign(document.createElement('canvas'), { width: 800, height: 600 });
    const g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, 600);
    sky.addColorStop(0, `hsl(${hue} 28% 88%)`); sky.addColorStop(1, `hsl(${hue} 24% 72%)`);
    g.fillStyle = sky; g.fillRect(0, 0, 800, 600);
    g.fillStyle = `hsl(${hue} 20% 60%)`; g.beginPath(); g.ellipse(400, 470, 230, 34, 0, 0, 7); g.fill();
    g.fillStyle = `hsl(${hue} 42% 38%)`; g.beginPath(); g.roundRect(260, 170, 280, 300, 46); g.fill();
    g.fillStyle = `hsl(${hue} 46% 52%)`; g.beginPath(); g.roundRect(290, 200, 90, 240, 30); g.fill();
    const blob = await new Promise((ok) => { c.toBlob(ok, 'image/jpeg', 0.85); });
    const up = await (await fetch(`${home}upload`, { method: 'PUT', headers: { Authorization: 'Nostr test' }, body: blob })).json();
    await app.publishListing({ title, price, currency: 'SATS', delivery: 'pickup', category: 'home', condition: 'good', quantity: 1, location: 'Surrey, BC', description: 'Made in the garage over the winter. A small scratch on the back, otherwise as new.', accepts: ['lightning'], images: [{ url: up.url, mime: 'image/jpeg', sha256: up.sha256 }], ...more });
  }
}, [things, site.url]);

const THREE = [['Walnut desk lamp', '45000', 28], ['Trail bike, 54 cm frame', '390000', 205], ['Blue stoneware mug', '12000', 222, { quantity: 6 }]];
const MANY = ['Linen apron', 'Oak stool', 'Brass hook', 'Wool throw', 'Bread board', 'Glass carafe', 'Copper pan', 'Clay planter', 'Desk tray', 'Candle set'].map((x, i) => [x, String(9000 + i * 4100), 20 + i * 33, { quantity: 1 + (i % 5) }]);

async function shot(p, name) { await p.waitForTimeout(280); await p.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled' }); }
/** What a person would call broken, measured. */
async function measure(p, name, least) {
  const m = await p.evaluate(() => {
    const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== 'hidden'; };
    const main = document.querySelector('main');
    const boxes = [...main.querySelectorAll('*')].filter(seen).map((e) => e.getBoundingClientRect());
    const side = document.querySelector('.top').getBoundingClientRect();
    const st = getComputedStyle(main);
    const room = innerWidth - side.width - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight);
    const left = Math.min(...boxes.map((r) => r.left)); const right = Math.max(...boxes.map((r) => r.right));
    return { spill: document.documentElement.scrollWidth - document.documentElement.clientWidth, behind: side.right - left, side: side.top, tall: side.height - innerHeight, used: right - left, room, high: document.documentElement.scrollHeight };
  });
  const w = Math.round(m.used); const share = m.used / Math.min(m.room, 1360);
  console.log(`     ${name}: ${w} of ${Math.round(m.room)} px, ${m.high} px high`);
  if (m.spill > 1) bad.push(`${name} spills ${m.spill}px`);
  if (m.behind > 1) bad.push(`${name} goes under the sidebar`);
  if (Math.abs(m.side) > 1 || Math.abs(m.tall) > 1) bad.push(`${name}: the sidebar isn't where it belongs`);
  if (least && share < least) bad.push(`${name} uses ${Math.round(share * 100)}% of its room, less than ${least * 100}%`);
}

try {
  const seller = await open();
  await newSeller(seller, 'Mira');
  await stock(seller, THREE);
  const buyer = await open('dark');
  await newSeller(buyer, 'Sam');
  await stock(buyer, MANY);
  await buyer.goto(`${base}#/`);
  await buyer.locator(id('listing-card'), { hasText: 'Walnut desk lamp' }).first().click();
  await buyer.click(id('ask-seller-btn'));
  await buyer.click(id('ask-send'));
  await buyer.waitForSelector(id('order-detail'));
  await seller.goto(`${base}#/orders`);
  await seller.locator(id('order-row')).first().click();
  await seller.click(id('accept-order-btn'));
  await seller.fill(id('chat-input'), 'Yes. Saturday after ten at the library works for me.');
  await seller.click(id('chat-send-btn'));
  const order = new URL(seller.url()).hash;
  await seller.evaluate(async () => { const m = window.__FREEMAN_APP__.markets; const g = await m.addGroup('Makers circle', []); await m.setRelay(window.__FREEMAN_APP__.settings.relays[0], { name: 'Home relay' }); await m.sortRelay(window.__FREEMAN_APP__.settings.relays[0], ['nostr', g.id]); });
  const item = await buyer.evaluate(() => { const l = [...window.__FREEMAN_APP__.listings.values()].find((x) => x.title === 'Trail bike, 54 cm frame'); return encodeURIComponent(l.coord); });
  const mine = await seller.evaluate(() => encodeURIComponent([...window.__FREEMAN_APP__.listings.values()].find((x) => x.title === 'Blue stoneware mug').coord));
  const shop = await seller.evaluate(() => window.__FREEMAN_APP__.shopHash(window.__FREEMAN_APP__.activeKey));
  const code = async () => { await seller.goto(`${base}#/inperson`); return seller.locator(id('inperson-qr-stage')).getAttribute('data-link'); };

  // page, whose window, address, the least share of its room it should use
  const pages = [
    ['browse', seller, '#/', 0.95], ['item', buyer, `#item/${item}`, 0.8], ['shop', buyer, shop, 0.95],
    ['sell', seller, '#/sell', 0.8], ['listings', seller, '#/listings', 0.95], ['listings-many', buyer, '#/listings', 0.95],
    ['orders', seller, '#/orders', 0.95], ['order-seller', seller, order, 0.8], ['order-buyer', buyer, order, 0.8],
    ['counter', seller, '#/inperson', 0.7], ['wallets', seller, '#/wallets', 0.8], ['accounts', seller, '#/identity', 0.8],
    ['settings', seller, '#/settings', 0.8], ['edit', seller, `#/edit/${mine}`, 0.8], ['relays', seller, '#/relays', 0.8], ['move', seller, '#/move', 0.8],
  ];
  for (const [w, h] of SIZES) {
    for (const p of [seller, buyer]) await p.setViewportSize({ width: w, height: h });
    for (const [name, p, hash, least] of pages) {
      await p.goto(`${base}${hash}`);
      await p.waitForTimeout(450);
      // Folded parts open, since that is where a row or a column is most likely to spill.
      if (name === 'edit') await p.locator('main summary').first().click();
      if (name === 'listings-many') await p.locator('.mine .fold').nth(1).click();
      await measure(p, `${name} at ${w}`, process.env.LOOK ? 0 : least);
      await shot(p, `${name}-${w}`);
    }
  }
  // Pages somebody meets before they have an account, and the page a buyer pays on.
  const link = await code();
  const guest = await open();
  for (const [w, h] of SIZES) {
    await guest.setViewportSize({ width: w, height: h });
    for (const [name, hash] of [['front', '#/'], ['sign-in', '#/inperson'], ['sell-sign-in', '#/sell'], ['listings-sign-in', '#/listings'], ['accounts-none', '#/identity'], ['pay', `#p/${link}`]]) {
      await guest.goto(`${base}${hash}`);
      await guest.waitForTimeout(400);
      if (name !== 'pay') await measure(guest, `${name} at ${w}`, 0);
      await shot(guest, `${name}-${w}`);
    }
  }
  // The other two steps before a first counter sale.
  const fresh = await open();
  await newSeller(fresh, 'Lee');
  await fresh.goto(`${base.replace('&rehearsal=1', '')}#/inperson`);
  for (const step of ['setup-2', 'setup-3']) {
    await fresh.waitForTimeout(400);
    for (const [w, h] of SIZES) { await fresh.setViewportSize({ width: w, height: h }); await measure(fresh, `${step} at ${w}`, 0); await shot(fresh, `${step}-${w}`); }
    if (step === 'setup-2') await fresh.click(id('setup-practice'));
  }
  if (process.env.PLACES) {
    const where = {};
    for (const [w, h] of [[390, 844], [820, 1100], [1060, 800]]) {
      for (const p of [seller, buyer, guest]) await p.setViewportSize({ width: w, height: h });
      for (const [name, p, hash] of [...pages, ['front', guest, '#/'], ['sign-in', guest, '#/inperson'], ['sell-sign-in', guest, '#/sell'], ['listings-sign-in', guest, '#/listings'], ['accounts-none', guest, '#/identity'], ['pay', guest, `#p/${link}`]]) {
        await p.goto(`${base}${hash}`);
        await p.waitForTimeout(400);
        where[`${name} at ${w}`] = await p.evaluate(() => [...document.querySelectorAll('main :is(h1, h2, h3, p, label, input, textarea, select, button, a, summary, img, .panel, .pill)')].map((e) => [e, e.getBoundingClientRect()]).filter(([, r]) => r.width > 1 && r.height > 1)
          .map(([e, r]) => `${e.localName}.${(e.dataset.testid || e.className || '').toString().split(' ')[0]} ${[r.x, r.y + scrollY, r.width, r.height].map(Math.round).join(' ')} ${getComputedStyle(e).fontSize}`));
        if (w === 390) await shot(p, `${name}-${w}`);
      }
    }
    fs.writeFileSync(process.env.PLACES, JSON.stringify(where));
  }
  // Half a window, and one just wide enough for the sidebar.
  for (const w of [640, 961, 1100]) {
    for (const p of [seller, buyer]) await p.setViewportSize({ width: w, height: 800 });
    for (const [name, p, hash] of pages) {
      await p.goto(`${base}${hash}`);
      await p.waitForTimeout(200);
      const spill = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (spill > 1) { bad.push(`${name} at ${w} spills ${spill}px`); await shot(p, `spill-${name}-${w}`); }
    }
  }
} catch (err) { bad.push(err.message.split('\n').slice(0, 3).join(' ')); } finally {
  await chrome.close();
  await Promise.all([relay.kill(), site.stop()]);
}
if (problems.length) bad.push(`script errors: ${[...new Set(problems)].join(' | ')}`);
console.log(bad.length ? `FAIL ${bad.join('\nFAIL ')}` : 'ok   every page fits its window');
process.exit(bad.length && !process.env.LOOK ? 1 : 0);
