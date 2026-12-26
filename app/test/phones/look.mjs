// Light and dark, and the page reaching every edge of a phone: the switch, a reload, a browser that darkens websites by
// itself, the colour of the phone's own bars, and the room kept free for them.
//   node look.mjs [out-folder]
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
const [relay, site] = await Promise.all([startRelay(), serveSite(path.resolve(process.env.DIST || path.join(here, '../../dist')))]);
const base = `${site.url}?relays=${encodeURIComponent(relay.url)}&rehearsal=1`;
const start = (more = []) => chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-sandbox', ...more, ...(process.env.CHROME ? ['--headless=shell'] : [])] });
const [chrome, darkener] = await Promise.all([start(), start(['--blink-settings=forceDarkModeEnabled=true'])]);
const WHITE = 'rgb(255, 255, 255)';
const BLACK = 'rgb(16, 16, 16)';
let failed = 0;
let ran = 0;
const same = (a, b, why) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${why}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`); };
const near = (a, b, why) => { if (Math.abs(a - b) > 1) throw new Error(`${why}: ${a} instead of ${b}`); };
async function step(name, fn) { ran++; try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message.split('\n').slice(0, 3).join(' ')}`); } }

/** `room` is what an installed app gets on a phone: a status bar above and a gesture bar below that the page runs under. */
async function open({ browser = chrome, scheme = 'light', width = 412, height = 892, room = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, isMobile: width < 960, hasTouch: width < 960, deviceScaleFactor: 2 });
  ctx.setDefaultTimeout(12000);
  await onlyThisMachine(ctx);
  const p = await ctx.newPage();
  if (room) { const cdp = await ctx.newCDPSession(p); await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: room }); }
  await p.goto(`${base}#/`);
  await p.locator('#main-nav a').first().waitFor({ state: 'attached' });
  return p;
}
const seen = (p) => p.evaluate(() => ({ page: getComputedStyle(document.body).backgroundColor, header: getComputedStyle(document.querySelector('.top')).backgroundColor, bars: document.querySelector('meta[name=theme-color]').content, on: document.querySelector('#appearance input:checked').value }));
const hex = (rgb) => `#${rgb.match(/\d+/g).slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`;
async function choose(p, mode) {
  if (await p.locator('#menu-toggle').isVisible() && !(await p.locator('.top.expanded').count())) await p.click('#menu-toggle');
  await p.click(`#appearance label:has(input[value=${mode}])`);
}
async function looks(p, colour, mode, why) {
  const s = await seen(p);
  same([s.page, s.on], [colour, mode], why);
  same(s.bars, hex(s.header), `${why}, the phone's bars`);
}

