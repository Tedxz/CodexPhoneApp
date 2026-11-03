import type { ThreadSnapshot } from '../shared/protocol';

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
  if (!preview || !snapshotAheadOf(preview, subscribed)) return subscribed;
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
  at: number;
  bytes: number;
}

/** One mounted server/target workspace owns this cache. It is never persisted. */
export class SnapshotPreviewCache {
  private entries = new Map<string, CachedSnapshot>();
  private bytes = 0;

  constructor(
    private readonly maxEntries = 6,
    private readonly maxBytes = 4 * 1024 * 1024,
    private readonly maxAge = 10 * 60_000,
    private readonly now = Date.now,
  ) {}

  put(snapshot: ThreadSnapshot): void {
    const id = snapshot.thread.id;
    this.remove(id);
    const json = JSON.stringify(snapshotPreview(snapshot));
    // Count UTF-16 storage as well as limiting entries; large histories stay uncached.
    const bytes = json.length * 2;
    if (!id || bytes > this.maxBytes / 2) return;
    this.entries.set(id, { json, bytes, at: this.now() });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes)
      this.remove(this.entries.keys().next().value!);
  }

  get(id: string): ThreadSnapshot | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (this.now() - entry.at > this.maxAge) {
      this.remove(id);
      return null;
    }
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
    this.bytes = 0;
  }
}
