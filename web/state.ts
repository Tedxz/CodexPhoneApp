import type {
  ConversationItem,
  EventEnvelope,
  GatewayEvent,
  ThreadSnapshot,
  ThreadSummary,
} from '../shared/protocol';
import { validMessageTime } from './message-time';

export function mergeItems(
  old: ConversationItem[],
  incoming: ConversationItem[],
  prepend = false,
): ConversationItem[] {
  const entries = new Map(old.map((item) => [item.id, item]));
  for (const item of incoming) {
    const previous = entries.get(item.id);
    entries.set(item.id, {
      ...item,
      ...(!validMessageTime(item.createdAt) && validMessageTime(previous?.createdAt)
        ? { createdAt: previous.createdAt }
        : {}),
      ...(item.questions === undefined && previous?.questions !== undefined
        ? { questions: previous.questions }
        : {}),
      ...(item.answeredQuestionIds === undefined && previous?.answeredQuestionIds !== undefined
        ? { answeredQuestionIds: previous.answeredQuestionIds }
        : {}),
    });
  }
  const order = prepend ? [...incoming, ...old] : [...old, ...incoming];
  // A gateway restart can lose an unpersisted tool item while the browser
  // retains it. Its parent turn outcome still settles that cached item.
  const outcomes = new Map<string, string>();
  for (const item of entries.values()) {
    if (
      item.id === `outcome:${item.turnId}` &&
      (item.status === 'interrupted' || item.status === 'failed')
    )
      outcomes.set(item.turnId, item.status);
  }
  return [...new Set(order.map((item) => item.id))].map((id) => {
    const item = entries.get(id)!;
    const outcome = outcomes.get(item.turnId);
    return outcome && item.status === 'inProgress' ? { ...item, status: outcome } : item;
  });
}

export function updateThreadList(threads: ThreadSummary[], thread: ThreadSummary): ThreadSummary[] {
  return [thread, ...threads.filter((item) => item.id !== thread.id)].sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
}

export function applyEvent(
  snapshot: ThreadSnapshot | null,
  event: GatewayEvent,
): ThreadSnapshot | null {
  if (!snapshot) return snapshot;
  if (event.type === 'thread.changed' && event.thread.id === snapshot.thread.id)
    return { ...snapshot, thread: event.thread };
  if (event.type === 'request.pending' && event.request.threadId === snapshot.thread.id) {
    return {
      ...snapshot,
      warning: undefined,
      pendingRequests: [
        ...snapshot.pendingRequests.filter((item) => item.id !== event.request.id),
        event.request,
      ],
    };
  }
  if (!('threadId' in event) || event.threadId !== snapshot.thread.id) return snapshot;
  if (event.type === 'turn.completed')
    return event.turnId && event.turnId === snapshot.thread.activeTurnId
      ? {
          ...snapshot,
          thread: {
            ...snapshot.thread,
            status: event.status === 'failed' ? 'systemError' : 'idle',
            activeTurnId: undefined,
          },
        }
      : snapshot;
  if (event.type === 'thread.metadata.updated') return { ...snapshot, metadata: event.metadata };
  if (event.type === 'item.updated')
    return { ...snapshot, items: mergeItems(snapshot.items, [event.item]) };
  if (event.type === 'item.delta') {
    const previous = snapshot.items.find((item) => item.id === event.itemId);
    const item: ConversationItem = previous
      ? { ...previous, text: previous.text + event.delta }
      : {
          id: event.itemId,
          turnId: event.turnId,
          type: 'agentMessage',
          role: 'assistant',
          text: event.delta,
        };
    return { ...snapshot, items: mergeItems(snapshot.items, [item]) };
  }
  if (event.type === 'request.resolved')
    return {
      ...snapshot,
      pendingRequests: snapshot.pendingRequests.filter((item) => item.id !== event.requestId),
    };
  return snapshot;
}

