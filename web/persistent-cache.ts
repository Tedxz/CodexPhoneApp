import type { ThreadSnapshot, ThreadSummary, WorkspaceSummary } from '../shared/protocol';
import { WorkspaceVisibilityTracker } from '../shared/workspace-visibility';
import { historyCursor, validHistoryBase } from '../shared/history-sync';

export interface CachedCatalog {
  threads?: ThreadSummary[];
  nextCursor?: string | null;
  workspaces?: WorkspaceSummary[];
}
interface CacheEntry {
  key: string;
  json: string;
  touched: number;
  bytes: number;
}
export interface CacheRecord {
  schema: 1;
  owner: string;
  scope: string;
  touched: number;
  bytes: number;
  snapshots: CacheEntry[];
  catalogs: CacheEntry[];
}
export interface CacheStorage {
  read(scope: string): Promise<CacheRecord | undefined>;
  write(record: CacheRecord): Promise<void>;
  removeOwner(owner: string): Promise<void>;
}

/** Stored history is a display replica, never a continuation of an old approval or permission. */
export function persistentTail(snapshot: ThreadSnapshot, now = Date.now()): ThreadSnapshot {
  const start = Math.max(0, snapshot.items.length - 80);
  const items = snapshot.items.slice(start);
  let contextUser = snapshot.contextUser;
  for (let index = start - 1; index >= 0; index--) {
    if (snapshot.items[index].role === 'user') {
      contextUser = snapshot.items[index];
      break;
    }
  }
  return {
    thread: snapshot.thread,
    items,
    contextUser,
    // Native history cursors belong to a backend generation and cannot survive restart.
    nextCursor: null,
    pendingRequests: [],
    readOnly: true,
    history: historyCursor(items),
    cache: { savedAt: snapshot.cache?.savedAt ?? now },
  };
}

