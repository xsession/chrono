// What a repository showed last, kept across restarts (IndexedDB): opening it
// again shows that at once, while Git is asked for the present state.
const DATABASE = "chrono-snapshots";
const STORE = "repositories";
/** Repositories kept; the ones saved longest ago go first. */
const KEEP = 12;
const SAVE_DELAY_MS = 1500;

type Entry<T> = { path: string; savedAt: number; value: T };

let database: Promise<IDBDatabase | null> | null = null;
function open(): Promise<IDBDatabase | null> {
  database ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => { request.result.createObjectStore(STORE, { keyPath: "path" }); };
      request.onsuccess = () => {
        // Another window upgrades or deletes the store: let go of it.
        request.result.onversionchange = () => { request.result.close(); database = null; };
        resolve(request.result);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch { resolve(null); } // no storage (private mode, old web view): nothing is kept
  });
  return database;
}

const done = (request: IDBRequest): Promise<unknown> => new Promise((resolve) => { request.onsuccess = () => resolve(request.result); request.onerror = () => resolve(undefined); });

export async function loadSnapshots<T>(): Promise<Map<string, T>> {
  const result = new Map<string, T>();
  const db = await open();
  if (!db) return result;
  try {
    const entries = ((await done(db.transaction(STORE).objectStore(STORE).getAll())) ?? []) as Entry<T>[];
    for (const entry of entries) result.set(entry.path, entry.value);
  } catch { /* an unreadable store is an empty one */ }
  return result;
}

const waiting = new Map<string, { timer: number; value: unknown }>();

async function write(path: string, value: unknown): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    store.put({ path, savedAt: Date.now(), value } satisfies Entry<unknown>);
    const entries = ((await done(store.getAll())) ?? []) as Entry<unknown>[];
    for (const old of entries.sort((a, b) => b.savedAt - a.savedAt).slice(KEEP)) store.delete(old.path);
  } catch { /* full or closed: the snapshot is only a convenience */ }
}

/** Saves after a pause, so that a burst of changes is written once. */
export function saveSnapshot(path: string, value: unknown): void {
  const pending = waiting.get(path);
  if (pending) window.clearTimeout(pending.timer);
  const timer = window.setTimeout(() => { waiting.delete(path); void write(path, value); }, SAVE_DELAY_MS);
  waiting.set(path, { timer, value });
}

export async function forgetSnapshot(path: string): Promise<void> {
  const pending = waiting.get(path);
  if (pending) { window.clearTimeout(pending.timer); waiting.delete(path); }
  const db = await open();
  try { db?.transaction(STORE, "readwrite").objectStore(STORE).delete(path); } catch { /* nothing to forget */ }
}
