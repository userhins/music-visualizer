// db.js — IndexedDB 轻封装（歌曲元数据 / 封面 / 歌词 / 歌单 / 键值）

const DB_NAME = 'dhh-pwa';
const DB_VER = 2;
const STORES = {
  songs: { keyPath: 'id' },
  covers: { keyPath: 'id' },
  lyrics: { keyPath: 'id' },
  playlists: { keyPath: 'id' },
  files: { keyPath: 'id' },
  kv: { keyPath: 'k' },
};

let _openP = null;

export function openDB() {
  if (_openP) return _openP;
  _openP = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VER);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, opt] of Object.entries(STORES)) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, opt);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
  return _openP;
}

function reqP(req) {
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

export async function dbGet(store, key) {
  const db = await openDB();
  return reqP(db.transaction(store).objectStore(store).get(key));
}

export async function dbPut(store, val) {
  const db = await openDB();
  return reqP(db.transaction(store, 'readwrite').objectStore(store).put(val));
}

export async function dbDel(store, key) {
  const db = await openDB();
  return reqP(db.transaction(store, 'readwrite').objectStore(store).delete(key));
}

export async function dbGetAll(store) {
  const db = await openDB();
  return reqP(db.transaction(store).objectStore(store).getAll());
}

export async function dbClear(store) {
  const db = await openDB();
  return reqP(db.transaction(store, 'readwrite').objectStore(store).clear());
}

export async function dbBulkPut(store, items) {
  if (!items || !items.length) return;
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (const it of items) os.put(it);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error('aborted'));
  });
}

export async function kvGet(k, fallback) {
  try {
    const rec = await dbGet('kv', k);
    return rec === undefined ? fallback : rec.v;
  } catch (e) {
    return fallback;
  }
}

export async function kvSet(k, v) {
  try {
    return await dbPut('kv', { k, v });
  } catch (e) {
    return undefined;
  }
}

export async function dbBulkDel(store, keys) {
  if (!keys || !keys.length) return;
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (const k of keys) os.delete(k);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error('aborted'));
  });
}

export async function dbWipeAll() {
  const db = await openDB();
  const names = Object.keys(STORES);
  return new Promise((res, rej) => {
    const tx = db.transaction(names, 'readwrite');
    for (const n of names) tx.objectStore(n).clear();
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}
