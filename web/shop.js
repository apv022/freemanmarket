'use strict';
const seller = location.pathname === '/static/shop.html';
const get = id => document.getElementById(id);
const screen = get('screen');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
const warn = error => { get('status').textContent = error.message || error; get('status').scrollIntoView(); };
let token, active, catalog, live;
const secrets = () => JSON.parse(localStorage.getItem('orders') || '[]');
const save = keys => localStorage.setItem('orders', JSON.stringify(keys));
async function call(path, body, key) {
  const headers = {'Content-Type':'application/json'};
  if (seller) headers['X-FM-Token'] = token;
  if (key) headers.Authorization = 'Bearer ' + key;
  const r = await fetch(path, {method:body ? 'POST':'GET', headers, body:JSON.stringify(body),cache:'no-store'})
    .catch(() => { throw Error('Shop offline. Keep this page and refresh when the seller reconnects.'); });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || 'Refresh and try again.');
  return data;
}
function terms(b) {
  return b.mode ? `<p>${b.mode==='import'?'Incoming batch':'Shipping'} · ${esc(b.variant)} · ${b.stock||0} ready · ${b.expected||0} expected</p><p>${esc(b.terms)}</p>` : '<p>Meet in public. Inspect before paying.</p>';
}
function item(o) {
  const b = o.body;
  return `<a class="item card" href="#item/${o.id}">${b.photos?.length ? `<img alt="" src="/photos/${b.photos[0]}">` : `<div class="tile">${esc(b.category)}</div>`}
    <h2>${esc(b.title)}</h2><div class="price">${esc(b.price_unit)} ${esc(b.price)}</div>
    <span class="muted">${esc(b.area)} · ${esc(b.condition)}</span></a>`;
}
function list() {
  screen.innerHTML = `<h1>${esc(catalog.name)}’s shop</h1>${localStorage.getItem("follow")==="yes"?'<a href="#board">Your community board ↗</a>':""}
    <p class="muted">${catalog.reviews?`${(catalog.points/catalog.reviews).toFixed(1)} / 5 from ${catalog.reviews} completed orders · seller hosted, unverified`:'No feedback yet. Inspect before paying.'}</p>
    <input type="search" id="query" aria-label="Search this shop" placeholder="Search items, places and categories">
    <div class="grid" id="results"></div>`;
  const search = () => {
    const q = get('query').value.trim().toLowerCase();
    const items = (catalog.items || []).filter(({body:b}) => [b.title,b.description,b.area,b.category].join(' ').toLowerCase().includes(q));
    get('results').innerHTML = items.map(item).join('') || '<p>No matching items. Try another search or check back later.</p>';
  };
  get('query').oninput = search;
  search();
}
function listing(o) {
  if (!o) throw Error('This item is no longer available. Open Shop for the latest offers.');
  const b = o.body;
  screen.innerHTML = `<article class="panel">${b.photos?.length ? `<img class="hero" alt="" src="/photos/${b.photos[0]}">` : ''}
    <h1>${esc(b.title)}</h1><div class="price">${esc(b.price_unit)} ${esc(b.price)}</div>
    <p>${esc(b.area)} · ${esc(b.condition)}</p><p>${esc(b.description)}</p>${terms(b)}
    <form data-act="ask">${b.mode?`<label>Quantity<input type="number" min="1" max="${(b.stock||0)+(b.expected||0)}" name="Quantity" value="1"></label>`:''}<label>Ask ${esc(catalog.name)}<textarea name="Text" maxlength="1000" required placeholder="When could I see this?"></textarea></label>
    <p class="small muted">The seller and their linked devices can read this conversation. Never send private addresses here. This browser remembers your order. Clearing its data removes your access.</p>
    <button class="primary">Send request</button></form></article>`;
  active = {Item:o.id,Revision:o.rev};
}
function button(act, name) { return `<button type="button" data-do="${act}">${name}</button>`; }
function order(o) {
  active = o;
  const p = o.Invoice, open = o.State === 'accepted', requested = o.State === 'requested';
  const closed = ['complete','canceled'].includes(o.State);
  const shipping = !!o.Offer.mode;
  const ready = shipping ? o.delivery : o.Inspected;
  const reported = o.State === 'seller reports handoff';
  const dispute = o.State === 'disputed';
  const unpaid = p && !p.Observed && ['waiting','expired, review'].includes(p.Status) && o.Before==='accepted' && !o.RefundClaim;
  const allowEnd = !p || o.RefundAcknowledged || (unpaid && (!seller || (o.Proposal==='end'&&!o.ProposedBySeller)));
  const elapsed = p && Date.now()>p.Due;
  const canPay = open && p?.Status==='waiting' && !elapsed;
  if(canPay) setTimeout(()=>{
    if(active!==o)return;
    get('destination')?.remove();
    screen.querySelector('[data-do=sent]')?.remove();
    warn('Payment request expired. Do not send money. Refresh to review the order.');
  },Math.max(0,p.Due-Date.now()+1));
  const delivery = shipping ? `
    ${open&&!o.delivery&&!seller?'<form data-act="address"><label>Fictional shipping address only<textarea name="Text" maxlength="400" required></textarea></label><p>Only the seller can open it. Cleared here when the order ends. Copies may remain.</p><button>Share delivery details</button></form>':''}
    ${open&&!o.delivery&&seller?'<p>Waiting for delivery details. Refresh after the buyer responds.</p>':''}
    ${o.delivery?(seller?button('reveal','Show delivery address')+'<p id="address"></p>':'Delivery details shared with seller.'):''}
    ${o.Tracking?`<p>Seller’s tracking reference · ${esc(o.Tracking)}. Delivery is unconfirmed until you acknowledge receipt.</p>`:''}
    ${requested&&seller&&o.Offer.mode==='import' ? '<form data-act="arrive"><label>Newly inspected units<input name="Quantity" type="number" min="1" required></label><button>Record arrival</button></form>':''}
    ${open&&seller&&p?.Status==='depth reached'?'<form data-act="handoff"><label>Tracking reference<input required name="Text" maxlength="160"></label><button>Report dispatch</button></form>':''}` : '';
  const pay = p ? `<section class="note"><b>${esc(p.Amount)} ${esc(p.Currency.toUpperCase())} · practice only</b>
    <p>Use an isolated regtest wallet only. Real wallets can lose funds. Direct payments cannot be undone.</p>
    ${canPay?`<code id="destination">${esc(p.Address)}</code>`:'<p>Do not send another payment. Check with the seller before taking any further action.</p>'}
    <p>${seller?'Your wallet check':'Seller’s report'} · ${esc(p.Status)} · ${p.Depth} confirmations required</p>
    <small>Last checked ${new Date(p.Checked).toLocaleString()}. ${p.Status.includes('review')?'Pause the exchange and discuss the discrepancy.':''}</small>
    <p>Quote ends ${new Date(p.Due).toLocaleString()}. Don’t send twice.</p>
    ${elapsed&&open&&p.Status!=='depth reached'?'<p>This request has expired. Pause the order to resolve any transfer.</p>':''}
    ${(open||dispute)&&seller?button('check','Check wallet'):canPay?button('sent','I sent it'):''}</section>` : '';
  screen.innerHTML = `<div class="panel"><a href="#orders">‹ All orders</a><h1>${esc(o.Offer.title)}</h1>
    <p>${esc(o.Offer.price_unit)} ${esc(o.Offer.price)} · <strong id="stage">${esc(o.State)}</strong></p>
    ${requested&&!seller ? '<p>Waiting for the seller to accept. Refresh to check for a reply.</p>' : ''}
    <p>Quantity · ${o.Quantity||1}</p>${terms(o.Offer)}${delivery}
    ${open&&!shipping&&!ready?(seller?'<p>Wait for the buyer to inspect the item.</p>':`<p>Meet in public. Check condition and fit first. You can walk away without paying.</p>${button('inspect','I inspected the item')} ${button('decline_inspection','Decline after inspection')}`):''}
    ${dispute?`<div class="note">Order paused. Discuss the problem here. Both must agree to proceed or cancel. No funds are held or returned by Freeman.
      ${o.Proposal?`<p>${o.ProposedBySeller?'Seller':'Buyer'} proposes to ${o.Proposal==='end'?'cancel':'resume'}.</p>`:''}
      ${o.Before==='seller reports handoff'?o.Returned?'Seller acknowledges return.':o.ReturnClaim?`Buyer reports return. ${seller?button('returned','I got the item back'):''}`:!seller?button('return','I returned the item'):'' : ''}
      ${p?o.RefundAcknowledged?'Buyer acknowledges refund.':o.RefundClaim?`Seller reports refund. ${!seller?button('refund_received','I got the refund'):''}`:seller?button('refund','I sent a refund separately'):'' : ''}
      ${!o.ReturnClaim&&!o.RefundClaim?button('resume','Agree to resume'):''}${allowEnd?button('end',unpaid?(seller?'Recheck wallet and cancel':'I sent nothing · request cancellation'):'Agree to cancel'):'<p>Check the wallet first. For a transfer, confirm the refund separately before agreeing to cancel. Without a transfer, wait for the buyer to request cancellation.</p>'}</div>`:''}
    ${closed?`<p>${o.State==='complete'?'Buyer acknowledged receipt.':'Order canceled. No automatic refund.'} ${o.RefundAcknowledged?'Buyer acknowledged a separate refund.':''} ${o.Returned?'Seller acknowledged the return.':''}</p>`:''}
    ${o.State==='complete'&&!seller&&!o.Stars?'<form data-act="review"><label>Rate this order<select name="Stars"><option>5</option><option>4</option><option>3</option><option>2</option><option>1</option></select></label><p>Contributes to the shop average. The seller sees this rating.</p><button>Leave feedback</button></form>':''}
    ${o.Stars?`<p id="review">Feedback · ${o.Stars} / 5</p>`:''}
    ${pay}
    <div class="actions">
    ${seller&&requested ? button('accept','Accept request') : ''}
    ${!p&&(requested||open) ? button('cancel','Cancel request') : ''}
    ${(open||reported)?button('dispute','Something went wrong'):''}
    ${!shipping&&seller&&open&&p?.Status==='depth reached' ? button('handoff','Report handoff') : ''}
    ${!seller&&o.State==='seller reports handoff' ? button('receive','I received it') : ''}
    ${button('refresh','Refresh')}</div>
    ${seller&&open&&!p&&ready ? `<form data-act="quote"><label>Test currency<select name="Currency"><option value="btc">Bitcoin</option><option value="xmr">Monero</option></select></label>
    <label>Agreed amount including delivery<input name="Amount" required inputmode="decimal"></label>
    <p>Use a fresh receiving address in <a href="/#/payments">Payments</a> for each order.</p><button>Request test payment</button></form>` : ''}
    <h2>Conversation</h2><div class="chat">${o.Chat.map(m => `<div class="bubble ${m.Seller===seller?'mine':''}"><small>${m.Seller?'Seller':'Buyer'}</small><br>${esc(m.Text)}</div>`).join('')}</div>
    ${closed?'':`<form data-act="message"><label>Message<textarea name="Text" maxlength="1000" required></textarea></label><button class="primary">Send message</button></form>`}</div>`;
}
function queue(orders,url) {
  screen.innerHTML = `<h1>Orders</h1>${url ? `<p>Local shop · <a id="shopLink" href="${esc(url)}">${esc(url)}</a> · Works on this computer</p>` : ''}
    ${button('refresh','Refresh')}
    ${orders.length ? orders.map((o,i) => `<a class="line" href="#order/${seller?o.ID:i}"><b>${esc(o.Offer.title)}</b><span>${esc(o.State)} ›</span></a>`).join('') :
    '<p>No orders yet. Open the shop to browse available items.</p>'}`;
}
async function route() {
  live?.abort(); live = null;
  try {
    active = null;
    get('status').textContent = '';
    const [page,id] = location.hash.slice(1).split('/');
    if (seller) {
      if (!token) {
        const html = await (await fetch('/')).text();
        token = new DOMParser().parseFromString(html,'text/html').querySelector('[name=fm-token]').content;
      }
      if(page==="people")return await contacts(id);
      if(page==="devices")return await deviceOrders(id);
      if(page==='board')return await curate();
      const data = await call('/api/shop');
      const orders = data.orders || [];
      if (page==='order') order(orders.find(x=>x.ID===id));
      else queue(orders,data.url);
    } else if(page==='board')return await board();
    else if (page==='order') order(await call('/order',undefined,secrets()[+id]));
    else if (page==='orders') queue(await Promise.all(secrets().map(k=>call('/order',undefined,k))));
    else {
      catalog = await call('/catalog');
      if (page==='item') listing(catalog.items?.find(o=>o.id===id));
      else list();
    }
    screen.focus({preventScroll:true});
  } catch(e) { screen.innerHTML = button('refresh','Try again'); warn(e); }
}
let busy = false;
async function act(Action, values={}) {
  if (busy) return;
  if(Action==='feature'){
    try{
      const bundle=JSON.parse(values.Bundle);
      await call('/api/board',{Action:'add',Link:bundle.Link,Offer:bundle.Offer});await route();
    }catch(e){warn(e)}
    return;
  }
  if (Action==='refresh') return route();
  busy = true;
  try {
    if (Action==='reveal'&&seller) { get('address').textContent = await call('/api/shop/address/'+active.ID); return; }
    for(const field of ['Stars','Quantity']) if(field in values) values[field]=Number(values[field]);
    const ask = Action==='ask';
    const keys = seller ? [] : secrets();
    const key = ask ? Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('') : keys[+location.hash.split('/')[1]];
    if(ask) { try { save(keys); } catch { throw Error('Allow this browser to remember your order before sending a request.'); } }
    const o = await call(seller?'/api/shop':'/order',{Action,Version:active.Version,ID:active.ID,Item:active.Item,Revision:active.Revision,...values},key);
    if (ask) { keys.push(key); save(keys); location.hash = 'order/'+(keys.length-1); }
    else { get('status').textContent=''; order(o); screen.focus(); }
  } catch(e) { warn(e); } finally { busy=false; }
}
get('links').innerHTML = seller ? '<a href="/">Browse</a><a href="/#/sell">Sell</a><a href="#orders">Orders</a><a href="#board">Community</a><a href="#people">Sol messages</a><a href="#devices">Device orders</a><a href="/#/payments">Payments</a>' : '<a href="#shop">Shop</a><a href="#orders">My orders</a><a href="#board">Community</a>';
screen.onsubmit = e => { e.preventDefault(); act(e.target.dataset.act,Object.fromEntries(new FormData(e.target))); };
screen.onclick = e => { if(e.target.dataset.do) act(e.target.dataset.do); };
window.onhashchange = route;
route();

