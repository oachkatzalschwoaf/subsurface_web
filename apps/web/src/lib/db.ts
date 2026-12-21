/**
 * A tiny key-value store on IndexedDB. Holds the offline copy of the logbook and the dives that
 * are not synced yet. Values are stored as structured clones.
 */
const DB_NAME = 'topside';
const STORE = 'kv';

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

async function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function dbGet<T>(key: string): Promise<T | undefined> {
  return (await run('readonly', (s) => s.get(key))) as T | undefined;
}

export async function dbSet(key: string, value: unknown): Promise<void> {
  await run('readwrite', (s) => s.put(value, key));
}

export async function dbDelete(key: string): Promise<void> {
  await run('readwrite', (s) => s.delete(key));
}

// ---- Values shared by all tabs of the app -------------------------------------------------------
// The app can be open more than once (two tabs, or the installed app next to a tab). Every write of
// a shared key counts up its revision in the same transaction, so a tab can tell what others wrote.

const REVISIONS = 'revisions';
export type Revisions = Record<string, number>;

async function write<T>(key: string, read: boolean, next: (stored: T | undefined) => T | undefined): Promise<{ value: T | undefined; revision: number }> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    let value: T | undefined;
    let revision = 0;
    let failure: unknown = null;
    const revisions = store.get(REVISIONS);
    // requests finish in order: with the last one both results are there
    const last = read ? store.get(key) : revisions;
    last.onsuccess = () => {
      try {
        value = next(read ? (last.result as T | undefined) : undefined);
        const before = (revisions.result ?? {}) as Revisions;
        revision = (before[key] ?? 0) + 1;
        if (value === undefined) store.delete(key);
        else store.put(value, key);
        store.put({ ...before, [key]: revision }, REVISIONS);
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve({ value, revision });
    tx.onerror = () => reject(failure ?? tx.error);
    tx.onabort = () => reject(failure ?? tx.error);
  });
}

/**
 * Change a shared value: `change` gets the stored one and returns the new one, in one transaction,
 * so a change made in another tab is never overwritten.
 */
export const dbUpdate = <T>(key: string, change: (stored: T | undefined) => T) => write<T>(key, true, change);

/** Set a shared value whatever is stored; undefined deletes it. */
export const dbReplace = async <T>(key: string, value: T | undefined): Promise<number> => (await write<T>(key, false, () => value)).revision;

/** The shared values among `keys` whose revision is not the one in `known`, read at one moment. */
export async function dbChanges(keys: readonly string[], known: Revisions): Promise<{ key: string; value: unknown; revision: number }[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const changes: { key: string; value: unknown; revision: number }[] = [];
    const revisions = store.get(REVISIONS);
    revisions.onsuccess = () => {
      for (const key of keys) {
        const revision = ((revisions.result ?? {}) as Revisions)[key] ?? 0;
        if (known[key] === revision) continue;
        const stored = store.get(key);
        stored.onsuccess = () => changes.push({ key, value: stored.result, revision });
      }
    };
    tx.oncomplete = () => resolve(changes);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Ask the browser not to evict our data under storage pressure. */
export async function persistStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
