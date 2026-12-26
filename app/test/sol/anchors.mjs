// Two people, each with Freeman Market on their own Sol, and two relays that know nothing of each other. The public site is
// never there. What one lists for a group reaches that group and nobody else, a sale works between the two Anchors, and
// everything can move to another copy of the app.
//   node anchors.mjs [out-folder]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { chromium } from '../phones/node_modules/playwright/index.mjs';
import { startRelay, serveSite } from '../ln/stage.mjs';
import { decodeBolt11 } from '../../src/core/bolt11.js';
import { startSols, until, wait } from './stage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || 'shots');
fs.mkdirSync(out, { recursive: true });
const id = (x) => `[data-testid="${x}"]`;
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const results = [];
const problems = [];
const strayed = new Set(); // anything a page tried to reach by itself instead of through its Anchor

const [open, club] = await Promise.all([startRelay(), startRelay()]); // the relay strangers read, and the club's own
const harness = spawn(process.execPath, [path.join(here, '../harness/mock-wallets.mjs')], { env: { ...process.env, TEST_RELAY_URL: club.url }, stdio: ['ignore', 'pipe', 'inherit'] });
const wallet = await new Promise((r) => harness.stdout.once('data', (d) => r(JSON.parse(String(d).split('\n')[0]))));
const sols = await startSols();
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-sandbox', ...(process.env.CHROME ? ['--headless=shell'] : [])] });

