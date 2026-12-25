// The seller's side of a sale with a connected wallet, one unlucky moment at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Till, SALE } from '../../src/domain/till.js';

const tick = () => new Promise((r) => { setImmediate(r); });

test('money that arrives while the wallet is already being asked still turns the sale paid', async () => {
  const asked = []; // each question to the wallet, answered by hand
  const paid = [];
  const till = new Till({
    store: { get: async () => null, set: async () => {} }, getSigner: () => null, onPaid: (s) => paid.push(s.id),
    getWallet: () => ({ kind: 'nwc', nwc: { lookupInvoice: () => new Promise((answer) => { asked.push(answer); }) } }),
  });
  const id = 'a'.repeat(64);
  const sale = { id, state: SALE.WAITING, source: 'nwc', sats: '500', createdAt: till.now(), expiresAt: till.now() + 600, invoice: '', verifyUrl: '', coord: `30402:${'b'.repeat(64)}:pen` };
  till.sales.set(id, sale);

  till.tick();
  assert.equal(asked.length, 1);
  till.hint(id); // the wallet says "money came" before its answer to the question is back
  asked[0]({ status: 'waiting', settled: false }); // and that answer was already on its way
  await tick();
  till.tick();
  await tick();
  assert.equal(asked.length, 2, 'it asks again right away');
  asked[1]({ status: 'paid', settled: true });
  await tick();
  assert.deepEqual([sale.state, paid], [SALE.PAID, [id]]);
  till.stop();
});
