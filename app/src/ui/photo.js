// Photos for a listing. They never block a sale: location data is stripped on the phone, uploads run while the
// seller types, and if no image server answers, a small copy of the main one travels inside the listing itself.
import { el, clear, showToast } from './dom.js';
import { t } from '../i18n/en.js';
import { stripExifAndResize, uploadToBlossom } from '../domain/media.js';
import { LIMITS, isSafeImageUrl } from '../domain/rules.js';

const UPLOAD_MS = 8000;
const AT_ONCE = 2;
const EMBED_MAX = 16 * 1024;

async function embedded(file) {
  for (const [maxDim, quality] of [[360, 0.62], [280, 0.5], [200, 0.45]]) {
    const small = await stripExifAndResize(file, { maxDim, quality });
    if (small.bytes.length <= EMBED_MAX) return uploadToBlossom(small, null, []); // no servers: returns a data: URL
  }
  return null;
}

/** On an image server, or null if none took it in time. */
async function hosted(file, app, signer, size) {
  if (!signer?.canSign) return null;
  const clean = await stripExifAndResize(file, size);
  try {
    const up = await Promise.race([
      uploadToBlossom(clean, signer, app.settings.blossomServers),
      new Promise((_, no) => setTimeout(() => no(new Error('slow')), UPLOAD_MS)),
    ]);
    return up && !up.localFallback ? up : null;
  } catch { return null; }
}

/** One small square-ish picture for an account. */
export async function profilePicture(file, app, signer) {
  return (await hosted(file, app, signer, { maxDim: 400 })) || embedded(file);
}

/**
 * @param {object[]} current  photos the listing already has
 * @returns {{ node, images() }}  images() is every photo in order, or undefined if nothing was touched
 */
export function photoPicker(app, { current = [], signer = () => app.identity.getActiveSigner(app.pool) } = {}) {
  const shots = current.filter((i) => isSafeImageUrl(i.url)).slice(0, LIMITS.maxPhotos).map((had) => ({ had, src: had.url }));
  let touched = false;
  let busy = 0;
  let down = false; // no server took the last one, so don't make the seller wait for each of the others too

  function next() {
    while (busy < AT_ONCE) {
      const s = shots.find((x) => x.file && !x.job);
      if (!s) return;
      busy += 1;
      s.job = (down ? Promise.resolve(null) : hosted(s.file, app, signer()).catch(() => null)).then((up) => { s.up = up; down = !up; busy -= 1; s.done?.(); next(); return up; });
    }
  }
  const settled = (s) => (s.had || s.up !== undefined ? null : new Promise((ok) => { s.done = ok; }));

  function add(files) {
    const room = LIMITS.maxPhotos - shots.length;
    if (files.length > room) showToast(t('photos.tooMany', { n: LIMITS.maxPhotos }), true);
    for (const file of files.slice(0, room)) {
      const s = { file, src: URL.createObjectURL(file) };
      shots.push(s);
      touched = true;
    }
    if (signer()?.canSign) next();
    draw();
  }
  function change(fn, focus) {
    touched = true;
    fn();
    draw();
    (grid.querySelector(focus) || input).focus();
  }

  const input = el('input', {
    type: 'file', accept: 'image/*', multiple: true, class: 'sr-only', dataset: { testid: 'photo-input' }, 'aria-label': t('photos.add'),
    onChange: (e) => { add([...(e.target.files || [])]); e.target.value = ''; },
  });
  const face = el('span', { class: 'photo-face' });
  const adder = el('label', { class: 'photo' }, input, face);
  const grid = el('ul', { class: 'photo-grid', dataset: { testid: 'photo-grid' } });

  function draw() {
    clear(grid);
    shots.forEach((s, i) => {
      const img = el('img', { alt: t('photos.nth', { n: i + 1 }), referrerpolicy: 'no-referrer' });
      img.onerror = () => { if (s.had) return; shots.splice(shots.indexOf(s), 1); showToast(t('sell.badPhoto'), true); draw(); };
      img.src = s.src;
      grid.append(el('li', { class: 'photo-shot' }, img,
        i === 0 ? el('span', { class: 'photo-tag' }, t('photos.main')) : el('button', { type: 'button', class: 'photo-main', 'aria-label': t('photos.makeMainNth', { n: i + 1 }), dataset: { testid: 'photo-main' }, onClick: () => change(() => shots.unshift(...shots.splice(i, 1)), '.photo-x') }, t('photos.makeMain')),
        el('button', { type: 'button', class: 'photo-x', 'aria-label': t('photos.removeNth', { n: i + 1 }), dataset: { testid: 'photo-remove' }, onClick: () => change(() => shots.splice(i, 1), '.photo-x') }, '×')));
    });
    const full = shots.length >= LIMITS.maxPhotos;
    face.textContent = t(shots.length ? 'photos.more' : 'photos.add');
    adder.classList.toggle('hidden', full);
    if (shots.length && !full) grid.append(el('li', { class: 'photo-shot' }, adder)); else node.append(adder);
    grid.classList.toggle('hidden', !shots.length);
  }

  const node = el('div', { class: 'photos', role: 'group', 'aria-label': t('photos.group') }, grid);
  draw();

  return {
    node,
    async images() {
      if (!touched) return undefined;
      next();
      await Promise.all(shots.map(settled));
      const out = [];
      let lost = 0;
      let inside = shots.some((s) => s.had?.url.startsWith('data:')); // one photo inside a listing is all a relay will take
      for (const s of shots) {
        if (s.had || s.up) { out.push(s.had || s.up); continue; }
        const small = inside ? null : await embedded(s.file).catch(() => null);
        if (small) { out.push(small); inside = true; } else lost += 1;
      }
      if (lost) showToast(t('photos.lost', { n: lost }), true);
      return out;
    },
  };
}

/** Every photo of an item. Swipe, or tap a small one. */
export function gallery(l) {
  const sets = l.images.map((i) => [i.url, ...(i.fallbacks || [])].filter(isSafeImageUrl)).filter((x) => x.length);
  if (!sets.length) return null;
  const picture = (urls, alt, cls = '') => {
    const left = [...urls];
    const img = el('img', { class: cls, alt, referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => { if (left.length) img.src = left.shift(); else img.classList.add('gone'); });
    img.src = left.shift();
    return img;
  };
  if (sets.length === 1) return picture(sets[0], l.title, 'hero');
  const strip = el('div', { class: 'gallery', tabindex: '0', role: 'group', 'aria-label': t('photos.of', { title: l.title }), dataset: { testid: 'gallery' } },
    ...sets.map((u, i) => picture(u, `${l.title}, ${t('photos.nth', { n: i + 1 })}`)));
  const small = sets.map((u, i) => el('button', { type: 'button', class: 'gallery-thumb', 'aria-label': t('photos.nth', { n: i + 1 }), dataset: { testid: 'gallery-thumb' }, onClick: () => strip.scrollTo({ left: i * strip.clientWidth, behavior: 'smooth' }) }, picture(u, '')));
  const mark = () => { const at = Math.round(strip.scrollLeft / (strip.clientWidth || 1)); small.forEach((b, i) => b.setAttribute('aria-current', String(i === at))); };
  strip.addEventListener('scroll', mark, { passive: true });
  mark();
  return el('div', { class: 'gallery-box' }, strip, el('div', { class: 'gallery-thumbs' }, ...small));
}