/** How Sol names a device in the address of an app opened from there (internal/daemon/solnet_web.go). */
const solLabel = (device) => crypto.createHash('sha256').update(`solnet-device/v1/${device}`).digest('hex').slice(0, 16);
const DESK = { viewport: { width: 1200, height: 860 } };
const PIXEL = { viewport: { width: 412, height: 785 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const pages = [];
async function person(opts, home) {
  const ctx = await browser.newContext(opts);
  ctx.setDefaultTimeout(12000);
  await ctx.route((u) => !u.hostname.endsWith('localhost') && u.hostname !== '127.0.0.1', (r) => { if (home.startsWith('sol')) strayed.add(r.request().url()); return r.abort(); });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(`${home}: ${e.message}`));
  p.on('request', (r) => { const u = new URL(r.url()); if (home.startsWith('sol') && /^http/.test(u.protocol) && !u.hostname.endsWith('localhost')) strayed.add(r.url()); });
  p.on('websocket', (w) => { if (home.startsWith('sol')) strayed.add(w.url()); });
  pages.push([home, p]);
  return p;
}
const go = async (p, hash) => { await p.evaluate((h) => { location.hash = h; }, hash); await p.waitForTimeout(150); };
/** A picture of a page. `full` makes the window as tall as the page first: a stretched picture of a short window leaves
 *  whatever sticks to the window, like the sidebar, wherever the scroll had put it. */
async function shot(p, name, full = false) {
  const was = p.viewportSize();
  if (full) {
    const height = await p.evaluate(() => { scrollTo(0, 0); return document.documentElement.scrollHeight; });
    if (height > was.height) await p.setViewportSize({ width: was.width, height });
  }
  await p.waitForTimeout(300);
  await p.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled' });
  if (full) await p.setViewportSize(was);
}
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push(true); console.log(`ok   ${name} (${Date.now() - t0} ms)`); } catch (err) {
    results.push(false);
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 4).join(' ')}`);
    for (const [who, p] of pages) console.log(`     ${who}: ${await p.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 260)).catch(() => 'closed')}`);
    for (const [who, p] of pages) await p.screenshot({ path: path.join(out, `fail-${results.length}-${who}.png`) }).catch(() => {});
  }
}
/** What a relay really holds, asked over its own socket. */
const holds = (relay, filter = {}) => new Promise((ok, no) => {
  const ws = new WebSocket(relay.url);
  const got = [];
  ws.on('open', () => ws.send(JSON.stringify(['REQ', 'q', filter])));
  ws.on('message', (m) => { const x = JSON.parse(String(m)); if (x[0] === 'EVENT') got.push(x[2]); if (x[0] === 'EOSE') { ws.close(); ok(got); } });
  ws.on('error', no);
});
const titles = async (relay) => (await holds(relay, { kinds: [30402, 30403] })).map((e) => e.tags.find((t) => t[0] === 'title')?.[1]);
async function signUp(p, name) {
  await go(p, '#/identity');
  await p.click(id('acct-none'));
  await p.fill(id('setup-name'), name);
  await p.click(id('setup-name-go'));
  await p.locator('#account-btn[aria-label*="Using"]').waitFor();
}
async function addRelay(p, relay, name, group) {
  await go(p, '#/relays');
  if (group && !await p.locator(id('group'), { hasText: group }).count()) {
    await p.click(id('new-group'));
    await p.fill(id('group-name'), group);
    await p.click(id('group-make'));
    await p.locator(id('group'), { hasText: group }).waitFor();
  }
  await p.fill(id('add-relay-input'), relay.url);
  await p.fill(id('add-relay-name'), name);
  for (const box of await p.locator('#main .panel .ticks input').all()) await box.setChecked(await box.evaluate((b, g) => b.parentElement.textContent.trim() === g, group || 'Nostr'));
  await p.click(id('add-relay-btn'));
  await p.locator(id('relay'), { hasText: name }).locator('.ui-status[data-tone=success]').waitFor();
}
async function list(p, title, places, photo = false) {
  await go(p, '#/sell');
  await p.fill(id('sell-title'), title);
  await p.fill(id('sell-price'), '500');
  if (photo) { await p.locator('#main input[type=file]').first().setInputFiles(path.join(here, '../phones/pen.jpg')); await p.locator(`${id('photo-grid')} img`).first().waitFor(); }
  for (const box of await p.locator(`${id('places')} input`).all()) await box.setChecked(places.includes(await box.evaluate((b) => b.closest('label').querySelector('.ui-setting-title').textContent.trim())));
  await p.click(id('publish-listing-btn'));
  await p.waitForSelector(id('listing-live-panel'));
}
const card = (p, title) => p.locator(id('listing-card'), { hasText: title }).first();
const market = async (p, name) => { await go(p, '#/'); await p.locator(`${id('market-switch')} button`, { hasText: name }).click(); };

let ann; let ben; let annSol; let benSol; let web; let site;
try {
  await step('two people install it on their own Sol, and it opens signed in', async () => {
    [annSol, benSol] = await Promise.all([sols.device('Ann'), sols.device('Ben')]);
    await benSol.sol('pair', await annSol.sol('invite'));
    await Promise.all([annSol.install(), benSol.install()]);
    ann = await person({ ...DESK, colorScheme: 'light' }, 'sol-ann');
    ben = await person({ ...PIXEL, colorScheme: 'dark' }, 'sol-ben');
    await Promise.all([ann.goto(annSol.url), ben.goto(benSol.url)]);
    await Promise.all([ann, ben].map((p) => p.locator(id('market-sol')).waitFor()));
    assert(await ann.locator(id('market-sol')).getAttribute('aria-pressed') === 'true', 'it should start on Sol');
    await shot(ann, '01-first-open-desktop');
    await shot(ben, '01-first-open-phone');
  });

  await step('accounts, relays with names, and a group', async () => {
    await signUp(ann, 'Ann');
    await signUp(ben, 'Ben');
    // The usual relays are strangers' machines. This test has its own.
    for (const p of [ann, ben]) {
      await go(p, '#/relays');
      while (await p.locator(id('relay')).count()) {
        await p.locator(id('relay')).first().click();
        await p.click(id('remove-relay'));
        const n = await p.locator(id('relay')).count();
        await p.click(id('remove-yes'));
        await until(async () => await p.locator(id('relay')).count() < n, 'a relay would not go');
      }
      await addRelay(p, open, 'Open relay', null);
      await addRelay(p, club, 'Club relay', 'Pen club');
    }
    await shot(ann, '02-relays-desktop', true);
    await shot(ben, '02-relays-phone', true);
  });

  await step('a contact sees nothing until Ann says so, then her Sol listing arrives', async () => {
    await list(ann, 'Sol-only pen', ['Sol'], true);
    await wait(1500);
    await market(ben, 'Sol');
    assert(!await card(ben, 'Sol-only pen').count(), 'Ben saw it before Ann showed him anything');
    await go(ann, '#/relays');
    await ann.locator(id('sol-person')).first().click();
    await shot(ann, '03-show-a-contact');
    await ann.click(id('show-yes'));
    await until(() => ann.locator(id('sol-person')).first().isChecked(), 'it did not stick');
    await go(ben, '#/');
    await card(ben, 'Sol-only pen').waitFor({ timeout: 30000 });
    await until(() => card(ben, 'Sol-only pen').locator('img').evaluate((i) => i.naturalWidth > 0), 'the photo did not come along', 20000);
    await shot(ben, '04-from-a-contact-phone');
    assert(!(await titles(open)).length && !(await titles(club)).length, 'a Sol listing reached a relay');
  });

  await step('a listing for the club reaches the club’s relay and no other', async () => {
    await list(ann, 'Club pen', ['Pen club']);
    await until(async () => (await titles(club)).includes('Club pen'), 'it never reached the club');
    await wait(800);
    assert(!(await titles(open)).length, 'it also reached the open relay');
    await market(ben, 'Pen club');
    await card(ben, 'Club pen').waitFor();
    assert(!await card(ben, 'Sol-only pen').count(), 'markets are mixed');
    await market(ben, 'Nostr');
    await wait(800);
    assert(!await card(ben, 'Club pen').count(), 'a club listing shows as open');
    await shot(ben, '04-nostr-empty-phone');
  });

  await step('looking at Nostr publishes nothing', async () => {
    const before = (await holds(open)).filter((e) => e.kind !== 1059).length;
    for (const m of ['Sol', 'Nostr', 'Pen club', 'Nostr', 'Sol']) { await market(ann, m); await wait(250); }
    await go(ann, '#/listings');
    await shot(ann, '05-my-listings', true);
    assert((await titles(open)).length === 0, 'a private listing got out');
    const after = (await holds(open)).filter((e) => e.kind !== 1059);
    assert(after.length === before, `something was sent: ${after.map((e) => e.kind)}`);
  });

  await step('one on Nostr, chosen by hand, and the seller is told it’s public', async () => {
    await go(ann, '#/sell');
    await ann.fill(id('sell-title'), 'x');
    await ann.locator(id('place-nostr')).check();
    await ann.locator(id('places-say')).scrollIntoViewIfNeeded();
    await shot(ann, '06-where-to-list', true);
    await list(ann, 'Open pen', ['Nostr']);
    await until(async () => (await titles(open)).includes('Open pen'), 'it never reached the open relay');
    assert(!(await titles(club)).includes('Open pen'), 'it reached the club too');
    await market(ben, 'Nostr');
    await card(ben, 'Open pen').waitFor();
  });

  await step('Ben orders on Sol, Ann accepts, he pays, both see it; no relay hears about it', async () => {
    await go(ann, '#/wallets');
    await ann.click('[data-fold=nwc] summary');
    await ann.fill(id('nwc-input'), wallet.recvNwcUri);
    await ann.click(id('connect-nwc-btn'));
    await ann.locator(id('nwc-status'), { hasText: 'only receive' }).waitFor();
    const wraps = async () => (await Promise.all([holds(open, { kinds: [1059] }), holds(club, { kinds: [1059] })])).flat().length;
    const before = await wraps();
    await market(ben, 'Sol');
    await card(ben, 'Sol-only pen').click();
    await shot(ben, '07-item-phone');
    await ben.click(id('ask-seller-btn'));
    await ben.click(id('ask-send'));
    await ben.waitForSelector(id('order-detail'));
    await go(ann, '#/orders');
    await ann.locator('#main a', { hasText: 'Sol-only pen' }).first().click({ timeout: 30000 });
    await ann.click(id('accept-order-btn'));
    await ben.click(id('get-invoice-btn'), { timeout: 30000 }); // in person: he asks once he has seen it
    await ben.locator(id('order-pay')).waitFor({ timeout: 30000 });
    await shot(ben, '08-order-to-pay-phone', true);
    const invoice = await until(() => ben.evaluate(() => /lnbcrt[0-9a-z]+/.exec(document.querySelector('#main').innerHTML)?.[0]), 'no invoice');
    await fetch(`${wallet.baseUrl}/api/nwc/pay`, { method: 'POST', body: JSON.stringify({ paymentHash: decodeBolt11(invoice).paymentHash }) });
    await Promise.all([ann, ben].map((p) => p.locator(`#paid-overlay:not(.hidden) ${id('paid-title')}`).waitFor({ timeout: 30000 })));
    await shot(ann, '09-paid-desktop');
    assert(await wraps() === before, 'an order on Sol went through a relay');
    await ann.locator(id('paid-next')).click().catch(() => {});
    await ben.locator(id('paid-done')).click().catch(() => {});
  });

  await step('a club listing marked sold is sold for the club only', async () => {
    await go(ann, '#/listings');
    const row = ann.locator(id('my-listing'), { hasText: 'Club pen' });
    await row.locator(id('mark-sold')).click();
    await until(async () => (await holds(club, { kinds: [30402] })).some((e) => e.tags.some((t) => t[1] === 'Club pen') && e.tags.some((t) => t[0] === 'status' && t[1] === 'sold')), 'the club was not told');
    assert(!(await titles(open)).includes('Club pen'), 'the open relay was told');
  });

  await step('a relay that is only for reading takes no listing, by keyboard alone', async () => {
    await go(ann, '#/relays');
    const row = ann.locator(id('relay'), { hasText: 'Club relay' });
    await row.focus();
    await ann.keyboard.press('Enter');
    await shot(ann, '10-edit-a-relay', true);
    await ann.locator(id('relay-write')).focus();
    await ann.keyboard.press('Space');
    await row.locator('.ui-setting-desc', { hasText: 'Read only' }).waitFor();
    assert(await ann.evaluate(() => document.activeElement?.dataset.testid) === 'relay-write', 'the keyboard lost its place');
    await go(ann, '#/sell');
    assert(await ann.locator(`${id('places')} label`, { hasText: 'Pen club' }).locator('input').isDisabled(), 'it still offers the club');
    await go(ann, '#/relays');
    await row.click();
    await ann.locator(id('relay-write')).check();
    await row.locator('.ui-setting-desc', { hasText: 'Read only' }).waitFor({ state: 'detached' });
  });

  await step('taking a club listing to Nostr takes an edit, and leaving takes it down', async () => {
    await list(ann, 'Mover pen', ['Pen club']);
    await until(async () => (await titles(club)).includes('Mover pen'), 'not at the club');
    await go(ann, '#/listings');
    await ann.locator(id('my-listing'), { hasText: 'Mover pen' }).locator(id('edit-listing')).click();
    await ann.locator(id('place-nostr')).check();
    await ann.locator(`${id('places')} label`, { hasText: 'Pen club' }).locator('input').uncheck();
    await ann.click(id('publish-listing-btn'));
    await until(async () => (await titles(open)).includes('Mover pen'), 'not on Nostr');
    await until(async () => (await holds(club, { kinds: [5] })).length > 0, 'the club was not told it left');
  });

  await step('a dead relay says so, and the listing waits for it', async () => {
    const { port } = new URL(club.url);
    await club.kill();
    await go(ann, '#/relays');
    await ann.click(id('test-all'));
    await ann.locator(id('relay'), { hasText: 'Club relay' }).locator('.ui-status[data-tone=danger]').waitFor({ timeout: 20000 });
    await shot(ann, '10-relay-down');
    await go(ann, '#/sell');
    await ann.fill(id('sell-title'), 'Late pen');
    await ann.fill(id('sell-price'), '500');
    for (const box of await ann.locator(`${id('places')} input`).all()) await box.setChecked(await box.evaluate((b) => b.closest('label').textContent.includes('Pen club')));
    await ann.click(id('publish-listing-btn'));
    await ann.waitForSelector(id('listing-live-panel'), { timeout: 30000 });
    await go(ann, '#/listings');
    await ann.locator(id('my-listing'), { hasText: 'Late pen' }).waitFor();
    await shot(ann, '11-waiting-listing');
    Object.assign(club, await startRelay(Number(port)));
    await ann.reload();
    await until(async () => (await titles(club)).includes('Late pen'), 'it never caught up', 45000);
    assert(!(await titles(open)).includes('Late pen'), 'it went somewhere else instead');
  });

  await step('with the Anchor off, the app still opens with what it knew', async () => {
    await market(ben, 'Sol');
    await card(ben, 'Sol-only pen').waitFor().catch(() => {});
    await ben.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await wait(1200);
    await benSol.stop();
    await ben.reload({ timeout: 20000 });
    await ben.locator(id('market-switch')).waitFor();
    await market(ben, 'Nostr');
    await card(ben, 'Open pen').waitFor();
    await shot(ben, '12-anchor-off-phone');
    await benSol.start();
    await until(async () => { await ben.goto(await benSol.open()); await ben.locator(id('market-switch')).waitFor({ timeout: 6000 }); await ben.locator('#net-banner.hidden').waitFor({ state: 'attached', timeout: 8000 }); return true; }, 'it did not come back', 40000);
  });

  await step('a backup carries accounts, relays and groups to a copy on a website', async () => {
    await go(ann, '#/move');
    await ann.fill(id('move-pass'), 'pen-party-2027');
    await ann.click(id('move-make'));
    await ann.waitForSelector(id('move-ready'), { timeout: 60000 });
    await shot(ann, '13-backup-desktop', true);
    const got = ann.waitForEvent('download');
    await ann.click(id('move-save'));
    const file = path.join(out, 'backup.freeman');
    await (await got).saveAs(file);
    assert(!/Sol-only|Pen club|nsec1|walletconnect/i.test(fs.readFileSync(file, 'utf8')), 'the file says things in the clear');
    await ann.click(id('move-anchor'));
    site = await serveSite(path.resolve(here, '../../dist'));
    web = await person({ ...PIXEL, colorScheme: 'light' }, 'web');
    await web.goto(`${site.url}?relays=${encodeURIComponent(open.url)}`);
    await go(web, '#/move');
    await web.setInputFiles(id('move-file'), file);
    await web.fill(id('move-open-pass'), 'wrong password');
    await web.click(id('move-open'));
    await wait(200);
    await until(async () => !await web.locator(id('move-open')).isDisabled(), 'stuck on a wrong password', 40000);
    assert(!await web.locator(id('move-found')).count(), 'a wrong password opened it');
    await web.setInputFiles(id('move-file'), file);
    await web.fill(id('move-open-pass'), 'pen-party-2027');
    await web.click(id('move-open'));
    await web.waitForSelector(id('move-found'), { timeout: 60000 });
    await shot(web, '14-restore-phone', true);
    await web.click(id('move-bring'));
    await web.waitForSelector(id('move-done'));
    await go(web, '#/listings');
    await web.locator(id('my-listing'), { hasText: 'Open pen' }).waitFor();
    await go(web, '#/relays');
    await web.locator(id('group'), { hasText: 'Pen club' }).waitFor();
    await shot(web, '15-relays-website-phone', true);
    fs.rmSync(file);
  });

  await step('a counter sale from the Anchor: a stranger opens the signed code on a website and pays', async () => {
    await web.context().close();
    pages.pop();
    web = await person({ ...PIXEL, colorScheme: 'light' }, 'web');
    await go(ann, '#/listings');
    await ann.locator(id('my-listing'), { hasText: 'Open pen' }).locator(id('my-code')).click();
    const code = ann.locator(id('inperson-qr-stage'));
    await code.waitFor();
    await ann.getByRole('button', { name: 'Phone camera' }).click();
    const link = await until(() => code.getAttribute('data-link'), 'no link in the code');
    await shot(ann, '17-counter-on-sol');
    await web.goto(`${site.url}?relays=${encodeURIComponent(open.url)}#p/${link}`); // the same code, on whichever copy is at hand
    await web.waitForSelector(id('pay-btn'));
    await shot(web, '18-stranger-pays-phone');
    // A code somebody else already paid must not turn green here. With a wallet that can't be asked, the page first looks
    // for a paid note for a moment, and nobody pays faster than that. more.mjs waits the same way.
    await ann.locator('[data-state=opened]').waitFor();
    const invoice = (await web.locator(id('pay-btn')).getAttribute('href')).replace('lightning:', '');
    const { paymentHash } = decodeBolt11(invoice);
    if (!process.env.HASTY) await until(() => web.evaluate((h) => Boolean(window.__FREEMAN_APP__.purchases[h]?.seenAt), paymentHash), 'the buyer’s page never saw the sale open');
    await fetch(`${wallet.baseUrl}/api/nwc/pay`, { method: 'POST', body: JSON.stringify({ paymentHash }) });
    await Promise.all([['Ann', ann], ['the buyer', web]].map(([who, p]) => p.locator(`#paid-overlay:not(.hidden) ${id('paid-title')}`).waitFor({ timeout: 30000 })
      .catch(async () => { throw new Error(`${who} never saw Paid: ${(await p.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 300)}`); })));
    await ann.locator(id('paid-next')).click().catch(() => {});
  });

  await step('Ann’s phone opens the copy on her Anchor through her own Sol, and takes the backup kept there', async () => {
    const phone = await sols.device('AnnPhone', { join: annSol });
    const p = await person({ ...PIXEL, colorScheme: 'light' }, 'sol-phone');
    await p.goto(await phone.sol('open', '--print'));
    const at = `http://freemanmarket.${solLabel(JSON.parse(await annSol.sol('status', '--json')).me.device.id)}.paired-app.localhost:${new URL(p.url()).port}/`;
    await until(async () => { await p.goto(at); await p.locator(id('market-switch')).waitFor({ timeout: 5000 }); return true; }, 'the phone never got the app', 45000);
    await go(p, '#/move');
    await p.check(id('move-from-anchor'));
    await p.fill(id('move-open-pass'), 'pen-party-2027');
    await p.click(id('move-open'));
    await p.click(id('move-bring'), { timeout: 60000 });
    await p.waitForSelector(id('move-done'));
    await go(p, '#/listings');
    await p.locator(id('my-listing'), { hasText: 'Sol-only pen' }).waitFor();
    await list(p, 'Pen from the phone', ['Sol']);
    assert(await p.locator(id('go-counter')).textContent() === 'Show my code', 'the wallet did not come along');
    await shot(p, '16-own-phone-through-anchor', true);
    await market(ben, 'Sol');
    await card(ben, 'Pen from the phone').waitFor({ timeout: 20000 });
  });

  await step('Light and Dark work in Sol too, and stay after a reload', async () => {
    for (const [mode, want] of [['dark', 'rgb(16, 16, 16)'], ['light', 'rgb(255, 255, 255)']]) {
      await ann.click(`#appearance label:has(input[value=${mode}])`);
      const page = () => ann.evaluate(() => getComputedStyle(document.body).backgroundColor);
      assert(await page() === want, `${mode} did nothing`);
      await ann.reload();
      await ann.locator('#main-nav a').first().waitFor();
      assert(await page() === want, `${mode} was gone after a reload`);
    }
  });

  await step('no page is wider than a small phone, in Sol', async () => {
    await ben.setViewportSize({ width: 320, height: 568 });
    for (const r of ['#/', '#/sell', '#/relays', '#/move', '#/settings', '#/listings', '#/orders', '#/inperson', '#/wallets']) {
      await go(ben, r);
      await wait(350);
      const wide = await ben.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(wide <= 0, `${r} is ${wide}px too wide`);
    }
  });

  await step('the pages only ever talked to their own Anchor', async () => { assert(!strayed.size, [...strayed].slice(0, 5).join(' ')); });
} finally {
  await browser.close().catch(() => {});
  harness.kill();
  await site?.stop();
  await sols.stop();
  await Promise.all([open.kill(), club.kill()]);
}
if (problems.length) console.log('page errors:', problems);
const bad = results.filter((x) => !x).length + (problems.length ? 1 : 0);
console.log(`${results.length - bad}/${results.length} steps`);
process.exit(bad ? 1 : 0);
