// Saved collections, kept in the browser's IndexedDB so long collections
// survive closing the tab and can be resumed.
//
// collections: { id, settings, created, dayCounts: { "YYYY-MM-DD": n } }
// days:        { collectionId, day, rows }

const DB_NAME = "bluesky-scraper";
const DB_VERSION = 1;

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Saving was cancelled"));
  });
}

export function collectionId(settings) {
  return JSON.stringify([settings.query, settings.tz, settings.lang || null, settings.author || null]);
}

export class Store {
  async open() {
    if (this.db) return this.db;
    if (!("indexedDB" in globalThis)) throw new Error("This browser can't save collections (no IndexedDB).");
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("collections", { keyPath: "id" });
      const days = db.createObjectStore("days", { keyPath: ["collectionId", "day"] });
      days.createIndex("byCollection", "collectionId");
    };
    this.db = await promisify(request);
    // Ask the browser not to clear our data when disk space runs low.
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    return this.db;
  }

  async getCollection(settings) {
    const db = await this.open();
    const id = collectionId(settings);
    const tx = db.transaction("collections", "readwrite");
    const store = tx.objectStore("collections");
    let c = await promisify(store.get(id));
    if (!c) {
      c = { id, settings, created: new Date().toISOString(), dayCounts: {} };
      store.put(c);
    }
    await done(tx);
    return c;
  }

  async listCollections() {
    const db = await this.open();
    const all = await promisify(db.transaction("collections").objectStore("collections").getAll());
    return all.sort((a, b) => (b.updated || b.created).localeCompare(a.updated || a.created));
  }

  async findCollection(id) {
    const db = await this.open();
    return promisify(db.transaction("collections").objectStore("collections").get(id));
  }

  async putDay(id, day, rows) {
    const db = await this.open();
    const tx = db.transaction(["collections", "days"], "readwrite");
    const collections = tx.objectStore("collections");
    const c = await promisify(collections.get(id));
    tx.objectStore("days").put({ collectionId: id, day, rows });
    c.dayCounts[day] = rows.length;
    c.updated = new Date().toISOString();
    collections.put(c);
    await done(tx);
  }

  async getDayRows(id, day) {
    const db = await this.open();
    const rec = await promisify(db.transaction("days").objectStore("days").get([id, day]));
    return rec ? rec.rows : [];
  }

  async deleteDay(id, day) {
    const db = await this.open();
    const tx = db.transaction(["collections", "days"], "readwrite");
    const collections = tx.objectStore("collections");
    const c = await promisify(collections.get(id));
    tx.objectStore("days").delete([id, day]);
    if (c) {
      delete c.dayCounts[day];
      c.updated = new Date().toISOString();
      collections.put(c);
    }
    await done(tx);
  }

  async deleteCollection(id) {
    const db = await this.open();
    const tx = db.transaction(["collections", "days"], "readwrite");
    tx.objectStore("collections").delete(id);
    tx.objectStore("days").delete(IDBKeyRange.bound([id, ""], [id, "￿"]));
    await done(tx);
  }

  // Yields each saved day's rows, oldest day first, with duplicate posts
  // (already seen on an earlier day) removed.
  async *uniqueRowsByDay(id) {
    const c = await this.findCollection(id);
    if (!c) return;
    const seen = new Set();
    for (const day of Object.keys(c.dayCounts).sort()) {
      const rows = (await this.getDayRows(id, day)).filter((r) => {
        if (seen.has(r.uri)) return false;
        seen.add(r.uri);
        return true;
      });
      yield { day, rows };
    }
  }
}
