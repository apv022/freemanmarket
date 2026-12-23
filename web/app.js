'use strict';
// Freeman Market UI: plain JavaScript, no build step, talks only to this node's local API.

const TOKEN = document.querySelector('meta[name="fm-token"]').content;
const app = document.getElementById('app');
let S = null; // /api/state
let pollTimer = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const ago = (ms) => { if (!ms) return ''; const s = Math.round((Date.now() - ms) / 1000); if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' h ago'; return new Date(ms).toLocaleDateString(); };
const cur = (code) => (S.currencies || []).find((c) => c.code === code) || { name: code, ticker: code };

async function api(method, path, body) {
  const opt = { method, headers: { 'X-FM-Token': TOKEN } };
  if (body instanceof FormData) opt.body = body;
  else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(path, opt);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 2500);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

async function refreshState() {
  S = await api('GET', '/api/state');
  const u = $('#unread');
  u.textContent = S.unread; u.classList.toggle('hidden', !S.unread);
  $('#me').textContent = `You are ${S.profile ? S.profile.name : ''} · ${S.short}`;
}

function statusPill(s) { return `<span class="pill ${esc(s)}">${esc(s)}</span>`; }
function curPills(list) {
  return (list || []).map((c) => { const i = cur(c); return `<span class="pill" title="${esc(i.name)}">${esc(i.ticker)}</span>`; }).join('');
}
function photo(h, cls = '') { return h ? `<img class="${cls}" src="/photos/${esc(h)}" alt="" loading="lazy">` : `<div class="noimg">${MarketUI.icon('photo')}No photo</div>`; }

function card(l) {
  return `<div class="card">
    <a aria-label="View ${esc(l.title)}" class="cover" href="#/l/${l.author}/${l.id}">${photo((l.photos || [])[0])}</a>
    <div class="body">
      <div class="row between"><a class="title" href="#/l/${l.author}/${l.id}">${esc(l.title)}</a>
        ${l.mine ? '' : `<button aria-label="Favorite" aria-pressed="${!!l.favorite}" class="fav" data-fav="${l.author}/${l.id}" data-on="${l.favorite ? 1 : 0}" title="Favorite">${MarketUI.icon('fav')}</button>`}</div>
      <div class="price">${esc(l.price)} ${esc(l.price_unit)}</div>
      <div class="small muted">${esc(l.condition)} · ${esc(l.area)}</div>
      <div class="small">${l.status !== 'available' ? statusPill(l.status) : ''}${curPills(l.accepts)}</div>
      <div class="small muted">${l.mine ? 'Your listing' : 'Seller: ' + esc(l.seller)}</div>
    </div></div>`;
}

function bindFavs(root, after) {
  $$('[data-fav]', root).forEach((b) => b.addEventListener('click', guard(async () => {
    const on = b.dataset.on === '1';
    await api(on ? 'DELETE' : 'POST', '/api/favorites/' + b.dataset.fav);
    b.setAttribute('aria-pressed',String(!on)); b.dataset.on = on ? '0' : '1';
    if (after) after();
  })));
}