export class PersistentWorkspaceCache {
  private snapshots = new Map<string, CacheEntry>();
  private catalogs = new Map<string, CacheEntry>();
  private version = 0;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private writes: Promise<void> = Promise.resolve();
  readonly ready: Promise<void>;
  constructor(
    readonly owner: string,
    readonly scope: string,
    private readonly storage: CacheStorage,
    private readonly now = Date.now,
    private readonly maxBytes = 16 * 1024 * 1024,
  ) {
    this.ready = storage
      .read(scope)
      .then((record) => {
        if (
          this.stopped ||
          record?.schema !== 1 ||
          record.owner !== owner ||
          record.scope !== scope
        )
          return;
        for (const entry of record.snapshots ?? [])
          if (!this.snapshots.has(entry.key)) this.restore(this.snapshots, entry);
        for (const entry of record.catalogs ?? [])
          if (!this.catalogs.has(entry.key)) this.restore(this.catalogs, entry);
        this.prune();
      })
      .catch(() => {});
  }
  private restore(map: Map<string, CacheEntry>, entry: CacheEntry): void {
    if (
      !entry ||
      typeof entry.key !== 'string' ||
      entry.key.length > 2000 ||
      typeof entry.json !== 'string' ||
      entry.json.length * 2 > this.maxBytes / 2 ||
      !Number.isFinite(entry.touched)
    )
      return;
    map.set(entry.key, { ...entry, bytes: entry.json.length * 2 });
  }
  private entry<T>(map: Map<string, CacheEntry>, key: string): T | undefined {
    const entry = map.get(key);
    if (!entry) return;
    try {
      const value = JSON.parse(entry.json) as T;
      map.delete(key);
      entry.touched = this.now();
      map.set(key, entry);
      return value;
    } catch {
      map.delete(key);
      return;
    }
  }
  snapshot(id: string): ThreadSnapshot | undefined {
    const value = this.entry<ThreadSnapshot>(this.snapshots, id);
    try {
      if (value?.thread.id !== id || !validHistoryBase(value)) return;
      return persistentTail(value, this.now());
    } catch {
      this.snapshots.delete(id);
      return;
    }
  }
  catalog(key: string): CachedCatalog | undefined {
    const value = this.entry<CachedCatalog>(this.catalogs, key);
    if (!value || (!Array.isArray(value.threads) && !Array.isArray(value.workspaces))) return;
    if (
      value.threads &&
      !value.threads.every(
        (thread) =>
          thread &&
          typeof thread.id === 'string' &&
          typeof thread.title === 'string' &&
          typeof thread.preview === 'string' &&
          typeof thread.cwd === 'string' &&
          Number.isFinite(thread.updatedAt),
      )
    )
      return;
    if (
      value.workspaces &&
      !value.workspaces.every(
        (workspace) =>
          workspace &&
          typeof workspace.cwd === 'string' &&
          Number.isFinite(workspace.threadCount) &&
          Number.isFinite(workspace.activeCount) &&
          Number.isFinite(workspace.updatedAt) &&
          (workspace.visibilityThreads === undefined ||
            (Array.isArray(workspace.visibilityThreads) &&
              workspace.visibilityThreads.every(
                (thread) =>
                  thread && typeof thread.id === 'string' && Number.isFinite(thread.updatedAt),
              ))),
      )
    )
      return;
    return value;
  }
  updateThread(thread: ThreadSummary): void {
    if (this.stopped) return;
    for (const key of Array.from(this.catalogs.keys())) {
      const value = this.catalog(key);
      if (!value) continue;
      if (value.workspaces) {
        const tracker = new WorkspaceVisibilityTracker();
        tracker.record(thread);
        this.putCatalog(key, { workspaces: tracker.apply(value.workspaces) });
      } else if (value.threads) {
        let matches = false;
        try {
          const query = JSON.parse(key) as [string, string | null, string];
          matches =
            (query[0] !== 'workspaces' || query[1] === thread.cwd) &&
            thread.title.toLowerCase().includes(query[2].toLowerCase());
        } catch {
          continue;
        }
        const threads = value.threads.filter((item) => item.id !== thread.id);
        if (matches) threads.push(thread);
        threads.sort((a, b) => b.updatedAt - a.updatedAt);
        this.putCatalog(key, { ...value, threads: threads.slice(0, 100) });
      }
    }
  }
  putSnapshot(snapshot: ThreadSnapshot): void {
    if (this.stopped || snapshot.delta) return;
    this.put(this.snapshots, snapshot.thread.id, persistentTail(snapshot, this.now()));
  }
  putCatalog(key: string, value: CachedCatalog): void {
    if (this.stopped) return;
    this.put(this.catalogs, key, value);
  }
  private put(map: Map<string, CacheEntry>, key: string, value: unknown): void {
    let json: string;
    try {
      json = JSON.stringify(value);
    } catch {
      return;
    }
    this.version++;
    map.delete(key);
    if (json.length * 2 <= this.maxBytes / 2)
      map.set(key, { key, json, touched: this.now(), bytes: json.length * 2 });
    this.prune();
    this.schedule();
  }
  private prune(): void {
    this.snapshots = new Map(
      [...this.snapshots.entries()].sort((a, b) => a[1].touched - b[1].touched),
    );
    this.catalogs = new Map(
      [...this.catalogs.entries()].sort((a, b) => a[1].touched - b[1].touched),
    );
    for (const [map, count] of [
      [this.snapshots, 10],
      [this.catalogs, 24],
    ] as const) {
      while (map.size > count) map.delete(map.keys().next().value!);
    }
    const bytes = () =>
      [...this.snapshots.values(), ...this.catalogs.values()].reduce((sum, e) => sum + e.bytes, 0);
    while (bytes() > this.maxBytes) {
      const one = this.snapshots.values().next().value;
      const two = this.catalogs.values().next().value;
      if (!one && !two) break;
      if (one && (!two || one.touched <= two.touched)) this.snapshots.delete(one.key);
      else if (two) this.catalogs.delete(two.key);
    }
  }
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 300);
  }
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped) return this.writes;
    const snapshots = [...this.snapshots.values()],
      catalogs = [...this.catalogs.values()];
    const record: CacheRecord = {
      schema: 1,
      owner: this.owner,
      scope: this.scope,
      touched: this.now(),
      bytes: [...snapshots, ...catalogs].reduce((sum, e) => sum + e.bytes, 0),
      snapshots,
      catalogs,
    };
    this.writes = this.writes
      .then(() => {
        if (!this.stopped) return this.storage.write(record);
      })
      .catch(() => {});
    return this.writes;
  }
  /** Navigation preserves this scope; revoked authorization removes every target owned by it. */
  close(): void {
    void this.flush();
  }
  async revoke(): Promise<void> {
    this.stopped = true;
    this.version++;
    if (this.timer) clearTimeout(this.timer);
    this.snapshots.clear();
    this.catalogs.clear();
    await this.writes;
    await this.storage.removeOwner(this.owner).catch(() => {});
  }
}

