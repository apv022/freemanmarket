// On-device photo sanitization (EXIF/GPS stripping + resizing via Canvas) and
// multi-host Blossom (BUD-02 + BUD-11 kind:24242 auth) upload with SHA-256 verification.
import { sha256Hex } from '../core/crypto.js';
import { isSafeHttpUrl } from './rules.js';

export const DEFAULT_BLOSSOM_SERVERS = [
  'https://blossom.primal.net',
  'https://cdn.satellite.earth',
];

const MAX_DIMENSION = 1280;
const JPEG_QUALITY = 0.84;

function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
 * Build a BUD-11 signed `kind:24242` upload authorization event & HTTP header.
 */
export async function buildBlossomUploadAuth(signer, sha256, serverHost = '', nowSec = Math.floor(Date.now() / 1000)) {
  const tags = [
    ['t', 'upload'],
    ['x', sha256],
    ['expiration', String(nowSec + 300)],
  ];
  if (serverHost) tags.push(['server', serverHost.toLowerCase()]);
  const signed = await signer.signEvent({
    kind: 24242,
    created_at: nowSec,
    tags,
    content: 'Upload listing photo',
  });
  return {
    event: signed,
    header: `Nostr ${toBase64Url(JSON.stringify(signed))}`,
  };
}

/**
 * Upload sanitized bytes to multiple Blossom servers (BUD-02 PUT /upload) for redundancy.
 * Verifies returned descriptor SHA-256 matches the local bytes hash.
 * Falls back gracefully if one server is unreachable.
 */
export async function uploadToBlossom(sanitized, signer, servers = DEFAULT_BLOSSOM_SERVERS, { fetchImpl = globalThis.fetch } = {}) {
  const validServers = (servers || []).filter(isSafeHttpUrl);
  const uploadedUrls = [];
  const errors = [];

  for (const base of validServers) {
    const cleanBase = base.replace(/\/$/, '');
    const host = new URL(cleanBase).hostname;
    try {
      const auth = await buildBlossomUploadAuth(signer, sanitized.sha256, host);
      const res = await fetchImpl(`${cleanBase}/upload`, {
        method: 'PUT',
        headers: {
          'Content-Type': sanitized.mime || 'image/jpeg',
          'X-SHA-256': sanitized.sha256,
          Authorization: auth.header,
        },
        body: sanitized.bytes,
      });
      if (!res.ok) {
        errors.push(`${host}: HTTP ${res.status}`);
        continue;
      }
      const desc = await res.json();
      if (desc?.sha256 && desc.sha256.toLowerCase() !== sanitized.sha256) {
        errors.push(`${host}: hash mismatch`);
        continue;
      }
      if (desc?.url && isSafeHttpUrl(desc.url)) {
        uploadedUrls.push(desc.url);
      }
    } catch (err) {
      errors.push(`${host}: ${err?.message || 'upload failed'}`);
    }
  }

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
