// Inside Sol: the page's web requests and relay connections, carried by the Anchor it came from. The rest of the app
// keeps using fetch and WebSocket as it does on a website, so nothing about payments, orders or listings is different.
import { host, isSolMedia } from './host.js';

const nativeFetch = globalThis.fetch.bind(globalThis);
const own = new Set();
const QUIET_MS = 40000; // the Anchor says something every 15 seconds

const here = (url) => { try { const u = new URL(url, location.href); return u.origin === location.origin || !/^https?:$/.test(u.protocol); } catch { return true; } };
const isOwn = (url) => own.has(String(url).replace(/\/$/, '')) || [...own].some((o) => /^http/.test(o) && String(url).startsWith(`${o}/`));

// ---- relays ----

function setAway(on) {
  if (host.away === on) return;
  host.away = on;
  window.dispatchEvent(new Event(on ? 'offline' : 'online')); // the app already knows what to do about both
}

let line = null; // the one event stream every connection shares

class Line {
  constructor() {
    this.id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    this.socks = new Map();
    this.out = [];
    this.next = 1;
    this.heard = Date.now();
    this.up = false;
    this.src = new EventSource(`/sol/stream?s=${this.id}`);
    this.src.onmessage = (e) => this.hear(JSON.parse(e.data));
    this.src.onerror = () => this.end();
    this.watch = setInterval(() => { if (Date.now() - this.heard > QUIET_MS) this.end(); }, 5000);
  }

  hear(f) {
    this.heard = Date.now();
    if (f.t === 'ready') { this.up = true; setAway(false); this.flush(); return; }
    const s = this.socks.get(f.c);
    if (!s) return;
    if (f.t === 'open') { s.readyState = 1; s.onopen?.({}); } else if (f.t === 'msg') s.onmessage?.({ data: f.d }); else if (f.t === 'close') s.gone(f.d);
  }

  say(f) { this.out.push(f); if (this.up) this.flush(); }

  /** One post at a time, so everything arrives in the order it was said. */
  async flush() {
    if (this.sending || !this.out.length || this.dead) return;
    this.sending = true;
    try {
      while (this.out.length && !this.dead) {
        let size = 0;
        const n = this.out.findIndex((f, i) => { size += (f.d?.length || 0) + 100; return i > 0 && size > 400000; });
        const f = this.out.splice(0, n < 0 ? this.out.length : n);
        const res = await nativeFetch('/sol/send', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Freeman': '1' }, body: JSON.stringify({ s: this.id, f }) });
        if (!res.ok) { this.end(); return; }
      }
    } catch { this.end(); } finally { this.sending = false; }
  }

  end() {
    if (this.dead) return;
    this.dead = true;
    clearInterval(this.watch);
    this.src.close();
    if (line === this) line = null;
    if (this.socks.size) setAway(true);
    for (const s of [...this.socks.values()]) s.gone('the Anchor went quiet');
  }
}

/** The part of WebSocket the relay pool uses. */
export class BridgeSocket {
  constructor(url) {
    this.url = String(url);
    this.readyState = 0;
    if (line && Date.now() - line.heard > QUIET_MS) line.end();
    line ||= new Line();
    this.line = line;
    this.c = line.next++;
    line.socks.set(this.c, this);
    line.say({ c: this.c, op: 'open', url: this.url, own: isOwn(this.url) });
  }
  send(d) {
    if (this.readyState !== 1) throw new Error('not open');
    this.line.say({ c: this.c, op: 'msg', d: String(d) });
  }
  close() {
    if (this.readyState > 1) return;
    this.readyState = 2;
    this.line.say({ c: this.c, op: 'close' });
    setTimeout(() => this.gone('closed'), 0);
  }
  gone(why) {
    if (this.readyState === 3) return;
    const never = this.readyState === 0;
    this.readyState = 3;
    this.line.socks.delete(this.c);
    if (never) this.onerror?.({ message: why });
    this.onclose?.({ reason: why });
  }
}

// ---- web requests ----

function outgoing(method, url, headers = {}) {
  const h = { 'X-Freeman': '1', 'X-Up-Method': method, 'X-Up-Url': String(url), ...(isOwn(url) && method === 'GET' ? { 'X-Up-Own': '1' } : {}) };
  for (const [k, v] of new Headers(headers)) if (['accept', 'authorization', 'content-type', 'x-sha-256'].includes(k)) h[`X-Up-${k}`] = v;
  return { method: 'POST', url: '/sol/fetch', headers: h };
}

async function solFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  if (here(url)) return nativeFetch(input, init);
  const o = outgoing((init.method || 'GET').toUpperCase(), url, init.headers);
  const res = await nativeFetch(o.url, { method: 'POST', headers: o.headers, body: init.body, signal: init.signal, cache: 'no-store' });
  const status = Number(res.headers.get('X-Up-Status'));
  if (!status) throw new TypeError('Failed to fetch'); // what a page sees when a server can't be reached
  const type = res.headers.get('X-Up-Type');
  return new Response([204, 205, 304].includes(status) ? null : await res.arrayBuffer(), { status: status < 200 ? 502 : status, headers: type ? { 'Content-Type': type } : {} });
}

/** Freeman's own part on this Anchor. */
export async function ask(path, { method = 'GET', body = null } = {}) {
  const res = await nativeFetch(`/sol/${path}`, { method, cache: 'no-store', headers: method === 'GET' ? {} : { 'X-Freeman': '1' }, body });
  const type = res.headers.get('Content-Type') || '';
  if (!type.includes('json')) throw new Error('Your Anchor asked you to sign in again. Open Freeman Market from Sol.');
  const out = await res.json();
  if (!res.ok) throw Object.assign(new Error(out?.error?.message || out?.message || 'Your Anchor said no.'), { status: res.status });
  return out;
}

function media(url) {
  const s = String(url || '');
  if (isSolMedia(s)) return `/sol/blob?u=${encodeURIComponent(s)}`;
  return here(s) ? s : `/sol/media?url=${encodeURIComponent(s)}`;
}

export async function startSolNet() {
  globalThis.fetch = solFetch;
  globalThis.WebSocket = BridgeSocket;
  Object.assign(host, {
    media, outgoing, ask,
    status: (xhr) => Number(xhr.getResponseHeader('X-Up-Status')) || 502,
    own: (urls) => { own.clear(); for (const u of urls) if (u) own.add(String(u).replace(/\/$/, '')); },
    wake: () => { if (line && Date.now() - line.heard > 20000) line.end(); },
  });
  try {
    const kept = JSON.parse(localStorage.getItem('freeman.sol') || 'null');
    if (kept) Object.assign(host, { me: kept.person, name: kept.name });
  } catch { /* first time */ }
  const learn = ask('info').then((i) => {
    Object.assign(host, { me: i.person, name: i.name, device: i.device, version: i.version });
    try { localStorage.setItem('freeman.sol', JSON.stringify(i)); } catch { /* private window */ }
  });
  nativeFetch('/_sol/nav').then((r) => (r.ok ? r.json() : null)).then((n) => {
    if (typeof n?.home === 'string' && /^https?:\/\//.test(n.home)) window.dispatchEvent(new CustomEvent('sol-home', { detail: n.home }));
  }).catch(() => {});
  if (!host.me) await Promise.race([learn.catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  else learn.catch(() => {});
}
