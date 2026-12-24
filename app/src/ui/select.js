// Our own dropdown, because the browser's looks different on every phone and computer. On a phone the choices
// rise from the bottom of the screen; on a computer they open under the button. Focus stays on the button the
// whole time (the ARIA "select-only combobox" pattern), so arrows, letters, Home, End, Enter, Escape and a
// screen reader all behave the way they do with a normal one.
import { el, clear } from './dom.js';

let made = 0;

/** @param {object} o  { label, options: [[value, text]], value, onChange(value), testid, hideLabel }
 *  Returns the whole field. Read or set `.value` on it like a <select>. */
export function dropdown({ label, options, value, onChange = () => {}, testid = '', hideLabel = false }) {
  const uid = `dd${++made}`;
  const items = options.map(([v, text]) => ({ v: String(v), text }));
  let picked = Math.max(0, items.findIndex((i) => i.v === String(value ?? '')));
  let at = picked;
  let open = false;
  let typed = '';
  let typedAt = 0;

  const text = el('span', { class: 'dd-text' });
  const btn = el('button', {
    type: 'button', class: 'dd-btn', role: 'combobox', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': `${uid}-list`,
    'aria-labelledby': `${uid}-label`, dataset: testid ? { testid } : {}, onClick: () => (open ? close() : show()), onKeydown: keys,
  }, text, el('span', { class: 'dd-arrow', 'aria-hidden': 'true' }));
  const list = el('div', { class: 'dd-list', role: 'listbox', id: `${uid}-list`, 'aria-labelledby': `${uid}-label` });
  const sheet = el('div', { class: 'dd-sheet hidden' }, el('div', { class: 'dd-head', 'aria-hidden': 'true' }, label), list);
  const shade = el('div', { class: 'dd-shade hidden', onClick: () => close() });
  const node = el('div', { class: 'field dd' },
    el('span', { class: hideLabel ? 'sr-only' : 'field-label', id: `${uid}-label`, onClick: () => btn.focus() }, label), btn, shade, sheet);

  items.forEach((item, i) => list.append(el('div', {
    class: 'dd-option', role: 'option', id: `${uid}-${i}`, dataset: { value: item.v },
    onMousedown: (e) => e.preventDefault(), // focus stays on the button
    onMousemove: () => move(i, false), onClick: () => pick(i),
  }, item.text)));

  function paint() {
    text.textContent = items[picked]?.text || '';
    [...list.children].forEach((n, i) => { n.setAttribute('aria-selected', String(i === picked)); n.classList.toggle('at', open && i === at); });
    if (open) btn.setAttribute('aria-activedescendant', `${uid}-${at}`); else btn.removeAttribute('aria-activedescendant');
  }
  function move(i, scroll = true) {
    at = Math.max(0, Math.min(items.length - 1, i));
    paint();
    if (scroll) list.children[at]?.scrollIntoView({ block: 'nearest' });
  }
  const outside = (e) => { if (!node.contains(e.target)) close(); };
  function show() {
    open = true;
    at = picked;
    const box = btn.getBoundingClientRect();
    sheet.classList.toggle('up', innerHeight - box.bottom < 300 && box.top > innerHeight - box.bottom);
    sheet.classList.remove('hidden');
    shade.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    btn.focus({ preventScroll: true });
    move(picked);
  }
  function close() {
    open = false;
    sheet.classList.add('hidden');
    shade.classList.add('hidden');
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    paint();
  }
  function pick(i) {
    const changed = i !== picked;
    picked = i;
    close();
    if (changed) onChange(items[picked].v);
  }
  function keys(e) {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (step) { e.preventDefault(); if (open) move(at + step); else show(); return; }
    if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); if (!open) show(); move(e.key === 'Home' ? 0 : items.length - 1); return; }
    if ((e.key === 'Enter' || e.key === ' ') && open) { e.preventDefault(); pick(at); return; }
    if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'Tab' && open) { pick(at); return; }
    if (e.key.length === 1 && e.key !== ' ') {
      const now = Date.now();
      typed = (now - typedAt > 700 ? '' : typed) + e.key.toLowerCase();
      typedAt = now;
      if (!open) show();
      const from = typed.length === 1 ? at + 1 : at;
      const hit = [...items.keys()].map((n) => (n + from) % items.length).find((n) => items[n].text.toLowerCase().startsWith(typed));
      if (hit !== undefined) move(hit);
    }
  }
  btn.addEventListener('blur', () => { if (open) close(); });
  Object.defineProperty(node, 'value', {
    get: () => items[picked]?.v ?? '',
    set: (v) => { const i = items.findIndex((x) => x.v === String(v)); if (i >= 0) { picked = i; paint(); } },
  });
  paint();
  return node;
}

/** A text box with suggestions under it. Anything can still be typed. */
export function suggestBox({ input, find, onPick }) {
  const uid = `sg${++made}`;
  let hits = [];
  let at = -1;
  const list = el('div', { class: 'dd-list', role: 'listbox', id: uid, 'aria-label': input.getAttribute('aria-label') || '' });
  const pop = el('div', { class: 'suggest hidden' }, list);
  for (const [k, v] of Object.entries({ role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': uid, autocomplete: 'off' })) input.setAttribute(k, v);
  const shut = () => { hits = []; at = -1; pop.classList.add('hidden'); input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
  const choose = (i) => { const h = hits[i]; shut(); onPick(h); };
  function draw() {
    clear(list);
    hits.forEach((h, i) => list.append(el('div', { class: i === at ? 'dd-option at' : 'dd-option', role: 'option', id: `${uid}-${i}`, 'aria-selected': String(i === at), onMousedown: (e) => e.preventDefault(), onClick: () => choose(i) }, h.label)));
    if (at >= 0) input.setAttribute('aria-activedescendant', `${uid}-${at}`); else input.removeAttribute('aria-activedescendant');
  }
  let turn = 0;
  input.addEventListener('input', async () => {
    const mine = ++turn;
    const q = input.value.trim();
    const got = q.length < 2 ? [] : await find(q).catch(() => []);
    if (mine !== turn || document.activeElement !== input) return;
    hits = got;
    at = -1;
    if (!hits.length) { shut(); return; }
    pop.classList.remove('hidden');
    input.setAttribute('aria-expanded', 'true');
    draw();
  });
  input.addEventListener('keydown', (e) => {
    if (!hits.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = e.key === 'ArrowDown' ? (at + 1) % hits.length : (at <= 0 ? hits.length : at) - 1; draw(); }
    else if (e.key === 'Enter' && at >= 0) { e.preventDefault(); choose(at); }
    else if (e.key === 'Escape') { e.preventDefault(); shut(); }
  });
  input.addEventListener('blur', () => { turn += 1; shut(); });
  return pop;
}
