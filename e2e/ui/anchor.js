const chrome=require('@sparticuz/chromium');
const pp=require('puppeteer-core');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await pp.launch({executablePath:await chrome.executablePath(),args:chrome.args,headless:true});
 const [mode,first,second]=process.argv.slice(2);
 async function open(url,width){
   const page=await browser.newPage();
   page.setDefaultTimeout(9000);
   await page.setViewport({width,height:800,isMobile:width<500,hasTouch:width<500});
   await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:width<500?'dark':'light'}]);
   await page.goto(url);
   return page;
 }
 async function layout(p){
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 }
 try{
 if(mode==='messages'){
   const chat=async(url,w)=>{
     const p=await open(url+'/static/shop.html#people',w);
     await p.locator('a.line').click();
     await p.waitForFunction(()=>document.querySelector('#messages')?.textContent.includes('<desk>'));
     assert.equal(await p.$('#messages desk'),null);
     await layout(p);
     return p;
   };
   const sender=await chat(first,360),recipient=await chat(second,1280);
   await sender.type('textarea','See you at noon');
   await sender.keyboard.press('Tab');await sender.keyboard.press('Enter');
   await recipient.waitForFunction(()=>document.querySelector('#messages').textContent.includes('See you at noon'));
   assert(JSON.stringify(await recipient.accessibility.snapshot()).includes('Private message'));
 }else if(mode==='orders'){
   const p=await open(first+'/static/shop.html#devices',360);
   await p.locator('a.line').click(); await p.waitForSelector('#reply');
   await layout(p); await p.click('[data-remote=accept]');
   await p.waitForFunction(()=>document.body.innerText.includes('Waiting for Anchor')||document.body.innerText.includes('Applied by Anchor'));
  }else if(mode==='upgrade'){
   const buyer=await open(first,360),seller=await open(second+'/static/shop.html',1280);
   await buyer.locator('.item').click();
   await buyer.locator('[data-act=ask] textarea').fill('Checking at noon');
   await buyer.click('[data-act=ask] button');await buyer.waitForSelector('[data-act=message]');
   await seller.reload();await seller.locator('.line').click();
   await seller.locator('[data-do=accept]').click();
   await seller.waitForSelector('[data-do=dispute]');
   assert.equal(await seller.$('[data-act=quote]'),null);
   await buyer.reload();await buyer.locator('[data-do=decline_inspection]').click();
   await buyer.waitForFunction(()=>document.querySelector('#stage')?.textContent==='canceled');
   assert.equal(await buyer.$('#destination'),null);
   await seller.reload();await seller.waitForFunction(()=>document.querySelector('#stage')?.textContent==='canceled');
   await layout(buyer);await layout(seller);
 }else if(mode==='stranger'){
   const buyer=await open(first+'/#board',360);
   await buyer.locator('.panel a').click();
   await buyer.locator('[data-act=ask] textarea').fill('Can I see the desk?');
   await buyer.click('[data-act=ask] button');
   await buyer.waitForSelector('[data-act=message]');
   await layout(buyer);
 }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
