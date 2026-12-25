// The face of a Nostr account: its own profile picture, or a pattern drawn from its key when it has none. The
// pattern is made here, so nobody has to be asked for one and two accounts never look the same.
import { el, trustedSvg } from './dom.js';
import { isSafeImageUrl } from '../domain/rules.js';
import { mediaSrc } from '../core/host.js';

function pattern(pubkey) {
  const key = /^[0-9a-f]{64}$/.test(pubkey) ? pubkey : '0'.repeat(64);
  const hue = parseInt(key.slice(0, 4), 16) % 360;
  let bits = parseInt(key.slice(4, 8), 16) & 0x7fff;
  const on = (n) => n.toString(2).replace(/0/g, '').length;
  if (on(bits) < 6) bits ^= 0x7fff; // a dot or two isn't much of a face
  let cells = '';
  for (let i = 0; i < 15; i++) {
    if (!((bits >> i) & 1)) continue;
    const x = i % 3;
    const y = Math.floor(i / 3);
    cells += `<path d="M${x} ${y}h1v1h-1z"/>${x < 2 ? `<path d="M${4 - x} ${y}h1v1h-1z"/>` : ''}`;
  }
  return trustedSvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1.6 -1.6 8.2 8.2" aria-hidden="true" shape-rendering="crispEdges"><path fill="hsl(${hue} 60% 88%)" d="M-2-2h9v9h-9z"/><g fill="hsl(${hue} 55% 34%)">${cells}</g></svg>`);
}

export function avatar(app, { pubkey = '', picture = '' }, size = '') {
  const url = app.profiles.get(pubkey)?.picture || picture;
  const node = el('span', { class: `avatar ${size}`, 'aria-hidden': 'true' }, pattern(pubkey));
  if (isSafeImageUrl(url)) {
    const img = el('img', { alt: '', referrerpolicy: 'no-referrer', loading: 'lazy' });
    img.addEventListener('error', () => img.remove());
    img.src = mediaSrc(url);
    node.append(img);
  }
  return node;
}
