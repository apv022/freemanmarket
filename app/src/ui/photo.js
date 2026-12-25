// Photos and videos for a listing. They never block a sale: location data is stripped on the phone, uploads run while
// the seller types, and if no image server answers, a small copy of the main photo travels inside the listing itself.
// A video that isn't through can always be left behind.
import { el, clear, showToast } from './dom.js';
import { t } from '../i18n/en.js';
import { stripExifAndResize, uploadToBlossom } from '../domain/media.js';
import { cleanVideo } from '../domain/video.js';
import { LIMITS, isSafeImageUrl, isSafeMediaUrl } from '../domain/rules.js';
import { host, isSolMedia, mediaSrc } from '../core/host.js';

const UPLOAD_MS = 8000;
const AT_ONCE = 2;
const EMBED_MAX = 16 * 1024;
const VIDEO_STALL_MS = 25000;

async function embedded(file) {
  for (const [maxDim, quality] of [[360, 0.62], [280, 0.5], [200, 0.45]]) {
    const small = await stripExifAndResize(file, { maxDim, quality });
    if (small.bytes.length <= EMBED_MAX) return uploadToBlossom(small, null, []); // no servers: returns a data: URL
  }
  return null;
}

/** Kept by the Anchor, for whoever the listing is shown to on Sol. */
async function onAnchor(clean) {
  const { url } = await host.ask('blob', { method: 'POST', body: clean.bytes });
  return { url, sha256: clean.sha256, dimensions: clean.dimensions || '', fallbacks: [] };
}

/** On an image server, or null if none took it in time. With `to` "sol" it stays on the Anchor, with "" it isn't sent at all. */
async function hosted(file, app, signer, size, to = 'web') {
  if (!to || !signer?.canSign) return null;
  const clean = await stripExifAndResize(file, size);
  if (to === 'sol') return onAnchor(clean).catch(() => null);
  try {
    const up = await uploadToBlossom(clean, signer, app.settings.blossomServers, { timeoutMs: UPLOAD_MS });
    return up && !up.localFallback ? up : null;
  } catch { return null; }
}

/** The first moment of a video as a picture, and whether this phone can play it at all. */
function firstFrame(url) {
  return new Promise((resolve, reject) => {
    const v = el('video', { muted: true, playsinline: true, preload: 'auto' });
    v.muted = true;
    const end = (fn, x) => { clearTimeout(timer); v.removeAttribute('src'); v.load(); fn(x); };
    const timer = setTimeout(() => end(resolve, null), 7000); // some phones won't hand over a frame. It can go without.
    v.onerror = () => end(reject, new Error('cannot play'));
    v.onloadeddata = () => { v.currentTime = Math.min(0.2, (v.duration || 1) / 2); };
    v.onseeked = () => {
      const c = el('canvas');
      const k = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight, 1));
      c.width = Math.max(1, Math.round(v.videoWidth * k));
      c.height = Math.max(1, Math.round(v.videoHeight * k));
      try { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); c.toBlob((b) => end(resolve, b), 'image/jpeg', 0.84); } catch { end(resolve, null); }
    };
    v.src = url;
    v.load();
  });
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** One small square-ish picture for an account. */
export async function profilePicture(file, app, signer) {
  // Inside Sol a face isn't put on a public server until the account is out on Nostr. A small copy travels in the profile.
  const out = !host.sol || app.markets.profilePlaces(await signer.getPublicKey()).some((id) => id !== 'sol');
  return (await hosted(file, app, signer, { maxDim: 400 }, out ? 'web' : '')) || embedded(file);
}

/**
 * @param {object} current  what the listing already has: { images, videos }
 * @param {boolean} videos  whether videos can be added here
 * @param {function} to  where photos may go: "web" (image servers), "sol" (this Anchor) or "" (nowhere, a small copy
 *   travels in the listing). It can change while the seller fills in the form, and nothing goes out for a place they unticked
 * @returns {{ node, waiting, media() }}  media() is { images, videos } in order, or {} if nothing was touched.
 *   `waiting` goes next to the button that saves: it shows only while a video holds that up, with a way past it.
 */
