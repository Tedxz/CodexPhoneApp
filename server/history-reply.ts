import type { HistorySyncCursor, ThreadSnapshot } from '../shared/protocol.js';
import { historyCursor, historyRevision } from '../shared/history-sync.js';

/** Untrusted hints only reduce this client's response; they never authorize anything. */
export function parseHistoryCursor(value: unknown): HistorySyncCursor | undefined {
  if (!value || typeof value !== 'object') return;
  const raw = value as HistorySyncCursor;
  if (
    typeof raw.revision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(raw.revision) ||
    !Array.isArray(raw.items) ||
    raw.items.length > 160
  )
    return;
  const ids = new Set<string>();
  for (const item of raw.items) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      !item.id ||
      item.id.length > 512 ||
      typeof item.hash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.hash) ||
      ids.has(item.id)
    )
      return;
    ids.add(item.id);
  }
  return historyRevision(raw.items) === raw.revision ? raw : undefined;
}
export function historyReply(snapshot: ThreadSnapshot, hint?: unknown): ThreadSnapshot {
  const history = historyCursor(snapshot.items);
  const full: ThreadSnapshot = { ...snapshot, history };
  delete full.delta;
  const base = parseHistoryCursor(hint);
  if (!base) return full;
  const previous = new Map(base.items.map((item) => [item.id, item.hash]));
  const changed = new Set(
    history.items.filter((item) => previous.get(item.id) !== item.hash).map((item) => item.id),
  );
  const delta: ThreadSnapshot = {
    ...full,
    items: full.items.filter((item) => changed.has(item.id)),
    delta: { baseRevision: base.revision, order: full.items.map((item) => item.id) },
  };
  // Recovering a different/empty window can be cheaper as a normal snapshot.
  return JSON.stringify(delta).length < JSON.stringify(full).length ? delta : full;
}

/** Speculative history is display data only, even when the backend already holds a writer. */
export function historyPreview(snapshot: ThreadSnapshot, savedAt = Date.now()): ThreadSnapshot {
  const start = Math.max(0, snapshot.items.length - 80);
  let contextUser = snapshot.contextUser;
  for (let index = start - 1; index >= 0; index--) {
    if (snapshot.items[index].role === 'user') {
      contextUser = snapshot.items[index];
      break;
    }
  }
  return historyReply({
    thread: snapshot.thread,
    items: snapshot.items.slice(start),
    ...(contextUser ? { contextUser } : {}),
    settings: snapshot.settings,
    readOnly: true,
    pendingRequests: [],
    nextCursor: null,
    cache: { savedAt },
  });
}
