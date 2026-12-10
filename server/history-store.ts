import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './fs-atomic.js';
import type { GatewayEvent, ThreadSnapshot } from '../shared/protocol.js';
import {
  historyCursor,
  historyItemHash,
  historyRevision,
  validHistoryBase,
} from '../shared/history-sync.js';

interface Entry {
  key: string;
  scope: string;
  threadId: string;
  savedAt: number;
  snapshot: ThreadSnapshot;
}
const keyFor = (scope: string, id: string) =>
  createHash('sha256')
    .update(JSON.stringify([scope, id]))
    .digest('hex');

/** Bounded persistent display history. It never stores control/approval authority. */
export class HistoryStore {
  private entries = new Map<string, Entry>();
  private sizes = new Map<string, number>();
  private totalBytes = 0;
  private ready: Promise<void>;
  private queue: Promise<void> = Promise.resolve();
  private dirty = new Set<string>();
  private dirtyItemIds = new Map<string, Set<string>>();
  private keyVersions = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  private readonly directory: string;
  constructor(
    dataDir: string,
    private readonly limits = { entries: 30, bytes: 32 * 1024 * 1024, entryBytes: 4 * 1024 * 1024 },
  ) {
    this.directory = join(dataDir, 'history-cache-v1');
    this.ready = this.restore().catch(() => {});
  }
  private valid(raw: unknown, key: string): raw is Entry {
    if (!raw || typeof raw !== 'object') return false;
    const value = raw as Entry;
    const snapshot = value.snapshot;
    if (
      value.key !== key ||
      typeof value.scope !== 'string' ||
      typeof value.threadId !== 'string' ||
      keyFor(value.scope, value.threadId) !== key ||
      !Number.isFinite(value.savedAt) ||
      !snapshot ||
      snapshot.thread?.id !== value.threadId ||
      !Array.isArray(snapshot.items) ||
      snapshot.items.length > 80 ||
      !snapshot.items.every(
        (item) =>
          item &&
          typeof item.id === 'string' &&
          typeof item.turnId === 'string' &&
          typeof item.type === 'string' &&
          typeof item.text === 'string',
      )
    )
      return false;
    try {
      return validHistoryBase(snapshot);
    } catch {
      return false;
    }
  }
  private display(snapshot: ThreadSnapshot, savedAt: number): ThreadSnapshot {
    const items = snapshot.items.slice(-80);
    const first = snapshot.items.length - items.length;
    let contextUser = snapshot.contextUser;
    for (let i = first - 1; i >= 0; i--) {
      if (snapshot.items[i].role === 'user') {
        contextUser = snapshot.items[i];
        break;
      }
    }
    return structuredClone({
      thread: snapshot.thread,
      items,
      contextUser,
      settings: snapshot.settings,
      // A pagination cursor belongs to the backend generation, never to disk.
      nextCursor: null,
      pendingRequests: [],
      readOnly: true,
      history: first === 0 && snapshot.history ? snapshot.history : historyCursor(items),
      cache: { savedAt },
    });
  }
  private async restore(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const files = (await readdir(this.directory)).filter((name) =>
      /^[a-f0-9]{64}\.json$/.test(name),
    );
    const candidates: { file: string; mtime: number }[] = [];
    for (const file of files.slice(0, 1000)) {
      const info = await stat(join(this.directory, file));
      if (info.isFile() && info.size <= this.limits.entryBytes)
        candidates.push({ file, mtime: info.mtimeMs });
    }
    candidates.sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    for (const { file } of candidates.slice(0, this.limits.entries)) {
      try {
        const json = await readFile(join(this.directory, file), 'utf8');
        total += Buffer.byteLength(json);
        if (total > this.limits.bytes) break;
        const value: unknown = JSON.parse(json);
        const key = file.slice(0, -5);
        if (this.valid(value, key))
          this.entries.set(key, {
            ...value,
            snapshot: this.display(value.snapshot, value.savedAt),
          });
      } catch {
        /* A damaged optional cache cannot prevent startup. */
      }
    }
    this.entries = new Map([...this.entries].sort((a, b) => a[1].savedAt - b[1].savedAt));
    for (const [key, entry] of this.entries) {
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      this.sizes.set(key, bytes);
      this.totalBytes += bytes;
    }
    // All files in this private directory are expendable cache entries.
    for (const file of files)
      if (!this.entries.has(file.slice(0, -5)))
        await rm(join(this.directory, file), { force: true }).catch(() => {});
  }
  private bumpKeyVersion(key: string): number {
    const next = (this.keyVersions.get(key) ?? 0) + 1;
    this.keyVersions.set(key, next);
    return next;
  }
  private async loadFromDisk(
    key: string,
    expectedVersion: number,
    minSavedAt = -Infinity,
  ): Promise<Entry | undefined> {
    const path = join(this.directory, `${key}.json`);
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > this.limits.entryBytes) return undefined;
      const json = await readFile(path, 'utf8');
      if (this.closed || (this.keyVersions.get(key) ?? 0) !== expectedVersion) return undefined;
      const value: unknown = JSON.parse(json);
      if (!this.valid(value, key)) return undefined;
      if (value.savedAt < minSavedAt) return undefined;
      const entry: Entry = {
        ...value,
        snapshot: this.display(value.snapshot, value.savedAt),
      };
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      if (bytes > this.limits.entryBytes) return undefined;
      if (this.closed || (this.keyVersions.get(key) ?? 0) !== expectedVersion) return undefined;
      this.entries.delete(key);
      this.entries.set(key, entry);
      this.totalBytes += bytes - (this.sizes.get(key) ?? 0);
      this.sizes.set(key, bytes);
      this.enforceBounds();
      return this.entries.get(key);
    } catch {
      return undefined;
    }
  }
  async get(scope: string, threadId: string): Promise<ThreadSnapshot | undefined> {
    await this.ready;
    const key = keyFor(scope, threadId);
    const versionBefore = this.keyVersions.get(key) ?? 0;
    const initial = this.materialize(key);
    if (!initial) {
      await this.loadFromDisk(key, versionBefore);
    } else if (!this.dirty.has(key)) {
      const initialSavedAt = initial.savedAt;
      try {
        const info = await stat(join(this.directory, `${key}.json`));
        if (
          (this.keyVersions.get(key) ?? 0) === versionBefore &&
          !this.dirty.has(key) &&
          info.isFile() &&
          info.mtimeMs > initialSavedAt + 1
        ) {
          await this.loadFromDisk(key, versionBefore, initialSavedAt);
        }
      } catch {
        /* Keep in-memory entry if disk file was concurrently rotated. */
      }
    }
    // Always re-read and materialize the authoritative in-memory entry after async disk I/O
    // so concurrent put / item.updated / item.delta / eviction is never overwritten or desynced.
    const latest = this.materialize(key);
    if (!latest) return undefined;
    this.entries.delete(key);
    this.entries.set(key, latest);
    return this.display(latest.snapshot, latest.savedAt);
  }
  async put(scope: string, snapshot: ThreadSnapshot): Promise<void> {
    await this.ready;
    this.save(scope, snapshot);
  }
  private materialize(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.dirtyItemIds.delete(key);
      return undefined;
    }
    const pendingItems = this.dirtyItemIds.get(key);
    if (!pendingItems) return entry;
    this.dirtyItemIds.delete(key);
    const previous = new Map(
      entry.snapshot.history?.items.map((item) => [item.id, item.hash]) ?? [],
    );
    const versions = entry.snapshot.items.map((item) => ({
      id: item.id,
      hash:
        pendingItems.has(item.id) || !previous.has(item.id)
          ? historyItemHash(item)
          : previous.get(item.id)!,
    }));
    entry.snapshot = {
      ...entry.snapshot,
      history: { items: versions, revision: historyRevision(versions) },
      cache: { savedAt: entry.savedAt },
    };
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (bytes > this.limits.entryBytes) {
      this.bumpKeyVersion(key);
      this.entries.delete(key);
      this.totalBytes -= this.sizes.get(key) ?? 0;
      this.sizes.delete(key);
      this.dirty.add(key);
      this.schedule();
      return undefined;
    }
    this.totalBytes += bytes - (this.sizes.get(key) ?? 0);
    this.sizes.set(key, bytes);
    this.enforceBounds();
    return this.entries.get(key);
  }
  private enforceBounds(): void {
    while (this.entries.size > this.limits.entries || this.totalBytes > this.limits.bytes) {
      const oldest = this.entries.keys().next().value!;
      this.bumpKeyVersion(oldest);
      this.totalBytes -= this.sizes.get(oldest) ?? 0;
      this.sizes.delete(oldest);
      this.entries.delete(oldest);
      this.dirtyItemIds.delete(oldest);
      this.dirty.add(oldest);
    }
  }
  private save(scope: string, snapshot: ThreadSnapshot, preNormalized = false): void {
    if (
      this.closed ||
      snapshot.delta ||
      snapshot.cache ||
      !snapshot.thread?.id ||
      snapshot.items.length > 80
    )
      return;
    const key = keyFor(scope, snapshot.thread.id),
      savedAt = Date.now();
    this.bumpKeyVersion(key);
    this.dirtyItemIds.delete(key);
    const entry: Entry = {
      key,
      scope,
      threadId: snapshot.thread.id,
      savedAt,
      snapshot: preNormalized
        ? { ...snapshot, cache: { savedAt } }
        : this.display(snapshot, savedAt),
    };
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (bytes > this.limits.entryBytes) {
      this.entries.delete(key);
      this.totalBytes -= this.sizes.get(key) ?? 0;
      this.sizes.delete(key);
      this.dirty.add(key);
      this.schedule();
      return;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.totalBytes += bytes - (this.sizes.get(key) ?? 0);
    this.sizes.set(key, bytes);
    this.dirty.add(key);
    this.enforceBounds();
    this.schedule();
  }
  async event(scope: string, event: GatewayEvent): Promise<void> {
    await this.ready;
    if (this.closed) return;
    const id =
      event.type === 'thread.changed'
        ? event.thread.id
        : 'threadId' in event
          ? event.threadId
          : undefined;
    if (!id) return;
    const key = keyFor(scope, id);
    const entry = this.entries.get(key);
    if (!entry) return;
    if (event.type === 'item.delta') {
      const index = entry.snapshot.items.findIndex((item) => item.id === event.itemId);
      if (index < 0) return;
      const items = entry.snapshot.items.slice();
      items[index] = {
        ...entry.snapshot.items[index],
        text: entry.snapshot.items[index].text + event.delta,
      };
      const savedAt = Date.now();
      this.bumpKeyVersion(key);
      entry.savedAt = savedAt;
      entry.snapshot = { ...entry.snapshot, items, cache: { savedAt } };
      this.entries.delete(key);
      this.entries.set(key, entry);
      let pending = this.dirtyItemIds.get(key);
      if (!pending) {
        pending = new Set();
        this.dirtyItemIds.set(key, pending);
      }
      pending.add(event.itemId);
      this.dirty.add(key);
      this.schedule();
      return;
    }
    const materialized = this.materialize(key);
    if (!materialized) return;
    const current = materialized.snapshot;
    let thread = current.thread;
    let items = current.items;
    let contextUser = current.contextUser;
    const previous = new Map(current.history?.items.map((item) => [item.id, item.hash]) ?? []);
    let changedId: string | undefined;
    if (event.type === 'thread.changed') {
      thread = structuredClone(event.thread);
    } else if (event.type === 'item.updated') {
      changedId = event.item.id;
      const clonedItem = structuredClone(event.item);
      items = current.items.slice();
      const index = items.findIndex((item) => item.id === event.item.id);
      if (index < 0) items.push(clonedItem);
      else items[index] = clonedItem;
      if (items.length > 80) {
        const removed = items.splice(0, items.length - 80);
        contextUser = removed.reverse().find((item) => item.role === 'user') ?? contextUser;
      }
    } else return;
    // Streaming a short delta must not hash every unchanged tool transcript again.
    const versions = items.map((item) => ({
      id: item.id,
      hash:
        item.id === changedId || !previous.has(item.id)
          ? historyItemHash(item)
          : previous.get(item.id)!,
    }));
    const next: ThreadSnapshot = {
      thread,
      items,
      contextUser,
      settings: current.settings,
      nextCursor: null,
      pendingRequests: [],
      readOnly: true,
      history: { items: versions, revision: historyRevision(versions) },
    };
    this.save(scope, next, true);
  }
  private schedule(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 500);
    this.timer.unref();
  }
  async flush(): Promise<void> {
    await this.ready;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const batch = [...this.dirty];
    this.dirty.clear();
    const copies = batch.map((key) => {
      const entry = this.materialize(key);
      return {
        key,
        json: entry ? JSON.stringify(entry) : undefined,
      };
    });
    this.queue = this.queue
      .then(async () => {
        for (const { key, json } of copies) {
          const path = join(this.directory, `${key}.json`);
          if (json === undefined) {
            await rm(path, { force: true }).catch(() => {});
            continue;
          }
          try {
            await writeFileAtomic(path, json);
          } catch {
            /* Best-effort cache write. */
          }
        }
      })
      .catch(() => {});
    await this.queue;
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }
}
