'use strict';
const seller = location.pathname === '/static/shop.html';
const get = id => document.getElementById(id);
const screen = get('screen');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
const warn = error => { get('status').textContent = error.message || error; get('status').scrollIntoView(); };
let token, active, catalog;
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
  screen.innerHTML = `<h1>${esc(catalog.name)}’s shop</h1>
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
    <p class="small muted">The seller hosts this conversation. This browser remembers your order. Clearing its data removes your access.</p>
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
  const delivery = shipping ? `
    ${open&&!o.delivery&&!seller?'<form data-act="address"><label>Fictional shipping address only<textarea name="Text" maxlength="400" required></textarea></label><p>Only the seller can open it. Cleared here when the order ends. Copies may remain.</p><button>Share delivery details</button></form>':''}
    ${open&&!o.delivery&&seller?'<p>Waiting for delivery details. Refresh after the buyer responds.</p>':''}
    ${o.delivery?(seller?button('reveal','Show delivery address')+'<p id="address"></p>':'Delivery details shared with seller.'):''}
    ${o.Tracking?`<p>Seller’s tracking reference · ${esc(o.Tracking)}. Delivery is unconfirmed until you acknowledge receipt.</p>`:''}
    ${requested&&seller&&o.Offer.mode==='import' ? '<form data-act="arrive"><label>Newly inspected units<input name="Quantity" type="number" min="1" required></label><button>Record arrival</button></form>':''}
    ${open&&seller&&p?.Status==='depth reached'?'<form data-act="handoff"><label>Tracking reference<input required name="Text" maxlength="160"></label><button>Report dispatch</button></form>':''}` : '';
  const pay = p ? `<section class="note"><b>${esc(p.Amount)} ${esc(p.Currency.toUpperCase())} · practice only</b>
    <p>Use an isolated regtest wallet only. Real wallets can lose funds. Direct payments cannot be undone.</p>
    <code id="destination">${esc(p.Address)}</code>
    <p>Seller’s wallet · ${esc(p.Status)} · ${p.Depth} confirmations required</p>
    <p>Quote ends ${new Date(p.Due).toLocaleString()}. Don’t send twice.</p>
    ${open ? seller ? button('check','Check wallet') : p.Status === 'waiting' ? button('sent','I sent it') : '' : ''}</section>` : '';
  screen.innerHTML = `<div class="panel"><a href="#orders">‹ All orders</a><h1>${esc(o.Offer.title)}</h1>
    <p>${esc(o.Offer.price_unit)} ${esc(o.Offer.price)} · <strong id="stage">${esc(o.State)}</strong></p>
    ${requested&&!seller ? '<p>Waiting for the seller to accept. Refresh to check for a reply.</p>' : ''}
    <p>Quantity · ${o.Quantity||1}</p>${terms(o.Offer)}${delivery}
    ${open&&!shipping&&!ready?(seller?'<p>Wait for the buyer to inspect the item.</p>':button('inspect','I inspected the item')):''}
    ${dispute?`<div class="note">Order paused. Discuss the problem here. Both must agree to proceed or cancel. No funds are held or returned by Freeman.
      ${o.Proposal?`<p>${o.ProposedBySeller?'Seller':'Buyer'} proposes to ${o.Proposal==='end'?'cancel':'resume'}.</p>`:''}
      ${button('resume','Agree to resume')}${button('end','Agree to cancel')}</div>`:''}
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
  try {
    active = null;
    get('status').textContent = '';
    const [page,id] = location.hash.slice(1).split('/');
    if (seller) {
      if (!token) {
        const html = await (await fetch('/')).text();
        token = new DOMParser().parseFromString(html,'text/html').querySelector('[name=fm-token]').content;
      }
      const data = await call('/api/shop');
      const orders = data.orders || [];
      if (page==='order') order(orders.find(x=>x.ID===id));
      else queue(orders,data.url);
    } else if (page==='order') order(await call('/order',undefined,secrets()[+id]));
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
  if (Action==='refresh') return route();
  busy = true;
  try {
    if (Action==='reveal'&&seller) { get('address').textContent = await call('/api/shop/address/'+active.ID); return; }
    for(const field of ['Stars','Quantity']) if(field in values) values[field]=Number(values[field]);
    const ask = Action==='ask';
    const keys = seller ? [] : secrets();
    const key = ask ? Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('') : keys[+location.hash.split('/')[1]];
    const o = await call(seller?'/api/shop':'/order',{Action,Version:active.Version,ID:active.ID,Item:active.Item,Revision:active.Revision,...values},key);
    if (ask) { keys.push(key); save(keys); location.hash = 'order/'+(keys.length-1); }
    else { get('status').textContent=''; order(o); screen.focus(); }
  } catch(e) { warn(e); } finally { busy=false; }
}
get('links').innerHTML = seller ? '<a href="/">Browse</a><a href="/#/sell">Sell</a><a href="#orders">Orders</a><a href="/#/payments">Payments</a>' : '<a href="#shop">Shop</a><a href="#orders">My orders</a>';
screen.onsubmit = e => { e.preventDefault(); act(e.target.dataset.act,Object.fromEntries(new FormData(e.target))); };
screen.onclick = e => { if(e.target.dataset.do) act(e.target.dataset.do); };
window.onhashchange = route;
route();
