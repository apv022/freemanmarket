// BOLT-11 Lightning invoice decoder (pure Bech32 via @scure/base, BigInt msats).
// Used by both seller and buyer to verify exact amount, network, payment_hash, and expiry
// before showing Pay or accepting settlement.
import { bech32 } from '@scure/base';

const MULTIPLIERS_MSAT = {
  '': 100_000_000_000n,  // 1 BTC = 100,000,000,000 msat
  m: 100_000_000n,       // milli-BTC
  u: 100_000n,           // micro-BTC (100 sats)
  n: 100n,               // nano-BTC (0.1 sat = 100 msat)
  p: 1n,                 // pico-BTC (0.1 msat; must be multiple of 10 for whole msat)
};

function wordsToInt(words) {
  let n = 0n;
  for (const w of words) n = (n << 5n) | BigInt(w);
  return n;
}

function wordsToBytes(words) {
  // BOLT11 tagged fields pad to byte boundary without strict zero-bit rejection
  let acc = 0;
  let bits = 0;
  const out = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Decode a BOLT11 invoice string (with optional `lightning:` prefix).
 * Returns { network, amountMsat, amountSats, timestamp, expiry, expiresAt, paymentHash, description, descriptionHash, raw }.
 */
export function decodeBolt11(input) {
  if (typeof input !== 'string') throw new Error('Invoice must be a string');
  const cleaned = input.trim().replace(/^lightning:/i, '');
  if (!cleaned) throw new Error('Empty invoice');
  const lower = cleaned.toLowerCase();
  if (cleaned !== lower && cleaned !== cleaned.toUpperCase()) {
    throw new Error('Mixed-case BOLT11 invoice is invalid');
  }
  const { prefix, words } = bech32.decode(lower, 2000);
  if (!prefix.startsWith('ln')) throw new Error('Not a Lightning invoice (missing ln prefix)');

  // Longest matching network prefix first: bcrt before bc, tbs before tb
  let network = '';
  let rest = '';
  for (const net of ['bcrt', 'tbs', 'bc', 'tb']) {
    if (prefix.startsWith('ln' + net)) {
      network = net;
      rest = prefix.slice(2 + net.length);
      break;
    }
  }
  if (!network) throw new Error(`Unsupported BOLT11 network in prefix: ${prefix}`);

  let amountMsat = null;
  if (rest.length > 0) {
    const m = /^([0-9]+)([munp]?)$/.exec(rest);
    if (!m) throw new Error('Invalid BOLT11 amount encoding');
    const num = BigInt(m[1]);
    const unit = m[2];
    if (unit === 'p') {
      if (num % 10n !== 0n) throw new Error('Sub-millisatoshi amount not supported');
      amountMsat = num / 10n;
    } else {
      amountMsat = num * MULTIPLIERS_MSAT[unit];
    }
  }

  // Last 104 5-bit words are the 65-byte recoverable signature (520 bits = 104 * 5)
  if (words.length < 7 + 104) throw new Error('BOLT11 invoice too short');
  const timestamp = Number(wordsToInt(words.slice(0, 7)));
  const dataWords = words.slice(7, words.length - 104);

  let paymentHash = null;
  let description = null;
  let descriptionHash = null;
  let expiry = 3600; // BOLT11 default expiry = 3600s

  let i = 0;
  while (i + 3 <= dataWords.length) {
    const type = dataWords[i];
    const len = (dataWords[i + 1] << 5) | dataWords[i + 2];
    const fieldWords = dataWords.slice(i + 3, i + 3 + len);
    i += 3 + len;
    if (fieldWords.length !== len) break;

    if (type === 1 && len === 52) {
      // 'p' payment hash (256 bits -> 52 5-bit words -> first 32 bytes)
      paymentHash = bytesToHex(wordsToBytes(fieldWords).slice(0, 32));
    } else if (type === 13) {
      // 'd' UTF-8 description
      description = new TextDecoder().decode(wordsToBytes(fieldWords));
    } else if (type === 23 && len === 52) {
      // 'h' description hash
      descriptionHash = bytesToHex(wordsToBytes(fieldWords).slice(0, 32));
    } else if (type === 6) {
      // 'x' expiry in seconds
      expiry = Number(wordsToInt(fieldWords));
    }
  }

  if (!paymentHash) throw new Error('BOLT11 invoice missing payment hash');

  return {
    network,
    amountMsat,
    amountSats: amountMsat === null ? null : amountMsat / 1000n,
    timestamp,
    expiry,
    expiresAt: timestamp + expiry,
    paymentHash,
    description,
    descriptionHash,
    raw: lower,
  };
}

export function isBolt11Expired(decoded, nowSec = Math.floor(Date.now() / 1000)) {
  return nowSec >= decoded.expiresAt;
}
