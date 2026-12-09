import { fileIo } from '@kit.CoreFileKit';
import { SnapshotCache, StoredSnapshot } from '../model/SnapshotCache';
import { CatalogCache } from '../model/CatalogCache';
import { sha256 } from '../model/HistorySync';

interface LegacyCacheFile { version: number; snapshots: string; catalogs: string }
interface CacheIndexEntry { kind: string; scope: string; id: string; file: string; savedAt?: number }
interface CacheManifest { version: number; entries: CacheIndexEntry[] }
interface CacheWrite { index: CacheIndexEntry; encoded: string }

/** Each bounded replica is an independent file; stream updates never rewrite other conversations. */
export class ConversationCacheStore {
  private directory: string;
  private path: string;
  private legacyPath: string;
  private snapshots: SnapshotCache;
  private catalogs: CatalogCache;
  private timer: number = -1;
  private writes: Promise<void> = Promise.resolve();
  private written: Map<string, string> = new Map();
  private knownFiles: Set<string> = new Set();
  private manifest: string = '';
  constructor(filesDir: string, snapshots: SnapshotCache, catalogs: CatalogCache) {
    this.snapshots = snapshots;
    this.catalogs = catalogs;
    this.directory = filesDir;
    this.path = `${filesDir}/conversation-cache-v2.json`;
    this.legacyPath = `${filesDir}/conversation-cache-v1.json`;
  }
  private filename(kind: string, scope: string, id: string): string {
    return `conversation-${sha256(JSON.stringify([kind, scope, id]))}.json`;
  }
  private validIndex(entry: CacheIndexEntry): boolean {
    return !!entry && (entry.kind === 'snapshot' || entry.kind === 'catalog') &&
      typeof entry.scope === 'string' && !!entry.scope && entry.scope.length <= 2048 &&
      typeof entry.id === 'string' && !!entry.id && entry.id.length <= 8192 &&
      entry.file === this.filename(entry.kind, entry.scope, entry.id) &&
      (entry.kind !== 'snapshot' || (typeof entry.savedAt === 'number' && Number.isFinite(entry.savedAt) && entry.savedAt >= 0));
  }
  async restore(): Promise<void> {
    let current = false;
    try {
      const stat = await fileIo.stat(this.path);
      current = true;
      if (stat.size > 256 * 1024) return;
      const encoded = await fileIo.readText(this.path);
      const data = JSON.parse(encoded) as CacheManifest;
      if (data.version !== 2 || !Array.isArray(data.entries) || data.entries.length > 74) return;
      this.snapshots.clear(); this.catalogs.clear();
      const seen: Set<string> = new Set();
      for (const entry of data.entries) {
        if (!this.validIndex(entry) || seen.has(entry.file)) continue;
        seen.add(entry.file);
        this.knownFiles.add(entry.file);
        try {
          const path = `${this.directory}/${entry.file}`;
          const info = await fileIo.stat(path);
          if (info.size > (entry.kind === 'snapshot' ? 8 : 2) * 1024 * 1024) continue;
          const value = await fileIo.readText(path);
          if (entry.kind === 'snapshot') {
            const record: StoredSnapshot = { scope: entry.scope, threadId: entry.id, savedAt: entry.savedAt!, encoded: value };
            this.snapshots.restoreEntry(record);
          } else this.catalogs.put(entry.scope, entry.id, value);
          this.written.set(entry.file, value);
        } catch { /* One broken conversation does not invalidate another. */ }
      }
      this.manifest = encoded;
    } catch { /* Missing or damaged current cache is a miss, never a reason to fail startup. */ }
    if (current) return;
    try {
      const stat = await fileIo.stat(this.legacyPath);
      if (stat.size > 40 * 1024 * 1024) return;
      const data = JSON.parse(await fileIo.readText(this.legacyPath)) as LegacyCacheFile;
      if (data.version !== 1 || typeof data.snapshots !== 'string' || typeof data.catalogs !== 'string') return;
      this.snapshots.restore(data.snapshots); this.catalogs.restore(data.catalogs);
      await this.flush();
    } catch { /* Legacy caches are optional and are migrated at most once. */ }
  }
  schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = -1; void this.flush(); }, 300);
  }
  private async atomic(path: string, encoded: string): Promise<void> {
    let file: fileIo.File | undefined = undefined;
    try {
      file = await fileIo.open(`${path}.tmp`, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      await fileIo.write(file.fd, encoded);
      await fileIo.fsync(file.fd);
      await fileIo.close(file); file = undefined;
      await fileIo.rename(`${path}.tmp`, path);
    } finally { if (file) { try { await fileIo.close(file); } catch {} } }
  }
  flush(): Promise<void> {
    clearTimeout(this.timer); this.timer = -1;
    // These immutable strings were encoded only when their entry changed.
    const entries: CacheWrite[] = [];
    for (const record of this.snapshots.records()) {
      const index: CacheIndexEntry = { kind: 'snapshot', scope: record.scope, id: record.threadId,
        savedAt: record.savedAt, file: this.filename('snapshot', record.scope, record.threadId) };
      entries.push({ index: index, encoded: record.encoded });
    }
    for (const record of this.catalogs.records()) {
      const index: CacheIndexEntry = { kind: 'catalog', scope: record.scope, id: record.query,
        file: this.filename('catalog', record.scope, record.query) };
      entries.push({ index: index, encoded: record.encoded });
    }
    const manifest: CacheManifest = { version: 2, entries: entries.map((entry: CacheWrite): CacheIndexEntry => entry.index) };
    const encodedManifest = JSON.stringify(manifest);
    this.writes = this.writes.catch(() => {}).then(async () => {
      const keep: Set<string> = new Set(entries.map((entry: CacheWrite): string => entry.index.file));
      try {
        for (const entry of entries) {
          if (this.written.get(entry.index.file) === entry.encoded) continue;
          this.knownFiles.add(entry.index.file);
          await this.atomic(`${this.directory}/${entry.index.file}`, entry.encoded);
          this.written.set(entry.index.file, entry.encoded);
        }
        if (this.manifest !== encodedManifest) {
          await this.atomic(this.path, encodedManifest);
          this.manifest = encodedManifest;
        }
        try { await fileIo.unlink(this.legacyPath); } catch {}
      } catch { /* Storage pressure must not replace a confirmed operation with an error. */ }
      // Purges remain ordered after all earlier writes, even if the new manifest could not be saved.
      for (const file of Array.from(this.knownFiles)) {
        if (keep.has(file)) continue;
        try { await fileIo.unlink(`${this.directory}/${file}`); } catch {}
        try { await fileIo.unlink(`${this.directory}/${file}.tmp`); } catch {}
        this.written.delete(file); this.knownFiles.delete(file);
      }
    });
    return this.writes;
  }
}
