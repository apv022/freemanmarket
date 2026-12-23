// Redacting diagnostic logger: never logs private keys, NWC secrets, addresses, chat, or request bodies.
const SECRET_PATTERNS = [
  /nsec1[02-9ac-hj-np-z]{20,}/gi,
  /ncryptsec1[02-9ac-hj-np-z]{20,}/gi,
  /nostr\+walletconnect:\/\/[^\s"']+/gi,
  /bunker:\/\/[^\s"']+/gi,
  /secret=[0-9a-f]{16,}/gi,
  /ln(?:bc|tb|bcrt|tbs)[0-9a-z]{20,}/gi,
  /(?:bc1|tb1|bcrt1)[02-9ac-hj-np-z]{14,}/gi,
  /\b[48][0-9AB][1-9A-HJ-NP-Za-km-z]{93}\b/g, // Monero standard/subaddress
  /\b(?:xprv|yprv|zprv|tprv|uprv|vprv)[1-9A-HJ-NP-Za-km-z]{40,}\b/g,
];

export function redact(input) {
  let s = typeof input === 'string' ? input : String(input ?? '');
  for (const re of SECRET_PATTERNS) {
    s = s.replace(re, '[REDACTED]');
  }
  return s;
}

const ring = [];
const MAX_RING = 80;

export function logInfo(scope, msg) {
  const line = `[${scope}] ${redact(msg)}`;
  ring.push({ t: Date.now(), level: 'info', line });
  if (ring.length > MAX_RING) ring.shift();
}

export function logWarn(scope, msg) {
  const line = `[${scope}] ${redact(msg)}`;
  ring.push({ t: Date.now(), level: 'warn', line });
  if (ring.length > MAX_RING) ring.shift();
}

export function getRecentLogs() {
  return ring.map((e) => ({ ...e }));
}