export function photoPicker(app, { current = {}, videos = false, to = () => 'web', signer = () => app.identity.getActiveSigner(app.pool) } = {}) {
  const posters = new Set((current.videos || []).map((v) => v.poster).filter(Boolean)); // a video's own picture isn't one more photo
  const shots = [
    ...(current.images || []).filter((i) => isSafeImageUrl(i.url) && !posters.has(i.url)).slice(0, LIMITS.maxPhotos).map((had) => ({ had, src: had.url })),
    ...(current.videos || []).map((had) => ({ video: true, had, src: had.poster || '' })),
  ];
  const photosIn = () => shots.filter((s) => !s.video);
  const videosIn = () => shots.filter((s) => s.video);
  let touched = false;
  let busy = 0;
  let down = null; // where the last one wasn't taken, so the seller doesn't wait for each of the others too

  function next() {
    while (busy < AT_ONCE) {
      const s = shots.find((x) => x.file && !x.video && !x.job);
      if (!s) return;
      busy += 1;
      const where = to();
      s.where = where;
      const job = (down === where ? Promise.resolve(null) : hosted(s.file, app, signer(), undefined, where).catch(() => null)).then((up) => {
        busy -= 1;
        if (s.job === job) { s.up = up; if (where) down = up ? null : where; s.done?.(); }
        next();
        return up;
      });
      s.job = job;
    }
  }
  const settled = (s) => (s.had || s.up !== undefined ? null : new Promise((ok) => { s.done = ok; }));

  /** They changed where it is listed after a photo went up: send it again to where it belongs now. */
  async function refit() {
    const where = to();
    for (const s of shots) {
      if (s.had && isSolMedia(s.had.url) && where !== 'sol') { // people outside Sol couldn't open this one
        const blob = await fetch(mediaSrc(s.had.url)).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
        if (!blob) continue;
        touched = true;
        if (s.video) { s.clean = { bytes: blob, mime: blob.type, dimensions: s.had.dimensions, sha256: s.had.sha256 }; s.frame = isSolMedia(s.had.poster) ? await fetch(mediaSrc(s.had.poster)).then((r) => r.blob()).catch(() => null) : null; s.ready = Promise.resolve(); }
        s.file = blob;
        s.had = null;
      }
      if (s.file && s.job && s.where !== where) { s.stop?.(); s.job = null; s.up = undefined; s.where = undefined; }
    }
  }

  /** Cleaned on the phone, then sent on its own with a count that moves. s.up ends up as the video, or null. */
  function sendVideo(s) {
    if (s.job || s.had || s.clean === undefined || !signer()?.canSign) return s.job;
    const where = to();
    s.where = where;
    const stop = new AbortController();
    s.stop = () => stop.abort();
    let stall;
    const alive = () => { clearTimeout(stall); stall = setTimeout(() => stop.abort(), VIDEO_STALL_MS); };
    alive();
    const job = (async () => {
      if (!where) return null;
      if (where === 'sol') {
        const up = await onAnchor({ ...s.clean, dimensions: s.clean.dimensions });
        const pic = s.frame ? await hosted(s.frame, app, signer(), undefined, where) : null;
        return { ...up, mime: s.clean.mime, poster: pic?.url || '' };
      }
      const [up, pic] = await Promise.all([
        uploadToBlossom(s.clean, signer(), app.settings.blossomServers, { copies: 1, signal: stop.signal, onProgress: (x) => { alive(); s.part = x; progress(s); } }),
        s.frame ? hosted(s.frame, app, signer()).catch(() => null) : null,
      ]);
      return up.localFallback ? null : { ...up, mime: s.clean.mime, poster: pic?.url || '' };
    })().catch(() => null).then((up) => { clearTimeout(stall); if (s.job === job) { s.up = up; s.part = up ? 1 : null; progress(s); } return up; });
    s.job = job;
    return s.job;
  }

  async function addVideo(file) {
    if (videosIn().length >= LIMITS.maxVideos) { showToast(t('photos.tooManyVideos', { n: LIMITS.maxVideos }), true); return; }
    if (file.size > LIMITS.maxVideoMB * 1024 * 1024) { showToast(t('photos.videoBig', { mb: LIMITS.maxVideoMB }), true); return; }
    const s = { video: true, file, src: '', part: 0 };
    shots.push(s);
    draw();
    s.ready = (async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const info = cleanVideo(bytes);
      if (info.seconds > LIMITS.maxVideoSec) throw Object.assign(new Error('long'), { code: 'long' });
      const blob = new Blob([bytes], { type: info.mime });
      const url = URL.createObjectURL(blob);
      s.frame = await firstFrame(url).catch(() => { throw Object.assign(new Error('unplayable'), { code: 'unreadable' }); });
      URL.revokeObjectURL(url);
      s.clean = { bytes: blob, mime: info.mime, dimensions: info.width && info.height ? `${info.width}x${info.height}` : '', sha256: hex(await crypto.subtle.digest('SHA-256', bytes)) };
      s.hevc = info.hevc;
      if (s.frame) s.src = URL.createObjectURL(s.frame);
      touched = true;
      if (shots.includes(s)) { draw(); sendVideo(s); }
    })().catch((err) => {
      s.bad = true;
      if (!shots.includes(s)) return;
      shots.splice(shots.indexOf(s), 1);
      showToast(t(err.code === 'long' ? 'photos.videoLong' : 'photos.videoBad', { sec: LIMITS.maxVideoSec }), true);
      draw();
    });
  }

  function add(files) {
    const isVideo = (f) => f.type.startsWith('video/') || /\.(mp4|m4v|mov)$/i.test(f.name);
    const pictures = files.filter((f) => !isVideo(f));
    const room = LIMITS.maxPhotos - photosIn().length;
    if (pictures.length > room) showToast(t('photos.tooMany', { n: LIMITS.maxPhotos }), true);
    for (const file of pictures.slice(0, room)) {
      const at = photosIn().length; // photos first, videos after them
      shots.splice(at, 0, { file, src: URL.createObjectURL(file) });
      touched = true;
    }
    if (videos) for (const file of files.filter(isVideo)) addVideo(file);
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
    type: 'file', accept: videos ? 'image/*,video/mp4,video/quicktime' : 'image/*', multiple: true, class: 'sr-only', dataset: { testid: 'photo-input' }, 'aria-label': t(videos ? 'photos.addBoth' : 'photos.add'),
    onChange: (e) => { add([...(e.target.files || [])]); e.target.value = ''; },
  });
  const face = el('span', { class: 'photo-face' });
  const adder = el('label', { class: 'photo' }, input, face);
  const grid = el('ul', { class: 'photo-grid', dataset: { testid: 'photo-grid' } });
  const hint = el('p', { class: 'small muted hidden', dataset: { testid: 'video-hint' } }, t('photos.hevc'));

  const count = (s) => (s.had || s.up ? t('photos.video') : s.up === null ? t('photos.videoFailed') : s.clean === undefined ? t('photos.videoReading') : `${Math.round((s.part || 0) * 100)}%`);
  function progress(s) { if (s.tag) s.tag.textContent = count(s); if (!waiting.classList.contains('hidden')) waitText.textContent = t('photos.waiting', { n: count(s) }); }
  const waitText = el('span', { role: 'status' });
  const waiting = el('div', { class: 'note hidden', dataset: { testid: 'video-waiting' } }, waitText);

  function draw() {
    clear(grid);
    let nth = 0;
    let vid = 0;
    shots.forEach((s, i) => {
      const n = s.video ? ++vid : ++nth;
      const drop = () => change(() => { s.stop?.(); shots.splice(shots.indexOf(s), 1); }, '.photo-x');
      const x = el('button', { type: 'button', class: 'photo-x', 'aria-label': t(s.video ? 'photos.removeVideoNth' : 'photos.removeNth', { n }), dataset: { testid: 'photo-remove' }, onClick: drop }, '×');
      const img = s.src || !s.video ? el('img', { alt: t(s.video ? 'photos.videoNth' : 'photos.nth', { n }), referrerpolicy: 'no-referrer' }) : null;
      if (img) {
        img.onerror = () => { if (s.had || s.video) return; shots.splice(shots.indexOf(s), 1); showToast(t('sell.badPhoto'), true); draw(); };
        img.src = mediaSrc(s.src);
      }
      if (s.video) {
        s.tag = el('span', { class: 'photo-tag video', dataset: { testid: 'video-tag' } }, count(s));
        grid.append(el('li', { class: 'photo-shot video' }, img, s.tag, x));
        return;
      }
      grid.append(el('li', { class: 'photo-shot' }, img,
        i === 0 ? el('span', { class: 'photo-tag' }, t('photos.main')) : el('button', { type: 'button', class: 'photo-main', 'aria-label': t('photos.makeMainNth', { n }), dataset: { testid: 'photo-main' }, onClick: () => change(() => shots.unshift(...shots.splice(i, 1)), '.photo-x') }, t('photos.makeMain')),
        x));
    });
    const full = photosIn().length >= LIMITS.maxPhotos && (!videos || videosIn().length >= LIMITS.maxVideos);
    face.textContent = t(shots.length ? 'photos.more' : videos ? 'photos.addBoth' : 'photos.add');
    adder.classList.toggle('hidden', full);
    if (shots.length && !full) grid.append(el('li', { class: 'photo-shot' }, adder)); else node.prepend(adder);
    grid.classList.toggle('hidden', !shots.length);
    hint.classList.toggle('hidden', !shots.some((s) => s.hevc));
  }

  const node = el('div', { class: 'photos', role: 'group', 'aria-label': t('photos.group') }, grid, hint);
  draw();

  /** Waits for videos still on their way, unless the seller would rather go on. */
  async function finishVideos() {
    const left = videosIn().filter((s) => !s.had && s.up === undefined);
    if (!left.length) return;
    const job = Promise.all(left.map(async (s) => { await s.ready; if (!s.bad) await sendVideo(s); }));
    const skip = new Promise((ok) => {
      waiting.replaceChildren(waitText, el('button', { type: 'button', class: 'small', dataset: { testid: 'video-skip' }, onClick: () => { left.forEach((s) => { s.skipped = true; s.stop?.(); }); ok(); } }, t('photos.skipVideo')));
    });
    waitText.textContent = t('photos.waiting', { n: count(left[0]) });
    waiting.classList.remove('hidden');
    await Promise.race([job, skip]);
    waiting.classList.add('hidden');
  }

  return {
    node,
    waiting,
    async media() {
      await refit();
      if (!touched && !videosIn().some((s) => !s.had)) return {};
      next();
      await Promise.all([...photosIn().map(settled), finishVideos()]);
      const images = [];
      let lost = 0;
      let inside = shots.some((s) => s.had?.url.startsWith('data:')); // one photo inside a listing is all a relay will take
      for (const s of photosIn()) {
        if (s.had || s.up) { images.push(s.had || s.up); continue; }
        const small = inside ? null : await embedded(s.file).catch(() => null);
        if (small) { images.push(small); inside = true; } else lost += 1;
      }
      const clips = videosIn().map((s) => s.had || s.up).filter(Boolean);
      const late = videosIn().filter((s) => !s.had && !s.up && !s.skipped).length;
      if (lost || late) showToast([lost ? t('photos.lost', { n: lost }) : '', late ? t('photos.videoLost') : ''].filter(Boolean).join(' '), true);
      // Other shops show photos only, so with no photo at all the video's own picture stands in.
      if (!images.length && isSafeMediaUrl(clips[0]?.poster)) images.push({ url: clips[0].poster });
      return { images, videos: clips };
    },
  };
}

