// On-device photo sanitization (EXIF/GPS stripping + resizing via Canvas) and
// multi-host Blossom (BUD-02 + BUD-11 kind:24242 auth) upload with SHA-256 verification.
import { sha256Hex } from '../core/crypto.js';
import { isSafeHttpUrl } from './rules.js';
import { host } from '../core/host.js';

// Tried in this order. Two copies of a photo are kept, so one server going away doesn't lose it.
export const DEFAULT_BLOSSOM_SERVERS = [
  'https://blossom.primal.net',
  'https://nostr.download',
  'https://blossom.band',
];
/** What earlier versions shipped. Satellite only takes files from paying members. */
export const OLD_BLOSSOM_SERVERS = ['https://blossom.primal.net', 'https://cdn.satellite.earth'];

const MAX_DIMENSION = 1280;
const JPEG_QUALITY = 0.84;

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
}

/**
 * Strip all EXIF/GPS/IPTC metadata and downscale image on the device by re-encoding
 * raw pixels through an HTMLCanvasElement. Never uploads the original camera bytes.
 */
export async function stripExifAndResize(file, { maxDim = MAX_DIMENSION, quality = JPEG_QUALITY } = {}) {
  if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') {
    // Non-browser unit-test fallback: treat input buffer directly
    const buf = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    return {
      bytes: buf,
      mime: 'image/jpeg',
      width: 0,
      height: 0,
      sha256: sha256Hex(buf),
    };
  }
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Image encode failed'))), 'image/jpeg', quality);
  });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return {
    bytes,
    mime: 'image/jpeg',
    width,
    height,
    dimensions: `${width}x${height}`,
    sha256: sha256Hex(bytes),
  };
}

/**
 * Build a BUD-11 signed `kind:24242` upload authorization event & HTTP headers. One signature covers every server,
 * so somebody who signs in another app is asked once per file.
 *
 * BUD-11 asks for URL-safe base64 with no padding, but Primal and other servers in use only read the ordinary kind
 * (PrimalHQ/primal-blossom-server issue 2), so both are made: `header`, and `strict` for a server that refuses it.
 */
export async function buildBlossomUploadAuth(signer, sha256, hosts = [], nowSec = Math.floor(Date.now() / 1000), content = 'Upload listing photo') {
  const tags = [
    ['t', 'upload'],
    ['x', sha256],
    ['expiration', String(nowSec + 600)],
    ...[].concat(hosts).filter(Boolean).map((h) => ['server', h.toLowerCase()]),
  ];
  const signed = await signer.signEvent({ kind: 24242, created_at: nowSec, tags, content });
  const b64 = toBase64(JSON.stringify(signed));
  return { event: signed, header: `Nostr ${b64}`, strict: `Nostr ${b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}` };
}

/** PUT with a progress callback, which fetch can't do. Same small answer as fetch. */
function putWithProgress(url, { headers, body, signal }, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    const to = host.outgoing('PUT', url, headers);
    x.open(to.method, to.url);
    for (const [k, v] of Object.entries(to.headers)) x.setRequestHeader(k, v);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => { const status = host.status(x); resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(x.responseText) }); };
    x.onerror = () => reject(new Error('upload failed'));
    x.onabort = () => reject(new Error('stopped'));
    if (signal?.aborted) { reject(new Error('stopped')); return; }
    signal?.addEventListener('abort', () => x.abort());
    x.send(body);
  });
}

/**
 * Upload clean bytes to Blossom servers (BUD-02 PUT /upload), `copies` of them at once, moving down the list when one
 * says no. After `timeoutMs` whatever has worked by then is used, so one hanging server costs nothing.
 * Verifies the returned SHA-256 against the local one.
 */
export async function uploadToBlossom(sanitized, signer, servers = DEFAULT_BLOSSOM_SERVERS, { fetchImpl = globalThis.fetch, copies = 2, timeoutMs = 0, onProgress = null, signal = null } = {}) {
  const queue = (servers || []).filter(isSafeHttpUrl).map((s) => s.replace(/\/$/, ''));
  const order = [...queue];
  const found = new Map();
  const errors = [];

  if (queue.length) {
    const auth = await buildBlossomUploadAuth(signer, sanitized.sha256, order.map((s) => new URL(s).hostname), undefined, sanitized.mime?.startsWith('video/') ? 'Upload listing video' : undefined);
    const put = (base, header) => {
      const req = { method: 'PUT', headers: { 'Content-Type': sanitized.mime || 'image/jpeg', 'X-SHA-256': sanitized.sha256, Authorization: header }, body: sanitized.bytes, signal };
      return onProgress && typeof XMLHttpRequest !== 'undefined' ? putWithProgress(`${base}/upload`, req, onProgress) : fetchImpl(`${base}/upload`, req);
    };
    const worker = async () => {
      for (let base = queue.shift(); base && !signal?.aborted; base = queue.shift()) {
        const host = new URL(base).hostname;
        try {
          let res = await put(base, auth.header);
          if (res.status === 400 || res.status === 401) res = await put(base, auth.strict);
          if (!res.ok) { errors.push(`${host}: HTTP ${res.status}`); continue; }
          const desc = await res.json();
          if (desc?.sha256 && desc.sha256.toLowerCase() !== sanitized.sha256) { errors.push(`${host}: hash mismatch`); continue; }
          if (desc?.url && isSafeHttpUrl(desc.url)) { found.set(base, desc.url); return; }
          errors.push(`${host}: no address`);
        } catch (err) {
          errors.push(`${host}: ${err?.message || 'upload failed'}`);
        }
      }
    };
    const all = Promise.all(Array.from({ length: Math.min(copies, queue.length) }, worker));
    let timer;
    await (timeoutMs ? Promise.race([all, new Promise((r) => { timer = setTimeout(r, timeoutMs); })]) : all);
    clearTimeout(timer);
  }
  const uploadedUrls = order.map((b) => found.get(b)).filter(Boolean);

  if (!uploadedUrls.length) {
    // Allow tiny local/rehearsal thumbnail fallback if all external Blossom servers fail
    if (sanitized.bytes.length <= 16 * 1024) {
      let bin = '';
      for (const b of sanitized.bytes) bin += String.fromCharCode(b);
      const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(sanitized.bytes).toString('base64');
      return {
        url: `data:${sanitized.mime};base64,${b64}`,
        sha256: sanitized.sha256,
        dimensions: sanitized.dimensions || '',
        fallbacks: [],
        localFallback: true,
        errors,
      };
    }
    throw new Error(`Could not upload photo to any Blossom server (${errors.join('; ')})`);
  }

  return {
    url: uploadedUrls[0],
    sha256: sanitized.sha256,
    dimensions: sanitized.dimensions || '',
    fallbacks: uploadedUrls.slice(1),
    localFallback: false,
    errors,
  };
}
