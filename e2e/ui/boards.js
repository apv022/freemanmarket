const chrome=require('@sparticuz/chromium');
const pp=require('puppeteer-core');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await pp.launch({executablePath:await chrome.executablePath(),args:chrome.args,headless:true});
 try{
 const page=await browser.newPage();
 await page.setViewport({width:360,height:800,isMobile:true,hasTouch:true});
 page.setDefaultTimeout(5000);
 const [one,two]=process.argv.slice(2);
 await page.goto(one+'/#board');
 await page.waitForSelector('[data-hide]');
 await page.click('#follow');
 await page.waitForFunction(()=>document.querySelector('#follow').textContent.includes('Leave'));
 await page.type('#filter','Lamp Surrey');
 await page.click('[data-hide]');await page.waitForSelector('#clear');
 await page.click('#clear');await page.waitForSelector('[data-report]');
 await page.click('[data-report]');
 await page.waitForFunction(()=>document.body.innerText.includes('Reported to this curator'));
 await page.goto(two+'/#board');
 await page.waitForSelector('.panel a');
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.locator('.panel a').click();
 await page.waitForSelector('[data-act=ask]');
 assert.equal(await page.$eval('h1',el=>el.innerText),'Brass lamp');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
