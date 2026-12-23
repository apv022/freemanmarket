const chrome = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [owner, shop,cur,mode,curator,board] = process.argv.slice(2);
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
 await open(a,owner+'/#/payments');
 const form=`form[data-cur="${cur}"] `;
 await expect(a,form+'button');
 assert.equal(await a.$('input[name=password],input[name=cookie_file]'),null);
 await a.click(form+'[name=enabled]');
 await a.select(form+'[name=network]','regtest');
 await a.type(form+'[name=address]',process.env.FM_PRACTICE_ADDRESS);
 await a.click(form+'[name=min_conf]',{clickCount:3});await a.keyboard.type('3');
 await a.select(form+'[name=vkind]','receipts');
 await a.type(form+'[name=socket]',process.env.FM_PRACTICE_SOCKET);
 const saved=a.waitForResponse(r=>r.url().endsWith('/api/settings/payments/'+cur)&&r.status()===200);
 await a.click(form+'button');await saved;
 const start=Date.now();
 await open(a,owner+'/#/sell');
 await expect(a,'#sf');
 await a.type('#title','Oak writing desk');
 await a.select('#category','furniture');await a.select('#condition','good');
 await a.type('#price','50');await a.type('#area','Surrey');
 if(mode!=='pickup'){
   await a.select('#mode',mode==='return'?'ship':mode);
   await a.type('#variant','Brass handles');
   await a.type('#terms','Canada, CAD 5 postage, two weeks, 30 day returns. Seller handles customs and warranty.');
   if(mode==='import'){
     await a.click('#stock',{clickCount:3});await a.keyboard.type('0');
     await a.click('#expected',{clickCount:3});await a.keyboard.type('200');
   }
 }
 await a.screenshot({path:shots+cur+'-'+mode+'-sell.png',fullPage:true});
 await click(a,'#sf button.primary');
 await expect(a,'#del');assert(Date.now()-start<60000);
 await click(a,'a[href="/static/shop.html"]');
 await expect(a,'#shopLink');
 assert.equal(await a.$eval('#shopLink',e=>e.href),shop+'/');
 // A different curator accepts a signed invitation through their owner UI.
 await open(a,owner+'/static/shop.html#board');
 await a.waitForSelector('#bundle');
 const invite=await a.$eval('#bundle',el=>el.value);
 const c=await browser.newPage();
 await open(c,curator+'/static/shop.html#board');
 await c.locator('[name=Bundle]').fill(invite);
 await expect(c,'#preview','Oak');
 await submit(c,'feature');await expect(c,'[data-mod]','Hide');
 await open(b,board+'/#board');await b.waitForSelector('#filter');
 await b.type('#filter','desk Surrey');await expect(b,'.panel a','Oak');
 await b.click('.panel a');await expect(b,'[data-act=ask]');
 assert.equal(new URL(b.url()).origin,shop);
 await open(a,owner+'/static/shop.html');await expect(a,'#shopLink');
 await open(b,shop);
 await expect(b,'.item','Oak');
 const ax=JSON.stringify(await b.accessibility.snapshot());
 assert(ax.includes('Search this shop') && ax.includes('Oak writing desk'),'missing accessible listing or search');
 await b.screenshot({path:shots+cur+'-'+mode+'-browse.png',fullPage:true});
 await b.focus('#query');await b.keyboard.type('Surrey');
 await b.keyboard.press('Tab');await b.keyboard.press('Enter');
 await expect(b,'[data-act=ask]');
 await b.type('textarea','Could I collect on Friday? <svg onload=alert()>');
 await submit(b,'ask');await expect(b,'#stage','requested');
 await action(a,'refresh');await expect(a,'.line','Oak');await click(a,'.line');
 await expect(a,'.chat','Friday');assert.equal(await a.$('.chat svg'),null);
 await a.type('textarea','Yes, at noon.');await submit(a,'message');await expect(a,'.chat','noon');
 if(mode==='import'){
   await a.type('[name=Quantity]','120');await submit(a,'arrive');
   await a.waitForFunction(()=>document.querySelector('[name=Quantity]').value==='');
 }
 await action(a,'accept');await expect(a,'#stage','accepted');
 await action(b,'refresh');await expect(b,'#stage','accepted');
 if(mode==='pickup'){
   await action(b,'dispute');await expect(b,'#stage','disputed');
   await action(b,'resume');await expect(b,'.note','Buyer proposes');
   await action(a,'refresh');await expect(a,'.note','Buyer proposes');
   await action(a,'resume');await expect(a,'#stage','accepted');
   await action(b,'refresh');await expect(b,'#stage','accepted');
   await action(b,'inspect');await b.waitForFunction(()=>!document.querySelector('[data-do=inspect]'));
 }else{
   await b.type('[data-act=address] textarea','Practice address 8311');
   await submit(b,'address');await expect(b,'#screen','Delivery details shared');
 }
 await action(a,'refresh');await expect(a,'[data-act=quote]');
 if(mode!=='pickup'){
   await action(a,'reveal');await expect(a,'#address','Practice address 8311');
 }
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
 if(mode!=='pickup'){
   await action(a,'reveal');await expect(a,'#address','Practice address 8311');
 }
 await action(a,'check');await expect(a,'.note','depth reached');
 if(mode==='pickup') await action(a,'handoff');
 else{await a.type('[data-act=handoff] input','Practice-123');await submit(a,'handoff');}
 await expect(a,'#stage','seller reports');
 await b.reload();await expect(b,'#stage','seller reports');
 if(mode==='return'){
   await action(b,'dispute');await expect(b,'#stage','disputed');
   assert.equal(await b.$('[data-do=end],#destination,[data-do=receive]'),null);
   await action(b,'return');await expect(b,'.note','Buyer reports return');
   await action(a,'refresh');await expect(a,'.note','Buyer reports return');
   await action(a,'returned');await expect(a,'.note','Seller acknowledges');
   console.log('refund');
   await new Promise(resolve=>{process.stdin.once('data',resolve);process.stdin.resume()});process.stdin.pause();
   await a.reload();await expect(a,'#stage','disputed');
   await action(a,'refund');await expect(a,'.note','Seller reports refund');
   assert.equal(await a.$('[data-do=end]'),null);
   await action(b,'refresh');await expect(b,'.note','Seller reports refund');
   await action(b,'refund_received');await expect(b,'.note','Buyer acknowledges');
   await action(b,'end');await expect(b,'.note','Buyer proposes');
   await action(a,'refresh');await expect(a,'.note','Buyer proposes');
   await action(a,'end');await expect(a,'#stage','canceled');
   await action(b,'refresh');await expect(b,'#stage','canceled');
   assert.equal(await b.$('#destination,[data-act=review]'),null);
   assert.equal(await a.$('[data-do=reveal]'),null);
   const after=await (await fetch(shop+'/catalog')).json();
   assert.equal(after.items[0].body.stock,1);assert.equal(after.reviews,0);
   assert.deepEqual(errors,[]);
   console.log('complete');return;
 }
 await action(b,'receive');await expect(b,'#stage','complete');
 await submit(b,'review');await expect(b,'#review','5 / 5');
 await action(a,'refresh');await expect(a,'#stage','complete');await expect(a,'#review','5 / 5');
 assert.equal(await a.$('[data-do=reveal]'),null);
 const publicData=await (await fetch(shop+'/catalog')).text();
 for(const secret of ['Practice address 8311','noon','Practice-123','delivery.key']) assert(!publicData.includes(secret));
 assert.equal(JSON.parse(publicData).reviews,1);
 const community=await (await fetch(board+'/board')).text();
 for(const secret of ['Practice address 8311','noon','Practice-123',process.env.FM_PRACTICE_ADDRESS])assert(!community.includes(secret));
 if(mode==='import') assert.equal(JSON.parse(publicData).items[0].body.stock,119);
 assert.deepEqual(errors,[]);
 console.log('complete');
 }catch(e){
 for(const p of [a,b]) console.error(p.url(),await p.evaluate(()=>document.querySelector('#status')?.innerText||document.querySelector('#stage')?.innerText||document.querySelector('h1')?.innerText));
 throw e;
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
