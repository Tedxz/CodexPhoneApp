import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './fs-atomic.js';
interface Page {
  data: unknown[];
  nextCursor?: string | null;
}
interface Entry {
  scope: string;
  key: string;
  savedAt: number;
  value: Page;
  indexed: boolean;
}
/** Directory data is small and revalidated; transcript retention has no time expiry. */
export class CatalogCache {
  private entries = new Map<string, Entry>();
  private reads = new Map<string, Promise<Page>>();
  private ready: Promise<void>;
  private writing: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private readonly path: string;
  private readonly revisions = new Map<string, number>();
  constructor(
    dataDir: string,
    private readonly now = Date.now,
    private readonly freshMs = 15_000,
  ) {
    this.path = join(dataDir, 'catalog-cache-v1.json');
    this.ready = this.restore().catch(() => {});
  }
  private async readDiskEntries(): Promise<Entry[]> {
    try {
      if ((await stat(this.path)).size > 8 * 1024 * 1024) return [];
      const entries = JSON.parse(await readFile(this.path, 'utf8'));
      if (!Array.isArray(entries) || entries.length > 128) return [];
      return entries.filter(
        (entry): entry is Entry =>
          !!entry &&
          typeof entry.scope === 'string' &&
          typeof entry.key === 'string' &&
          typeof entry.savedAt === 'number' &&
          typeof entry.indexed === 'boolean' &&
          Array.isArray(entry.value?.data),
      );
    } catch {
      return [];
    }
  }
  private async restore() {
    for (const entry of await this.readDiskEntries()) this.entries.set(entry.key, entry);
  }
  private key(scope: string, query: unknown, indexed: boolean) {
    return createHash('sha256')
      .update(JSON.stringify([scope, query, indexed]))
      .digest('hex');
  }
  async peek(scope: string, query: unknown): Promise<Page | undefined> {
    await this.ready;
    const entry =
      this.entries.get(this.key(scope, query, false)) ??
      this.entries.get(this.key(scope, query, true));
    return entry ? structuredClone(entry.value) : undefined;
  }
  async read(
    scope: string,
    query: unknown,
    indexed: boolean,
    load: () => Promise<Page>,
    force = false,
  ): Promise<Page> {
    await this.ready;
    const key = this.key(scope, query, indexed),
      live = this.entries.get(this.key(scope, query, false)),
      cached = live ?? this.entries.get(key);
    if (
      !force &&
      cached &&
      (indexed || (this.now() >= cached.savedAt && this.now() - cached.savedAt < this.freshMs))
    ) {
      this.entries.delete(cached.key);
      this.entries.set(cached.key, cached);
      return structuredClone(cached.value);
    }
    const active = this.reads.get(key);
    if (active) return structuredClone(await active);
    const revision = this.revisions.get(scope) ?? 0;
    const task = load()
      .then((value) => {
        if (revision === (this.revisions.get(scope) ?? 0)) {
          const entry = { scope, key, savedAt: this.now(), value: structuredClone(value), indexed };
          if (Buffer.byteLength(JSON.stringify(entry)) <= 2 * 1024 * 1024) {
            this.entries.delete(key);
            this.entries.set(key, entry);
            while (this.entries.size > 128) this.entries.delete(this.entries.keys().next().value!);
            this.schedule();
          }
        }
        return value;
      })
      .finally(() => {
        if (this.reads.get(key) === task) this.reads.delete(key);
      });
    this.reads.set(key, task);
    return structuredClone(await task);
  }
  invalidate(scope: string): void {
    this.revisions.set(scope, (this.revisions.get(scope) ?? 0) + 1);
    for (const entry of this.entries.values()) if (entry.scope === scope) entry.savedAt = 0;
  }
  private schedule() {
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, 500);
      this.timer.unref();
    }
  }
  async flush() {
    await this.ready;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const localEntries = [...this.entries.values()];
    const invalidatedScopes = new Set(this.revisions.keys());
    this.writing = this.writing
      .then(async () => {
        try {
          // Merge with peer gateway entries sharing dataDir so neither wipes the other's cache.
          const merged = new Map<string, Entry>();
          for (const diskEntry of await this.readDiskEntries()) {
            if (!invalidatedScopes.has(diskEntry.scope)) merged.set(diskEntry.key, diskEntry);
          }
          for (const entry of localEntries) {
            const existing = merged.get(entry.key);
            if (!existing || entry.savedAt >= existing.savedAt) merged.set(entry.key, entry);
          }
          const entries = [...merged.values()].sort((a, b) => a.savedAt - b.savedAt).slice(-128);
          let json = JSON.stringify(entries);
          while (Buffer.byteLength(json) > 8 * 1024 * 1024 && entries.length) {
            entries.shift();
            json = JSON.stringify(entries);
          }
          await writeFileAtomic(this.path, json, { ensureDir: true });
        } catch {
          /* Best-effort persistence for optional catalog cache. */
        }
      })
      .catch(() => {});
    await this.writing;
  }
}
