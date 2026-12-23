// NIP-49 through a worker where there is one, directly where there isn't (tests, old browsers).
import { nip49EncryptKey, nip49DecryptKey } from './crypto.js';

function run(op, key, password) {
  const direct = () => (op === 'lock' ? nip49EncryptKey(key, password) : nip49DecryptKey(key, password));
  if (typeof Worker === 'undefined' || typeof document === 'undefined') return Promise.resolve().then(direct);
  return new Promise((resolve, reject) => {
    let w;
    try { w = new Worker(new URL('./backup-worker.js', document.baseURI)); } catch { resolve(direct()); return; }
    w.onmessage = ({ data }) => { w.terminate(); if (data.error) reject(new Error(data.error)); else resolve(data.ok); };
    w.onerror = () => { w.terminate(); try { resolve(direct()); } catch (err) { reject(err); } };
    w.postMessage({ op, key, password });
  });
}

export const lockKey = (sk, password) => run('lock', sk, password);
export const openBackup = (text, password) => run('open', String(text).trim(), password);
