// A wallet server with no money behind it: Lightning addresses for several people, invoices that decode, and an
// answer about whether each was paid (LUD-06, LUD-16, LUD-21). For order tests, where real nodes add nothing.
import http from 'node:http';
import crypto from 'node:crypto';
import { bech32 } from '@scure/base';

const words = (n, len) => Array.from({ length: len }, (_, i) => (n >> (5 * (len - 1 - i))) & 31);
function toWords(bytes) {
  const out = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); } acc &= (1 << bits) - 1; }
  if (bits) out.push((acc << (5 - bits)) & 31);
  return out;
}
const field = (type, data) => [type, ...words(data.length, 2), ...data];
const sha = (x) => crypto.createHash('sha256').update(x).digest();

export function fakeInvoice({ sats, hash, descriptionHash = null, at = Math.floor(Date.now() / 1000), expiry = 600 }) {
  const all = [...words(at, 7), ...field(1, toWords(hash)), ...(descriptionHash ? field(23, toWords(descriptionHash)) : field(13, toWords(Buffer.from('test')))), ...field(6, words(expiry, 3)), ...new Array(104).fill(0)];
  return bech32.encode(`lnbcrt${BigInt(sats) * 10n}n`, all, 4000);
}

export async function startFakeWallet() {
  const made = new Map(); // payment hash -> { pr, preimage, paid, who, sats }
  const self = { made, expiry: 600, down: false, noHash: false };
  const server = http.createServer((req, res) => {
    if (self.down) { req.socket.destroy(); return; }
    const url = new URL(req.url, `http://${req.headers.host}`);
    const send = (o) => res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }).end(JSON.stringify(o));
    const [, a, b, c] = url.pathname.split('/');
    const meta = (who) => JSON.stringify([['text/identifier', `${who}@${url.host}`], ['text/plain', `Pay ${who}`]]);
    if (a === '.well-known') { send({ tag: 'payRequest', callback: `${url.origin}/pay/${c}`, minSendable: 1000, maxSendable: 4e12, metadata: meta(c) }); return; }
    if (a === 'pay') {
      const preimage = crypto.randomBytes(32);
      const hash = sha(preimage);
      const sats = Number(url.searchParams.get('amount')) / 1000;
      const pr = fakeInvoice({ sats, hash, descriptionHash: self.noHash ? null : sha(meta(b)), expiry: self.expiry });
      made.set(hash.toString('hex'), { pr, preimage: preimage.toString('hex'), paid: false, who: b, sats });
      send({ pr, routes: [], verify: `${url.origin}/verify/${hash.toString('hex')}` });
      return;
    }
    const inv = a === 'verify' && made.get(b);
    if (inv) { send({ status: 'OK', settled: inv.paid, preimage: inv.paid ? inv.preimage : null, pr: inv.pr }); return; }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${server.address().port}`;
  self.address = (who) => `${who}@${host}`;
  /** Pay an invoice, the way a buyer's wallet would. */
  self.pay = (pr) => { const x = [...made.values()].find((i) => i.pr === pr); if (!x) throw new Error('no such invoice'); x.paid = true; return x; };
  self.stop = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return self;
}
