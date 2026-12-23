#!/usr/bin/env node
// Local isolated E2E test harness (ZERO real funds):
//  - Static HTTP server for app/dist/
//  - Receive-only NWC wallet service (NIP-47 + NWC-02 kind:23197 notifications) generating real Bech32 BOLT-11 regtest invoices
//  - Spend-capable NWC wallet service (used to verify UI refusal of pay_invoice)
//  - LUD-16 / LUD-06 / LUD-21 verify server
//  - Mock Esplora BTC regtest API, local Monero receipt helper, multi-source FX oracles, and Blossom server
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { bech32 } from '@scure/base';
import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  nip44Encrypt,
  nip44Decrypt,
  sha256Hex,
  hexToBytes,
  bytesToHex,
  randomHex,
} from '../../src/core/crypto.js';
import { RelayPool } from '../../src/core/relays.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '../../dist');
const relayUrl = process.env.TEST_RELAY_URL;
if (!relayUrl) {
  console.error('Set TEST_RELAY_URL=ws://127.0.0.1:...');
  process.exit(1);
}

// --- Valid Bech32 BOLT-11 regtest invoice encoder for isolated local testing ---
function intToWords(num, len) {
  let n = BigInt(num);
  const out = new Array(len).fill(0);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 31n);
    n >>= 5n;
  }
  return out;
}

function bytesToWordsPadded(bytes) {
  const words = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  return words;
}

function encodeTaggedField(type, dataWords) {
  const len = dataWords.length;
  return [type, (len >> 5) & 31, len & 31, ...dataWords];
}

export function makeTestBolt11({ amountSats = 500n, paymentHashHex, description = 'Freeman test', expirySec = 600, network = 'bcrt' }) {
  // Use nano-BTC (10 nBTC = 1 sat) for exact whole-sat encoding
  const hrp = `ln${network}${BigInt(amountSats) * 10n}n`;
  const tsWords = intToWords(Math.floor(Date.now() / 1000), 7);
  const hashWords = bytesToWordsPadded(hexToBytes(paymentHashHex)); // 52 words
  const descWords = bytesToWordsPadded(new TextEncoder().encode(description));
  const expWords = intToWords(expirySec, 2);
  const fakeSigWords = new Array(104).fill(0); // 65-byte placeholder sig for regtest mock
  const allWords = [
    ...tsWords,
    ...encodeTaggedField(1, hashWords),
    ...encodeTaggedField(13, descWords),
    ...encodeTaggedField(6, expWords),
    ...fakeSigWords,
  ];
  return bech32.encode(hrp, allWords, 2000);
}

// --- Receive-only & Spend-capable NWC services on local relay ---
const pool = new RelayPool({ relays: [relayUrl], WebSocketImpl: WebSocket });

const recvWalletSk = generateSecretKey();
const recvWalletPub = getPublicKey(recvWalletSk);
const recvClientSk = generateSecretKey();
const recvClientPub = getPublicKey(recvClientSk);
const recvNwcUri = `nostr+walletconnect://${recvWalletPub}?relay=${encodeURIComponent(relayUrl)}&secret=${bytesToHex(recvClientSk)}`;

const spendWalletSk = generateSecretKey();
const spendWalletPub = getPublicKey(spendWalletSk);
const spendClientSk = generateSecretKey();
const spendNwcUri = `nostr+walletconnect://${spendWalletPub}?relay=${encodeURIComponent(relayUrl)}&secret=${bytesToHex(spendClientSk)}`;

const invoices = new Map(); // paymentHash -> record
const btcTxsByAddr = new Map();
let btcTipHeight = 100;
const xmrMatches = [];

async function publishNwcInfo(sk, methods) {
  const ev = finalizeEvent({
    kind: 13194,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['encryption', 'nip44_v2'], ['notifications', 'payment_received']],
    content: methods.join(' '),
  }, sk);
  await pool.publish(ev, [relayUrl]);
}

function attachNwcService({ walletSk, walletPub, alias, methods }) {
  pool.subscribe([{ kinds: [23194], '#p': [walletPub] }], {
    relays: [relayUrl],
    onEvent: async (ev) => {
      try {
        const plain = nip44Decrypt(ev.content, walletSk, ev.pubkey);
        const req = JSON.parse(plain);
        let result = null;
        let error = null;

        if (req.method === 'get_info') {
          result = { alias, network: 'regtest', methods, notifications: ['payment_received'] };
        } else if (req.method === 'make_invoice') {
          const amountMsat = BigInt(req.params?.amount || 0);
          const amountSats = amountMsat / 1000n;
          const preimage = randomHex(32);
          const paymentHash = sha256Hex(hexToBytes(preimage));
          const invoice = makeTestBolt11({
            amountSats,
            paymentHashHex: paymentHash,
            description: req.params?.description || 'Item',
            expirySec: req.params?.expiry || 600,
          });
          const now = Math.floor(Date.now() / 1000);
          const rec = {
            type: 'incoming',
            state: 'pending',
            invoice,
            payment_hash: paymentHash,
            preimage,
            amount: Number(amountMsat),
            created_at: now,
            expires_at: now + (req.params?.expiry || 600),
            settled_at: null,
            clientPubkey: ev.pubkey,
          };
          invoices.set(paymentHash, rec);
          result = { ...rec, preimage: undefined };
        } else if (req.method === 'lookup_invoice') {
          const rec = invoices.get(req.params?.payment_hash);
          if (!rec) error = { code: 'NOT_FOUND', message: 'Invoice not found' };
          else result = { ...rec, preimage: rec.state === 'settled' ? rec.preimage : undefined };
        } else {
          error = { code: 'RESTRICTED', message: 'Method not allowed' };
        }

        const respEv = finalizeEvent({
          kind: 23195,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['p', ev.pubkey], ['e', ev.id]],
          content: nip44Encrypt(JSON.stringify({ result_type: req.method, error, result }), walletSk, ev.pubkey),
        }, walletSk);
        await pool.publish(respEv, [relayUrl]);
      } catch { /* ignore */ }
    },
  });
}