// Curators receive public documents by copy and paste. No server-side
// fetching of customer-controlled URLs, no credential or profile export.
async function curate() {
  const data = await call('/api/board');
  const offers = data.own || [];
  const entries = Object.entries(data.board || {});
  screen.innerHTML = `<h1>Community board</h1>
  <p>Choose what appears on your board. Only feature lawful offers from trusted shop links. A listing signature does not verify the shop address.</p>
  ${data.url?`<a href="${esc(data.url)}/#board">Open the local board ↗</a>`:''}
  <section id="sol" class="panel">Checking Sol connection…</section>
  <section class="panel"><h2>Share your listing</h2>
  <p>Copy the invitation to another curator. Replace the local address with your public shop address when available.</p>
  ${offers.length?`<label>Listing<select id="offer">${offers.map((o,i)=>`<option value="${i}">${esc(o.body.title)}</option>`).join('')}</select></label>
  <label>Shop link<input id="origin" value="${esc(data.url)}"></label>
  <label>Public invitation<textarea id="bundle" readonly></textarea></label>
  <button id="copy">Copy invitation</button>`:'<a href="/#/sell">List an item to share it</a>'}</section>
  <form class="panel" data-act="feature"><h2>Feature an offer</h2>
  <label>Invitation from a seller<textarea name="Bundle" required maxlength="40000"></textarea></label>
  <div id="preview"></div><button class="primary">Add to board</button></form>
  <h2>Moderation</h2>
  ${entries.map(([k,x],i)=>`<div class="line"><div><b>${esc(x.Offer.body.title)}</b> · ${x.Hidden?'Hidden':'Visible'}<br>${esc((x.Reports||[]).join(', '))}</div>
  <button data-mod="${i}">${x.Hidden?'Restore':'Hide'}</button></div>`).join('')||'<p>No offers selected yet.</p>'}`;
  if(offers.length){
    const update = () => {get('bundle').value=JSON.stringify({Link:get('origin').value,Offer:offers[get('offer').value]});};
    get('offer').onchange=update;get('origin').oninput=update;update();
    get('copy').onclick=()=>navigator.clipboard.writeText(get('bundle').value).then(()=>get('copy').textContent='Copied').catch(()=>get('bundle').select());
  }
  screen.querySelector('[name=Bundle]').oninput=e=>{
    try{
      const x=JSON.parse(e.target.value);
      get('preview').textContent=[x.Offer.body.title,x.Offer.body.description,x.Offer.body.terms,x.Link].join(' · ');
    }catch{get('preview').textContent='Paste the full invitation.';}
  };
  screen.querySelectorAll('[data-mod]').forEach(el=>el.onclick=async()=>{
    const [Key,x]=entries[+el.dataset.mod];
    try{await call('/api/board',{Key,Action:x.Hidden?'show':'hide'});await route();}catch(e){warn(e)}
  });
  try{
    const sol = await call('/api/sol');
    if(!get('sol'))return;
    get('sol').innerHTML=sol.connected?`<h2>${esc(sol.person)} · ${esc(sol.device)}</h2>
    <p>${sol.anchor?'Anchor':'Sol device'} · ${sol.contacts} contacts · Only you see this.</p>
    ${offers.length?'<button id="sync">Save selected offer to Sol</button><p>Public listing only. Order sync is controlled separately.</p>':''}`:'Sol is optional. Connect an owner device to save listing revisions.';
    if(get('sync'))get('sync').onclick=async()=>{
      try{
        const r=await call('/api/sol',{ID:offers[get('offer').value].id});
        get('sync').textContent=r.notice?'Saved · inbox notified':'Saved · notice unavailable';
      }catch(e){warn(e);}
    };
  }catch(e){if(get('sol'))get('sol').textContent=e.message;}
}
async function board(){
  const data=await call('/board');
  const blocked=JSON.parse(localStorage.getItem('blocked')||'[]');
  const joined=localStorage.getItem('follow')==='yes';
  screen.innerHTML=`<h1>${esc(data.name)} · Community</h1>
    <p>Curator selections. Check the shop and current stock before trading. Lawful items only.</p>
    <button id="follow">${joined?'Leave board':'Follow in this browser'}</button>
    ${blocked.length?'<button id="clear">Show blocked sellers</button>':''}
    <label>Search this board<input id="filter" type="search" placeholder="What and where?"></label>
    <div id="results"></div>`;
  get('follow').onclick=()=>{localStorage.setItem('follow',joined?'no':'yes');route();};
  if(get('clear'))get('clear').onclick=()=>{localStorage.removeItem('blocked');route();};
  const draw=()=>{
    const words=get('filter').value.toLowerCase().trim().split(/\s+/);
    const visible=data.cards.filter(x=>!blocked.includes(x.Author)&&words.every(w=>[x.Body.title,x.Body.area,x.Body.category,x.Body.variant].join(' ').toLowerCase().includes(w)));
    get('results').innerHTML=visible.map(({Body:b,Link,Time},i)=>`<article class="panel">
      <h2><a rel="noreferrer" href="${esc(Link)}">${esc(b.title)}</a></h2>
      <p>${esc(b.price_unit)} ${esc(b.price)} · ${esc(b.area)} · ${new Date(Time).toLocaleDateString()}</p>
      <p class="muted">${esc(new URL(Link).host)}</p><div class="actions">
      <button data-hide="${i}">Block seller</button>
      <select aria-label="Reason to report"><option>Unsafe</option><option>Prohibited</option><option>Misleading</option><option>Unavailable</option></select>
      <button data-report="${i}">Report to curator</button></div></article>`).join('')||'<p>No matching offers. Try another area or board.</p>';
    screen.querySelectorAll('[data-hide]').forEach(el=>el.onclick=()=>{blocked.push(visible[+el.dataset.hide].Author);localStorage.setItem('blocked',JSON.stringify(blocked));route();});
    screen.querySelectorAll('[data-report]').forEach(el=>el.onclick=async()=>{
      try{await call('/report',{Key:visible[+el.dataset.report].Key,Reason:el.previousElementSibling.value});await route();get('status').textContent='Reported to this curator.';}catch(e){warn(e);}
    });
  };
  get('filter').oninput=draw;draw();
}

