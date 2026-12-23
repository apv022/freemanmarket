// Real Lightning with fake money: btcd (regtest) and two real LND nodes, buyer -> seller channel.
// Nothing here can touch a public network. Needs three binaries:
//   FM_BTCD_BIN   btcd      go install github.com/btcsuite/btcd@v0.24.2
//   FM_LND_BIN    lnd       https://github.com/lightningnetwork/lnd/releases (v0.18.5-beta)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function regtestAvailable() {
  return Boolean(process.env.FM_BTCD_BIN && process.env.FM_LND_BIN);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function requestJson({ port, method = 'GET', url, ca, headers = {}, body = null, auth = undefined, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      host: '127.0.0.1', port, method, path: url, ca, auth, agent: false,
      headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        // Streaming endpoints return one JSON object per line: the last one is the final state.
        const lines = out.trim().split('\n').filter(Boolean);
        try { resolve(lines.length > 1 ? JSON.parse(lines[lines.length - 1]) : JSON.parse(out || '{}')); }
        catch { reject(new Error(`Bad reply from ${url}: ${out.slice(0, 200)}`)); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${url} timed out`)));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function until(label, fn, timeoutMs = 45000, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(everyMs);
  }
  throw new Error(`Timed out: ${label}${last ? ` (${last.message})` : ''}`);
}

class LndNode {
  constructor(name, dir, ports) { this.name = name; this.dir = dir; this.ports = ports; this.proc = null; }

  start(btcd) {
    const args = [
      `--lnddir=${this.dir}`, '--noseedbackup', '--bitcoin.regtest', '--bitcoin.node=btcd',
      `--btcd.rpchost=127.0.0.1:${btcd.rpc}`, '--btcd.rpcuser=u', '--btcd.rpcpass=p', `--btcd.rpccert=${btcd.cert}`,
      `--rpclisten=127.0.0.1:${this.ports.rpc}`, `--listen=127.0.0.1:${this.ports.p2p}`, `--restlisten=127.0.0.1:${this.ports.rest}`,
      `--alias=${this.name}`, '--debuglevel=warn',
    ];
    const log = fs.openSync(`${this.dir}.log`, 'a');
    this.proc = spawn(process.env.FM_LND_BIN, args, { stdio: ['ignore', log, log] });
  }

  get tlsPath() { return path.join(this.dir, 'tls.cert'); }
  get macaroonPath() { return path.join(this.dir, 'data/chain/bitcoin/regtest/admin.macaroon'); }

  api(method, url, body, timeoutMs) {
    return requestJson({
      port: this.ports.rest, method, url, body, timeoutMs,
      ca: fs.readFileSync(this.tlsPath),
      headers: { 'Grpc-Metadata-macaroon': fs.readFileSync(this.macaroonPath).toString('hex') },
    });
  }

  async createInvoice({ amountSats, memo = '', expirySec = 600 }) {
    const r = await this.api('POST', '/v1/invoices', { value: String(amountSats), memo, expiry: String(expirySec) });
    if (!r.payment_request) throw new Error(`addinvoice: ${JSON.stringify(r)}`);
    return { invoice: r.payment_request, paymentHash: Buffer.from(r.r_hash, 'base64').toString('hex') };
  }

  async lookup(paymentHash) {
    const r = await this.api('GET', `/v1/invoice/${paymentHash}`);
    return {
      state: r.state, // OPEN | SETTLED | CANCELED | ACCEPTED
      settled: r.state === 'SETTLED',
      preimage: r.state === 'SETTLED' ? Buffer.from(r.r_preimage, 'base64').toString('hex') : null,
      amountPaidSats: Number(r.amt_paid_sat || 0),
      settledAt: Number(r.settle_date || 0) || null,
      invoice: r.payment_request,
    };
  }

  /** Pay like a wallet would. Resolves with { ok, preimage, reason }. */
  async pay(invoice) {
    const r = await this.api('POST', '/v2/router/send', {
      payment_request: invoice, timeout_seconds: 15, fee_limit_sat: '50', no_inflight_updates: true,
    }, 25000);
    const p = r.result || r;
    return { ok: p.status === 'SUCCEEDED', preimage: p.payment_preimage, reason: p.failure_reason || r.error?.message || r.message || '' };
  }
}

export async function startRegtest() {
  if (!regtestAvailable()) throw new Error('Set FM_BTCD_BIN and FM_LND_BIN');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-ln-'));
  const btcd = { rpc: await freePort(), p2p: await freePort(), cert: path.join(root, 'rpc.cert'), proc: null };
  const conf = path.join(root, 'btcd.conf');
  fs.writeFileSync(conf, '');
  const stopProc = (p) => new Promise((resolve) => {
    if (!p || p.exitCode !== null) return resolve();
    const t = setTimeout(() => p.kill('SIGKILL'), 8000);
    p.once('exit', () => { clearTimeout(t); resolve(); });
    p.kill('SIGTERM');
  });
  const startBtcd = (miningAddr) => {
    const log = fs.openSync(path.join(root, 'btcd.log'), 'a');
    btcd.proc = spawn(process.env.FM_BTCD_BIN, [
      `--configfile=${conf}`, '--regtest', `--datadir=${root}/btcd`, `--logdir=${root}/btcd-log`, '--rpcuser=u', '--rpcpass=p',
      `--rpclisten=127.0.0.1:${btcd.rpc}`, `--listen=127.0.0.1:${btcd.p2p}`, `--rpccert=${btcd.cert}`, `--rpckey=${root}/rpc.key`,
      '--txindex', ...(miningAddr ? [`--miningaddr=${miningAddr}`] : []),
    ], { stdio: ['ignore', log, log] });
  };
  const rpc = async (method, params = []) => {
    const r = await requestJson({ port: btcd.rpc, method: 'POST', url: '/', ca: fs.readFileSync(btcd.cert), auth: 'u:p', body: { jsonrpc: '1.0', id: 1, method, params } });
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  };
  const nodes = {};
  const stop = async () => {
    await Promise.all(Object.values(nodes).map((n) => stopProc(n.proc)));
    await stopProc(btcd.proc);
    fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    startBtcd(null);
    await until('btcd', () => rpc('getblockcount').then(() => true));
    for (const name of ['seller', 'buyer']) {
      nodes[name] = new LndNode(name, path.join(root, name), { rpc: await freePort(), p2p: await freePort(), rest: await freePort() });
      fs.mkdirSync(nodes[name].dir, { recursive: true });
      nodes[name].start(btcd);
    }
    const { seller, buyer } = nodes;
    const addr = (await until('buyer wallet', async () => (await buyer.api('GET', '/v1/newaddress')).address));
    await until('seller wallet', async () => (await seller.api('GET', '/v1/getinfo')).identity_pubkey);

    await stopProc(btcd.proc);
    startBtcd(addr);
    await until('btcd again', () => rpc('getblockcount').then(() => true));
    await rpc('generate', [450]); // past segwit activation on btcd's regtest (3 x 144 blocks)
    await until('coins', async () => Number((await buyer.api('GET', '/v1/balance/blockchain')).confirmed_balance) > 1e8);
    await until('sync', async () => (await buyer.api('GET', '/v1/getinfo')).synced_to_chain && (await seller.api('GET', '/v1/getinfo')).synced_to_chain);

    const pk = (await seller.api('GET', '/v1/getinfo')).identity_pubkey;
    await until('peers', async () => {
      const seen = await buyer.api('GET', '/v1/peers');
      if ((seen.peers || []).length) return true;
      const r = await buyer.api('POST', '/v1/peers', { addr: { pubkey: pk, host: `127.0.0.1:${seller.ports.p2p}` }, timeout: '5' });
      if (r.message) throw new Error(r.message);
      return false;
    }, 20000);
    const opened = await until('open channel', async () => {
      const r = await buyer.api('POST', '/v1/channels', { node_pubkey_string: pk, local_funding_amount: '5000000' });
      if (!r.funding_txid_bytes) throw new Error(JSON.stringify(r).slice(0, 200));
      return r;
    }, 15000);
    await until('funding tx', async () => (await rpc('getrawmempool')).length > 0);
    await rpc('generate', [8]);
    await until('active channel', async () => Number((await buyer.api('GET', '/v1/getinfo')).num_active_channels) === 1
      && Number((await seller.api('GET', '/v1/getinfo')).num_active_channels) === 1);
    // Prove the route before any test relies on it.
    const inv = await seller.createInvoice({ amountSats: 1 });
    await until('first payment', async () => (await buyer.pay(inv.invoice)).ok, 20000, 700);
    return { seller, buyer, root, stop, mine: (n) => rpc('generate', [n]), channel: opened };
  } catch (err) {
    for (const f of ['btcd.log', 'seller.log', 'buyer.log']) {
      try { err.message += `\n--- ${f}\n${fs.readFileSync(path.join(root, f), 'utf8').split('\n').slice(-6).join('\n')}`; } catch { /* none */ }
    }
    await stop();
    throw err;
  }
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1])) && process.argv.includes('--check')) {
  const t0 = Date.now();
  const net1 = await startRegtest();
  const inv = await net1.seller.createInvoice({ amountSats: 500, memo: 'pen' });
  const before = await net1.seller.lookup(inv.paymentHash);
  const paid = await net1.buyer.pay(inv.invoice);
  const after = await net1.seller.lookup(inv.paymentHash);
  const again = await net1.buyer.pay(inv.invoice);
  console.log(JSON.stringify({ ms: Date.now() - t0, before: before.state, paid: paid.ok, after: after.state, preimageMatches: paid.preimage === after.preimage, payingTwice: again }));
  await net1.stop();
}
