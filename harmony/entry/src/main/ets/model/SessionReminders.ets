// Generated from shared/session-reminders.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import {
  ConversationItem,
  EventEnvelope,
  InputQuestion,
  ThreadSnapshot,
  ThreadSummary,
} from './Protocol';

export interface SessionReminder {
  id: string;
  threadId: string;
  kind: 'completed' | 'question' | 'approval';
}

interface ReminderCursor {
  epoch: string;
  seq: number;
}

const SEEN_LIMIT: number = 1000;
const KEY_LIMIT: number = 4096;

/** Stable IDs contain opaque routing identifiers, never message or question text. */
function reminderKey(scope: string, threadId: string, category: string, id: string): string {
  return JSON.stringify([scope, threadId, category, id]);
}

/**
 * Receives live events only. Reading history seeds deduplication without alerting.
 * Callers decide permission, foreground behavior, ignored questions and notification text.
 */
export class SessionReminderTracker {
  private seen: string[] = [];
  private seenRevision: number = 0;
  private cursors: Map<string, ReminderCursor> = new Map();
  private snapshotFloors: Map<string, ReminderCursor> = new Map();
  private subagents: Map<string, boolean> = new Map();

  private rememberThread(scope: string, thread: ThreadSummary): void {
    const key = reminderKey(scope, thread.id, 'source', '');
    const child =
      this.subagents.get(key) === true ||
      thread.isSubagent === true ||
      thread.source === 'subAgent';
    this.subagents.delete(key);
    this.subagents.set(key, child);
    if (this.subagents.size > SEEN_LIMIT)
      this.subagents.delete(Array.from(this.subagents.keys())[0]);
  }

  private claim(key: string): boolean {
    if (!key || key.length > KEY_LIMIT || this.seen.includes(key)) return false;
    this.seen = this.seen.concat([key]).slice(-SEEN_LIMIT);
    this.seenRevision++;
    return true;
  }

  private rememberAnswers(scope: string, threadId: string, item: ConversationItem): void {
    if (item.role !== 'user' || (item.delivery !== undefined && item.delivery !== 'confirmed'))
      return;
    for (const id of item.answeredQuestionIds || []) {
      if (id) this.claim(reminderKey(scope, threadId, 'answer', id));
    }
  }

  seed(scope: string, snapshot: ThreadSnapshot): void {
    const threadId = snapshot.thread.id;
    if (!scope || !threadId) return;
    this.rememberThread(scope, snapshot.thread);
    const cursor = snapshot.eventCursor;
    if (cursor && cursor.epoch && Number.isSafeInteger(cursor.seq) && cursor.seq >= 0) {
      const key = reminderKey(scope, threadId, 'cursor', '');
      const previous = this.snapshotFloors.get(key);
      if (!previous || previous.epoch !== cursor.epoch || previous.seq < cursor.seq) {
        this.snapshotFloors.delete(key);
        this.snapshotFloors.set(key, { epoch: cursor.epoch, seq: cursor.seq });
        if (this.snapshotFloors.size > 200) {
          const oldest = Array.from(this.snapshotFloors.keys())[0];
          this.snapshotFloors.delete(oldest);
        }
      }
    }
    for (const item of snapshot.items) {
      this.rememberAnswers(scope, threadId, item);
      if (item.id && item.questions?.length)
        this.claim(reminderKey(scope, threadId, 'question', item.id));
    }
    if (snapshot.contextUser) this.rememberAnswers(scope, threadId, snapshot.contextUser);
    for (const request of snapshot.pendingRequests) {
      if (request.id) this.claim(reminderKey(scope, threadId, 'request', request.id));
    }
    // Completed items do not prove their turn has finished. In particular, never
    // mark the active turn as notified while seeding a partially generated reply.
  }

  /** Replay events buffered during an initial snapshot read, after calling seed. */
  replay(scope: string, envelope: EventEnvelope): SessionReminder[] {
    return this.observe(scope, envelope, true);
  }

