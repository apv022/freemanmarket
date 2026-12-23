const chrome = require('@sparticuz/chromium');
const pp = require('puppeteer-core');
const assert = require('node:assert/strict');

(async () => {
  const [workspace, shop] = process.argv.slice(2);
  const browser = await pp.launch({executablePath:await chrome.executablePath(), args:chrome.args, headless:true});
  try {
    const p = await browser.newPage();
    p.setDefaultTimeout(8000);
    const prefer = value => p.emulateMediaFeatures([{name:'prefers-color-scheme', value}]);
    const check = async (choice, dark) => {
      const state = await p.evaluate(() => {
        function luminance(rgb) {
          const channels = rgb.match(/\d+/g).map(x => x/255);
          if (channels.length !== 3 || new Set(channels).size !== 1) throw Error('Expected gray, got '+rgb);
          const c = channels[0];
          return c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4;
        }
        const bg = el => luminance(getComputedStyle(el).backgroundColor);
        const contrast = (el, background) => {
          const fg = luminance(getComputedStyle(el).color);
          return (Math.max(fg,background)+.05)/(Math.min(fg,background)+.05);
        };
        const ratios = [contrast(document.querySelector('.eyebrow'),bg(document.body))];
        for (const el of document.querySelectorAll('a[data-route=sell],button.primary,#appearance label:has(:checked)')) {
          ratios.push(contrast(el,bg(el)));
        }
        return {
          selected:document.querySelector('#appearance :checked').value,
          dark:bg(document.body)<.1, min:Math.min(...ratios),
          overflow:document.documentElement.scrollWidth>innerWidth,
        };
      });
      assert.equal(state.selected,choice);
      assert.equal(state.dark,dark);
      assert(state.min >= 4.5, 'text contrast '+state.min);
      assert.equal(state.overflow,false);
    };

    await p.setViewport({width:1280,height:720});
    await prefer('dark');
    await p.goto(workspace);
    await p.waitForSelector('#f');
    await check('system',true);
    await prefer('light');
    await check('system',false);
    await p.focus('#appearance input:checked');
    await p.keyboard.press('ArrowRight');
    await check('light',false);
    await prefer('dark');
    await check('light',false);
    await p.click('[data-route=orders]');
    await p.waitForSelector('#shopLink');
    await check('light',false);
    await p.click('[data-route=sell]');
    await p.waitForSelector('#sf');
    await p.click('#appearance [value=dark]');
    await prefer('light');
    await p.reload();
    await p.waitForSelector('#sf');
    await check('dark',true);

    await p.setViewport({width:320,height:720,isMobile:true,hasTouch:true});
    await p.waitForSelector('#sf');
    await check('dark',true);
    await p.click('.more');
    await p.waitForSelector('.more[aria-expanded=true]');
    assert(JSON.stringify(await p.accessibility.snapshot()).includes('Appearance'));
    await check('dark',true);
    await p.keyboard.press('Escape');
    assert(await p.$('.more[aria-expanded=false]:focus'));
    await p.goto(shop);
    await p.waitForSelector('#query');
    await check('system',false);
    assert.equal(await p.$('a[data-route=sell]'),null);
    await p.click('.more');
    await p.click('#appearance [value=dark]');
    await check('dark',true);
    await p.click('[data-route=orders]');
    await p.waitForSelector('.more[aria-expanded=false]');
    await check('dark',true);
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exitCode=1; });