/** Coalesce text-only deltas into one snapshot update while keeping original envelopes for replay. */
export function applyDeltaBatch(
  snapshot: ThreadSnapshot | null,
  envelopes: EventEnvelope[],
): ThreadSnapshot | null {
  if (!snapshot) return snapshot;
  const previous = new Map(snapshot.items.map((item) => [item.id, item]));
  const changed = new Map<string, ConversationItem>();
  const cursor = snapshot.eventCursor;
  for (const envelope of envelopes) {
    const event = envelope.event;
    if (
      event.type !== 'item.delta' ||
      event.threadId !== snapshot.thread.id ||
      (cursor && cursor.epoch === envelope.epoch && envelope.seq <= cursor.seq)
    )
      continue;
    const before = changed.get(event.itemId) || previous.get(event.itemId);
    const item: ConversationItem = before
      ? { ...before, text: before.text + event.delta }
      : {
          id: event.itemId,
          turnId: event.turnId,
          type: 'agentMessage',
          role: 'assistant',
          text: event.delta,
        };
    changed.set(item.id, item);
  }
  if (!changed.size) return snapshot;
  return { ...snapshot, items: mergeItems(snapshot.items, [...changed.values()]) };
}

/** Batch high-frequency item.delta envelopes to animation frames, flushing synchronously before snapshot reconciliation. */
export class DeltaBatcher {
  private pending: EventEnvelope[] = [];
  private frame: number | null = null;
  constructor(
    private readonly onFlush: (batch: EventEnvelope[]) => void,
    private readonly scheduleFrame: (callback: () => void) => number = (cb) =>
      requestAnimationFrame(cb),
    private readonly cancelFrame: (handle: number) => void = (id) => cancelAnimationFrame(id),
  ) {}
  push(envelope: EventEnvelope): void {
    this.pending.push(envelope);
    if (this.frame === null) {
      this.frame = this.scheduleFrame(() => {
        this.frame = null;
        this.flush();
      });
    }
  }
  flush(): void {
    if (this.frame !== null) {
      this.cancelFrame(this.frame);
      this.frame = null;
    }
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    this.onFlush(batch);
  }
  clear(): void {
    if (this.frame !== null) {
      this.cancelFrame(this.frame);
      this.frame = null;
    }
    this.pending = [];
  }
}

/** Reconcile an HTTP/RPC snapshot with events delivered ahead of its response. */
export class SnapshotTracker {
  private events: EventEnvelope[] = [];
  private epoch: string | null = null;
  private lastSeq = -1;
  private droppedThrough = -1;
  record(envelope: EventEnvelope): void {
    if (this.epoch !== envelope.epoch) {
      this.reset();
      this.epoch = envelope.epoch;
    }
    if (envelope.seq <= this.lastSeq) return;
    this.lastSeq = envelope.seq;
    this.events.push(envelope);
    if (this.events.length > 5000) this.droppedThrough = this.events.shift()!.seq;
  }
  reconcile(
    current: ThreadSnapshot | null,
    incoming: ThreadSnapshot,
    prepend = false,
  ): ThreadSnapshot {
    const cursor = incoming.eventCursor;
    if (cursor && this.epoch && cursor.epoch !== this.epoch)
      throw new Error('连接已更新，请重新同步会话');
    if (cursor && cursor.seq < this.droppedThrough)
      throw new Error('实时事件已超过缓冲区，请重新同步会话');
    const sameThread = current?.thread.id === incoming.thread.id ? current : null;
    const incomingIds = new Set(incoming.items.map((item) => item.id));
    const preservedIds = new Set(
      sameThread?.items.filter((item) => !incomingIds.has(item.id)).map((item) => item.id),
    );
    const items = mergeItems(sameThread?.items ?? [], incoming.items, prepend);
    // The fallback describes the first loaded item, so a newer page must not
    // replace the context retained for older messages already on screen.
    const contextUser =
      incoming.items.length && items[0]?.id === incoming.items[0].id
        ? (incoming.contextUser ??
          (sameThread?.items[0]?.id === incoming.items[0].id ? sameThread.contextUser : undefined))
        : sameThread?.contextUser;
    let result: ThreadSnapshot = {
      ...incoming,
      contextUser,
      // History pages can arrive after an explicit access retry. Only a fresh
      // subscription may change whether the current conversation is writable.
      ...(prepend && sameThread ? { readOnly: sameThread.readOnly } : {}),
      ...(prepend && sameThread ? { metadata: sameThread.metadata } : {}),
      items,
    };
    if (!cursor) return result;
    for (const envelope of this.events) {
      if (envelope.epoch !== cursor.epoch || envelope.seq <= cursor.seq) continue;
      const event = envelope.event;
      // Items outside this page already hold these events in current. Replaying
      // their deltas would append twice; items on this page start from incoming.
      if (event.type === 'item.delta' && preservedIds.has(event.itemId)) continue;
      if (event.type === 'item.updated' && preservedIds.has(event.item.id)) continue;
      result = applyEvent(result, event)!;
    }
    return result;
  }
  reset(): void {
    this.events = [];
    this.epoch = null;
    this.lastSeq = -1;
    this.droppedThrough = -1;
  }
}

