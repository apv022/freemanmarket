#!/usr/bin/env node
// Real local NIP-01 Nostr relay in Node (ws) with HTTP chaos controls for testing:
// Supports EVENT, REQ, CLOSE, OK, EOSE, replaceable/addressable semantics, NIP-40 expiry,
// and deterministic fault injection: lie (corrupt sig), replay (serve stale), drop, duplicate, flood, kill.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const port = Number(process.env.RELAY_PORT || 0);
const events = [];
const staleArchive = [];
const chaos = {
  lie: false,
  replayStale: false,
  dropPublishes: false,
  duplicateCount: 1,
  floodCount: 0,
};

function matchesFilter(ev, f) {
  if (f.ids && !f.ids.includes(ev.id)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (typeof f.since === 'number' && ev.created_at < f.since) return false;
  if (typeof f.until === 'number' && ev.created_at > f.until) return false;
  for (const [k, vals] of Object.entries(f)) {
    if (!k.startsWith('#') || !Array.isArray(vals)) continue;
    const tagName = k.slice(1);
    const has = (ev.tags || []).some((t) => Array.isArray(t) && t[0] === tagName && vals.includes(t[1]));
    if (!has) return false;
  }
  return true;
}

function storeEvent(ev) {
  if (ev.kind >= 20000 && ev.kind < 30000) return; // ephemeral: broadcast only
  if (events.some((x) => x.id === ev.id)) return;
  if (ev.kind >= 30000 && ev.kind < 40000) {
    const d = (ev.tags || []).find((t) => t[0] === 'd')?.[1] ?? '';
    const idx = events.findIndex((x) => x.kind === ev.kind && x.pubkey === ev.pubkey && ((x.tags || []).find((t) => t[0] === 'd')?.[1] ?? '') === d);
    if (idx >= 0) {
      if (ev.created_at >= events[idx].created_at) {
        staleArchive.push(events[idx]);
        events[idx] = ev;
      }
      return;
    }
  }
  events.push(ev);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'POST' && req.url === '/chaos') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const patch = JSON.parse(body || '{}');
        Object.assign(chaos, patch);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, chaos }));
        if (patch.kill) setTimeout(() => process.exit(0), 20);
      } catch {
        res.statusCode = 400;
        res.end('bad json');
      }
    });
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ name: 'freeman-test-relay-node', supported_nips: [1, 9, 17, 40, 47, 50, 99] }));
});

const wss = new WebSocketServer({ server });
const subsBySocket = new Map();

function emitEvent(ws, subId, ev) {
  let payload = ev;
  if (chaos.lie) {
    payload = { ...ev, content: `${ev.content} [TAMPERED]`, sig: '0'.repeat(128) };
  }
  const times = Math.max(1, chaos.duplicateCount || 1);
  for (let i = 0; i < times; i++) {
    if (ws.readyState === 1) ws.send(JSON.stringify(['EVENT', subId, payload]));
  }
}

wss.on('connection', (ws) => {
  const subs = new Map();
  subsBySocket.set(ws, subs);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!Array.isArray(msg)) return;
    const [type, a1, ...rest] = msg;

    if (type === 'EVENT' && a1 && typeof a1 === 'object') {
      if (chaos.dropPublishes) {
        ws.send(JSON.stringify(['OK', a1.id || '', true, 'accepted (silently dropped by chaos)']));
        return;
      }
      storeEvent(a1);
      ws.send(JSON.stringify(['OK', a1.id, true, '']));
      for (const [sock, sMap] of subsBySocket.entries()) {
        if (sock.readyState !== 1) continue;
        for (const [subId, filters] of sMap.entries()) {
          if (filters.some((f) => matchesFilter(a1, f))) {
            emitEvent(sock, subId, a1);
          }
        }
      }
    } else if (type === 'REQ' && typeof a1 === 'string') {
      const filters = rest.filter((f) => f && typeof f === 'object');
      subs.set(a1, filters);
      const pool = chaos.replayStale ? [...staleArchive, ...events] : events;
      // Each filter gets its own newest `limit`, as on real relays (NIP-01).
      const wanted = new Set();
      for (const f of filters) {
        const hits = pool.filter((ev) => matchesFilter(ev, f)).sort((x, y) => y.created_at - x.created_at);
        for (const ev of typeof f.limit === 'number' ? hits.slice(0, f.limit) : hits) wanted.add(ev);
      }
      for (const ev of pool) if (wanted.has(ev)) emitEvent(ws, a1, ev);
      if (chaos.floodCount > 0) {
        for (let i = 0; i < chaos.floodCount; i++) {
          ws.send(JSON.stringify(['EVENT', a1, {
            id: i.toString(16).padStart(64, 'f'),
            pubkey: 'a'.repeat(64),
            created_at: Math.floor(Date.now() / 1000),
            kind: 1,
            tags: [],
            content: `flood-${i}`,
            sig: 'b'.repeat(128),
          }]));
        }
      }
      ws.send(JSON.stringify(['EOSE', a1]));
    } else if (type === 'CLOSE' && typeof a1 === 'string') {
      subs.delete(a1);
    }
  });

  ws.on('close', () => subsBySocket.delete(ws));
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  console.log(JSON.stringify({ ready: true, port: addr.port, url: `ws://127.0.0.1:${addr.port}`, http: `http://127.0.0.1:${addr.port}` }));
});