try {
  for (const [size, width, height] of [['a phone', 412, 892], ['a tablet', 820, 1100], ['a computer', 1440, 900]]) {
    await step(`${size}: Light, Dark and System do what they say, also after a reload`, async () => {
      await Promise.all(['light', 'dark'].map(async (scheme) => {
        const p = await open({ scheme, width, height });
        for (const [mode, want] of [['light', WHITE], ['dark', BLACK], ['system', scheme === 'dark' ? BLACK : WHITE]]) {
          await choose(p, mode);
          await looks(p, want, mode, `${mode} on a ${scheme} device`);
          await p.reload();
          await p.locator('#main-nav a').first().waitFor({ state: 'attached' });
          await looks(p, want, mode, `${mode} on a ${scheme} device after a reload`);
        }
        await p.emulateMedia({ colorScheme: scheme === 'dark' ? 'light' : 'dark' });
        await p.waitForTimeout(150);
        await looks(p, scheme === 'dark' ? WHITE : BLACK, 'system', 'System follows the device when it changes');
        await p.context().close();
      }));
    });
  }

  await step('Light is light in a browser that darkens websites by itself', async () => {
    const p = await open({ browser: darkener, scheme: 'dark' });
    await choose(p, 'light');
    await looks(p, WHITE, 'light', 'chosen Light');
    const px = await p.evaluate(async (png) => { const i = new Image(); i.src = `data:image/png;base64,${png}`; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); return [...g.getImageData(4, i.height - 6, 1, 1).data].slice(0, 3); }, (await p.screenshot()).toString('base64'));
    same(px, [255, 255, 255], 'what is really on the screen');
    await p.context().close();
  });

  await step('the chosen look is there before the app has loaded, so a reload never flashes', async () => {
    const p = await open({ scheme: 'dark' });
    await choose(p, 'light');
    await p.evaluate(() => navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))));
    await p.route('**/app.js', () => {});
    await p.goto(`${base}&again=1#/`, { waitUntil: 'commit' });
    const drawn = await p.waitForFunction(() => { const c = document.body && getComputedStyle(document.body).backgroundColor; return c && c !== 'rgba(0, 0, 0, 0)' && c; }); // the first colour once the styles are in
    same(await drawn.jsonValue(), WHITE, 'the first thing drawn');
    same(await p.locator('.boot').count(), 1, 'the app itself has not started');
    await p.context().close();
  });

  for (const scheme of ['light', 'dark']) {
    await step(`installed on a ${scheme} phone: it fills the screen, and nothing hides under the phone's bars`, async () => {
      const room = { top: 48, bottom: 30 };
      const p = await open({ scheme, room });
      await p.goto(`${base}#/identity/add`);
      await p.click(id('acct-none'));
      await p.fill(id('setup-name'), 'Mira');
      await p.click(id('setup-name-go'));
      await p.locator('#account-btn[aria-label*="Using"]').waitFor();
      for (const [name, hash] of [['front', '#/'], ['orders', '#/orders'], ['listings', '#/listings'], ['sell', '#/sell'], ['wallets', '#/wallets'], ['settings', '#/settings'], ['relays', '#/relays'], ['move', '#/move'], ['counter', '#/inperson']]) {
        await p.goto(`${base}${hash}`);
        await p.waitForTimeout(350);
        const m = await p.evaluate(() => {
          scrollTo(0, document.documentElement.scrollHeight);
          const box = (q) => document.querySelector(q).getBoundingClientRect();
          const at = { head: box('.top').top, brand: box('.brand').top, foot: box('.foot').bottom, high: document.documentElement.scrollHeight, spill: document.documentElement.scrollWidth - innerWidth };
          const drawn = (x, y) => { for (let e = document.elementFromPoint(x, y); e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (!/, 0\)$|transparent/.test(c)) return c; } return getComputedStyle(document.documentElement).backgroundColor; };
          return { ...at, top: drawn(20, 4), low: drawn(20, innerHeight - 4), header: getComputedStyle(document.querySelector('.top')).backgroundColor, page: getComputedStyle(document.body).backgroundColor };
        });
        near(m.head, 0, `${name}: the header starts at the top edge`);
        if (m.brand < room.top) throw new Error(`${name}: the name is under the status bar (${m.brand})`);
        near(m.foot, 892 - room.bottom, `${name}: the page ends right above the gesture bar`);
        same([m.top, m.low], [m.header, m.page], `${name}: the colours at the edges`);
        if (m.spill > 0) throw new Error(`${name} is ${m.spill}px too wide`);
        await p.evaluate(() => scrollTo(0, 0));
        await p.screenshot({ path: path.join(out, `look-${scheme}-${name}.png`) });
      }
      await p.click('#menu-toggle');
      await p.screenshot({ path: path.join(out, `look-${scheme}-menu.png`) });
      await p.context().close();
    });
  }

  await step('held sideways, the camera cuts nothing off', async () => {
    const p = await open({ width: 892, height: 412, room: { left: 48, right: 48 } });
    const m = await p.evaluate(() => { const b = document.querySelector('.brand').getBoundingClientRect(); const k = document.querySelector('#menu-toggle').getBoundingClientRect(); const h = document.querySelector('main').firstElementChild.getBoundingClientRect(); return [b.left, innerWidth - k.right, h.left, innerWidth - h.right]; });
    if (Math.min(...m) < 48) throw new Error(`something is under the camera: ${m.map(Math.round)}`);
    await p.context().close();
  });
} finally { await Promise.all([chrome.close(), darkener.close(), relay.kill(), site.stop()]); }
console.log(`${ran - failed} of ${ran} passed`);
process.exit(failed ? 1 : 0);
