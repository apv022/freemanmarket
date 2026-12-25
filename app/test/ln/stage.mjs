// Everything a pen sale needs, on this machine only: the built site, three relays, and a Lightning address
// server in front of a real LND node. The server answers in the same shape as Breez's open-source LNURL
// server (the one behind Spark addresses such as cake.cash): callback -> {pr, verify}, verify ->
// {status, settled, preimage, pr}. Every fault a venue can throw at us has a switch in `faults`.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRegtest } from './regtest.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

const listen = (server, port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));

/** Any built copy of the site. `base` serves it from a subfolder too. */
export async function serveSite(dist, base = '/') {
  const media = new Map(); // hash -> bytes.
  const self = { media, stuck: false }; // stuck: takes an upload and never answers, like Wi-Fi at a party
  // a small image server too, the way Blossom does it: PUT /upload, then GET /<hash>.jpg
  const server = http.createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (req.method === 'PUT' && p === '/upload') {
      if (self.stuck) { req.resume(); return; }
      const parts = [];
      for await (const c of req) parts.push(c);
      const bytes = Buffer.concat(parts);
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      if (!/^Nostr /.test(req.headers.authorization || '')) { res.writeHead(401).end(); return; }
      media.set(hash, bytes);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ sha256: hash, url: `http://${req.headers.host}/${hash}.${/^video/.test(req.headers['content-type']) ? 'mp4' : 'jpg'}` }));
      return;
    }
    const shot = media.get(p.slice(1, 65));
    if (shot) {
      const part = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || ''); // Safari won't play a video without this
      const from = part ? Number(part[1]) : 0;
      const to = part && part[2] ? Math.min(Number(part[2]), shot.length - 1) : shot.length - 1;
      res.writeHead(part ? 206 : 200, { 'Content-Type': p.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg', 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, ...(part ? { 'Content-Range': `bytes ${from}-${to}/${shot.length}` } : {}) }).end(shot.subarray(from, to + 1));
      return;
    }
    if (!p.startsWith(base)) { res.writeHead(404).end(); return; }
    const file = path.join(dist, path.normalize(p.slice(base.length) || 'index.html'));
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=0, must-revalidate' });
    fs.createReadStream(file).pipe(res);
  });
  const port = await listen(server);
  return Object.assign(self, { url: `http://127.0.0.1:${port}${base}`, stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
}

/** With FM_MARKET_RELAY=path the relay is Plebeian Market's own program (deploy-simple/relay in PlebeianApp/market). */
export async function startRelay(port = 0) {
  if (process.env.FM_MARKET_RELAY) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-market-relay-'));
    const spare = http.createServer();
    const at = port || await listen(spare);
    spare.close();
    const proc = spawn(process.env.FM_MARKET_RELAY, [], { env: { RELAY_LISTEN_ADDR: `127.0.0.1:${at}`, RELAY_PUBLIC_URL: `ws://127.0.0.1:${at}`, RELAY_DATA_DIR: dir, RELAY_RAW_DB_DIR: `${dir}/raw`, RELAY_SEARCH_INDEX_DIR: `${dir}/search` }, stdio: 'ignore' });
    for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${at}/healthz`).catch(() => null))?.ok; i++) await new Promise((r) => { setTimeout(r, 50); });
    return { port: at, url: `ws://127.0.0.1:${at}`, http: `http://127.0.0.1:${at}`, kill: () => new Promise((r) => { proc.once('exit', () => { fs.rmSync(dir, { recursive: true, force: true }); r(); }); proc.kill('SIGKILL'); }) };
  }
  const proc = spawn(process.execPath, [path.join(here, '../relays/relay-node.mjs')], { env: { ...process.env, RELAY_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  const info = await new Promise((resolve, reject) => {
    proc.stdout.once('data', (d) => resolve(JSON.parse(String(d).split('\n')[0])));
    proc.once('exit', () => reject(new Error('relay died')));
  });
  return { ...info, kill: () => new Promise((r) => { if (proc.exitCode !== null || proc.signalCode) { r(); return; } proc.once('exit', r); proc.kill('SIGKILL'); }) };
}

/** Lightning address server over a real node. */
export async function startAddressServer(node) {
  const faults = {
    down: false,        // connection refused style: every request is cut
    hang: false,        // accepts and never answers
    noVerify: false,    // a wallet that can't confirm
    lieSettled: false,  // says settled without the secret
    badPreimage: false, // says settled with a wrong secret
    wrongAmount: 0,     // returns an invoice for another amount
    expirySec: 600,
  };
  const made = new Map();
  const server = http.createServer(async (req, res) => {
    if (faults.down) { req.socket.destroy(); return; }
    if (faults.hang) return;
    const url = new URL(req.url, `http://${req.headers.host}`);
    const send = (o) => res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }).end(JSON.stringify(o));
    try {
      const [, a, b, c] = url.pathname.split('/');
      if (a === '.well-known' && b === 'lnurlp') {
        return send({ tag: 'payRequest', callback: `${url.origin}/lnurlp/${c}/invoice`, minSendable: 1000, maxSendable: 4000000000, metadata: JSON.stringify([['text/plain', `Pay to ${c}`]]), commentAllowed: 255 });
      }
      if (a === 'lnurlp' && b === 'verify') {
        const r = await node.lookup(c);
        if (faults.lieSettled) return send({ status: 'OK', settled: true, preimage: null, pr: r.invoice });
        if (faults.badPreimage) return send({ status: 'OK', settled: true, preimage: '11'.repeat(32), pr: r.invoice });
        return send({ status: 'OK', settled: r.settled, preimage: r.preimage, pr: r.invoice });
      }
      if (a === 'lnurlp' && c === 'invoice') {
        const sats = faults.wrongAmount || Number(url.searchParams.get('amount')) / 1000;
        const inv = await node.createInvoice({ amountSats: sats, memo: url.searchParams.get('comment') || '', expirySec: faults.expirySec });
        made.set(inv.paymentHash, inv.invoice);
        return send({ status: 'OK', pr: inv.invoice, routes: [], ...(faults.noVerify ? {} : { verify: `${url.origin}/lnurlp/verify/${inv.paymentHash}` }) });
      }
      res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end();
      return undefined;
    } catch (err) {
      return send({ status: 'ERROR', reason: err.message });
    }
  });
  const port = await listen(server);
  return { address: `apv@127.0.0.1:${port}`, port, faults, made, stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

export async function startStage({ dist = path.resolve(here, '../../dist'), relays = 3 } = {}) {
  const [ln, site, ...rs] = await Promise.all([startRegtest(), serveSite(dist), ...Array.from({ length: relays }, () => startRelay())]);
  const wallet = await startAddressServer(ln.seller);
  return {
    ln, site, relays: rs, wallet,
    url: `${site.url}?relays=${rs.map((r) => encodeURIComponent(r.url)).join(',')}`,
    async stop() { await Promise.all([ln.stop(), site.stop(), wallet.stop(), ...this.relays.map((r) => r.kill())]); },
  };
}
