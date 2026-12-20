// Small IndexedDB wrapper: paired hosts (with a non-extractable device signing
// key) and the selected host id. Nothing here ever leaves the phone.
const DB_NAME = "jiwa-mobile";
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(Error("This browser cannot store pairings."));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("hosts"))
        db.createObjectStore("hosts", { keyPath: "hostId" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || Error("Storage unavailable."));
  });
}

async function tx(store, mode, run) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const request = run(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onerror = () => reject(transaction.error || Error("Storage failed."));
      transaction.onabort = () => reject(transaction.error || Error("Storage aborted."));
    });
  } finally {
    db.close();
  }
}

export async function getHosts() {
  const list = await tx("hosts", "readonly", (store) => store.getAll());
  return Array.isArray(list) ? list : [];
}

export async function getHost(hostId) {
  return tx("hosts", "readonly", (store) => store.get(hostId));
}

export async function saveHost(record) {
  await tx("hosts", "readwrite", (store) => store.put(record));
}

export async function deleteHost(hostId) {
  await tx("hosts", "readwrite", (store) => store.delete(hostId));
}

export async function getActiveHostId() {
  return tx("meta", "readonly", (store) => store.get("activeHostId"));
}

export async function setActiveHostId(hostId) {
  await tx("meta", "readwrite", (store) => store.put(hostId ?? null, "activeHostId"));
}
