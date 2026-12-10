import { ConversationItem, ThreadSnapshot } from './Protocol';
import { historyCursor, validHistoryBase } from './HistorySync';

export interface StoredSnapshot {
  scope: string; threadId: string; savedAt: number; encoded: string;
}

interface SnapshotCacheEntry extends StoredSnapshot {
  scope: string;
  threadId: string;
  savedAt: number;
  encoded: string;
  bytes: number;
  verified: boolean;
  version: number;
}

const MAX_ENTRIES: number = 10;
const MAX_TOTAL_BYTES: number = 16 * 1024 * 1024;
const MAX_ENTRY_BYTES: number = 4 * 1024 * 1024;

/** Immutable, bounded history replicas. Only capacity or explicit removal expires them. */
export class SnapshotCache {
  private entries: Map<string, SnapshotCacheEntry> = new Map();
  private bytes: number = 0;
  private version: number = 0;
  private now: () => number;

  constructor(now: () => number = (): number => Date.now()) { this.now = now; }

  put(scope: string, snapshot: ThreadSnapshot, savedAt: number = this.now()): void {
    if (!scope || !snapshot?.thread?.id || !Array.isArray(snapshot.items) || snapshot.delta) return;
    const key = JSON.stringify([scope, snapshot.thread.id]);
    this.remove(key);
    if (!Number.isFinite(savedAt) || savedAt < 0) return;
    const start = Math.max(0, snapshot.items.length - 80);
    const items = snapshot.items.slice(start);
    let contextUser: ConversationItem | undefined = snapshot.contextUser;
    for (let index = start - 1; index >= 0; index--) {
      if (snapshot.items[index].role === 'user') { contextUser = snapshot.items[index]; break; }
    }
    let encoded: string;
    try {
      const preview: ThreadSnapshot = {
        thread: snapshot.thread, items: items, contextUser: contextUser,
        nextCursor: null, pendingRequests: [], readOnly: true,
        history: historyCursor(items), cache: { savedAt: savedAt }
      };
      encoded = JSON.stringify(preview);
    } catch { return; }
    this.store(scope, snapshot.thread.id, savedAt, encoded, true);
  }

  private store(scope: string, threadId: string, savedAt: number, encoded: string, verified: boolean): void {
    const key = JSON.stringify([scope, threadId]);
    this.remove(key);
    const bytes = (encoded.length + key.length) * 2;
    if (bytes > MAX_ENTRY_BYTES) return;
    while (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_TOTAL_BYTES) {
      const oldest = Array.from(this.entries.keys())[0];
      if (!oldest) return;
      this.remove(oldest);
    }
    this.entries.set(key, { scope: scope, threadId: threadId, savedAt: savedAt, encoded: encoded, bytes: bytes, verified: verified, version: ++this.version });
    this.bytes += bytes;
  }

  get(scope: string, threadId: string): ThreadSnapshot | undefined {
    const key = JSON.stringify([scope, threadId]);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    let preview: ThreadSnapshot;
    try {
      preview = JSON.parse(entry.encoded) as ThreadSnapshot;
      if (!entry.verified && !validHistoryBase(preview)) { this.remove(key); return undefined; }
      entry.verified = true;
    }
    catch { this.remove(key); return undefined; }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return preview;
  }

  hasLargeEntry(scope: string, threadId: string): boolean {
    return (this.entries.get(JSON.stringify([scope, threadId]))?.bytes || 0) > 128 * 1024;
  }

  revision(scope: string, threadId: string): number {
    return this.entries.get(JSON.stringify([scope, threadId]))?.version || 0;
  }

  dump(): string { return JSON.stringify(Array.from(this.entries.values())); }

  restore(encoded: string): void {
    this.clear();
    if (!encoded || encoded.length > MAX_TOTAL_BYTES) return;
    try {
      const entries = JSON.parse(encoded) as SnapshotCacheEntry[];
      if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) return;
      for (const entry of entries) this.restoreEntry(entry);
    } catch { /* A damaged file is an ordinary cache miss. */ }
  }

  records(): StoredSnapshot[] {
    return Array.from(this.entries.values()).map((entry: SnapshotCacheEntry): StoredSnapshot =>
      ({ scope: entry.scope, threadId: entry.threadId, savedAt: entry.savedAt, encoded: entry.encoded }));
  }
  restoreEntry(entry: StoredSnapshot): void {
    if (!entry || typeof entry.scope !== 'string' || typeof entry.encoded !== 'string' ||
      typeof entry.threadId !== 'string' || entry.scope.length > 2048 || entry.encoded.length * 2 > MAX_ENTRY_BYTES) return;
    try {
      const snapshot = JSON.parse(entry.encoded) as ThreadSnapshot;
      if (snapshot?.thread?.id !== entry.threadId || !Array.isArray(snapshot.items) || snapshot.items.length > 80 ||
        !snapshot.history || snapshot.delta || !Number.isFinite(entry.savedAt) || entry.savedAt < 0) return;
      const preview: ThreadSnapshot = { thread: snapshot.thread, items: snapshot.items, contextUser: snapshot.contextUser,
        nextCursor: null, pendingRequests: [], readOnly: true, history: snapshot.history, cache: { savedAt: entry.savedAt } };
      // Verify the selected conversation lazily; startup must not hash every stored history.
      this.store(entry.scope, entry.threadId, entry.savedAt, JSON.stringify(preview), false);
    } catch { /* A damaged entry cannot invalidate other saved conversations. */ }
  }

  clearScope(scope: string): void {
    for (const key of Array.from(this.entries.keys())) if (this.entries.get(key)?.scope === scope) this.remove(key);
  }
  clearServer(serverId: string): void {
    for (const key of Array.from(this.entries.keys())) {
      const entry = this.entries.get(key);
      if (!entry) continue;
      try { if ((JSON.parse(entry.scope) as string[])[0] === serverId) this.remove(key); } catch {}
    }
  }
  clear(): void { this.entries.clear(); this.bytes = 0; }
  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }
}
