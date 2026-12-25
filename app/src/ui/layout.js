// How a page uses a wide window. On a phone a column is no box at all (display: contents), so what is in it stacks as if
// it stood on the page itself. From 1100 px on, `.split` puts columns side by side: the work in two thirds, what goes
// with it in the last third. The rules are at the end of style.css.
import { el } from './dom.js';

export const col = (cls, ...kids) => el('div', { class: `col ${cls}`.trim() }, ...kids);
/** The drawing beside a first step. `always`: on phones too, above it. */
export const art = (always = false) => el('img', { class: always ? 'setup-art' : 'setup-art only-wide', src: './assets/hand.webp', alt: '', width: '600', height: '600' });
