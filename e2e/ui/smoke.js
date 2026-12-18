// Optional browser click-through against the two demo peers (scripts/demo.sh must be running).
// npm ci && node smoke.js   — uses a headless Chromium from @sparticuz/chromium.
require('fs').mkdirSync(require('path').join(__dirname, 'shots'), { recursive: true });
const chromium = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');
const A = 'http://127.0.0.1:7420', B = 'http://127.0.0.1:7430';
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await puppeteer.launch({ executablePath: await chromium.executablePath(), args: chromium.args, headless: true });
  const page = async (base) => {
    const p = await browser.newPage();
    await p.setViewport({ width: 1100, height: 900 });
    p.on('pageerror', (e) => errors.push(base + ' pageerror: ' + e.message));
    p.on('console', (m) => { if (m.type() === 'error') errors.push(base + ' console: ' + m.text()); });
    await p.goto(base + '/', { waitUntil: 'networkidle0' });
    return p;
  };
  const a = await page(A), b = await page(B);
  const go = async (p, h) => { await p.evaluate((h) => { location.hash = h; }, h); await sleep(600); };
  // Alice lists a bike with a photo
  await go(a, '#/sell');
  await a.type('#title', 'Commuter bike');
  await a.select('#category', await a.$eval('#category option:nth-child(2)', (o) => o.value));
  await a.select('#condition', await a.$eval('#condition option:nth-child(2)', (o) => o.value));
  await a.type('#price', '180'); await a.$eval('#price_unit', (x) => { x.value = ''; }); await a.type('#price_unit', 'CAD'); await a.type('#area', 'Whalley, Surrey');
  await a.type('#description', 'Steel frame, new tires. Pickup only.');
  const [fc] = await Promise.all([a.waitForFileChooser(), a.click('#file')]);
  await fc.accept([require('path').join(__dirname, 'bike.jpg')]);
  await a.waitForSelector('#thumbs img', { timeout: 10000 });
  await a.click('#sf button.primary');
  await a.waitForFunction(() => location.hash.startsWith('#/l/'), { timeout: 10000 });
  await sleep(500); await a.screenshot({ path: require('path').join(__dirname, 'shots', '1-alice-listing.png') });
  // Bob finds it by search and asks about it
  let found = false;
  for (let i = 0; i < 20 && !found; i++) {
    await go(b, '#/?q=bike');
    found = await b.$$eval('#res .title', (xs) => xs.some((x) => x.textContent.includes('Commuter bike')));
    if (!found) await sleep(1000);
  }
  if (!found) throw new Error('Bob never saw the listing');
  await b.waitForFunction(() => [...document.querySelectorAll('#res img')].some((i) => i.complete && i.naturalWidth > 0), { timeout: 15000 });
  await b.screenshot({ path: require('path').join(__dirname, 'shots', '2-bob-browse.png') });
  await b.click('#res a.title');
  await b.waitForSelector('#ask textarea');
  await b.type('#ask textarea', 'Is this still available? Could I see it Saturday?');
  await b.click('#ask button.primary');
  await b.waitForFunction(() => location.hash.startsWith('#/t/'), { timeout: 10000 });
  await sleep(1000); await b.screenshot({ path: require('path').join(__dirname, 'shots', '2b-bob-thread.png'), fullPage: true }); await b.waitForSelector('[data-a="reserve"]', { timeout: 10000 }); await b.click('[data-a="reserve"]'); await sleep(800);
  // Alice reserves it for Bob, sends private pickup details, then marks sold
  let th = null;
  for (let i = 0; i < 20 && !th; i++) {
    await go(a, '#/inbox');
    th = await a.$eval('a.thread', (x) => x.getAttribute('href')).catch(() => null);
    if (!th) await sleep(1000);
  }
  if (!th) throw new Error('Alice never got the inquiry');
  await go(a, th);
  await a.waitForSelector('[data-a="reserve"]'); await a.click('[data-a="reserve"]');
  await a.waitForSelector('[data-a="sold"]', { timeout: 10000 });
  await a.type('#mtext', 'Meet at the library entrance, 2 pm Saturday.');
  await a.click('#mf button[data-kind="meetup"]'); await sleep(800);
  await a.screenshot({ path: require('path').join(__dirname, 'shots', '3-alice-thread-reserved.png'), fullPage: true });
  await a.click('[data-a="sold"]'); await sleep(800);
  // Bob sees sold in the thread and on the listing; the pickup details never show publicly
  let sold = false;
  for (let i = 0; i < 20 && !sold; i++) {
    await go(b, '#/inbox');
    const bt0 = await b.$eval('a.thread', (x) => x.getAttribute('href'));
    await go(b, bt0);
    sold = await b.$eval('.msgs', (x) => x.textContent.includes('marked the item sold')).catch(() => false);
    if (!sold) await sleep(1000);
  }
  await go(b, '#/?q=bike');
  await b.screenshot({ path: require('path').join(__dirname, 'shots', '4-bob-sold.png') });
  const leak = await b.$eval('#res', (x) => x.textContent.includes('library entrance'));
  await go(b, '#/inbox'); const bt = await b.$eval('a.thread', (x) => x.getAttribute('href')); await go(b, bt);
  const seesMeetup = await b.$eval('.msgs', (x) => x.textContent.includes('library entrance'));
  await b.screenshot({ path: require('path').join(__dirname, 'shots', '5-bob-thread.png'), fullPage: true });
  for (const h of ['#/network', '#/payments', '#/profile', '#/favorites', '#/mine']) { await go(a, h); }
  await a.screenshot({ path: require('path').join(__dirname, 'shots', '6-alice-payments.png') });
  console.log(JSON.stringify({ sold, publicLeak: leak, buyerSeesMeetup: seesMeetup, errors }, null, 1));
  await browser.close();
  process.exit(sold && !leak && seesMeetup && errors.length === 0 ? 0 : 1);
})().catch((e) => { console.error(e); console.log(errors); process.exit(1); });
