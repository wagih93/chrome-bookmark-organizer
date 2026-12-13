const DB_NAME = "bookmark-organizer";
const DB_VERSION = 1;
const STORE_NAMES = ["plans", "classifications", "backups", "suggestions"];

function hasIndexedDb() {
  return typeof indexedDB !== "undefined" && indexedDB !== null;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionToPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(null);
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

export async function openDb() {
  if (!hasIndexedDb()) {
    return null;
  }
  try {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const storeName of STORE_NAMES) {
        if (!db.objectStoreNames.contains(storeName)) {
          if (storeName === "classifications") {
            db.createObjectStore(storeName, { keyPath: "key" });
          } else if (storeName === "backups" || storeName === "suggestions") {
            db.createObjectStore(storeName, { keyPath: "id" });
          } else {
            db.createObjectStore(storeName);
          }
        }
      }
    };
    return await requestToPromise(request);
  } catch {
    return null;
  }
}

function storeTransaction(db, storeName, mode = "readonly") {
  if (!db.objectStoreNames.contains(storeName)) {
    return null;
  }
  const tx = db.transaction(storeName, mode);
  return { tx, store: tx.objectStore(storeName) };
}

export async function transaction(storeName, mode, callback) {
  const db = await openDb();
  if (!db) {
    return null;
  }
  try {
    const scoped = storeTransaction(db, storeName, mode);
    if (!scoped) {
      return null;
    }
    const result = await callback(scoped.store, scoped.tx);
    await transactionToPromise(scoped.tx);
    return result;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function get(storeName, key) {
  return transaction(storeName, "readonly", async (store) => {
    return requestToPromise(store.get(key));
  });
}

export async function put(storeName, value, key) {
  return transaction(storeName, "readwrite", async (store) => {
    const request = key === undefined ? store.put(value) : store.put(value, key);
    return requestToPromise(request);
  });
}

async function deleteRecord(storeName, key) {
  return transaction(storeName, "readwrite", async (store) => {
    return requestToPromise(store.delete(key));
  });
}

export { deleteRecord as delete };

export async function getAll(storeName) {
  return transaction(storeName, "readonly", async (store) => {
    return requestToPromise(store.getAll());
  });
}

export async function clear(storeName) {
  return transaction(storeName, "readwrite", async (store) => {
    return requestToPromise(store.clear());
  });
}