async function contacts(id) {
  const sol = await call('/api/sol');
  if (!sol.connected) {
    screen.innerHTML = '<h1>Sol messages</h1><p>Connect Sol on this device to message people you know. Guest conversations are in <a href="#orders">Orders</a>.</p>';
    return;
  }
  const people = await call('/api/sol/people');
  const person = people.find(p=>p.ID===id);
  if (!person) {
    screen.innerHTML = `<h1>Sol messages</h1><p>Signed in as ${esc(sol.person)}. Manage contacts in Sol. For guests, open <a href="#orders">Orders</a>.</p>
      ${people.map(p=>`<a class="line" href="#people/${esc(p.ID)}"><b>${esc(p.Name)}</b><span>${p.Online?'Online':'Offline'} ›</span></a>`).join('')||'<p>Pair with someone in Sol, then refresh.</p>'}${button('refresh','Refresh')}`;
    screen.focus();
    return;
  }
  const path = '/api/sol/chat/'+id;
  screen.innerHTML = `<a href="#people">‹ Contacts</a><h1>${esc(person.Name)}</h1>
    <section class="panel"><p>Your Sol identity is visible to this contact. Both people’s devices may retain messages. Use order forms for delivery details.</p>
    <div id="messages" class="chat" role="log" aria-label="Conversation">Opening conversation…</div>
    <form id="sendDirect"><label>Private message<textarea name="Text" required maxlength="1000"></textarea></label>
    <button class="primary">Send</button> ${button('refresh','Reconnect')}</form>
    <p class="small muted" id="connection">Connecting…</p></section>`;
  screen.focus();
  const log = get('messages'), form = get('sendDirect'), info = get('connection');
  const update = async () => {
    const messages = await call(path);
    log.innerHTML = (messages||[]).map(m=>`<div class="bubble ${m.Mine?'mine':''}"><small>${m.Mine?'You':esc(person.Name)}</small><br>${esc(m.Text)}</div>`).join('')||'Start the conversation.';
    log.scrollTop = log.scrollHeight;
  };
  form.onsubmit = async e => {
    e.preventDefault(); e.stopPropagation();
    const send = form.querySelector('.primary');
    if(send.disabled)return;
    send.disabled=true;
    try {
      await call(path,{Text:form.Text.value});
      form.reset();
      get('status').textContent='Saved to Sol. Delivery may wait until the other person reconnects.';
    } catch(e){warn(e)} finally { send.disabled=false; }
  };
  const stream = live = new AbortController();
  try {
    const r = await fetch('/api/sol/events/'+id,{headers:{'X-FM-Token':token},signal:stream.signal});
    if(!r.ok)throw Error();
    const reader = r.body.getReader();
    info.textContent='Connected to Sol · Latest 100 messages from each person';
    while (!(await reader.read()).done) await update();
  } catch {} finally {
    stream.abort();
    info.textContent='Updates stopped. Copy any draft, then reconnect.';
  }
}

