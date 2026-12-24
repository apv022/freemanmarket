// Managing accounts, several photos, areas and the dropdowns, on a Pixel-sized phone, an iPhone-sized one and
// a computer.
//   node shop.mjs [out-folder]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import WebSocket from 'ws';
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
const go = (p, hash) => (p.url() === `${base}${hash}` ? p.reload() : p.goto(`${base}${hash}`)); // same address means nothing would happen
const shot = (p, name) => p.waitForTimeout(260).then(() => p.screenshot({ path: path.join(out, `${name}.png`), animations: 'disabled' }));
const active = (p) => p.evaluate(() => window.__FREEMAN_APP__.identity.getActiveRecord()?.name || '');
const ask = (filter) => new Promise((ok, no) => {
  const ws = new WebSocket(relay.url);
  const got = [];
  const t = setTimeout(() => { ws.close(); no(new Error('relay did not answer')); }, 5000);
  ws.on('open', () => ws.send(JSON.stringify(['REQ', 'q', filter])));
  ws.on('message', (m) => { const x = JSON.parse(String(m)); if (x[0] === 'EVENT') got.push(x[2]); if (x[0] === 'EOSE') { clearTimeout(t); ws.close(); ok(got); } });
  ws.on('error', no);
});
async function until(fn, why) { for (let i = 0; i < 50; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 120)); } throw new Error(why); }
async function step(name, fn) {
  try { await fn(); results.push(true); console.log(`ok   ${name}`); } catch (err) {
    results.push(false);
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 3).join(' ')}`);
    for (const [i, ctx] of [...chrome.contexts(), ...safari.contexts()].entries()) for (const p of ctx.pages()) await p.screenshot({ path: path.join(out, `fail-shop-${results.length}-${i}.png`) }).catch(() => {});
  }
}
async function newShop(p, name) {
  await go(p, '#/identity/add');
  const none = p.locator(id('acct-none'));
  await none.click();
  await p.fill(id('setup-name'), name);
  await p.click(id('setup-name-go'));
  await until(async () => (await active(p)) === name, `${name} was not made`);
}
// a photo that says where it was taken, the way a phone's camera writes it
const plain = fs.readFileSync(path.join(here, 'pen.jpg'));
const note = Buffer.from('Exif\0\0GPSLatitude 49.123456 GPSLongitude -122.123456 SECRETSPOT');
const located = Buffer.concat([plain.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, note.length + 2]), note, plain.subarray(2)]);
const pics = (n) => Array.from({ length: n }, (_, i) => ({ name: `p${i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.concat([located, Buffer.from([i])]) }));
const useOwnServer = (p) => p.evaluate((u) => { const a = window.__FREEMAN_APP__; a.settings.blossomServers = [u]; return a.persistSettings(); }, site.url.replace(/\/$/, ''));