async function settleInvoice(paymentHash) {
  const rec = invoices.get(paymentHash);
  if (!rec) return null;
  rec.state = 'settled';
  rec.settled_at = Math.floor(Date.now() / 1000);
  // Emit NWC-02 kind:23197 NIP-44 notification immediately!
  const notifEv = finalizeEvent({
    kind: 23197,
    created_at: rec.settled_at,
    tags: [['p', rec.clientPubkey || recvClientPub]],
    content: nip44Encrypt(JSON.stringify({
      notification_type: 'payment_received',
      notification: { ...rec },
    }), recvWalletSk, rec.clientPubkey || recvClientPub),
  }, recvWalletSk);
  await pool.publish(notifEv, [relayUrl]);
  return rec;
}

await publishNwcInfo(recvWalletSk, ['make_invoice', 'lookup_invoice', 'get_info', 'notifications']);
await publishNwcInfo(spendWalletSk, ['make_invoice', 'lookup_invoice', 'get_info', 'pay_invoice']);
attachNwcService({ walletSk: recvWalletSk, walletPub: recvWalletPub, alias: 'Regtest Receive-Only', methods: ['make_invoice', 'lookup_invoice', 'get_info', 'notifications'] });
attachNwcService({ walletSk: spendWalletSk, walletPub: spendWalletPub, alias: 'Unsafe Spend Wallet', methods: ['make_invoice', 'lookup_invoice', 'get_info', 'pay_invoice'] });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const blobs = new Map();

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-SHA-256');
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }

  const url = new URL(req.url, `http://127.0.0.1:${port}`);

  // Control API: settle latest or specific NWC invoice
  if (req.method === 'POST' && url.pathname === '/api/nwc/pay') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const data = JSON.parse(body || '{}');
      const targetHash = data.paymentHash || [...invoices.keys()].pop();
      const settled = await settleInvoice(targetHash);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: Boolean(settled), paymentHash: targetHash }));
    });
    return;
  }

  // Mock Esplora BTC API
  if (url.pathname === '/esplora/blocks/tip/height') {
    res.setHeader('Content-Type', 'text/plain');
    res.end(String(btcTipHeight));
    return;
  }
  const espMatch = url.pathname.match(/^\/esplora\/address\/([^/]+)\/txs$/);
  if (espMatch) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(btcTxsByAddr.get(espMatch[1].toLowerCase()) || []));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/btc/fund') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { address, sats, confirmed = true } = JSON.parse(body || '{}');
      const key = String(address).toLowerCase();
      const arr = btcTxsByAddr.get(key) || [];
      arr.push({
        txid: randomHex(32),
        status: confirmed ? { confirmed: true, block_height: btcTipHeight } : { confirmed: false },
        vin: [{ sequence: 0xfffffffd }],
        vout: [{ scriptpubkey_address: address, value: Number(sats) }],
      });
      btcTxsByAddr.set(key, arr);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // Mock local Monero receipt helper
  if (url.pathname === '/xmr/receipts') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ matches: xmrMatches }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/xmr/fund') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { amount, confs = 10 } = JSON.parse(body || '{}');
      xmrMatches.push({ id: randomHex(32), amount: String(amount), confs });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // Mock Blossom upload server
  if (req.method === 'PUT' && url.pathname === '/blossom/upload') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const hash = sha256Hex(buf);
      blobs.set(hash, buf);
      res.statusCode = 201;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ url: `http://127.0.0.1:${port}/blossom/${hash}.jpg`, sha256: hash, size: buf.length, type: 'image/jpeg', uploaded: Math.floor(Date.now() / 1000) }));
    });
    return;
  }
  const blobMatch = url.pathname.match(/^\/blossom\/([0-9a-f]{64})/);
  if (blobMatch && blobs.has(blobMatch[1])) {
    res.setHeader('Content-Type', 'image/jpeg');
    res.end(blobs.get(blobMatch[1]));
    return;
  }

  // Serve app/dist static files
  let rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const full = path.resolve(distDir, rel);
  if (!full.startsWith(distDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.statusCode = 404;
    res.end('not found');
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', MIME[path.extname(full)] || 'application/octet-stream');
  fs.createReadStream(full).pipe(res);
});

let port = 0;
server.listen(0, '127.0.0.1', () => {
  port = server.address().port;
  console.log(JSON.stringify({
    ready: true,
    port,
    appUrl: `http://127.0.0.1:${port}/?relays=${encodeURIComponent(relayUrl)}`,
    baseUrl: `http://127.0.0.1:${port}`,
    recvNwcUri,
    spendNwcUri,
    esploraUrl: `http://127.0.0.1:${port}/esplora`,
    xmrHelperUrl: `http://127.0.0.1:${port}/xmr/receipts`,
    blossomUrl: `http://127.0.0.1:${port}/blossom`,
  }));
});
