#!/usr/bin/env node
// Deterministic reproducible static build for Freeman Market PWA.
// Emits dist/ with strict offline shell, lazy-loaded Monero chunk, SHA-256 manifest,
// and enforces a first-load size budget so the app opens fast on 4G phones.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const pub = path.join(root, 'public');
const assets = path.join(root, 'assets');

// First-load size budget (core app.js + style.css + index.html + logo.svg, excluding lazy monero chunk)
const MAX_FIRST_LOAD_GZIP_BYTES = 180 * 1024; // 180 KB gzipped
const MAX_FIRST_LOAD_RAW_BYTES = 550 * 1024;  // 550 KB raw

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

// Pure-JS deterministic PNG generator for iOS apple-touch-icon & manifest icons
// (iOS ignores SVG apple-touch-icon). Draws a crisp monochrome emblem frame with
// clean geometric proportions; if app/assets/icon-<size>.png exists, copies it instead.
function generateFallbackIconPng(size) {
  const customPath = path.join(assets, `icon-${size}.png`);
  if (fs.existsSync(customPath)) {
    return fs.readFileSync(customPath);
  }
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const pad = Math.round(size * 0.14);
  const stroke = Math.max(2, Math.round(size * 0.055));
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size * 0.34;
  const rInner = size * 0.24;

  for (let y = 0; y < size; y++) {
    const row = y * stride;
    raw[row] = 0; // filter none
    for (let x = 0; x < size; x++) {
      // Solid white background with rounded black badge & minimalist hand-emblem silhouette
      let dark = false;
      const inBox = x >= pad && x < size - pad && y >= pad && y < size - pad;
      if (inBox) {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);
        // Outer ring
        if (dist <= rOuter && dist >= rInner) dark = true;
        // Central vertical bar + crossbar (minimal geometric mark until custom PNG is dropped into assets/)
        if (Math.abs(dx) <= stroke * 0.7 && y >= cy - rInner * 0.85 && y <= cy + rInner * 0.85) dark = true;
        if (Math.abs(dy + rInner * 0.25) <= stroke * 0.65 && x >= cx - rInner * 0.55 && x <= cx + rInner * 0.55) dark = true;
        if (Math.abs(dy - rInner * 0.25) <= stroke * 0.55 && x >= cx - rInner * 0.45 && x <= cx + rInner * 0.45) dark = true;
      }
      const p = row + 1 + x * 4;
      const v = dark ? 16 : 255;
      raw[p] = v;
      raw[p + 1] = v;
      raw[p + 2] = v;
      raw[p + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listFilesSorted(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesSorted(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });

// 1. Copy static public files
for (const file of fs.readdirSync(pub).sort()) {
  fs.copyFileSync(path.join(pub, file), path.join(dist, file));
}

// 2. Copy single swappable Hand of the Philosophers logo + generate deterministic PNG icons for iOS/PWA
fs.copyFileSync(path.join(assets, 'logo.svg'), path.join(dist, 'assets', 'logo.svg'));
fs.writeFileSync(path.join(dist, 'assets', 'apple-touch-icon.png'), generateFallbackIconPng(180));
fs.writeFileSync(path.join(dist, 'assets', 'icon-192.png'), generateFallbackIconPng(192));
fs.writeFileSync(path.join(dist, 'assets', 'icon-512.png'), generateFallbackIconPng(512));

// 3. Bundle JS with esbuild (splitting enabled so Monero module loads lazily on demand)
const result = await esbuild.build({
  entryPoints: {
    app: path.join(root, 'src', 'main.js'),
  },
  outdir: dist,
  bundle: true,
  splitting: true,
  format: 'esm',
  target: ['es2022', 'safari16', 'chrome110'],
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  chunkNames: 'chunks/[name]-[hash]',
  metafile: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

// 4. Compute deterministic build hashes over all output files (excluding BUILD_HASH.json itself)
const files = listFilesSorted(dist).filter(f => f !== 'BUILD_HASH.json');
const manifest = {};
for (const rel of files) {
  const buf = fs.readFileSync(path.join(dist, rel));
  manifest[rel] = {
    sha256: sha256(buf),
    bytes: buf.length,
    gzipBytes: zlib.gzipSync(buf, { level: 9 }).length,
  };
}

// Deterministic combined tree hash (independent of build timestamp or filesystem mtime)
const treeLines = Object.keys(manifest).sort().map(k => `${manifest[k].sha256}  ${k}\n`).join('');
const buildHash = sha256(Buffer.from(treeLines, 'utf8'));

// Stamp BUILD_HASH into sw.js cache key deterministically so updates invalidate shell cache safely
const swPath = path.join(dist, 'sw.js');
const swOrig = fs.readFileSync(swPath, 'utf8');
const swStamped = swOrig.replace('__BUILD_HASH__', buildHash.slice(0, 16));
fs.writeFileSync(swPath, swStamped, 'utf8');
// Recompute sw.js hash and final tree hash
const swBuf = fs.readFileSync(swPath);
manifest['sw.js'] = {
  sha256: sha256(swBuf),
  bytes: swBuf.length,
  gzipBytes: zlib.gzipSync(swBuf, { level: 9 }).length,
};
const finalTreeLines = Object.keys(manifest).sort().map(k => `${manifest[k].sha256}  ${k}\n`).join('');
const finalBuildHash = sha256(Buffer.from(finalTreeLines, 'utf8'));

// 5. Check first-load budget (index.html + style.css + app.js + logo.svg, excluding lazy chunks/)
const firstLoadFiles = ['index.html', 'style.css', 'app.js', 'assets/logo.svg'];
let firstLoadRaw = 0;
let firstLoadGzip = 0;
for (const f of firstLoadFiles) {
  if (!manifest[f]) throw new Error(`Missing expected output file: ${f}`);
  firstLoadRaw += manifest[f].bytes;
  firstLoadGzip += manifest[f].gzipBytes;
}

const buildMeta = {
  buildHash: finalBuildHash,
  license: 'AGPL-3.0-only',
  firstLoad: {
    rawBytes: firstLoadRaw,
    gzipBytes: firstLoadGzip,
    budgetRawBytes: MAX_FIRST_LOAD_RAW_BYTES,
    budgetGzipBytes: MAX_FIRST_LOAD_GZIP_BYTES,
  },
  files: manifest,
};
fs.writeFileSync(path.join(dist, 'BUILD_HASH.json'), JSON.stringify(buildMeta, null, 2) + '\n', 'utf8');

console.log(`Built Freeman Market PWA -> app/dist`);
console.log(`Build hash: ${finalBuildHash}`);
console.log(`First load: ${(firstLoadRaw / 1024).toFixed(1)} KB raw / ${(firstLoadGzip / 1024).toFixed(1)} KB gzipped (budget: ${(MAX_FIRST_LOAD_GZIP_BYTES / 1024).toFixed(0)} KB gzip)`);
for (const [k, v] of Object.entries(manifest)) {
  if (k.startsWith('chunks/')) {
    console.log(`Lazy chunk: ${k} (${(v.bytes / 1024).toFixed(1)} KB raw / ${(v.gzipBytes / 1024).toFixed(1)} KB gzip)`);
  }
}

if (firstLoadGzip > MAX_FIRST_LOAD_GZIP_BYTES || firstLoadRaw > MAX_FIRST_LOAD_RAW_BYTES) {
  console.error(`ERROR: First-load size budget exceeded!`);
  process.exit(1);
}
