// Shared presentation only. Owner and guest APIs stay on separate origins.
const MarketUI = (() => {
  'use strict';
  const key = 'freeman.appearance';
  const choices = ['system','light','dark'];
  const root = document.documentElement;
  let initial;
  try { initial = localStorage.getItem(key); } catch { /* storage can be disabled */ }
  function apply(value) {
    const mode = choices.includes(value) ? value : 'system';
    root.dataset.theme = mode;
    const radio = document.querySelector('#appearance input[value="'+mode+'"]');
    if (radio) radio.checked = true;
  }
  apply(initial);
  window.addEventListener('storage', e => {
    if (e.key === key || e.key === null) apply(e.newValue);
  });

  // Original line icons. Paths and labels below are static, never listing data.
  const paths = {
    browse:'M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v6H3z M14 15h7v6h-7z',
    sell:'M12 5v14M5 12h14',
    fav:'M12 21 4 13C-2 6 7 0 12 7c5-7 14-1 8 6Z',
    inbox:'M21 11.5a9 9 0 0 1-13 8L3 21l1.5-5A9 9 0 1 1 21 11.5ZM8 10h8m-8 4h5',
    orders:'m12 2 9 5v10l-9 5-9-5V7Zm0 10 9-5M3 7l9 5v10M7.5 4.5l9 5',
    board:'M4 21v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2M14 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm4-3a4 4 0 0 1 0 7m1 4q3 1 3 5',
    mine:'M5 11v10h14V11M3 8l2-5h14l2 5v1a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0ZM10 21v-6h4v6',
    payments:'M20 8H6a2 2 0 0 1 0-4h12v4M4 6v12a2 2 0 0 0 2 2h14V8m0 4h-5v4h5',
    profile:'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 7 0 0 1 16 0',
    network:'M10 14l4-4m-5 1-3 3a3.5 3.5 0 0 0 5 5l3-3m1-3 3-3a3.5 3.5 0 0 0-5-5l-3 3',
    people:'M4 4h16v13h-9l-6 4v-4H4ZM8 9h8m-8 4h4',
    devices:'M9 17H3V4h16v4M6 20h3m4-9h8v10h-8z',
    system:'M2 4h20v13H2z M12 17v3m-4 0h8',
    light:'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
    dark:'M21 14a9.5 9.5 0 0 1-11-11 9.5 9.5 0 1 0 11 11Z',
    search:'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
    photo:'M3 5h18v14H3z M3 16l5-5 4 4 3-3 6 6M17 9a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
    menu:'M3 6h18M3 12h18M3 18h18', close:'M5 5l14 14M5 19 19 5',
    arrow:'M4 12h16m-6-6 6 6-6 6',
  };
  const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
  const owner = [
    ['sell','Sell an item','#/sell'],
    ['browse','Browse','#/'],['fav','Favorites','#/fav'],['inbox','Messages','#/inbox'],
    ['board','Community','/static/shop.html#board'],
    ['mine','My listings','#/mine'],['orders','Orders','/static/shop.html'],['payments','Payments','#/payments'],
    ['people','Sol messages','/static/shop.html#people'],['devices','Device orders','/static/shop.html#devices'],
    ['network','Network','#/network'],['profile','Profile','#/profile']
  ];
  const guest = [['mine','Shop','#shop'],['orders','My orders','#orders'],['board','Community','#board']];
  function mount(isGuest) {
    const head = document.querySelector('.top');
    const menu = isGuest ? guest : owner;
    const nav = document.querySelector('.top nav');
    nav.innerHTML = menu.map(([id,label,url]) =>
      `<a data-route="${id}" href="${location.pathname!=="/" && url.startsWith("#/") ? "/"+url : url}">${icon(id)}${label}${id==='inbox'?'<span id="unread" class="badge hidden"></span>':''}</a>`
    ).join('');
    const more = document.createElement('button');
    more.className='more';
    more.setAttribute('aria-controls',nav.id+' appearance');
    head.insertBefore(more,nav);
    const show = open => {
      head.classList.toggle('expanded',open);
      more.setAttribute('aria-expanded',String(open));
      more.setAttribute('aria-label',open?'Close menu':'Open menu');
      more.innerHTML=icon(open?'close':'menu');
    };
    show(false);
    more.onclick=()=>show(!head.classList.contains('expanded'));
    nav.addEventListener('click',()=>show(false));
    head.addEventListener('keydown',e=>{
      if(e.key==='Escape'&&head.classList.contains('expanded')){show(false);more.focus();}
    });
    head.insertAdjacentHTML('beforeend',`<fieldset id="appearance"><legend class="sr-only">Appearance</legend>
      ${choices.map(mode=>`<label><input type="radio" name="appearance" value="${mode}">${icon(mode)}${mode}</label>`).join('')}
    </fieldset>`);
    apply(root.dataset.theme);
    document.getElementById('appearance').onchange=e=>{
      apply(e.target.value);
      try { localStorage.setItem(key,root.dataset.theme); } catch { /* keep for this page */ }
    };
    const update = () => {
      const section=location.hash.replace(/^#\/?/,'').split(/[/?]/)[0];
      const inShop=location.pathname==='/static/shop.html';
      const page = section || (isGuest?'shop':inShop?'orders':'browse');
      const selected = ({l:'browse',seller:'browse',edit:'mine',t:'inbox',order:'orders',shop:'mine',item:'mine'})[page]||page;
      for(const a of nav.children) {
        if(a.dataset.route===selected) a.setAttribute('aria-current','page');
        else a.removeAttribute('aria-current');
      }
      root.dataset.page=page;
    };
    update();
    window.addEventListener('hashchange',update);
  }
  return {mount,icon};
})();
