import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generateSecretKey, finalizeEvent } from 'nostr-tools/pure';
import { cleanVideo } from '../../src/domain/video.js';
import { uploadToBlossom } from '../../src/domain/media.js';
import { buildListingEventTemplate, buildListingEditTemplate, parseListingEvent } from '../../src/domain/listing.js';

const clip = () => new Uint8Array(fs.readFileSync(new URL('../phones/clip.mp4', import.meta.url)));
const has = (bytes, s) => Buffer.from(bytes).includes(s);
const sk = generateSecretKey();
const signer = { canSign: true, signEvent: async (e) => finalizeEvent(e, sk) };
const sha = 'ab'.repeat(32);
const parsed = (t) => parseListingEvent(finalizeEvent(t, sk));
const item = { title: 'Bike', price: '100', delivery: 'pickup', category: 'other', condition: 'good', quantity: 1 };

test('a video keeps its picture and sound and loses where and when it was filmed', () => {
  const before = clip();
  assert.ok(has(before, '49.1234') && has(before, 'SECRETSPOT') && has(before, 'SECRETTRACK'), 'the test clip should say where it was filmed');
  const after = clip();
  const info = cleanVideo(after);
  assert.deepEqual([info.mime, info.width, info.height, Math.round(info.seconds), info.hevc], ['video/mp4', 240, 320, 2, false]);
  for (const s of ['49.1234', 'SECRETSPOT', 'SECRETTRACK', 'udta', 'ISO6709']) assert.ok(!has(after, s), `${s} is still there`);
  assert.equal(after.length, before.length);
  cleanVideo(after); // and what comes out is still a whole file
  if (process.env.KEEP_CLIP) fs.writeFileSync(process.env.KEEP_CLIP, after);
});

test('a file that can’t be read all the way through is refused, not sent as it is', () => {
  const whole = clip();
  for (const cut of [10, 100, Math.floor(whole.length / 2), whole.length - 5]) assert.throws(() => cleanVideo(whole.slice(0, cut)), /unreadable|kind/);
  assert.throws(() => cleanVideo(new TextEncoder().encode('RIFF....WEBPVP8 and some more bytes')), /kind/);
  // Damaged at random: either refused or clean, never a crash and never a leak.
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 400; i++) {
    const b = clip();
    for (let k = 0; k < 4; k++) b[rnd(b.length)] = rnd(256);
    try { cleanVideo(b); } catch (err) { assert.ok(['unreadable', 'kind'].includes(err.message), err.stack); continue; }
    assert.ok(!has(b, 'SECRETSPOT') || !has(b, 'udta'));
  }
});

test('an upload that one server refuses in one spelling goes through in the other, on one signature', async () => {
  let signed = 0;
  const counting = { ...signer, signEvent: (e) => { signed += 1; return signer.signEvent(e); } };
  const seen = [];
  // The way Primal reads it: ordinary base64, padded. And a strict one that wants BUD-11's own spelling.
  const fetchImpl = async (url, { headers }) => {
    const token = headers.Authorization.slice(6);
    const host = new URL(url).hostname;
    seen.push(host);
    const plain = token.length % 4 === 0 && !/[-_]/.test(token);
    const fine = host === 'ordinary.example' ? plain : /^[\w-]+$/.test(token);
    if (!fine) return { ok: false, status: 400 };
    const ev = JSON.parse(Buffer.from(token, 'base64url').toString());
    assert.ok(ev.tags.some((x) => x[0] === 'server' && x[1] === host) && ev.tags.some((x) => x[0] === 'x' && x[1] === sha));
    return { ok: true, status: 200, json: async () => ({ sha256: sha, url: `https://${host}/${sha}.jpg` }) };
  };
  const shot = { bytes: new Uint8Array(20000), mime: 'image/jpeg', sha256: sha };
  const up = await uploadToBlossom(shot, counting, ['https://ordinary.example', 'https://strict.example'], { fetchImpl });
  assert.equal(up.url, `https://ordinary.example/${sha}.jpg`);
  assert.deepEqual(up.fallbacks, [`https://strict.example/${sha}.jpg`]);
  assert.equal(signed, 1);
});

test('one server hanging or down costs nothing, and a third steps in', async () => {
  const answer = (url) => ({ ok: true, status: 200, json: async () => ({ sha256: sha, url: `https://${new URL(url).hostname}/x.jpg` }) });
  const shot = { bytes: new Uint8Array(20000), mime: 'image/jpeg', sha256: sha };
  const all = ['https://a.example', 'https://b.example', 'https://c.example'];
  const hung = await uploadToBlossom(shot, signer, all, { timeoutMs: 60, fetchImpl: (u) => (u.includes('a.example') ? new Promise(() => {}) : answer(u)) });
  assert.equal(hung.url, 'https://b.example/x.jpg');
  const down = await uploadToBlossom(shot, signer, all, { fetchImpl: async (u) => (u.includes('a.example') ? { ok: false, status: 503 } : answer(u)) });
  assert.deepEqual([down.url, ...down.fallbacks], ['https://b.example/x.jpg', 'https://c.example/x.jpg']);
  await assert.rejects(uploadToBlossom(shot, signer, all, { fetchImpl: async () => ({ ok: false, status: 503 }) }));
});

test('a video sits beside the photos, where other shops won’t draw it as a broken picture', () => {
  const video = { url: 'https://v.example/a.mp4', mime: 'video/mp4', sha256: sha, dimensions: '240x320', poster: 'https://v.example/p.jpg' };
  const t = buildListingEventTemplate({ ...item, images: [{ url: 'https://v.example/1.jpg', sha256: sha }], videos: [video] });
  assert.deepEqual(t.tags.filter((x) => x[0] === 'image').map((x) => x[1]), ['https://v.example/1.jpg']);
  const l = parsed(t);
  assert.equal(l.images.length, 1);
  assert.deepEqual(l.videos, [{ ...video, fallbacks: [] }]);
  // An edit that touches nothing keeps it, as does one that adds a photo. Taking it out takes it out.
  assert.deepEqual(parsed(buildListingEditTemplate(l, { ...item, title: 'Red bike' })).videos, l.videos);
  const more = parsed(buildListingEditTemplate(l, { ...item, images: [...l.images, { url: 'https://v.example/2.jpg' }], videos: l.videos }));
  assert.deepEqual([more.images.length, more.videos], [2, l.videos]);
  assert.equal(parsed(buildListingEditTemplate(l, { ...item, images: l.images, videos: [] })).videos.length, 0);
});

test('a video another shop put among the photos plays as one', () => {
  const t = buildListingEventTemplate(item);
  t.tags.push(['image', 'https://v.example/a.mp4'], ['image', 'https://v.example/a.jpg'], ['imeta', 'url javascript:alert(1)', 'm video/mp4']);
  const l = parsed(t);
  assert.deepEqual([l.videos.map((v) => v.url), l.images.map((i) => i.url)], [['https://v.example/a.mp4'], ['https://v.example/a.jpg']]);
});
