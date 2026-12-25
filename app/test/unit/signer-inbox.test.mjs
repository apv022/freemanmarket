// An account whose key is in a signer app: how long the page waits for a person, and how often it asks about a message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../../src/domain/inbox.js';
import { createStore } from '../../src/core/storage.js';
import { Nip46Signer, createNip07Signer, watchApprovals, stopWaitingForSigner } from '../../src/domain/identity.js';
import { generateSecretKey, getPublicKey, finalizeEvent, nip44Encrypt, nip44Decrypt, bytesToHex } from '../../src/core/crypto.js';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A signer on the other side of a pretend relay. `answer` gets the request and may take its time. */
function pair(answer) {
  const sk = generateSecretKey();
  const app = generateSecretKey();
  const pool = {
    subscribe(_f, { onEvent }) { this.hear = onEvent; return { close() {} }; },
    async publish(ev) {
      const req = JSON.parse(nip44Decrypt(ev.content, app, ev.pubkey));
      Promise.resolve(answer(req)).then((res) => res && this.hear(finalizeEvent({ kind: 24133, created_at: 1, tags: [], content: nip44Encrypt(JSON.stringify({ id: req.id, ...res }), app, ev.pubkey) }, app)));
      return { ok: true };
    },
  };
  return new Nip46Signer({ clientSkHex: bytesToHex(sk), remotePubkey: getPublicKey(app), relays: ['wss://x'], pool });
}

test('a request a person has to answer shows as waiting, and they can stop', async () => {
  const seen = [];
  watchApprovals((n) => seen.push(n));
  const s = pair(() => null);
  const asked = s.nip44Encrypt('ab'.repeat(32), 'hi');
  await tick(1600);
  assert.deepEqual(seen, [1]);
  stopWaitingForSigner();
  await assert.rejects(asked, /^Error: SIGNER_LOST: No answer/);
  assert.deepEqual(seen, [1, 0]);
  assert.equal(s.pending.size, 0);
  watchApprovals(() => {});
});

test('a no is said in words, and a refusal says what the app said', async () => {
  await assert.rejects(pair(() => ({ result: '', error: 'denied' })).nip44Decrypt('ab'.repeat(32), 'x'), (e) => e.message === 'SIGNATURE_REJECTED: You said no in your signer app.' && e.signer === 'denied');
  await assert.rejects(pair(() => ({ error: 'unsupported' })).nip44Decrypt('ab'.repeat(32), 'x'), /won’t do that \(unsupported\)/);
});

test('each message is asked about once, a few at a time, and not again after a reload', async () => {
  const store = createStore();
  const box = new Inbox(store);
  await box.load();
  let open = 0;
  let most = 0;
  const asked = [];
  const read = [];
  const take = (b, id) => b.take({ id }, 'me', async () => {
    asked.push(id); open += 1; most = Math.max(most, open); await tick(); open -= 1;
    if (id === 'w3') throw Object.assign(new Error('SIGNATURE_REJECTED: x'), { signer: 'not an order' });
    if (id === 'w4') throw Object.assign(new Error('SIGNATURE_REJECTED: x'), { signer: 'denied' });
    return id;
  }, async (x) => read.push(x));
  for (let i = 0; i < 9; i++) { take(box, `w${i}`); take(box, `w${i}`); }
  await tick(80);
  assert.equal(asked.length, 9);
  assert.ok(most <= 4, `${most} at once`);
  assert.deepEqual(read.sort(), ['w0', 'w1', 'w2', 'w5', 'w6', 'w7', 'w8']);
  take(box, 'w4');
  await tick(20);
  assert.equal(asked.length, 9, 'a no was asked about again');

  const later = new Inbox(store); // a reload
  await later.load();
  for (let i = 0; i < 9; i++) take(later, `w${i}`);
  await tick(20);
  assert.deepEqual(asked.slice(9), ['w4'], 'only the one somebody said no to may come back');
  await later.forget('me');
  assert.deepEqual(await store.get('inbox_done_v1'), []);
});

test('nobody answering stops the questions until they are back, and none is lost', async () => {
  const box = new Inbox(createStore());
  let there = false;
  let asked = 0;
  const read = [];
  for (let i = 0; i < 12; i++) box.take({ id: `w${i}` }, 'me', async () => { asked += 1; await tick(); if (!there) throw new Error('SIGNER_LOST: x'); return i; }, async (x) => read.push(x));
  await tick(60);
  assert.equal(asked, 4);
  there = true;
  box.resume();
  await tick(120);
  assert.equal(read.length, 12);
});

test('a browser signer’s no counts like a signer app’s: only "not an order" is for good', async () => {
  let code;
  globalThis.window = { nostr: { nip44: { decrypt: async () => { throw Object.assign(new Error('words'), code && { code }); } } } };
  try {
    const said = async (c) => { code = c; try { await createNip07Signer().nip44Decrypt('ab'.repeat(32), 'x'); return 'read'; } catch (e) { return e.signer || e.message; } };
    assert.equal(await said('not_an_order'), 'not an order');
    assert.equal(await said('denied'), 'no');
    assert.equal(await said(undefined), 'no'); // other extensions
    for (const c of ['away', 'busy', 'expired', 'unavailable']) assert.equal(await said(c), 'SIGNER_LOST: words');
    window.nostr = {};
    assert.equal(await said(), 'no');
  } finally { delete globalThis.window; }
});