const pixel = await open(chrome, PIXEL);
const iphone = await open(safari, IPHONE);
const desk = await open(chrome, { ...DESK, geolocation: { latitude: 49.1101, longitude: -122.8301 }, permissions: ['geolocation'] });
try {
  await step('the face at the top: nobody, then two accounts, and switching', async () => {
    await go(pixel, '#/');
    await pixel.click('#account-btn');
    await pixel.waitForSelector(id('acct-have')); // nobody signed in: straight to the question
    await newShop(pixel, 'Pat');
    await newShop(pixel, 'Pat’s records');
    await go(pixel, '#/');
    await pixel.click('#account-btn');
    await pixel.waitForSelector(id('account-menu'));
    assert(await pixel.locator(id('menu-account')).count() === 2, 'both accounts should be there');
    await shot(pixel, 'face-1-menu');
    await pixel.locator(id('menu-account'), { hasText: 'Pat' }).first().click();
    await until(async () => (await active(pixel)) === 'Pat', 'did not switch');
    await pixel.reload();
    await until(async () => (await active(pixel)) === 'Pat', 'forgot the switch');
    // The account is read from storage a moment before the page draws.
    await until(async () => (await pixel.locator('#account-btn').getAttribute('aria-label')) === 'Accounts. Using Pat', 'the button does not say who');
    await pixel.keyboard.press('Tab');
  });

  await step('accounts page: a name and a picture for one made here', async () => {
    await useOwnServer(pixel);
    await go(pixel, '#/identity');
    await shot(pixel, 'face-2-accounts');
    await pixel.fill(id('profile-name'), 'Pat’s pens');
    await pixel.click(id('profile-save'));
    await until(async () => (await active(pixel)) === 'Pat’s pens', 'name');
    await pixel.setInputFiles(id('profile-picture'), pics(1));
    await pixel.locator('#account-btn .avatar img').waitFor();
    const [ev] = await until(async () => { const e = await ask({ kinds: [0], authors: [await pixel.evaluate(() => window.__FREEMAN_APP__.identity.getActiveRecord().pubkey)] }); e.sort((a, b) => b.created_at - a.created_at); return e[0] && JSON.parse(e[0].content).picture ? e : null; }, 'the picture never reached the relay');
    assert(JSON.parse(ev.content).name === 'Pat’s pens', 'the picture wiped the name');
  });

  await step('an account from elsewhere shows its own name and picture, and offers no form', async () => {
    const secret = '1'.repeat(63) + '7';
    await pixel.evaluate(async ([sk, pic]) => {
      const a = window.__FREEMAN_APP__;
      const rec = await a.identity.importSecret(sk);
      const s = a.identity.signerFor(rec.pubkey);
      await a.pool.publish(await s.signEvent({ kind: 0, tags: [], content: JSON.stringify({ name: 'apv', display_name: 'APV on Nostr', picture: pic, nip05: 'x@y.z' }) }));
      await a.welcomeAccount(rec);
    }, [secret, `${site.url}assets/icon-192.png`]);
    await go(pixel, '#/identity');
    const card = pixel.locator(id('account'), { hasText: 'APV on Nostr' });
    await card.locator('.avatar img').waitFor();
    assert(!await card.locator(id('profile-name')).count(), 'it offers to change a name that isn’t ours');
    await shot(pixel, 'face-3-own-account');
  });

  await step('removing one with a key elsewhere says it stays on Nostr', async () => {
    const card = pixel.locator(id('account'), { hasText: 'APV on Nostr' });
    if (!await card.locator(id('remove-account')).count()) await card.locator(id('manage-account')).click();
    await card.locator(id('remove-account')).click();
    await card.locator(id('remove-ask'), { hasText: 'stays on Nostr' }).waitFor();
    await card.locator(id('remove-yes')).click();
    await card.waitFor({ state: 'detached' });
    await pixel.reload();
    await pixel.waitForSelector(id('account'));
    assert(await pixel.locator(id('account')).count() === 2, 'it came back');
    const stored = await pixel.evaluate(async () => JSON.stringify(await window.__FREEMAN_APP__.store.get('identities_v2')));
    assert(!stored.includes('APV on Nostr'), 'still stored');
  });

  await step('removing the only copy of a key takes a second yes and offers the backup first', async () => {
    const card = pixel.locator(id('account'), { hasText: 'Pat’s records' });
    await card.locator(id('manage-account')).click();
    await card.locator(id('remove-account')).click();
    await card.locator(id('remove-ask'), { hasText: 'nobody can ever open this account again' }).waitFor();
    assert(await card.locator(id('remove-yes')).isDisabled(), 'one tap would have lost it');
    await card.locator(id('remove-ask')).scrollIntoViewIfNeeded();
    await shot(pixel, 'face-4-only-copy');
    await card.locator(id('backup-first')).click();
    assert(await pixel.evaluate(() => document.activeElement?.dataset.testid) === 'backup-pass-input', 'not taken to the backup');
    await card.locator(id('remove-account')).click();
    await card.locator(id('remove-sure')).check();
    await card.locator(id('remove-yes')).click();
    await card.waitFor({ state: 'detached' });
    assert(await active(pixel) !== 'Pat’s records', 'still in use');
  });

  await step('four photos, main one picked, location stripped, and an area from the list', async () => {
    await go(pixel, '#/sell');
    await pixel.fill(id('sell-title'), 'Record player');
    await pixel.fill(id('sell-price'), '9000');
    await pixel.setInputFiles(id('photo-input'), pics(3));
    await pixel.setInputFiles(id('photo-input'), [{ name: 'bike.png', mimeType: 'image/png', buffer: fs.readFileSync(path.join(here, '../../assets/icon-192.png')) }]);
    await until(async () => await pixel.locator('.photo-grid img').count() === 4, 'four photos');
    await pixel.locator(id('photo-main')).last().click();
    await pixel.fill(id('sell-area'), '');
    await pixel.locator(id('sell-area')).pressSequentially('surr');
    await pixel.locator('.suggest [role=option]', { hasText: 'Surrey, BC' }).waitFor();
    await pixel.locator(id('sell-area')).scrollIntoViewIfNeeded();
    await shot(pixel, 'form-1-area');
    await pixel.locator('.suggest [role=option]', { hasText: 'Surrey, BC' }).click();
    await pixel.evaluate(() => scrollTo(0, 0));
    await shot(pixel, 'form-2-photos');
    await pixel.click(id('publish-listing-btn'));
    await pixel.waitForSelector(id('listing-live-panel'), { timeout: 20000 });
    const ev = await until(async () => (await ask({ kinds: [30402], '#t': ['freemanmarket'] })).find((e) => e.tags.some((x) => x[1] === 'Record player')), 'not on the relay');
    const get = (n) => ev.tags.filter((x) => x[0] === n);
    assert(get('image').length === 4 && get('image').every((x) => x[1].startsWith('http')), `${get('image').length} images`);
    assert(get('location')[0][1] === 'Surrey, BC' && /^c2[0-9a-z]{3}$/.test(get('g')[0][1]), JSON.stringify(get('g')));
    for (const bytes of site.media.values()) assert(!bytes.includes('Exif') && !bytes.includes('SECRETSPOT'), 'a photo still says where it was taken');
  });

  await step('a buyer swipes through every photo', async () => {
    await go(iphone, '#/');
    await iphone.locator(id('listing-card'), { hasText: 'Record player' }).click();
    await iphone.waitForSelector(id('gallery'));
    assert(await iphone.locator(id('gallery-thumb')).count() === 4, 'thumbs');
    await shot(iphone, 'photos-1-item');
    await iphone.locator(id('gallery-thumb')).nth(2).click();
    await iphone.locator(`${id('gallery-thumb')}[aria-current=true][aria-label="photo 3"]`).waitFor();
  });

  await step('editing: a photo comes off, the rest and the area stay', async () => {
    await go(pixel, '#/listings');
    await pixel.locator(id('my-listing'), { hasText: 'Record player' }).locator(id('edit-listing')).click();
    await until(async () => await pixel.locator('.photo-grid img').count() === 4, 'the old photos');
    await pixel.locator(id('photo-remove')).nth(1).click();
    await pixel.click(id('publish-listing-btn'));
    await pixel.waitForSelector(id('my-listing'));
    const ev = await until(async () => (await ask({ kinds: [30402], '#t': ['freemanmarket'] })).find((e) => e.tags.filter((x) => x[0] === 'image').length === 3), 'the photo is still there');
    assert(ev.tags.filter((x) => x[0] === 'imeta').length === 3 && ev.tags.some((x) => x[0] === 'g') && ev.tags.some((x) => x[1] === 'Surrey, BC'), 'something else changed');
  });

  await step('a video: cleaned on the phone, sent with a count, and it plays for a buyer', async () => {
    const clip = fs.readFileSync(path.join(here, 'clip.mp4'));
    assert(clip.includes('49.1234'), 'the clip should say where it was filmed');
    await useOwnServer(pixel);
    await go(pixel, '#/sell');
    await pixel.fill(id('sell-title'), 'Kick scooter');
    await pixel.fill(id('sell-price'), '4000');
    await pixel.setInputFiles(id('photo-input'), [{ name: 'broken.mp4', mimeType: 'video/mp4', buffer: clip.subarray(0, 9000) }]);
    await pixel.locator('#toast', { hasText: 'can’t be used here' }).waitFor();
    assert(await pixel.locator('.photo-shot.video').count() === 0, 'the broken one stayed');
    await pixel.setInputFiles(id('photo-input'), [{ name: 'clip.mp4', mimeType: 'video/mp4', buffer: clip }, ...pics(1)]);
    await pixel.locator(id('video-tag'), { hasText: 'Video' }).waitFor();
    await pixel.locator('.photo-shot.video img').waitFor();
    await shot(pixel, 'video-1-form');
    await pixel.click(id('publish-listing-btn'));
    await pixel.waitForSelector(id('listing-live-panel'), { timeout: 20000 });
    const ev = await until(async () => (await ask({ kinds: [30402] })).find((e) => e.tags.some((x) => x[1] === 'Kick scooter')), 'not listed');
    const vid = ev.tags.find((x) => x[0] === 'imeta' && x.includes('m video/mp4'));
    assert(vid && ev.tags.filter((x) => x[0] === 'image').length === 1, `tags: ${JSON.stringify(ev.tags)}`);
    for (const bytes of site.media.values()) assert(!bytes.includes('49.1234') && !bytes.includes('SECRET'), 'a file still says where it was made');
    await go(desk, '#/');
    await desk.locator(id('listing-card'), { hasText: 'Kick scooter' }).click();
    await desk.locator(id('gallery-thumb')).nth(1).click();
    await desk.locator(`${id('gallery-thumb')}[aria-current=true][aria-label="video 1"]`).waitFor();
    await desk.waitForTimeout(300); // swiping past a video pauses it
    const v = desk.locator(id('item-video'));
    await v.evaluate((x) => { x.muted = true; return x.play(); });
    await until(() => v.evaluate((x) => x.currentTime > 0.3 && x.videoWidth === 240), 'it doesn’t play');
    await shot(desk, 'video-2-computer');
    await go(iphone, '#/');
    await iphone.locator(id('listing-card'), { hasText: 'Kick scooter' }).click();
    await iphone.locator(id('gallery-thumb')).nth(1).click();
    await iphone.waitForTimeout(500);
    await shot(iphone, 'video-3-item');
  });

  await step('a video stuck on bad Wi-Fi never holds up a listing', async () => {
    await go(pixel, '#/sell');
    site.stuck = true;
    await pixel.fill(id('sell-title'), 'Scooter helmet');
    await pixel.fill(id('sell-price'), '900');
    await pixel.setInputFiles(id('photo-input'), [{ name: 'clip.mp4', mimeType: 'video/mp4', buffer: fs.readFileSync(path.join(here, 'clip.mp4')) }]);
    await pixel.locator('.photo-shot.video img').waitFor();
    await pixel.click(id('publish-listing-btn'));
    await pixel.locator(id('video-skip')).scrollIntoViewIfNeeded();
    await shot(pixel, 'video-4-waiting');
    await pixel.click(id('video-skip'));
    await pixel.waitForSelector(id('listing-live-panel'), { timeout: 20000 });
    site.stuck = false;
  });

  await step('no image server: the main photo still goes, and it says so', async () => {
    await pixel.evaluate(() => { window.__FREEMAN_APP__.settings.blossomServers = ['http://127.0.0.1:9']; return window.__FREEMAN_APP__.persistSettings(); });
    await go(pixel, '#/sell');
    await pixel.fill(id('sell-title'), 'Offline lamp');
    await pixel.fill(id('sell-price'), '100');
    await pixel.setInputFiles(id('photo-input'), pics(3));
    await pixel.click(id('publish-listing-btn'));
    await pixel.locator('#toast', { hasText: '2 didn’t make it' }).waitFor({ timeout: 20000 });
    const ev = await until(async () => (await ask({ kinds: [30402] })).find((e) => e.tags.some((x) => x[1] === 'Offline lamp')), 'not listed');
    assert(ev.tags.filter((x) => x[0] === 'image').length === 1 && JSON.stringify(ev).length < 40000, 'too big for a relay');
  });

  await step('dropdown on a phone rises from the bottom, on both', async () => {
    for (const [p, name] of [[pixel, 'pixel'], [iphone, 'iphone']]) {
      if (p === iphone) await newShop(p, 'Riley');
      await go(p, '#/sell');
      await p.click(id('sell-delivery'));
      await p.locator('[role=option]', { hasText: 'Shipping' }).waitFor();
      await shot(p, `menu-1-${name}`);
      const box = await p.locator('.dd-sheet:not(.hidden)').boundingBox();
      assert(Math.abs(box.y + box.height - p.viewportSize().height) < 2, 'not at the bottom');
      await p.locator('[role=option]', { hasText: 'Shipping' }).click();
      await p.waitForSelector(id('sell-terms'));
      await p.click(id('sell-delivery'));
      await p.mouse.click(100, 60); // tapping beside it closes it
      await p.locator('.dd-sheet:not(.hidden)').waitFor({ state: 'detached' });
      assert(/Shipping/.test(await p.locator(id('sell-delivery')).innerText()), 'it changed by itself');
    }
  });

  await step('dropdown on a computer: keyboard only, and what a screen reader is told', async () => {
    await newShop(desk, 'Desk');
    await go(desk, '#/sell');
    const dd = desk.locator(id('sell-delivery'));
    await dd.focus();
    await desk.keyboard.press('ArrowDown');
    assert(await dd.getAttribute('aria-expanded') === 'true' && await dd.getAttribute('role') === 'combobox', 'roles');
    await desk.keyboard.press('End');
    const at = await dd.getAttribute('aria-activedescendant');
    assert(/Digital/.test(await desk.locator(`[id="${at}"]`).innerText()), 'End');
    await shot(desk, 'menu-2-computer');
    await desk.keyboard.press('Escape');
    assert(/In person/.test(await dd.innerText()), 'Escape should change nothing');
    await desk.keyboard.press('s');
    await desk.keyboard.press('Enter');
    assert(/Shipping/.test(await dd.innerText()) && await dd.getAttribute('aria-expanded') === 'false', 'typing a letter');
    assert(await desk.evaluate(() => document.activeElement.dataset.testid) === 'sell-delivery', 'focus went somewhere else');
    assert(await desk.getByRole('combobox', { name: 'How do they get it?' }).count() === 1, 'no name for a screen reader');
  });

  await step('near me fills a town, never a position, and nothing is asked until it’s tapped', async () => {
    await go(desk, '#/sell');
    await desk.waitForTimeout(300);
    assert(await desk.inputValue(id('sell-area')) === '', 'it filled itself in');
    await desk.click(id('area-near'));
    await until(async () => await desk.inputValue(id('sell-area')) === 'Surrey, BC', 'no town');
    assert(await desk.locator(id('area-near-chip')).count() > 1, 'no other towns offered');
    await shot(desk, 'form-3-computer');
    await desk.fill(id('sell-title'), 'Desk lamp');
    await desk.fill(id('sell-price'), '100');
    await desk.click(id('publish-listing-btn'));
    const ev = await until(async () => (await ask({ kinds: [30402] })).find((e) => e.tags.some((x) => x[1] === 'Desk lamp')), 'not listed');
    assert(!/49\.11|122\.83/.test(JSON.stringify(ev)), 'the position is in the listing');
    await desk.waitForSelector(id('listing-live-panel'));
    await until(() => desk.evaluate(async () => (await window.__FREEMAN_APP__.store.get('areas_v1'))?.length), 'the area wasn’t kept');
    await go(desk, '#/sell');
    await desk.click(id('area-recent-chip'));
    assert(await desk.inputValue(id('sell-area')) === 'Surrey, BC', 'last time’s area');
  });

  await step('the accounts menu on a computer, by keyboard', async () => {
    await newShop(desk, 'Desk two');
    await go(desk, '#/');
    await desk.waitForSelector(id('listing-card'));
    await desk.locator('#account-btn').focus();
    await desk.keyboard.press('Enter');
    await desk.waitForSelector(id('account-menu'));
    await shot(desk, 'face-5-computer');
    await desk.keyboard.press('Escape');
    assert(await desk.evaluate(() => document.activeElement.id) === 'account-btn' && await desk.locator(id('account-menu')).isHidden(), 'Escape');
    await go(desk, '#/identity');
    await shot(desk, 'face-6-computer-accounts');
    await go(desk, '#/');
    await desk.click('main summary');
    await desk.click(id('filter-category'));
    await shot(desk, 'menu-3-filter');
  });

  await step('no script errors', async () => { assert(!problems.length, [...new Set(problems)].join(' | ')); });
} finally {
  await Promise.all([chrome.close(), safari.close()]);
  await Promise.all([relay.kill(), site.stop()]);
}
console.log(`\n${results.filter(Boolean).length} of ${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
