const chrome = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [owner, shop,cur] = process.argv.slice(2);
const shots = __dirname+'/shots/';
fs.mkdirSync(shots,{recursive:true});
const errors = [];
async function expect(page,selector,text='') {
  await page.waitForFunction((s,t)=>document.querySelector(s)?.innerText.includes(t),{timeout:12000},selector,text);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'overflow '+selector);
}
const click = async (page,selector)=>{await page.waitForSelector(selector);await page.click(selector);};
const action = (page,name)=>click(page,'[data-do="'+name+'"]');
const submit = (page,name)=>click(page,'[data-act="'+name+'"] button');
const open = async (page,url)=>{await page.goto(url,{waitUntil:'domcontentloaded'});};
(async()=>{
 const browser=await puppeteer.launch({executablePath:await chrome.executablePath(),args:chrome.args,headless:true});
 const a=await browser.newPage(), b=await browser.newPage();
 for(const page of [a,b]){
   page.on('pageerror',e=>errors.push(e.message));
   await page.setViewport(page===b?{width:390,height:844,isMobile:true,hasTouch:true}:{width:1280,height:900});
   await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:cur==='btc'?'light':'dark'}]);
 }
 try{
 const start=Date.now();
 await open(a,owner+'/#/sell');
 await expect(a,'#sf');
 await a.type('#title','Oak writing desk');
 await a.select('#category','furniture');await a.select('#condition','good');
 await a.type('#price','50');await a.type('#area','Surrey');
 await click(a,'#sf button.primary');
 await expect(a,'#del');assert(Date.now()-start<60000);
 await click(a,'a[href="/static/shop.html"]');
 await expect(a,'#shopLink');
 assert.equal(await a.$eval('#shopLink',e=>e.href),shop+'/');
 await open(b,shop);
 await expect(b,'.item','Oak');
 await b.focus('#query');await b.keyboard.type('Surrey');
 await b.keyboard.press('Tab');await b.keyboard.press('Enter');
 await expect(b,'[data-act=ask]');
 await b.type('textarea','Could I collect on Friday? <svg onload=alert()>');
 await submit(b,'ask');await expect(b,'#stage','requested');
 await action(a,'refresh');await expect(a,'.line','Oak');await click(a,'.line');
 await expect(a,'.chat','Friday');assert.equal(await a.$('.chat svg'),null);
 await a.type('textarea','Yes, at noon.');await submit(a,'message');await expect(a,'.chat','noon');
 await action(a,'accept');await expect(a,'#stage','accepted');
 await a.select('[name=Currency]',cur);await a.type('[name=Amount]','0.25');
 await submit(a,'quote');await expect(a,'#destination');
 await action(b,'refresh');await expect(b,'#destination');await expect(b,'.chat','noon');
 assert.equal(await b.$eval('#destination',e=>e.textContent),await a.$eval('#destination',e=>e.textContent));
 await action(b,'sent');await expect(b,'.note','buyer reported');
 await action(a,'refresh');await expect(a,'.note','buyer reported');
 assert.equal(await a.$('[data-do=handoff]'),null);
 console.log('pay');
 await new Promise(resolve=>process.stdin.once('data',resolve));process.stdin.pause();
 await a.reload();await expect(a,'.note','buyer reported');
 await action(a,'check');await expect(a,'.note','depth reached');
 await action(a,'handoff');await expect(a,'#stage','seller reports');
 await b.reload();await expect(b,'#stage','seller reports');
 await action(b,'receive');await expect(b,'#stage','complete');
 await action(a,'refresh');await expect(a,'#stage','complete');
 assert.deepEqual(errors,[]);
 console.log('complete');
 }catch(e){
 for(const p of [a,b]) console.error(p.url(),await p.evaluate(()=>document.querySelector('#status')?.innerText||document.querySelector('#stage')?.innerText||document.querySelector('h1')?.innerText));
 throw e;
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