async function deviceOrders(id){
  const sol = await call('/api/sol');
  if(!sol.orders){
    screen.innerHTML = `<h1>Device orders</h1><p>To see your shop on another device, connect Sol and enable private order sync on the Anchor and companion. See the Sol setup guide in the project.</p>
    ${sol.anchor?`<label>Anchor device ID<input readonly value="${esc(sol.deviceID)}"></label>`:''}<a href="#orders">Orders on this computer</a>`;
    return;
  }
  const path='/api/sol/orders', data=await call(path);
  const o=data.rows.find(x=>x.ID===id);
  const heading=`<h1>${esc(data.anchor.Name)} · Orders</h1>
    <p>${data.here?data.healthy?'Order sync running.':'Sync interrupted. Check your Sol connection, feed permissions and restored data before continuing.':data.anchor.Online?'Anchor online. Changes may still be arriving.':'Offline copy. Your changes will wait up to 24 hours for the Anchor.'}
    Refresh for the latest copy. Check payment and delivery on the shop computer.</p>
    ${button('refresh','Refresh')} ${data.here?'<a href="#orders">Manage orders here</a>':''}`;
  if (!o) {
    screen.innerHTML=heading+(data.rows.map(r=>`<a class="line" href="#devices/${r.ID}"><b>${esc(r.Title)}</b>${esc(r.State)} ›</a>`).join('')||'<p>No copies yet. Make sure order sync is running on your Anchor.</p>');
    screen.focus();
    return;
  }
  const pending=o.Result.startsWith("Waiting");
  const available=!pending&&!data.here&&!['complete','canceled'].includes(o.State);
  const remote=(action,label)=>`<button data-remote="${action}">${label}</button>`;
  screen.innerHTML=heading+`<section class="panel"><a href="#devices">‹ Device orders</a>
    <h2>${esc(o.Title)} × ${o.Quantity}</h2><p>${esc(o.State)} · ${esc(o.Payment)}</p>
    <p>${o.Mode?o.DeliveryProvided?'Delivery details on Anchor':'Delivery details unavailable':o.Inspected?'Buyer reports inspection':'Inspect before payment'}</p>
    <p role="status">${esc(o.Result)}</p>
    ${available&&o.State==='requested'?remote('accept','Accept request')+remote('cancel','Decline'):''}
    ${available&&['accepted','seller reports handoff'].includes(o.State)?remote('dispute','Pause order'):''}
    <div class="chat">${o.Chat.map(m=>`<div class="bubble ${m.Seller?'mine':''}"><small>${m.Seller?'Shop':'Guest'}</small><br>${esc(m.Text)}</div>`).join('')}</div>
    ${available?'<form id="reply"><label>Message to guest<textarea name="Text" required maxlength="1000"></textarea></label><button>Send reply</button></form>':''}</section>`;
  const submit=async(Action,Text='')=>{
    if(busy)return;
    busy=true;
    try{
      await call(path,{Action,Text,ID:o.ID,Version:o.Version});
      await route();
    }catch(e){warn(e)}finally{busy=false}
  };
  screen.querySelectorAll('[data-remote]').forEach(b=>b.onclick=()=>submit(b.dataset.remote));
  if(get('reply'))get('reply').onsubmit=e=>{e.preventDefault();e.stopPropagation();submit('message',e.target.Text.value)};
  screen.focus();
}