// ---------- browse ----------
async function viewBrowse(params) {
  const q = new URLSearchParams(params || '');
  app.innerHTML = `<h1>Browse</h1>
  <form class="filters" id="f">
    <label class="search">${MarketUI.icon('search')}<input aria-label="Search listings" class="q" name="q" placeholder="Search listings" value="${esc(q.get('q') || '')}"></label>
    <select aria-label="Category" name="category"><option value="">Any category</option>${S.categories.map((c) => `<option ${q.get('category') === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
    <select aria-label="Condition" name="condition"><option value="">Any condition</option>${S.conditions.map((c) => `<option ${q.get('condition') === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
    <select aria-label="Accepted payment" name="accepts"><option value="">Any payment</option>${S.currencies.map((c) => `<option value="${c.code}" ${q.get('accepts') === c.code ? 'selected' : ''}>${c.name}</option>`).join('')}</select>
    <input aria-label="Maximum price" name="max" type="number" min="0" step="any" placeholder="Max price" value="${esc(q.get('max') || '')}">
    <select aria-label="Sort listings" name="sort"><option value="">Newest</option><option value="price_asc" ${q.get('sort') === 'price_asc' ? 'selected' : ''}>Price ↑</option><option value="price_desc" ${q.get('sort') === 'price_desc' ? 'selected' : ''}>Price ↓</option></select>
  </form>
  ${S.peers === 0 ? `<section hidden class="panel onboarding" aria-labelledby="first-peer">
    ${MarketUI.icon("network")}<h2 id="first-peer">Trade with someone you know</h2>
    <p>Start with an item. Open Orders to find your shop link, or connect directly to a friend.</p>
    <div class="actions"><a class="btn primary" href="#/network">Connect to a friend</a><a class="btn" href="#/sell">List an item</a></div>
  </section>` : ''}
  <div id="res" class="grid"></div>`;
  const welcome = $('.onboarding');
  const run = guard(async () => {
    const fd = new URLSearchParams(new FormData($('#f')));
    for (const [k, v] of [...fd]) if (!v) fd.delete(k);
    history.replaceState(null, '', '#/' + (fd.toString() ? '?' + fd : ''));
    const list = await api('GET', '/api/listings?' + fd);
    const res = $('#res');
    if(welcome) welcome.hidden = !!list.length || !!fd.size;
    res.hidden = !!welcome && !welcome.hidden;
    res.innerHTML = list.length ? list.map(card).join('') : `<div class="panel muted">No matching listings. ${fd.size ? 'Try changing your filters.' : (S.peers ? 'New listings appear here when someone shares them.' : 'Connect or post an item to get started.')}</div>`;
    bindFavs(res);
  });
  $('#f').addEventListener('input', () => { clearTimeout(run.t); run.t = setTimeout(run, 250); });
  $('#f').addEventListener('submit', (e) => { e.preventDefault(); run(); });
  await run();
  pollTimer = setInterval(run, 6000);
}

// ---------- listing ----------
async function viewListing(author, id) {
  const { listing: l, seller, threads } = await api('GET', `/api/listings/${author}/${id}`);
  const mine = l.mine;
  const myThread = (threads || []).find((t) => t.buyer === S.pub);
  app.innerHTML = `<p class="muted small"><a href="#/">← Browse</a></p>
  <div class="two detail">
    <div class="gallery">${(l.photos || []).length ? l.photos.map((h) => photo(h)).join('') : '<div class="panel muted">No photos</div>'}</div>
    <div>
      <div class="row between"><h1>${esc(l.title)}</h1>${mine ? '' : `<button aria-label="Favorite" aria-pressed="${!!l.favorite}" class="fav" data-fav="${l.author}/${l.id}" data-on="${l.favorite ? 1 : 0}">${MarketUI.icon('fav')}</button>`}</div>
      <div class="price">${esc(l.price)} ${esc(l.price_unit)}</div>
      <p>${statusPill(l.status)} <span class="pill">${esc(l.condition)}</span> <span class="pill">${esc(l.category)}</span></p>
      <p class="small"><b>Pickup area:</b> ${esc(l.area)} <span class="muted">(approximate; exact meetup details are shared privately after a reservation)</span></p>
      <p class="small"><b>Payment:</b> ${(l.accepts || []).length ? curPills(l.accepts) : '<span class="muted">arrange with the seller</span>'} <span class="muted">· pickup, paid directly to the seller</span></p>
      <div class="panel"><div class="small">${esc(l.description).replace(/\n/g, '<br>') || '<span class="muted">No description</span>'}</div></div>
      <p class="small muted">Signed by ${esc(l.mine ? 'you' : l.seller)} · revision ${l.rev} · updated ${ago(l.updated)}</p>
      ${mine ? ownerControls(l, threads) : buyerControls(l, seller, myThread)}
    </div>
  </div>`;
  bindFavs(app);
  if (mine) bindOwner(l);
  else {
    const f = $('#ask');
    if (f) f.addEventListener('submit', guard(async (e) => {
      e.preventDefault();
      const r = await api('POST', '/api/threads', { seller: l.author, listing: l.id, text: f.text.value });
      location.hash = '#/t/' + r.key;
    }));
    const b = $('#block');
    if (b) b.addEventListener('click', guard(async () => {
      if (!confirm('Block this seller? Their listings and messages will disappear from your node.')) return;
      await api('POST', '/api/blocks', { pub: l.author, reason: 'blocked from listing' });
      toast('Seller blocked'); location.hash = '#/';
    }));
  }
}

function buyerControls(l, seller, myThread) {
  const sellerLink = `<a href="#/seller/${l.author}">${esc(seller ? seller.name : l.seller)}</a>`;
  let ask = '';
  if (myThread) ask = `<p><a class="btn primary" href="#/t/${myThread.key}">Open your conversation</a></p>`;
  else if (l.status === 'available') ask = `<form id="ask" class="panel"><label for="text">Ask the seller</label><textarea id="text" name="text" required maxlength="4000" placeholder="Is this still available? When could I pick it up?"></textarea><div class="actions"><button class="primary">Send inquiry</button></div><p class="small muted">Only you and the seller can read this encrypted message.</p></form>`;
  else ask = `<p class="muted">This item is ${esc(l.status)}.</p>`;
  return `<div class="panel"><b>Seller:</b> ${sellerLink}${seller && seller.area ? ` · ${esc(seller.area)}` : ''}<div class="small muted mono">${esc(l.author)}</div>
    <div class="actions"><button id="block" class="danger">Block seller</button></div></div>${ask}`;
}

function ownerControls(l, threads) {
  const st = l.status;
  return `<div class="panel"><b>Your listing</b>
    <div class="actions">
      <a class="btn" href="#/edit/${l.id}">Edit</a>
      ${st === 'archived' ? '<button data-st="available" class="primary">Republish</button>' : ''}
      ${st === 'available' ? '<button data-st="archived">Archive (withdraw)</button><button data-st="sold">Mark sold</button>' : ''}
      ${st === 'reserved' ? '<button data-st="sold">Mark sold</button>' : ''}
      ${st === 'sold' ? '<button data-st="available">Relist</button>' : ''}
      <button id="del" class="danger">Delete</button>
    </div>
    ${(threads || []).length ? `<h2>Conversations</h2>${threads.map((t) => `<div><a href="#/t/${t.key}">Buyer ${esc(t.buyer.slice(0, 6))}…</a> <span class="pill">${esc(t.reservation)}</span></div>`).join('')}` : '<p class="small muted">No inquiries yet.</p>'}
  </div>`;
}

function bindOwner(l) {
  $$('[data-st]').forEach((b) => b.addEventListener('click', guard(async () => {
    await api('POST', `/api/listings/${l.author}/${l.id}/status`, { status: b.dataset.st });
    toast('Updated and republished'); route();
  })));
  $('#del').addEventListener('click', guard(async () => {
    if (!confirm('Delete this listing for good? Peers will drop it and it cannot come back.')) return;
    await api('DELETE', `/api/listings/${l.author}/${l.id}`);
    toast('Deleted'); location.hash = '#/mine';
  }));
}

// ---------- sell / edit ----------
async function viewSell(id) {
  let l = { title: '', description: '', category: 'other', condition: 'good', price: '', price_unit: 'CAD', area: (S.profile && S.profile.area) || '', photos: [], accepts: [] };
  if (id) l = (await api('GET', `/api/listings/${S.pub}/${id}`)).listing;
  const photos = [...(l.photos || [])];
  const enabled = S.currencies.filter((c) => S.enabled[c.code]);
  app.innerHTML = `<h1>${id ? 'Edit listing' : 'Sell something'}</h1>
  <form id="sf">
   <section class="panel">
    <h2>Item details</h2>
    <label for="title">Title</label><input id="title" name="title" placeholder="What are you selling?" required maxlength="120" value="${esc(l.title)}">
    <div class="two"><div>
      <label for="category">Category</label><select id="category" name="category" required><option value="">Choose…</option>${S.categories.map((c) => `<option ${l.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
    </div><div>
      <label for="condition">Condition</label><select id="condition" name="condition" required><option value="">Choose…</option>${S.conditions.map((c) => `<option ${l.condition === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
    </div></div>
    <div class="two price-fields"><div><label for="price">Price</label><input id="price" name="price" required inputmode="decimal" value="${esc(l.price)}" placeholder="40"></div>
      <div><label for="price_unit">Unit</label><input id="price_unit" name="price_unit" maxlength="8" value="${esc(l.price_unit)}" placeholder="CAD, XMR, BTC…"></div></div>
    <label for="description">Description</label><textarea id="description" name="description" maxlength="5000" placeholder="Size, features and any signs of wear">${esc(l.description)}</textarea>
    <label for="file">Photos</label>
    <div class="thumbs" id="thumbs"></div>
    <label class="upload">${MarketUI.icon('photo')}Add photos
      <span>Up to 8 · Location metadata removed</span>
      <input type="file" id="file" accept="image/jpeg,image/png,image/gif" multiple>
    </label>
   </section>
   <div>
    <section class="panel">
    <h2>Delivery</h2>
    <label for="area">Approximate area</label><input id="area" name="area" required maxlength="80" value="${esc(l.area)}" placeholder="Neighbourhood or town, not your address">
    <label for="mode">How will buyers get it?</label>
    <select id="mode" name="mode"><option value="">Inspect and collect</option><option value="ship">Ship from stock</option><option value="import">Incoming batch</option></select>
    <div id="shipping" hidden>
      <label for="variant">Variation or stock code · list each separately</label><input id="variant" maxlength="80" value="${esc(l.variant)}">
      <label for="stock">Inspected units available</label><input type="number" id="stock" min="0" max="100000" value="${l.stock??1}">
      <div id="batch"><label for="expected">Units still expected</label><input type="number" id="expected" min="0" max="100000" value="${l.expected||0}"></div>
      <label for="terms">Regions, shipping cost, handling, delivery window and returns</label>
      <textarea id="terms" maxlength="800" placeholder="For imports include importer, duties, customs delays, safety and warranty.">${esc(l.terms)}</textarea>
    </div>
    </section>
    <section class="panel">
    <h2>Payment</h2>
    ${enabled.length ? enabled.map((c) => `<label class="inline"><input type="checkbox" name="accepts" value="${c.code}" ${(l.accepts || []).includes(c.code) ? 'checked' : ''}> ${esc(c.name)} </label>`).join('') : '<p class="small muted">Agree on payment in messages or <a href="#/payments">set up a test currency</a>.</p>'}
    </section>
    <p class="small muted">Lawful items only. No exploitation, weapons, drugs, stolen or counterfeit goods, or fraud.</p>
    <p class="small muted">Your listing is public. Check photos for addresses and private details.</p>
    <button class="primary publish">${id ? 'Save and republish' : 'Publish listing'} ${MarketUI.icon('arrow')}</button>
    ${id ? `<a class="btn" href="#/l/${S.pub}/${id}">Cancel</a>` : ''}
   </div>
  </form>`;
  $('#mode').value=l.mode||'';
  $('#mode').onchange=()=>{
    $('#shipping').hidden=!$('#mode').value;
    $('#terms').required=!!$('#mode').value;
    $('#batch').hidden=$('#mode').value!=='import';
  };
  $('#mode').onchange();
  const drawThumbs = () => {
    $('#thumbs').innerHTML = photos.map((h, i) => `<div class="t"><img src="/photos/${h}" alt=""><button aria-label="Remove photo ${i+1}" type="button" data-rm="${i}">×</button></div>`).join('');
    $$('[data-rm]').forEach((b) => b.addEventListener('click', () => { photos.splice(+b.dataset.rm, 1); drawThumbs(); }));
  };
  drawThumbs();
  $('#file').addEventListener('change', guard(async (e) => {
    for (const f of e.target.files) {
      if (photos.length >= 8) { toast('At most 8 photos', true); break; }
      const fd = new FormData(); fd.append('photo', f);
      photos.push((await api('POST', '/api/photos', fd)).hash);
    }
    e.target.value = ''; drawThumbs();
  }));
  $('#sf').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = e.target;
    const mode=$('#mode').value;
    const delivery=mode ? {mode,stock:+$('#stock').value,expected:mode==='import'?+$('#expected').value:0,terms:$('#terms').value,variant:$('#variant').value} : {};
    const body = { ...delivery,title: f.title.value, description: f.description.value, category: f.category.value, condition: f.condition.value, price: f.price.value, price_unit: f.price_unit.value, area: f.area.value, photos, accepts: $$('input[name=accepts]:checked', f).map((x) => x.value) };
    if (id) { await api('PUT', `/api/listings/${S.pub}/${id}`, body); toast('Saved and republished'); location.hash = `#/l/${S.pub}/${id}`; }
    else { const r = await api('POST', '/api/listings', body); toast('Published'); location.hash = `#/l/${r.author}/${r.id}`; }
  }));
}

// ---------- my listings / favorites ----------
async function viewMine() {
  const list = await api('GET', '/api/listings?mine=1&status=any');
  app.innerHTML = `<div class="row between"><h1>My listings</h1><a class="btn primary" href="#/sell">New listing</a></div>
  ${list.length ? `<table class="listings"><tr><th>Item</th><th>Price</th><th>Status</th><th>Updated</th></tr>${list.map((l) => `<tr><td><a href="#/l/${l.author}/${l.id}">${esc(l.title)}</a></td><td>${esc(l.price)} ${esc(l.price_unit)}</td><td>${statusPill(l.status)}</td><td class="small muted">${ago(l.updated)}</td></tr>`).join('')}</table>` : '<div class="panel muted">You have no listings yet.</div>'}`;
}

async function viewFav() {
  const draw = guard(async () => {
    const list = await api('GET', '/api/listings?fav=1&status=any');
    app.innerHTML = `<h1>Favorites</h1><div class="grid" id="res">${list.length ? list.map(card).join('') : '<div class="panel muted">Tap ☆ on a listing to keep it here. Favorites stay on your device.</div>'}</div>`;
    bindFavs(app, draw);
  });
  await draw();
}

// ---------- seller ----------
async function viewSeller(pub) {
  const s = await api('GET', '/api/sellers/' + pub);
  app.innerHTML = `<h1>${esc(s.name)}</h1>
  <div class="panel"><div>${esc(s.bio) || '<span class="muted">No bio</span>'}</div><div class="small muted">${esc(s.area)}</div><div class="small mono muted">${esc(s.pub)}</div>
  ${s.me ? '' : `<div class="actions"><button id="block" class="danger">Block seller</button></div>`}</div>
  <h2>Listings</h2><div class="grid">${s.listings.length ? s.listings.map(card).join('') : '<div class="muted">No listings.</div>'}</div>`;
  bindFavs(app);
  const b = $('#block');
  if (b) b.addEventListener('click', guard(async () => {
    if (!confirm('Block this seller?')) return;
    await api('POST', '/api/blocks', { pub, reason: '' }); toast('Seller blocked'); location.hash = '#/';
  }));
}

// ---------- messages ----------
async function viewInbox() {
  const list = await api('GET', '/api/threads');
  app.innerHTML = `<h1>Messages</h1><div class="panel list">${list.length ? list.map((t) => `<a class="thread" href="#/t/${t.key}">
    <div class="row between"><b>${esc(t.title || 'Listing')}</b><span class="small muted">${ago(t.updated)}</span></div>
    <div class="small">${t.role === 'seller' ? 'Buyer' : 'Seller'}: ${esc(t.other_name)} · <span class="pill">${esc(t.reservation)}</span>${t.unread ? ` <span class="badge">${t.unread}</span>` : ''}${t.pending ? ' <span class="small muted">sending…</span>' : ''}</div></a>`).join('') : '<p class="muted">No conversations yet.</p>'}</div>`;
  pollTimer = setInterval(() => route(true), 5000);
}

const sysText = {
  reserve_request: (t) => `${t} asked to reserve this item`,
  reserve: (t) => `${t} reserved the item for this buyer`,
  cancel: (t) => `${t} canceled the reservation`,
  sold: (t) => `${t} marked the item sold`,
  pay_request: (t) => `${t} sent a payment request`,
  pay_sent: (t) => `${t} says they sent the payment (not verified)`,
  pay_update: (t, m) => ({ seen: `${t}'s wallet sees the payment (unconfirmed)`, confirmed: `${t}'s wallet confirmed the payment (${m.confs} confirmations)`, received: `${t} confirmed the payment arrived` }[m.state] || 'payment update'),
  pay_cancel: (t) => `${t} canceled a payment request`,
};
const payStateText = { requested: 'Waiting for payment', buyer_reported: 'Buyer says sent: not verified yet', seen: 'Seen by seller\'s wallet, waiting for confirmations', confirmed: 'Seller reports wallet confirmation', received: 'Seller says they received it', canceled: 'Canceled', expired: 'Expired' };

async function viewThread(key, quiet) {
  const t = await api('GET', '/api/threads/' + key);
  const seller = t.role === 'seller';
  const me = (m) => m.from === S.pub;
  const who = (m) => (me(m) ? 'You' : esc(t.other_name));
  const msgs = t.messages.map((m) => {
    if (m.type === 'text') return `<div class="msg ${me(m) ? 'me' : ''}"><div>${esc(m.text).replace(/\n/g, '<br>')}</div><div class="meta">${who(m)} · ${ago(m.time)}</div></div>`;
    if (m.type === 'meetup') return `<div class="msg private ${me(m) ? 'me' : ''}"><div class="meta">Private pickup details (only the two of you see this)</div><div>${esc(m.text).replace(/\n/g, '<br>')}</div><div class="meta">${who(m)} · ${ago(m.time)}</div></div>`;
    return `<div class="msg sys">${sysText[m.type] ? sysText[m.type](who(m), m) : esc(m.type)}${m.txid ? ` · tx <span class="mono">${esc(m.txid.slice(0, 16))}…</span>` : ''} · ${ago(m.time)}</div>`;
  }).join('');
  const res = t.reservation;
  const accept = (t.accepts || []).filter((c) => S.enabled[c]);
  let actions = '';
  if (seller) {
    if (res !== 'reserved' && res !== 'sold' && t.listing_status === 'available') actions += '<button data-a="reserve" class="primary">Reserve for this buyer</button>';
    if (res === 'reserved') actions += '<button data-a="sold" class="primary">Mark sold</button><button data-a="cancel">Cancel reservation</button>';
  } else {
    if ((res === 'none' || res === 'canceled') && t.listing_status === 'available') actions += '<button data-a="reserve" class="primary">Ask to reserve</button>';
    if (res === 'reserved' || res === 'requested') actions += '<button data-a="cancel">Cancel reservation</button>';
  }
  const payForm = seller && res === 'reserved' ? (accept.length ? `<form id="pf" class="panel"><b>Request payment</b>
      <div class="two"><div><label for="pcur">Currency</label><select id="pcur" name="currency">${accept.map((c) => `<option value="${c}">${esc(cur(c).name)}</option>`).join('')}</select></div>
      <div><label for="pamt">Amount</label><input id="pamt" name="amount" required inputmode="decimal" placeholder="0.05" value="${esc(accept.includes((t.price_unit || '').toLowerCase()) ? '' : '')}"></div></div>
      <p class="small muted">A few final digits are added so your wallet can tell this payment apart. The buyer pays from their own wallet; nothing moves through Freeman Market.</p>
      <div class="actions"><button class="primary">Send payment request</button></div></form>` : '<p class="small muted">Turn on a currency this listing accepts in Payments to send a payment request.</p>') : '';
  const pays = (t.pay_list || []).map((p) => payCard(p, t)).join('');
  const prev = $('#mtext') ? $('#mtext').value : '';
  app.innerHTML = `<p><a href="#/inbox">← Messages</a></p>
  <div class="row between"><h1>${esc(t.title || 'Conversation')}</h1>${t.listing_ok ? `<a href="#/l/${t.seller}/${t.listing}">View listing</a>` : '<span class="muted small">listing withdrawn</span>'}</div>
  <p class="small">${seller ? 'Buyer' : 'Seller'}: <b>${esc(t.other_name)}</b> · ${statusPill(res)} ${t.listing_status && t.listing_status!==res ? statusPill(t.listing_status) : ''}${t.pending ? ` · <span class="muted">${t.pending} message(s) waiting to be delivered</span>` : ''}</p>
  <div class="msgs">${msgs}</div>
  ${pays}
  ${payForm}
  <div class="actions">${actions}</div>
  <form id="mf" class="panel"><label class="sr-only" for="mtext">Message</label><textarea id="mtext" placeholder="Write a message…" name="text" maxlength="4000"></textarea>
    <div class="actions"><button class="primary" data-kind="message">Send</button>${res === 'reserved' ? '<button data-kind="meetup">Send as private pickup details</button>' : ''}</div>
    <p class="small muted">Messages are encrypted. Pickup details stay out of the public listing.</p></form>`;
  $('#mtext').value = prev;
  $$('[data-a]').forEach((b) => b.addEventListener('click', guard(async () => {
    if (b.dataset.a === 'cancel' && !confirm('Cancel the reservation?')) return;
    await api('POST', `/api/threads/${key}/${b.dataset.a}`, {}); route(true);
  })));
  let kind = 'message';
  $$('#mf button').forEach((b) => b.addEventListener('click', () => { kind = b.dataset.kind; }));
  $('#mf').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const text = $('#mtext').value.trim(); if (!text) return;
    await api('POST', `/api/threads/${key}/${kind}`, { text });
    $('#mtext').value = ''; route(true);
  }));
  const pf = $('#pf');
  if (pf) pf.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('POST', `/api/threads/${key}/pay`, { currency: pf.currency.value, amount: pf.amount.value }); route(true);
  }));
  $$('[data-pay]').forEach((b) => b.addEventListener('click', guard(async () => {
    const [pid, action] = b.dataset.pay.split(':');
    let body = {};
    if (action === 'sent') body = { txid: ($('#tx-' + pid) || {}).value || '' };
    if (action === 'received' && !confirm('Confirm that this payment arrived in your wallet? Only do this after checking your wallet.')) return;
    const r = await api('POST', `/api/threads/${key}/pay/${pid}/${action}`, body);
    if (action === 'check') toast(r.error ? 'Wallet check: ' + r.error : r.found ? `Found: ${r.state}` : 'Not seen in your wallet yet', !!r.error);
    route(true);
  })));
  if (!quiet) window.scrollTo(0, document.body.scrollHeight);
  pollTimer = setInterval(() => { if (!document.activeElement || !['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName)) route(true); }, 4000);
}

function payCard(p, t) {
  const seller = t.role === 'seller';
  const open = ['requested', 'buyer_reported', 'seen'].includes(p.state);
  const net = `<span class="pill test">${esc(p.network)} · test network, no real value</span>`;
  return `<div class="pay">
    <div class="row between"><b>Payment request · ${esc(cur(p.currency).name)}</b><span>${net}</span></div>
    <div class="amount">${esc(p.amount_text)} ${esc(p.ticker)}</div>
    <div class="small muted">Send exactly this amount. The last digits identify this request.</div>
    <div class="small"><b>To:</b> <span class="mono">${esc(p.address)}</span></div>
    <div class="small"><b>Status:</b> ${esc(payStateText[p.state] || p.state)}${p.confs ? ` (${p.confs} conf.)` : ''}${p.txid ? ` · tx <span class="mono">${esc(p.txid)}</span>` : ''}</div>
    ${p.state === 'requested' || p.state === 'buyer_reported' ? `<div class="small muted">Expires ${new Date(p.expires).toLocaleString()}</div>` : ''}
    ${!seller && open ? `<div class="actions"><strong>Use only a separate test wallet.</strong><button type="button" data-copy="${esc(p.address)}">Copy address</button><button type="button" data-copy="${esc(p.amount_text)}">Copy amount</button></div>
      <p class="small muted">Check the test network in your own wallet before sending. Never use a real wallet. Only report a payment after sending it.</p>` : ''}
    ${!seller && p.state === 'requested' ? `<div class="row"><input id="tx-${p.id}" placeholder="Transaction id (optional)" maxlength="200"><button data-pay="${p.id}:sent">I sent it</button></div>` : ''}
    ${seller && open ? `<div class="actions">${p.can_check ? `<button data-pay="${p.id}:check" class="primary">Check my wallet</button>` : ''}<button data-pay="${p.id}:received">I received it</button><button data-pay="${p.id}:cancel" class="danger">Cancel request</button></div>
      ${p.check_err ? `<div class="note">Wallet check: ${esc(p.check_err)}</div>` : ''}${p.last_check ? `<div class="small muted">Last checked ${ago(p.last_check)}</div>` : ''}` : ''}
    ${!seller && open ? `<div class="actions"><button data-pay="${p.id}:cancel" class="danger">Cancel request</button></div>` : ''}
  </div>`;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Copied'), () => toast('Copy failed', true));
});

// ---------- profile ----------
async function viewProfile() {
  const p = S.profile || {};
  app.innerHTML = `<h1>Profile</h1>
  <form id="pf" class="panel">
    <label for="name">Display name</label><input id="name" name="name" required maxlength="60" value="${esc(p.name)}">
    <label for="area">Area (approximate)</label><input id="area" name="area" maxlength="80" value="${esc(p.area)}" placeholder="Town or neighbourhood">
    <label for="bio">About you</label><textarea id="bio" name="bio" maxlength="500">${esc(p.bio)}</textarea>
    <div class="actions"><button class="primary">Save and publish</button></div>
  </form>
  <div class="panel"><b>Your key</b><div class="mono">${esc(S.pub)}</div><p class="small muted">Everything you publish is signed with this key, which lives only in your data folder.</p>
  <b>Your invite code</b><div class="mono">${esc(S.invite)}</div><div class="actions"><button data-copy="${esc(S.invite)}">Copy invite</button></div>
  <p class="small muted">Give this to someone you want to trade with. Nobody can find you unless you share it, or turn on discovery on the Network page.</p></div>`;
  $('#pf').addEventListener('submit', guard(async (e) => {
    e.preventDefault(); const f = e.target;
    await api('PUT', '/api/profile', { name: f.name.value, area: f.area.value, bio: f.bio.value });
    await refreshState(); toast('Profile published');
  }));
}

// ---------- network ----------
async function viewNetwork() {
  const [peers, blocks] = await Promise.all([api('GET', '/api/peers'), api('GET', '/api/blocks')]);
  app.innerHTML = `<h1>Network</h1>
  <p class="muted">Connect directly to someone you know. Both nodes must be running and able to reach each other.</p>
  <div class="invite-grid">
    <section class="panel" aria-labelledby="share-invite"><h2 id="share-invite">Share your invite</h2>
      <p class="small muted" id="share-hint">Share this privately with someone you want to trade with. It includes your node’s address and public key.</p>
      <label for="own-invite">Your invite code</label><input class="mono" id="own-invite" value="${esc(S.invite)}" readonly aria-describedby="share-hint">
      <div class="actions"><button type="button" id="copy-invite">Copy invite</button></div>
      <p class="small" id="copy-result" role="status"></p>
    </section>
    <form id="af" class="panel" aria-labelledby="connect-invite"><h2 id="connect-invite">Connect with an invite</h2>
      <label for="invite">Their invite code</label>
      <input class="mono" id="invite" name="invite" placeholder="fm1:…@http://…" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="connect-hint" required>
      <p class="small muted" id="connect-hint">Paste the complete code. If their address starts with localhost or 127.0.0.1, it will only work on their computer. Ask them for an address you can reach.</p>
      <div class="actions"><button type="submit" class="primary">Connect</button></div>
      <p class="small" id="connect-result" role="alert"></p>
    </form>
  </div>
  <div class="panel"><b>Discovery</b> <span class="small muted">(off unless you turn it on)</span><div>
    <label class="inline"><input type="checkbox" id="disc" ${S.settings.discoverable ? 'checked' : ''}> Let peers share my address with their peers</label>
    <label class="inline"><input type="checkbox" id="find" ${S.settings.find_peers ? 'checked' : ''}> Connect to discoverable peers my peers know</label></div></div>
  <div class="panel"><div class="row between"><b>Peers (${peers.length})</b><button id="sync">Sync now</button></div>
  ${peers.length ? `<ul class="peer-list">${peers.map((p) => `<li class="peer-card"><div>
      <strong>${esc(p.name || 'Unnamed peer')}</strong><span class="small muted"> · ${esc(p.short)}</span>
      <div class="mono">${esc(p.endpoint)}</div>
      <div class="small muted">${p.last_err ? `Couldn’t sync: ${esc(p.last_err)}` : (p.last_ok ? `Last contact ${ago(p.last_ok)}` : 'Waiting for first contact')}${p.discoverable ? ' · discoverable' : ''}</div>
    </div><button type="button" data-rm="${esc(p.endpoint)}">Remove<span class="sr-only"> ${esc(p.name || 'peer')}</span></button></li>`).join('')}</ul>` : '<p class="muted">No peers yet. Share your invite or enter one above.</p>'}</div>
  <div class="panel"><b>Blocked sellers (${blocks.length})</b>${blocks.length ? `<table>${blocks.map((b) => `<tr><td>${esc(b.name || '?')}<div class="small mono muted">${esc(b.pub)}</div></td><td class="small muted">${esc(b.reason)}</td><td><button data-unblock="${b.pub}">Unblock</button></td></tr>`).join('')}</table>` : '<p class="small muted">Nobody blocked.</p>'}</div>`;
  $('#copy-invite').addEventListener('click', async () => {
    const field = $('#own-invite');
    const result = $('#copy-result');
    try {
      await navigator.clipboard.writeText(field.value);
      result.textContent = 'Invite copied.';
    } catch {
      field.focus(); field.select();
      result.textContent = 'Invite selected. Copy it with your browser or keyboard.';
    }
  });
  $('#af').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget, field = $('#invite'), result = $('#connect-result');
    const button = f.querySelector('button[type="submit"]');
    if (button.disabled) return;
    const invite = field.value.trim();
    result.textContent = '';
    field.removeAttribute('aria-invalid');
    if (!/^fm1:[^@\s]+@https?:\/\/\S+$/.test(invite)) {
      field.setAttribute('aria-invalid', 'true');
      result.textContent = 'Paste the full invite code, including fm1: and the address.';
      field.focus();
      return;
    }
    button.disabled = true;
    button.textContent = 'Connecting…';
    result.textContent = 'Contacting the other node…';
    try {
      await api('POST', '/api/peers', { invite });
    } catch (error) {
      result.textContent = 'Could not connect. ' + error.message;
      field.focus();
      return;
    } finally {
      button.disabled = false;
      button.textContent = 'Connect';
    }
    await route();
    if (location.hash === '#/network') toast('Peer connected. Listings will appear as they sync.');
  });
  $('#sync').addEventListener('click', guard(async () => { await api('POST', '/api/sync'); toast('Synced'); route(); }));
  $('#disc').addEventListener('change', guard(async (e) => { await api('PUT', '/api/settings', { discoverable: e.target.checked }); await refreshState(); }));
  $('#find').addEventListener('change', guard(async (e) => { await api('PUT', '/api/settings', { find_peers: e.target.checked }); await refreshState(); }));
  $$('[data-rm]').forEach((b) => b.addEventListener('click', guard(async () => { await api('DELETE', '/api/peers?endpoint=' + encodeURIComponent(b.dataset.rm)); route(); })));
  $$('[data-unblock]').forEach((b) => b.addEventListener('click', guard(async () => { await api('DELETE', '/api/blocks/' + b.dataset.unblock); toast('Unblocked'); route(); })));
}