interface CacheIndexEntry {
  scope: string;
  owner: string;
  touched: number;
  bytes: number;
}
let scopeIndex: Map<string, CacheIndexEntry> | undefined;
let writesSinceSync = 0;

function readIndex(store: IDBObjectStore): Promise<Map<string, CacheIndexEntry>> {
  return new Promise((resolve, reject) => {
    const index = new Map<string, CacheIndexEntry>();
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve(index);
        return;
      }
      const entry = cursor.value as CacheRecord;
      index.set(entry.scope, {
        scope: entry.scope,
        owner: entry.owner,
        touched: entry.touched,
        bytes: entry.bytes,
      });
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

function pruneIndex(store: IDBObjectStore, index: Map<string, CacheIndexEntry>): void {
  const ordered = [...index.values()].sort((a, b) => b.touched - a.touched);
  let bytes = 0;
  ordered.forEach((entry, position) => {
    bytes += entry.bytes;
    if (position >= 32 || bytes > 64 * 1024 * 1024) {
      store.delete(entry.scope);
      index.delete(entry.scope);
    }
  });
}

let database: Promise<IDBDatabase> | undefined;
function openDatabase(): Promise<IDBDatabase> {
  if (!database)
    database = new Promise((resolve, reject) => {
      const req = indexedDB.open('codex-phone-history-v1', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('scopes', { keyPath: 'scope' });
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('History cache unavailable'));
      req.onsuccess = () => resolve(req.result);
    });
  return database;
}
export const browserCacheStorage: CacheStorage = {
  async read(scope) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const req = db.transaction('scopes', 'readonly').objectStore('scopes').get(scope);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async write(record) {
    const db = await openDatabase();
    const shouldSync = !scopeIndex || ++writesSinceSync >= 20;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('scopes', 'readwrite');
      const store = tx.objectStore('scopes');
      store.put(record);
      if (shouldSync) {
        writesSinceSync = 0;
        void readIndex(store).then(
          (index) => {
            index.set(record.scope, {
              scope: record.scope,
              owner: record.owner,
              touched: record.touched,
              bytes: record.bytes,
            });
            pruneIndex(store, index);
            scopeIndex = index;
          },
          () => {
            /* Transaction error handler propagates failures. */
          },
        );
      } else {
        scopeIndex!.set(record.scope, {
          scope: record.scope,
          owner: record.owner,
          touched: record.touched,
          bytes: record.bytes,
        });
        pruneIndex(store, scopeIndex!);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        scopeIndex = undefined;
        reject(tx.error);
      };
      tx.onabort = () => {
        scopeIndex = undefined;
        reject(tx.error);
      };
    });
  },
  async removeOwner(owner) {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('scopes', 'readwrite');
      const store = tx.objectStore('scopes');
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const record = cursor.value as CacheRecord;
        if (record.owner === owner) {
          cursor.delete();
          scopeIndex?.delete(record.scope);
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        scopeIndex = undefined;
        reject(tx.error);
      };
      tx.onabort = () => {
        scopeIndex = undefined;
        reject(tx.error);
      };
    });
  },
};
