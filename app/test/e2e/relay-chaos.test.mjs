// Multi-process real-relay chaos test suite:
// Launches TWO genuinely independent local relay implementations (Go relay + Node relay)
// and verifies failover when killing one mid-order, lying/tampered signatures, stale event
// replay, silent drops, duplicates, and high-rate flooding.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { RelayPool } from '../../src/core/relays.js';
import { generateSecretKey, finalizeEvent, wrapNip17, unwrapNip17 } from '../../src/core/crypto.js';
import { createLocalSigner } from '../../src/domain/identity.js';
import { buildListingEventTemplate, parseListingEvent } from '../../src/domain/listing.js';
import { buildOrderCreateRumor, buildOrderActionRumor } from '../../src/domain/order.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const relaysDir = path.resolve(__dirname, '../relays');

function startProcess(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timeout starting ${cmd} ${args.join(' ')}`));
    }, 15000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        try {
          const info = JSON.parse(line);
          if (info.ready) {
            clearTimeout(timer);
            resolve({ child, info });
          }
        } catch { /* wait for json line */ }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} exited early (${code})`));
    });
  });
}

async function setChaos(httpUrl, patch) {
  const res = await fetch(`${httpUrl}/chaos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return res.json();
}

test('Two real relays (Go + Node): kill mid-order, lie, replay old events, drop, duplicate, and flood', async () => {
  const tmpBin = path.join(os.tmpdir(), `freeman-relay-go-${process.pid}`);
  execFileSync('go', ['build', '-o', tmpBin, path.join(relaysDir, 'relay-go/main.go')]);
  const goRelay = await startProcess(tmpBin, []);
  const nodeRelay = await startProcess('node', [path.join(relaysDir, 'relay-node.mjs')]);

  const sellerPool = new RelayPool({ relays: [goRelay.info.url, nodeRelay.info.url], WebSocketImpl: WebSocket, maxEventsPerSec: 30 });
  const buyerPool = new RelayPool({ relays: [goRelay.info.url, nodeRelay.info.url], WebSocketImpl: WebSocket, maxEventsPerSec: 30 });

  try {
    const seller = createLocalSigner(generateSecretKey());
    const buyer = createLocalSigner(generateSecretKey());
    const t0 = Math.floor(Date.now() / 1000) - 20;

    // 1. Publish signed v1 listing (active) to BOTH real relays
    const listingV1 = finalizeEvent(buildListingEventTemplate({
      d: 'chaos-pen',
      title: 'Chaos-Tested Pen',
      price: '500',
      currency: 'SATS',
      location: 'Vancouver, BC',
      status: 'active',
      quantity: 1,
    }, { nowSec: t0 }), seller.exportRawSecret());
    const pub1 = await (await sellerPool.publish(listingV1)).settled;
    assert.equal(pub1.accepted, 2, 'Both Go and Node relays accepted v1 listing');

    // 2. Publish newer v2 listing (sold)
    const listingV2 = finalizeEvent(buildListingEventTemplate({
      d: 'chaos-pen',
      title: 'Chaos-Tested Pen',
      price: '500',
      currency: 'SATS',
      location: 'Vancouver, BC',
      status: 'sold',
      quantity: 0,
    }, { nowSec: t0 + 5 }), seller.exportRawSecret());
    await sellerPool.publish(listingV2);

    // 3. Turn Node relay malicious: replay stale v1 + send 3x duplicates + flood 80 bogus events!
    await setChaos(nodeRelay.info.http, { replayStale: true, duplicateCount: 3, floodCount: 80 });

    const fetched = await buyerPool.queryOnce([{ kinds: [30402], authors: [seller.pubkey] }], { timeoutMs: 2000 });
    const latest = buyerPool.store.getAddressable(30402, seller.pubkey, 'chaos-pen');
    assert.ok(latest);
    assert.equal(parseListingEvent(latest).status, 'sold', 'Newest valid version wins over replayed stale listing');
    assert.ok(buyerPool.store.rejected.flood > 0 || buyerPool.store.rejected.badSig > 0, 'Flood/invalid events capped & rejected');

    // 4. Turn Node relay into a LIAR (corrupts signatures) -> fresh pool rejects lies and accepts Go relay's honest event
    await setChaos(nodeRelay.info.http, { replayStale: false, duplicateCount: 1, floodCount: 0, lie: true });
    const freshBuyerPool = new RelayPool({ relays: [goRelay.info.url, nodeRelay.info.url], WebSocketImpl: WebSocket });
    await freshBuyerPool.queryOnce([{ kinds: [30402], authors: [seller.pubkey] }], { timeoutMs: 2000 });
    assert.equal(parseListingEvent(freshBuyerPool.store.getAddressable(30402, seller.pubkey, 'chaos-pen')).title, 'Chaos-Tested Pen');
    freshBuyerPool.closeAll();
    const liedToPool = new RelayPool({ relays: [nodeRelay.info.url], WebSocketImpl: WebSocket });
    const lies = await liedToPool.queryOnce([{ kinds: [30402], authors: [seller.pubkey] }], { timeoutMs: 2000 });
    liedToPool.closeAll();
    assert.equal(lies.length, 0, 'Nothing from a relay that only lies gets through');
    assert.ok(liedToPool.store.rejected.badSig > 0, 'Tampered event from lying relay was rejected');

    // 5. Turn Node relay into silent DROP mode -> Go relay still carries order creation!
    await setChaos(nodeRelay.info.http, { lie: false, dropPublishes: true });
    const receivedBySeller = [];
    const sellerSub = sellerPool.subscribe([{ kinds: [1059], '#p': [seller.pubkey] }], {
      onEvent: (ev) => receivedBySeller.push(ev),
    });
    await new Promise((r) => setTimeout(r, 150));

    const orderRumor = buildOrderCreateRumor({
      orderId: 'ord-chaos-1',
      sellerPubkey: seller.pubkey,
      listingCoord: `30402:${seller.pubkey}:chaos-pen`,
      listingTitle: 'Chaos-Tested Pen',
      amountStr: '500',
    });
    const { wrap } = await wrapNip17(orderRumor, buyer, seller.pubkey);
    await buyerPool.publish(wrap);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(receivedBySeller.length, 1, 'Seller received encrypted order via Go relay while Node relay silently dropped it');
    const unwrapped = await unwrapNip17(receivedBySeller[0], seller);
    assert.equal(unwrapped.rumor.pubkey, buyer.pubkey);
    sellerSub.close();

    // 6. Restore Node relay, wait for the 1s flood-limiter window to reset, then KILL Go relay mid-order -> PAID reaches buyer via Node relay!
    await setChaos(nodeRelay.info.http, { dropPublishes: false });
    await new Promise((r) => setTimeout(r, 1100));
    goRelay.child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));

    const receivedByBuyer = [];
    const buyerSub = buyerPool.subscribe([{ kinds: [1059], '#p': [buyer.pubkey] }], {
      onEvent: (ev) => receivedByBuyer.push(ev),
    });
    await new Promise((r) => setTimeout(r, 150));

    const paidRumor = buildOrderActionRumor({
      orderId: 'ord-chaos-1',
      peerPubkey: buyer.pubkey,
      action: 'payment_verified',
      gammaStatus: 'confirmed',
    });
    const { wrap: paidWrap } = await wrapNip17(paidRumor, seller, buyer.pubkey);
    const pubPaid = await sellerPool.publish(paidWrap);
    assert.equal(pubPaid.ok, true, 'Surviving Node relay accepted payment_verified after Go relay was killed');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(receivedByBuyer.length, 1, 'Buyer received PAID confirmation seamlessly after mid-order relay kill');
    buyerSub.close();
  } finally {
    sellerPool.closeAll();
    buyerPool.closeAll();
    try { goRelay.child.kill('SIGKILL'); } catch { /* already killed */ }
    try { nodeRelay.child.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpBin); } catch { /* ignore */ }
  }
});