// ---------- payments ----------
async function viewPayments() {
  const all = await api('GET', '/api/settings/payments');
  const vkinds = { btc: ['none', 'receipts'], xmr: ['none', 'receipts'] };
  app.innerHTML = `<h1>Payments</h1>
  <div class="note">This build works with test networks only. Freeman Market never holds a wallet, a key or your money: buyers pay from their own wallet straight to your address.</div>
  ${['xmr', 'btc'].map((code) => {
    const { info, config: c } = all[code];
    const v = c.verifier || { kind: 'none' };
    return `<form class="cur" data-cur="${code}">
      <div class="row between"><b>${esc(info.name)} (${esc(info.ticker)})</b></div>
      ${info.note ? `<div class="note ">${esc(info.note)}</div>` : ''}
      <label class="inline"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> Accept ${esc(info.name)}</label>
      <div class="two"><div><label>Network</label><select name="network">${info.networks.map((n) => `<option ${c.network === n ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      <div><label>Confirmations before "confirmed"</label><input name="min_conf" type="number" min="0" max="100" value="${c.min_conf ?? 1}"></div></div>
      <label>Your receiving address</label><input name="address" value="${esc(c.address)}" placeholder="${code === 'btc' ? 'bcrt1… or tb1…' : '5… (stagenet) / 4… (regtest)'}">
      <label>Payment check<select name="vkind">${vkinds[code].map(k=>`<option value="${k}" ${v.kind===k?'selected':''}>${k==='none'?'Manual · older conversations only':'Local receipt reader · regtest'}</option>`).join('')}</select></label>
      <label>Private receipt socket path<input name="socket" value="${esc(v.socket)}" placeholder="/private/shop.fm-receipts.sock"></label>
      <p>Guest checkout needs the seller’s receipt reader. Never enter wallet logins, recovery words or keys. If you upgraded, reconnect using the rehearsal guide.</p>
      <div class="actions"><button class="primary">Save ${esc(info.name)}</button></div>
    </form>`;
  }).join('')}`;
  $$('form.cur').forEach((f) => f.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const g = (n) => (f.elements[n] ? f.elements[n].value.trim() : '');
    const body = { enabled: f.enabled.checked, network: g('network'), address: g('address'), min_conf: +g('min_conf') || 0,
      verifier: { kind: g('vkind'), socket:g('socket') } };
    for (const k of Object.keys(body.verifier)) if (!body.verifier[k]) delete body.verifier[k];
    await api('PUT', '/api/settings/payments/' + f.dataset.cur, body);
    await refreshState(); toast('Saved');
  })));
}

// ---------- router ----------
async function route(quiet) {
  clearInterval(pollTimer);
  const h = location.hash.slice(1) || '/';
  const [path, query] = h.split('?');
  const p = path.split('/').filter(Boolean);
  try {
    await refreshState();
    if (!p.length) return await viewBrowse(query);
    switch (p[0]) {
      case 'l': return await viewListing(p[1], p[2]);
      case 'sell': return await viewSell();
      case 'edit': return await viewSell(p[1]);
      case 'mine': return await viewMine();
      case 'fav': return await viewFav();
      case 'seller': return await viewSeller(p[1]);
      case 'inbox': return await viewInbox();
      case 't': return await viewThread(p[1], quiet);
      case 'profile': return await viewProfile();
      case 'network': return await viewNetwork();
      case 'payments': return await viewPayments();
    }
    app.innerHTML = '<p>Not found.</p>';
  } catch (e) {
    app.innerHTML = `<div class="panel">${esc(e.message)}</div>`;
  }
}

window.addEventListener('hashchange', () => route());
MarketUI.mount(false);
route();