  observe(scope: string, envelope: EventEnvelope, replay: boolean = false): SessionReminder[] {
    if (!scope || !envelope.epoch || !Number.isSafeInteger(envelope.seq) || envelope.seq < 0)
      return [];
    if (!replay) {
      const previous = this.cursors.get(scope);
      if (previous && previous.epoch === envelope.epoch && envelope.seq <= previous.seq) return [];
      this.cursors.delete(scope);
      this.cursors.set(scope, { epoch: envelope.epoch, seq: envelope.seq });
      if (this.cursors.size > 64) this.cursors.delete(Array.from(this.cursors.keys())[0]);
    }
    const event = envelope.event;
    if (event.type === 'thread.changed' && event.thread) {
      this.rememberThread(scope, event.thread);
      return [];
    }
    let threadId: string = '';
    if (event.type === 'request.pending' && event.request) threadId = event.request.threadId;
    else if (
      event.type === 'turn.completed' ||
      event.type === 'request.resolved' ||
      event.type === 'item.updated'
    )
      threadId = event.threadId || '';
    if (!threadId) return [];
    const silent =
      event.notificationEligible === false ||
      this.subagents.get(reminderKey(scope, threadId, 'source', '')) === true;
    const floor = this.snapshotFloors.get(reminderKey(scope, threadId, 'cursor', ''));
    if (floor && floor.epoch === envelope.epoch && envelope.seq <= floor.seq) return [];
    if (event.type === 'turn.completed' && event.turnId) {
      const id = reminderKey(scope, threadId, 'turn', event.turnId);
      if (!this.claim(id) || event.status !== 'completed' || silent) return [];
      return [{ id: id, threadId: threadId, kind: 'completed' }];
    }
    if (event.type === 'request.resolved' && event.requestId) {
      this.claim(reminderKey(scope, threadId, 'request', event.requestId));
      return [];
    }
    if (event.type === 'request.pending' && event.request) {
      const request = event.request;
      if (!request.id) return [];
      const id = reminderKey(scope, threadId, 'request', request.id);
      if (!this.claim(id) || request.responding || silent) return [];
      return [
        {
          id: id,
          threadId: threadId,
          kind: request.kind === 'userInput' ? 'question' : 'approval',
        },
      ];
    }
    if (event.type !== 'item.updated' || !event.item) return [];
    const item = event.item;
    this.rememberAnswers(scope, threadId, item);
    if (
      !item.id ||
      (item.role !== 'assistant' && item.type !== 'agentMessage') ||
      !item.questions?.length
    )
      return [];
    const id = reminderKey(scope, threadId, 'question', item.id);
    if (!this.claim(id)) return [];
    if (item.status === 'failed' || item.status === 'interrupted' || silent) return [];
    const unanswered = item.questions.some(
      (question: InputQuestion) =>
        !!question.id && !this.seen.includes(reminderKey(scope, threadId, 'answer', question.id)),
    );
    return unanswered ? [{ id: id, threadId: threadId, kind: 'question' }] : [];
  }

  seenVersion(): number {
    return this.seenRevision;
  }

  dump(): string {
    return JSON.stringify(this.seen);
  }

  restore(raw: string): void {
    // The bounded record is not trusted even when loaded from app-private storage.
    if (raw.length > (KEY_LIMIT + 16) * SEEN_LIMIT) return;
    try {
      const values = JSON.parse(raw) as string[];
      if (!Array.isArray(values)) return;
      for (const value of values.slice(-SEEN_LIMIT)) {
        if (typeof value === 'string' && value.length > 0 && value.length <= KEY_LIMIT)
          this.claim(value);
      }
    } catch {
      // A malformed preference must not prevent live notifications or startup.
    }
  }

  clear(): void {
    if (this.seen.length > 0) this.seenRevision++;
    this.seen = [];
    this.cursors.clear();
    this.snapshotFloors.clear();
    this.subagents.clear();
  }
}
