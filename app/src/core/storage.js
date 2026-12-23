// Versioned local storage (IndexedDB in browser, in-memory Map fallback in Node tests).
// Guarantees forward-safe schema migrations so updates never lose keys or break open orders.

export const SCHEMA_VERSION = 2;
const DB_NAME = 'freeman_market_nostr';
const STORE_KV = 'kv';

/**
 * Pure migration function tested directly in unit tests: upgrades stored state snapshots
 * from schema v1 (initial pilot shape) to v2 without dropping keys, open orders, or drafts.
 */
export function migrateSnapshot(raw) {
  if (!raw || typeof raw !== 'object') {
    return { schemaVersion: SCHEMA_VERSION, identities: [], orders: {}, listings: {}, settings: {} };
  }
  const out = structuredClone(raw);
  const from = Number(out.schemaVersion || 1);
  if (from < 2) {
    // v1 stored a single `identity` object; v2 stores `identities[]` + `activeIdentityId`
    if (out.identity && !Array.isArray(out.identities)) {
      const id = out.identity.pubkey || 'default';
      out.identities = [{ ...out.identity, id }];
      out.activeIdentityId = id;
      delete out.identity;
    }
    if (!Array.isArray(out.identities)) out.identities = [];
    // v1 stored `orders` as array or map without `appliedEventIds`
    if (Array.isArray(out.orders)) {
      const map = {};
      for (const o of out.orders) {
        if (o && o.id) map[o.id] = { ...o, appliedEventIds: o.appliedEventIds || [] };
      }
      out.orders = map;
    } else if (out.orders && typeof out.orders === 'object') {
      for (const k of Object.keys(out.orders)) {
        out.orders[k].appliedEventIds = out.orders[k].appliedEventIds || [];
      }
    } else {
      out.orders = {};
    }
    out.settings = out.settings || {};
    out.settings.moderationLists = out.settings.moderationLists || [];
    out.settings.minPow = Number(out.settings.minPow || 0);
    out.schemaVersion = 2;
  }
  return out;
}

class MemoryStore {
  constructor() { this.map = new Map(); }
  async get(key) { return this.map.has(key) ? structuredClone(this.map.get(key)) : null; }
  async set(key, value) { this.map.set(key, structuredClone(value)); }
  async del(key) { this.map.delete(key); }
  async keys() { return [...this.map.keys()]; }
  async clear() { this.map.clear(); }
}

class IDBStore {
  constructor() { this.dbPromise = null; }
  open() {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, SCHEMA_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
    return this.dbPromise;
  }
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readonly');
      const req = tx.objectStore(STORE_KV).get(key);
      req.onsuccess = () => resolve(req.result === undefined ? null : req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async set(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async del(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async keys() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readonly');
      const req = tx.objectStore(STORE_KV).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }
  async clear() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

export function createStore() {
  if (typeof indexedDB !== 'undefined') return new IDBStore();
  return new MemoryStore();
}

export async function requestPersistentStorage() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      if (await navigator.storage.persisted()) return true;
      return await navigator.storage.persist();
    }
  } catch { /* ignore */ }
  return false;
}