export class EventCursor {
  private epoch: string | null = null;
  private seq = 0;
  accept(envelope: EventEnvelope): 'apply' | 'duplicate' | 'resync' {
    if (this.epoch !== envelope.epoch) {
      const initial = this.epoch === null;
      this.epoch = envelope.epoch;
      this.seq = envelope.seq;
      return initial ? 'apply' : 'resync';
    }
    if (envelope.seq <= this.seq) return 'duplicate';
    const gap = envelope.seq !== this.seq + 1;
    this.seq = envelope.seq;
    return gap ? 'resync' : 'apply';
  }
}

export function safeImageUrl(value: string, targetId = 'local'): string | undefined {
  const match =
    /^\/api\/v1\/(?:targets\/([a-z0-9_-]+)\/)?uploads\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?$/.exec(
      value,
    );
  return match && (match[1] || 'local') === targetId ? value : undefined;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

function draftKey(threadId: string, targetId: string): string {
  return `codex-phone:draft:v2:${JSON.stringify([targetId, threadId])}`;
}

export function readDraft(threadId: string, targetId = 'local'): string {
  try {
    const key = draftKey(threadId, targetId);
    const saved = sessionStorage.getItem(key);
    if (saved !== null) return saved;
    // Browser storage already isolates Server origins. Only the local target may
    // adopt drafts created before the target dimension was introduced.
    if (targetId !== 'local') return '';
    const oldKey = `codex-phone:draft:${threadId}`;
    const previous = sessionStorage.getItem(oldKey) || '';
    if (previous) {
      sessionStorage.setItem(key, previous);
      sessionStorage.removeItem(oldKey);
    }
    return previous;
  } catch {
    return '';
  }
}

export function storeDraft(threadId: string, draft: string, targetId = 'local'): void {
  try {
    draft
      ? sessionStorage.setItem(draftKey(threadId, targetId), draft)
      : sessionStorage.removeItem(draftKey(threadId, targetId));
    if (targetId === 'local') sessionStorage.removeItem(`codex-phone:draft:${threadId}`);
  } catch {
    /* Storage is optional. */
  }
}

/** Debounce per-thread draft writes while guaranteeing flushes never overwrite another thread's saved draft. */
export class DraftBuffer {
  private pending: {
    timer: ReturnType<typeof setTimeout>;
    threadId: string;
    targetId: string;
    text: string;
  } | null = null;
  constructor(private readonly delayMs = 250) {}
  schedule(threadId: string, targetId: string, text: string): void {
    if (this.pending) {
      if (this.pending.threadId !== threadId || this.pending.targetId !== targetId) {
        this.flush();
      } else {
        clearTimeout(this.pending.timer);
        this.pending = null;
      }
    }
    const timer = setTimeout(() => {
      this.pending = null;
      storeDraft(threadId, text, targetId);
    }, this.delayMs);
    this.pending = { timer, threadId, targetId, text };
  }
  flush(): void {
    if (!this.pending) return;
    const { timer, threadId, targetId, text } = this.pending;
    clearTimeout(timer);
    this.pending = null;
    storeDraft(threadId, text, targetId);
  }
  clearIfMatch(threadId: string, targetId: string): void {
    if (this.pending?.threadId === threadId && this.pending.targetId === targetId) {
      clearTimeout(this.pending.timer);
      this.pending = null;
    }
  }
}