/** One video, which loads nothing until it's tapped. If this phone can't play it, it says so and gives the link. */
function player(v, label) {
  const video = el('video', { controls: true, playsinline: true, preload: isSafeMediaUrl(v.poster) ? 'none' : 'metadata', poster: isSafeMediaUrl(v.poster) ? mediaSrc(v.poster) : null, 'aria-label': label, dataset: { testid: 'item-video' } });
  const box = el('div', { class: 'gallery-video' }, video);
  const left = [v.url, ...v.fallbacks];
  video.addEventListener('error', () => {
    if (left.length) { video.src = mediaSrc(left.shift()); return; }
    box.replaceChildren(el('div', { class: 'note', dataset: { testid: 'video-cannot' } }, el('p', {}, t('photos.cannotPlay')), el('a', { class: 'btn small', href: isSolMedia(v.url) ? mediaSrc(v.url) : v.url, target: '_blank', rel: 'noopener noreferrer' }, t('photos.openVideo'))));
  });
  video.src = mediaSrc(left.shift());
  return box;
}

/** Every photo of an item, then its videos. Swipe, or tap a small one. */
export function gallery(l) {
  const clips = l.videos || [];
  const posters = new Set(clips.map((v) => v.poster).filter(Boolean));
  const sets = l.images.filter((i) => !posters.has(i.url)).map((i) => [i.url, ...(i.fallbacks || [])].filter(isSafeImageUrl)).filter((x) => x.length);
  if (!sets.length && !clips.length) return null;
  const picture = (urls, alt, cls = '') => {
    const left = [...urls];
    const img = el('img', { class: cls, alt, referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => { if (left.length) img.src = mediaSrc(left.shift()); else img.classList.add('gone'); });
    img.src = mediaSrc(left.shift());
    return img;
  };
  if (sets.length === 1 && !clips.length) return picture(sets[0], l.title, 'hero');
  const clipName = (i) => t('photos.videoNth', { n: i + 1 });
  const strip = el('div', { class: 'gallery', tabindex: '0', role: 'group', 'aria-label': t('photos.of', { title: l.title }), dataset: { testid: 'gallery' } },
    ...sets.map((u, i) => picture(u, `${l.title}, ${t('photos.nth', { n: i + 1 })}`)),
    ...clips.map((v, i) => player(v, `${l.title}, ${clipName(i)}`)));
  if (strip.childElementCount === 1) return el('div', { class: 'gallery-box' }, strip);
  const thumb = (label, i, cls, face) => el('button', { type: 'button', class: `gallery-thumb ${cls}`, 'aria-label': label, dataset: { testid: 'gallery-thumb' }, onClick: () => strip.scrollTo({ left: i * strip.clientWidth, behavior: 'smooth' }) }, face);
  const small = [
    ...sets.map((u, i) => thumb(t('photos.nth', { n: i + 1 }), i, '', picture(u, ''))),
    ...clips.map((v, i) => thumb(clipName(i), sets.length + i, 'video', isSafeMediaUrl(v.poster) ? picture([v.poster], '') : null)),
  ];
  const mark = () => {
    const at = Math.round(strip.scrollLeft / (strip.clientWidth || 1));
    small.forEach((b, i) => b.setAttribute('aria-current', String(i === at)));
    strip.querySelectorAll('video').forEach((v) => { if (v.closest('.gallery-video') !== strip.children[at]) v.pause(); });
  };
  strip.addEventListener('scroll', mark, { passive: true });
  mark();
  return el('div', { class: 'gallery-box' }, strip, el('div', { class: 'gallery-thumbs' }, ...small));
}
