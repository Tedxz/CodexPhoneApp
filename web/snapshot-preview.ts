import type { ThreadSnapshot } from '../shared/protocol';
import { persistentTail } from './persistent-cache';

/** Preview content never supplies actionable approvals or authority/usage metadata. */
export function snapshotPreview(snapshot: ThreadSnapshot): ThreadSnapshot {
  return {
    ...snapshot,
    pendingRequests: [],
    metadata: undefined,
    settings: undefined,
    warning: undefined,
  };
}

export function snapshotAheadOf(current: ThreadSnapshot, incoming: ThreadSnapshot): boolean {
  return (
    current.thread.id === incoming.thread.id &&
    !!current.eventCursor &&
    !!incoming.eventCursor &&
    current.eventCursor.epoch === incoming.eventCursor.epoch &&
    current.eventCursor.seq > incoming.eventCursor.seq
  );
}

/** Keep a newer authenticated HTTP read together with its matching event cursor. */
export function confirmedSnapshot(
  subscribed: ThreadSnapshot,
  preview?: ThreadSnapshot,
): ThreadSnapshot {
  if (!preview || preview.cache || !snapshotAheadOf(preview, subscribed)) return subscribed;
  return {
    ...preview,
    readOnly: subscribed.readOnly,
    pendingRequests: subscribed.readOnly ? [] : preview.pendingRequests,
  };
}

/** A previous gateway generation is for display only; never merge it into fresh state. */
export function compatiblePreview(
  current: ThreadSnapshot | null,
  incoming: ThreadSnapshot,
): ThreadSnapshot | null {
  return current?.thread.id === incoming.thread.id &&
    !!current.eventCursor &&
    !!incoming.eventCursor &&
    current.eventCursor.epoch === incoming.eventCursor.epoch
    ? current
    : null;
}

interface CachedSnapshot {
  json: string;
  bytes: number;
}

/** Fast in-memory tier; durable replicas live in PersistentWorkspaceCache. No history TTL. */
export class SnapshotPreviewCache {
  private entries = new Map<string, CachedSnapshot>();
  private prefetched = new Set<string>();
  private bytes = 0;

  constructor(
    private readonly maxEntries = 10,
    private readonly maxBytes = 16 * 1024 * 1024,
    private readonly now = Date.now,
  ) {}

  put(snapshot: ThreadSnapshot): boolean {
    const id = snapshot.thread.id;
    if (this.prefetched.has(id)) return false;
    const json = JSON.stringify(persistentTail(snapshot, this.now()));
    // Count UTF-16 storage as well as limiting entries; large histories stay uncached.
    const bytes = json.length * 2;
    if (!id || bytes > this.maxBytes / 2) return false;
    this.remove(id);
    this.entries.set(id, { json, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes)
      this.remove(this.entries.keys().next().value!);
    return true;
  }

  /** A retained chat view may be older than this background read. */
  putPrefetched(snapshot: ThreadSnapshot, retainedId?: string | null): boolean {
    const id = snapshot.thread.id;
    const protectedBefore = this.prefetched.has(id);
    this.prefetched.delete(id);
    if (!this.put(snapshot)) {
      if (protectedBefore) this.prefetched.add(id);
      return false;
    }
    this.prefetched.add(id);
    // The durable tier may outlive this tier's LRU. Keep its fence independently,
    // especially for the chat view retained while browsing other conversations.
    while (this.prefetched.size > 256) {
      const oldest = Array.from(this.prefetched).find((key) => key !== retainedId)!;
      this.prefetched.delete(oldest);
    }
    return true;
  }

  isPrefetched(id: string): boolean {
    return this.prefetched.has(id);
  }

  acceptAuthoritative(id: string): void {
    this.prefetched.delete(id);
  }

  get(id: string): ThreadSnapshot | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    this.entries.delete(id);
    this.entries.set(id, entry);
    return JSON.parse(entry.json) as ThreadSnapshot;
  }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.bytes -= entry.bytes;
  }

  clear(): void {
    this.entries.clear();
    this.prefetched.clear();
    this.bytes = 0;
  }
}
