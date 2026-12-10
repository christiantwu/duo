// What this device keeps for itself, so the list can be read (and changed) with no connection:
// a small key-value store and a queue of changes waiting to be sent. Both live in the browser's
// own database (IndexedDB). The real list and the sample list are kept apart.
//
// Every function here fails soft: in a browser that refuses storage (some private windows) the
// app still works, it just cannot work offline.
const isDemo = location.pathname.startsWith('/demo/');
export const DB_NAME = isDemo ? 'todo-demo' : 'todo';

let opening = null;
function open() {
  opening ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

function run(store, mode, work) {
  return open().then((db) => {
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(store, mode);
        const request = work(tx.objectStore(store));
        tx.oncomplete = () => resolve(request?.result ?? null);
        tx.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  });
}

export const kvGet = (key) => run('kv', 'readonly', (store) => store.get(key));
export const kvSet = (key, value) => run('kv', 'readwrite', (store) => store.put(value, key));
export const kvDel = (key) => run('kv', 'readwrite', (store) => store.delete(key));

/** Changes waiting to be sent, oldest first. Each is { seq, id, at, method, path, body, ... }. */
export const outboxAll = () => run('outbox', 'readonly', (store) => store.getAll()).then((list) => list ?? []);
export const outboxAdd = (op) => run('outbox', 'readwrite', (store) => store.add(op));
export const outboxPut = (op) => run('outbox', 'readwrite', (store) => store.put(op));
export const outboxRemove = (seqs) => run('outbox', 'readwrite', (store) => { for (const seq of seqs) store.delete(seq); return null; });
