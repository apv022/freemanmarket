// Whose account is it, and what are they selling? Signing in with a Nostr account you already have (a signer
// app on a Pixel-sized phone, a signer built into a desktop browser), making one only on request, switching
// without losing anything, and My listings: edit, mark sold, take down, items from other apps.
//   node accounts.mjs [out-folder]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import WebSocket from 'ws';
import { startRelay, serveSite } from '../ln/stage.mjs';
import { onlyThisMachine } from './fence.mjs';
import { SignerApp } from './signer.mjs';
import { finalizeEvent, generateSecretKey, getPublicKey } from '../../src/core/crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || 'shots');
fs.mkdirSync(out, { recursive: true });
const id = (x) => `[data-testid="${x}"]`;
const results = [];
const problems = [];
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const now = () => Math.floor(Date.now() / 1000);

const [relay, far] = await Promise.all([startRelay(), startRelay()]);
const site = await serveSite(path.resolve(here, '../../dist'));
const base = `${site.url}?relays=${encodeURIComponent(relay.url)}`;
const [chrome, safari] = await Promise.all([chromium.launch(), webkit.launch()]);
const PIXEL = { viewport: { width: 412, height: 785 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' };
const IPHONE = { viewport: { width: 393, height: 659 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1' };

async function open(browser, opts) {
  const ctx = await browser.newContext(opts);
  ctx.setDefaultTimeout(9000);
  await onlyThisMachine(ctx);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(e.message));
  return p;
}
const go = (p, hash) => p.goto(`${base}${hash}`);
const practise = (p, hash) => p.goto(`${base}&rehearsal=1${hash}`);
const shot = (p, name) => p.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled' });
const state = (p) => p.evaluate(() => { const a = window.__FREEMAN_APP__; return { active: a.identity.getActiveRecord()?.pubkey || '', name: a.identity.getActiveRecord()?.name || '', kinds: a.identity.identities.map((i) => i.type) }; });
async function step(name, fn) {
  try { await fn(); results.push(true); console.log(`ok   ${name}`); } catch (err) {
    results.push(false);
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 3).join(' ')}`);
    for (const [i, ctx] of [...chrome.contexts(), ...safari.contexts()].entries()) for (const p of ctx.pages()) await p.screenshot({ path: path.join(out, `fail-accounts-${results.length}-${i}.png`) }).catch(() => {});
  }
}
function talk(r, msgs, until) {
  return new Promise((ok, no) => {
    const ws = new WebSocket(r.url);
    const got = [];
    const t = setTimeout(() => { ws.close(); no(new Error('relay did not answer')); }, 5000);
    ws.on('open', () => msgs.forEach((m) => ws.send(JSON.stringify(m))));
    ws.on('message', (m) => { got.push(JSON.parse(String(m))); if (until(got)) { clearTimeout(t); ws.close(); ok(got); } });
    ws.on('error', no);
  });
}
const post = (r, evs) => talk(r, evs.map((e) => ['EVENT', e]), (g) => g.filter((x) => x[0] === 'OK').length === evs.length);
const ask = async (r, filter) => (await talk(r, [['REQ', 'q', filter]], (g) => g.some((x) => x[0] === 'EOSE'))).filter((x) => x[0] === 'EVENT').map((x) => x[2]);
/** Tap the link to the signer app. There's none on this machine, so hand its address to ours. */
async function openSigner(p, app) {
  await p.waitForSelector(id('nostrconnect-btn'));
  const uri = await p.evaluate((sel) => { const a = document.querySelector(sel); a.addEventListener('click', (e) => e.preventDefault()); return a.href; }, id('nostrconnect-btn'));
  await p.click(id('nostrconnect-btn'));
  await p.waitForSelector(id('signer-waiting'));
  await app.open(uri);
}
const mine = (p, title) => p.locator(id('my-listing'), { hasText: title });

const apv = new SignerApp();
const bike = finalizeEvent({ kind: 30402, created_at: now() - 5000, content: 'Steel frame.\n\n**New tyres.**', tags: [['d', 'old bike/1'], ['title', 'Old Bike'], ['summary', 'A bike'], ['price', '80', 'CAD'], ['location', 'Surrey, BC'], ['t', 'Cycling'], ['t', 'sports'], ['x-shop', 'keep me'], ['image', 'https://img.example/bike.jpg', '800x600'], ['published_at', '1700000000']] }, apv.sk);
const pounds = finalizeEvent({ kind: 30402, created_at: now() - 4000, content: '', tags: [['d', 'lamp'], ['title', 'Lamp'], ['price', '9', 'GBP']] }, apv.sk);
await post(relay, [
  finalizeEvent({ kind: 0, created_at: now() - 9000, tags: [], content: JSON.stringify({ name: 'apv', display_name: 'APV on Nostr', about: 'mine' }) }, apv.sk),
  finalizeEvent({ kind: 10002, created_at: now() - 9000, tags: [['r', far.url]], content: '' }, apv.sk), bike,
]);
await post(far, [pounds]);

const pixel = await open(chrome, PIXEL);
try {
  await step('every way in asks about your own account first, and makes nothing by itself', async () => {
    for (const r of ['#/sell', '#/listings', '#/identity', '#/inperson']) {
      await go(pixel, r);
      await pixel.waitForSelector(id('acct-have'));
      assert(!await pixel.locator(id('setup-name')).count(), `${r} asks for a name straight away`);
      assert(!(await state(pixel)).kinds.length, `${r} made an account`);
    }
    await pixel.locator(id('acct-have')).scrollIntoViewIfNeeded();
    await shot(pixel, 'account-1-ask');
    await pixel.click(id('acct-have'));
    await pixel.waitForSelector(id('nostrconnect-btn'));
    await pixel.locator(id('nostrconnect-btn')).evaluate((n) => { n.scrollIntoView(); scrollBy(0, -130); });
    await shot(pixel, 'account-2-ways');
    assert(!(await state(pixel)).kinds.length, 'an account was made on the way');
  });

  await step('sign in with a signer app on the phone', async () => {
    await openSigner(pixel, apv);
    await pixel.waitForSelector(id('lud16-input'), { timeout: 15000 });
    const s = await state(pixel);
    assert(s.active === apv.pubkey && s.name === 'APV on Nostr' && s.kinds.join() === 'nip46', JSON.stringify(s));
    assert(!apv.log.includes('sign_event:0'), 'it touched their profile');
    for (const k of ['sign_event:20402', 'sign_event:30402', 'sign_event:5']) assert(apv.perms.includes(k), `${k} was not asked for up front`);
  });

  await step('sell with it, also after a reload', async () => {
    await practise(pixel, '#/sell'); // a fresh load, so the account has to come back by itself
    await pixel.fill(id('sell-title'), 'Pen');
    await pixel.fill(id('sell-price'), '500');
    await pixel.click(id('publish-listing-btn'));
    await pixel.click(id('go-counter'));
    await pixel.waitForSelector(id('inperson-qr-stage'));
    await pixel.locator('.counter-item', { hasText: 'Pen' }).waitFor();
    assert(apv.log.includes('sign_event:30402') && apv.log.includes('sign_event:20402'), 'the signer app did not sign the sale');
    await pixel.reload();
    await pixel.waitForSelector(id('inperson-qr-stage'), { timeout: 15000 });
    const buyer = await open(safari, IPHONE);
    await go(buyer, `#p/${await pixel.locator(id('inperson-qr-stage')).getAttribute('data-link')}`);
    await buyer.click(id('pay-btn'));
    for (const p of [pixel, buyer]) await p.locator(`#paid-overlay:not(.hidden) ${id('paid-title')}`).waitFor({ timeout: 15000 });
    await buyer.context().close();
    await pixel.click(id('paid-next'));
  });

  await step('My listings finds items from other apps and other relays', async () => {
    await practise(pixel, '#/listings');
    for (const x of ['Pen', 'Old Bike', 'Lamp']) await mine(pixel, x).waitFor();
    await pixel.waitForTimeout(400);
    await shot(pixel, 'listings-1');
    await pixel.click('#menu-toggle');
    await pixel.waitForTimeout(200);
    await shot(pixel, 'listings-0-menu');
    await pixel.click('#menu-toggle');
  });

  await step('an edit replaces the same listing and keeps what the other app wrote', async () => {
    await mine(pixel, 'Old Bike').locator(id('edit-listing')).click();
    await pixel.waitForSelector(id('sell-title'));
    assert(await pixel.inputValue(id('sell-price')) === '80', 'the old price is not filled in');
    await pixel.waitForTimeout(200);
    await shot(pixel, 'listings-2-edit');
    await pixel.fill(id('sell-price'), '65');
    await pixel.fill(id('sell-title'), 'Blue Bike');
    await pixel.click(id('publish-listing-btn'));
    await mine(pixel, 'Blue Bike').waitFor();
    await pixel.waitForTimeout(500);
    const evs = await ask(relay, { kinds: [30402], authors: [apv.pubkey], '#d': ['old bike/1'] });
    assert(evs.length === 1, `${evs.length} copies on the relay`);
    const tags = evs[0].tags;
    const has = (...row) => tags.some((x) => row.every((v, i) => x[i] === v));
    assert(tags.some((x) => x[0] === 'price' && Number(x[1]) === 65 && x[2] === 'CAD') && has('title', 'Blue Bike'), 'the change is missing');
    assert(has('x-shop', 'keep me') && has('t', 'Cycling') && has('t', 'sports') && has('image', 'https://img.example/bike.jpg', '800x600') && has('summary', 'A bike'), 'something the other app wrote is gone');
    assert(evs[0].content === bike.content, 'the description changed by itself');
    assert(!has('t', 'freemanmarket'), 'it was moved to Freeman Market without asking');
    for (const n of ['d', 'title', 'price', 'status', 'stock', 'location', 'shipping']) assert(tags.filter((x) => x[0] === n).length <= 1, `two ${n} tags`);
  });

  await step('mark sold, put back up', async () => {
    const row = mine(pixel, 'Blue Bike');
    await row.locator(id('mark-sold')).click();
    await row.locator(id('my-listing-state'), { hasText: 'Sold' }).waitFor();
    await pixel.waitForTimeout(300);
    let ev = (await ask(relay, { kinds: [30402], authors: [apv.pubkey], '#d': ['old bike/1'] }))[0];
    assert(ev.tags.some((x) => x[0] === 'status' && x[1] === 'sold'), 'other apps would still show it for sale');
    await row.locator(id('mark-sold')).click();
    await row.locator(id('my-listing-state'), { hasText: '1 left' }).waitFor();
  });

  await step('take down asks first, says what it can’t promise, and it stays down', async () => {
    const row = mine(pixel, 'Blue Bike');
    await row.locator(id('take-down')).click();
    await pixel.locator(id('take-down-ask'), { hasText: 'Some may keep a copy' }).waitFor();
    await shot(pixel, 'listings-3-take-down');
    await pixel.click(id('take-down-yes'));
    await row.waitFor({ state: 'detached' });
    await pixel.waitForTimeout(500);
    const del = await ask(relay, { kinds: [5], authors: [apv.pubkey] });
    assert(del.some((e) => e.tags.some((x) => x[0] === 'a' && x[1] === `30402:${apv.pubkey}:old bike/1`)), 'no delete request was sent');
    await pixel.reload(); // this relay ignores deletes, like some real ones
    await mine(pixel, 'Pen').waitFor();
    await pixel.waitForTimeout(1200);
    assert(!await mine(pixel, 'Bike').count(), 'it came back');
    const left = (await ask(relay, { kinds: [30402], authors: [apv.pubkey], '#d': ['old bike/1'] }))[0];
    assert(!left || left.tags.some((x) => x[0] === 'status' && x[1] === 'sold'), 'the copy left behind can still be bought');
  });

  await step('a signer app that has gone quiet gets a plain message', async () => {
    apv.asleep = true;
    await mine(pixel, 'Pen').locator(id('mark-sold')).click();
    await pixel.locator(id('signer-bar'), { hasText: 'Open it and approve there' }).waitFor();
    await shot(pixel, 'signer-waiting');
    await pixel.click(id('signer-stop')); // or three minutes, but nobody should have to
    await pixel.locator('#toast', { hasText: 'No answer from your signer app' }).waitFor();
    await pixel.locator(id('signer-bar')).waitFor({ state: 'hidden' });
    apv.asleep = false;
    assert(await mine(pixel, 'Pen').locator(id('my-listing-state')).textContent() === '1 left', 'it changed anyway');
  });

  await step('a signer in the browser signs straight in', async () => {
    const sk = generateSecretKey();
    const desk = await open(chrome, { viewport: { width: 1100, height: 800 } });
    await desk.exposeFunction('deskSign', (t) => finalizeEvent(t, sk));
    await desk.addInitScript((pk) => { window.nostr = { getPublicKey: async () => pk, signEvent: (t) => window.deskSign(t) }; }, getPublicKey(sk));
    await go(desk, '#/sell');
    await desk.locator(id('acct-have'), { hasText: 'in this browser' }).click();
    await desk.waitForSelector(id('sell-title'), { timeout: 12000 });
    const s = await state(desk);
    assert(s.active === getPublicKey(sk) && s.kinds.join() === 'nip07', JSON.stringify(s));
    await desk.context().close();
    const plain = await open(chrome, { viewport: { width: 1100, height: 900 } });
    await go(plain, '#/sell');
    await plain.click(id('acct-have'));
    await plain.waitForSelector('.qr-box svg'); // no signer here: scan with the phone that has one
    await plain.waitForSelector(id('signer-waiting'));
    await shot(plain, 'account-3-computer');
    await plain.context().close();
  });

  await step('switch to a new account: My listings, the counter, orders and the wallet are its own, also after a reload', async () => {
    const own = new SignerApp();
    const p = await open(chrome, PIXEL);
    const using = async (name) => {
      await p.click('#account-btn');
      await p.locator(`${id('menu-account')}:has(strong:text-matches("^${name}"))`).click();
      await p.waitForFunction((n) => window.__FREEMAN_APP__.identity.getActiveRecord()?.name.startsWith(n) && document.querySelector('#foot-id').textContent.startsWith(n), name);
    };
    await go(p, '#/inperson');
    await p.click(id('acct-none'));
    await p.fill(id('setup-name'), 'Table 4');
    await p.waitForTimeout(150);
    await shot(p, 'account-4-new');
    await p.click(id('setup-name-go'));
    await p.click(id('setup-practice'));
    await p.click(id('setup-item-go'));
    await p.waitForSelector(id('inperson-qr-stage'));
    const first = (await state(p)).active;
    const link = await p.locator(id('inperson-qr-stage')).getAttribute('data-link');
    await p.evaluate(() => { const a = window.__FREEMAN_APP__; a.wallets.lud16 = 'table4@wallet.example'; return a.persistWallets(); });
    await go(p, '#/identity');
    await p.locator(id('switch-panel')).scrollIntoViewIfNeeded();
    await shot(p, 'account-5-switch');
    await p.click(id('use-own'));
    await openSigner(p, own);
    await p.locator(`${id('account')} strong`, { hasText: 'npub1' }).waitFor({ timeout: 15000 }); // no profile yet, so their key stands in for a name
    assert((await state(p)).active === own.pubkey, 'not switched');

    const empty = async (when) => {
      await p.waitForSelector(id('no-listings'));
      await p.waitForTimeout(700); // the relays have answered by now
      assert(!await p.locator(id('my-listing')).count(), `the old account's listing shows ${when}`);
      await p.locator(id('elsewhere'), { hasText: 'Table 4 has 1 listing' }).waitFor();
    };
    await go(p, '#/listings');
    await empty('after switching');
    await shot(p, 'switch-1-new-account');
    await p.reload();
    await empty('after a reload');
    await go(p, '#/wallets');
    await p.waitForSelector(id('lud16-input'));
    assert(await p.inputValue(id('lud16-input')) === '' && !(await p.locator('main').textContent()).includes('wallet.example'), 'the old account’s address shows under the new one');
    await p.locator(id('same-wallet'), { hasText: 'Table 4' }).waitFor();
    await shot(p, 'switch-2-wallets');
    await go(p, '#/inperson');
    await p.waitForSelector(id('lud16-input')); // it asks where the new one gets paid
    assert(!await p.locator(id('inperson-qr-stage')).count(), 'the old account’s code is on the counter');

    // back again, from the face at the top, with the page open
    await go(p, '#/listings');
    await empty('before switching back');
    await using('Table 4');
    await mine(p, 'Pen').waitFor();
    await shot(p, 'switch-3-back');
    await using('npub1');
    await p.waitForSelector(id('no-listings'));
    assert(!await mine(p, 'Pen').count(), 'the list did not change on the spot');
    await p.click(id('elsewhere-switch'));
    await mine(p, 'Pen').waitFor();
    await p.reload();
    await mine(p, 'Pen').waitFor();
    assert((await state(p)).active === first, 'the reload forgot the switch');
    await go(p, '#/wallets');
    await p.locator(id('lud16-live'), { hasText: 'table4@wallet.example' }).waitFor();
    await practise(p, '#/inperson');
    await p.waitForSelector(id('inperson-qr-stage'));
    assert(await p.evaluate(() => window.__FREEMAN_APP__.till.current().seller) === first, 'the pen’s code is signed by the wrong account');

    const buyer = await open(safari, IPHONE); // the code shown before all that still opens
    await go(buyer, `#p/${link}`);
    await buyer.waitForSelector(id('pay-btn'));
    assert(!await buyer.locator(id('account-picker')).count() && !(await state(buyer)).kinds.length, 'a buyer was asked to sign in');
    await buyer.context().close();
    await p.context().close();
    own.close();
  });

  await step('My listings on another computer says why it’s empty and brings the account over', async () => {
    const phone = await open(chrome, PIXEL);
    await go(phone, '#/listings');
    await phone.click(id('acct-none'));
    await phone.fill(id('setup-name'), 'Phone shop');
    await phone.click(id('setup-name-go'));
    await phone.waitForSelector(id('no-listings'));
    await practise(phone, '#/sell');
    await phone.fill(id('sell-title'), 'Phone Pen');
    await phone.fill(id('sell-price'), '500');
    await phone.click(id('publish-listing-btn'));
    await phone.waitForSelector(id('go-counter'));
    await go(phone, '#/identity');
    await phone.fill(id('backup-pass-input'), 'a-long-password');
    await phone.click(id('export-backup-btn'));
    const backup = await phone.locator(`${id('exported-ncryptsec')} code`).textContent({ timeout: 30000 });
    const seller = (await state(phone)).active;
    const bring = async (p) => {
      await p.fill(id('nsec-input'), `${backup}\n`);
      await p.fill(id('nsec-pass-input'), 'a-long-password');
      await p.click(id('import-secret-btn'));
      await mine(p, 'Phone Pen').locator(id('take-down')).waitFor({ timeout: 25000 });
      assert((await state(p)).active === seller, 'not the same account');
    };
    // A computer that has never been used
    const desk = await open(chrome, { viewport: { width: 1100, height: 900 } });
    await go(desk, '#/listings');
    await desk.click(id('acct-bring'));
    await desk.waitForTimeout(150);
    await shot(desk, 'listings-4-bring');
    await bring(desk);
    // One that made itself a second account first
    const two = await open(chrome, { viewport: { width: 1100, height: 900 } });
    await go(two, '#/listings');
    await two.click(id('acct-none'));
    await two.fill(id('setup-name'), 'Computer');
    await two.click(id('setup-name-go'));
    await two.locator(id('no-listings'), { hasText: 'Computer' }).waitFor();
    await shot(two, 'listings-5-empty');
    await two.click(id('bring-account'));
    await bring(two);
    // and an edit from there reaches the same listing
    await mine(two, 'Phone Pen').locator(id('mark-sold')).click();
    await mine(two, 'Phone Pen').locator(id('my-listing-state'), { hasText: 'Sold' }).waitFor();
    await two.waitForTimeout(400);
    const evs = await ask(relay, { kinds: [30402], authors: [seller] });
    assert(evs.length === 1 && evs[0].tags.some((x) => x[0] === 'status' && x[1] === 'sold'), 'the listing was not changed in place');
    await Promise.all([phone, desk, two].map((p) => p.context().close()));
  });

  await step('a phone with an older copy installed is offered the new one', async () => {
    const dist = path.resolve(here, '../../dist');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeman-old-'));
    fs.cpSync(dist, dir, { recursive: true });
    const edit = (f, a, b) => { const s = fs.readFileSync(path.join(dir, f), 'utf8'); assert(s.includes(a), `${f} has no ${a}`); fs.writeFileSync(path.join(dir, f), s.replaceAll(a, b)); };
    const words = ['app.js', ...fs.readdirSync(path.join(dir, 'chunks')).map((f) => `chunks/${f}`)].find((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('My listings'));
    edit(words, 'My listings', 'Old listings');
    edit('sw.js', 'const CACHE = \'freeman-shell-', 'const CACHE = \'freeman-shell-old');
    const served = await serveSite(dir);
    try {
      const p = await open(chrome, PIXEL);
      const url = `${served.url}?relays=${encodeURIComponent(relay.url)}#/listings`;
      await p.goto(url);
      await p.waitForFunction(() => navigator.serviceWorker.controller);
      await p.locator('h1', { hasText: 'Old listings' }).waitFor();
      fs.cpSync(dist, dir, { recursive: true }); // the new version goes live
      await p.reload();
      await p.locator('h1', { hasText: 'Old listings' }).waitFor(); // still the sealed old copy, until they say so
      await p.locator('button', { hasText: 'Update now' }).click({ timeout: 15000 });
      await p.locator('h1', { hasText: 'My listings' }).waitFor({ timeout: 15000 });
      await p.context().close();
    } finally { await served.stop(); }
  });

  await step('no script errors', async () => { assert(!problems.length, [...new Set(problems)].join(' | ')); });
} finally {
  apv.close();
  await Promise.all([chrome.close(), safari.close()]);
  await Promise.all([relay.kill(), far.kill(), site.stop()]);
}
console.log(`\n${results.filter(Boolean).length} of ${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
