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

// First-load size budget (core app.js + style.css + index.html + hand-icon.png, excluding lazy monero chunk)
const MAX_FIRST_LOAD_GZIP_BYTES = 180 * 1024; // 180 KB gzipped
const MAX_FIRST_LOAD_RAW_BYTES = 550 * 1024;  // 550 KB raw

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

// 2. APV's own drawing. The icons are rendered from hand-icon.svg, the large picture from hand-logo-intricate.svg.
for (const file of fs.readdirSync(assets).sort()) fs.copyFileSync(path.join(assets, file), path.join(dist, 'assets', file));
fs.copyFileSync(path.join(assets, 'icon-180.png'), path.join(dist, 'assets', 'apple-touch-icon.png'));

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

// Pages that load on demand share code with app.js, which splits that code off. A browser would only find out about those
// pieces after reading app.js, so index.html names them and they come together with it.
const outputs = Object.fromEntries(Object.entries(result.metafile.outputs).map(([f, o]) => [path.relative(dist, path.resolve(f)).split(path.sep).join('/'), o]));
const firstScripts = new Set();
(function follow(file) {
  if (firstScripts.has(file)) return;
  firstScripts.add(file);
  for (const i of outputs[file].imports) if (i.kind === 'import-statement') follow(path.relative(dist, path.resolve(i.path)).split(path.sep).join('/'));
})('app.js');
const indexPath = path.join(dist, 'index.html');
const appTag = '<script type="module" src="./app.js"></script>';
const indexHtml = fs.readFileSync(indexPath, 'utf8');
if (!indexHtml.includes(appTag)) throw new Error('index.html no longer loads app.js the way this build expects');
fs.writeFileSync(indexPath, indexHtml.replace('</head>', `${[...firstScripts].filter((f) => f !== 'app.js').sort().map((f) => `  <link rel="modulepreload" href="./${f}">\n`).join('')}</head>`), 'utf8');

// The backup worker is its own file, so it never adds a request to a buyer's first load.
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'backup-worker.js')], outdir: dist, bundle: true, format: 'iife', minify: true,
  target: ['es2022', 'safari16', 'chrome110'], legalComments: 'none',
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
const shell = files.filter((f) => !['sw.js', 'index.html', 'towns.txt'].includes(f)) // the town list is fetched only when someone types an area
  .map((f) => `./${f}`);
const swStamped = swOrig.replace('__BUILD_HASH__', buildHash.slice(0, 16)).replace("['__SHELL_FILES__']", JSON.stringify(['./', ...shell]));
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

// 5. Check first-load budget (index.html + style.css + app.js and what it always imports + hand-icon.png, excluding pages that load on demand)
const firstLoadFiles = ['index.html', 'style.css', 'theme.js', ...firstScripts, 'assets/hand-icon.png'];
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
  if (k.startsWith('chunks/') && !firstScripts.has(k)) {
    console.log(`Lazy chunk: ${k} (${(v.bytes / 1024).toFixed(1)} KB raw / ${(v.gzipBytes / 1024).toFixed(1)} KB gzip)`);
  }
}

if (firstLoadGzip > MAX_FIRST_LOAD_GZIP_BYTES || firstLoadRaw > MAX_FIRST_LOAD_RAW_BYTES) {
  console.error(`ERROR: First-load size budget exceeded!`);
  process.exit(1);
}
