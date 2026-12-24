// One tap for a photo. It never blocks a sale: location data is stripped on the phone, the upload runs
// while the seller types, and if no image server answers a small copy travels inside the listing itself.
import { el } from './dom.js';
import { t } from '../i18n/en.js';
import { stripExifAndResize, uploadToBlossom } from '../domain/media.js';

const UPLOAD_MS = 8000;
const EMBED_MAX = 16 * 1024;

async function embedded(file) {
  for (const [maxDim, quality] of [[360, 0.62], [280, 0.5], [200, 0.45]]) {
    const small = await stripExifAndResize(file, { maxDim, quality });
    if (small.bytes.length <= EMBED_MAX) return uploadToBlossom(small, null, []); // no servers: returns a data: URL
  }
  return null;
}

async function store(file, app) {
  const clean = await stripExifAndResize(file);
  const signer = app.identity.getActiveSigner(app.pool);
  if (signer?.canSign) {
    try {
      const up = await Promise.race([
        uploadToBlossom(clean, signer, app.settings.blossomServers),
        new Promise((_, no) => setTimeout(() => no(new Error('slow')), UPLOAD_MS)),
      ]);
      if (up && !up.localFallback) return up;
    } catch { /* fall through to the small copy */ }
  }
  return embedded(file);
}

export function photoPicker(app, current = '') {
  let file = null;
  let job = null;
  const face = el('span', { class: 'photo-face' }, current
    ? [el('img', { src: current, alt: '', referrerpolicy: 'no-referrer' }), el('span', { class: 'small' }, t('mine.photo'))] : t('sell.addPhoto'));
  const input = el('input', {
    type: 'file', accept: 'image/*', class: 'sr-only', dataset: { testid: 'photo-input' },
    onChange: async (e) => {
      file = e.target.files?.[0] || null;
      if (!file) return;
      const img = el('img', { alt: '' });
      const url = URL.createObjectURL(file);
      img.onload = () => URL.revokeObjectURL(url);
      img.onerror = () => { URL.revokeObjectURL(url); file = null; job = null; face.replaceChildren(t('sell.badPhoto')); };
      img.src = url;
      face.replaceChildren(img);
      if (app.identity.isSignedInForWriting()) job = store(file, app).catch(() => null);
    },
  });
  return {
    node: el('label', { class: 'photo' }, input, face),
    async images() {
      if (!file) return [];
      const up = await (job || store(file, app).catch(() => null));
      return up ? [up] : [];
    },
  };
}
