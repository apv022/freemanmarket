// Locking a backup is slow on purpose, and on a phone whose browser has no JIT (Vanadium on GrapheneOS)
// it takes the better part of a minute. Off the main thread, so the counter and its sales keep running.
import { nip49EncryptKey, nip49DecryptKey } from './core/crypto.js';

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ ok: data.op === 'lock' ? nip49EncryptKey(data.key, data.password) : nip49DecryptKey(data.key, data.password) });
  } catch (err) {
    self.postMessage({ error: err?.message || 'failed' });
  }
};
