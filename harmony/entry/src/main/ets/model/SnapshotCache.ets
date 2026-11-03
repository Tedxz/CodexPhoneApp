import { ThreadSnapshot } from './Protocol';

interface SnapshotCacheEntry {
  scope: string;
  savedAt: number;
  encoded: string;
  bytes: number;
}

const MAX_ENTRIES: number = 6;
const MAX_TOTAL_BYTES: number = 4 * 1024 * 1024;
const MAX_ENTRY_BYTES: number = 2 * 1024 * 1024;
const MAX_AGE_MS: number = 10 * 60 * 1000;

/** Runtime-only previews. A cache hit never establishes current permissions or synchronization. */
export class SnapshotCache {
  private entries: Map<string, SnapshotCacheEntry> = new Map();
  private bytes: number = 0;
  private now: () => number;

  constructor(now: () => number = (): number => Date.now()) {
    this.now = now;
  }

  put(scope: string, snapshot: ThreadSnapshot): void {
    if (!scope || !snapshot.thread.id) return;
    const key = JSON.stringify([scope, snapshot.thread.id]);
    // A too-large replacement must not leave an older preview behind.
    this.remove(key);
    const now = this.now();
    this.prune(now);
    if (!Number.isFinite(now)) return;
    const preview: ThreadSnapshot = {
      thread: snapshot.thread,
      items: snapshot.items,
      contextUser: snapshot.contextUser,
      nextCursor: snapshot.nextCursor,
      pendingRequests: [],
      settings: snapshot.settings,
      readOnly: true
    };
    let encoded: string;
    try { encoded = JSON.stringify(preview); }
    catch { return; }
    // UTF-16 text estimate, including the routing key; object overhead is bounded by MAX_ENTRIES.
    const bytes = (encoded.length + key.length) * 2;
    if (bytes > MAX_ENTRY_BYTES) return;
    while (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_TOTAL_BYTES) {
      const oldest = Array.from(this.entries.keys())[0];
      if (!oldest) return;
      this.remove(oldest);
    }
    this.entries.set(key, { scope: scope, savedAt: now, encoded: encoded, bytes: bytes });
    this.bytes += bytes;
  }

  get(scope: string, threadId: string): ThreadSnapshot | undefined {
    if (!scope || !threadId) return undefined;
    this.prune(this.now());
    const key = JSON.stringify([scope, threadId]);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    let preview: ThreadSnapshot;
    try { preview = JSON.parse(entry.encoded) as ThreadSnapshot; }
    catch { this.remove(key); return undefined; }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return preview;
  }

  clearScope(scope: string): void {
    for (const key of Array.from(this.entries.keys())) {
      if (this.entries.get(key)?.scope === scope) this.remove(key);
    }
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.bytes -= entry.bytes;
    this.entries.delete(key);
  }

  private prune(now: number): void {
    if (!Number.isFinite(now)) { this.clear(); return; }
    for (const key of Array.from(this.entries.keys())) {
      const entry = this.entries.get(key);
      if (entry && (now < entry.savedAt || now - entry.savedAt >= MAX_AGE_MS)) this.remove(key);
    }
  }
}
