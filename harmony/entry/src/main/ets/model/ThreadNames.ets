// Generated from shared/thread-names.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import { ThreadSummary } from './Protocol';

export interface ThreadNameChange {
  threadId: string;
  name: string;
  state: 'sending' | 'unknown';
}

export interface ThreadName {
  id: string;
  title: string;
  preview?: string;
}

export interface ThreadNameInput {
  id: string;
  title: string;
  preview?: string;
  updatedAt?: number;
}

interface TrackedThreadName {
  id: string;
  title: string;
  revision: number;
}

interface TrackedThreadPreview {
  value: string;
  updatedAt: number;
  revision: number;
}

interface RenameReplyThread {
  id?: string;
  title?: string;
}

interface RenameReplyEnvelope {
  thread?: RenameReplyThread;
}

function copySummary(thread: ThreadSummary, title: string, preview: string): ThreadSummary {
  const copy: ThreadSummary = {
    id: thread.id,
    title: title,
    preview: preview,
    cwd: thread.cwd,
    status: thread.status,
    updatedAt: thread.updatedAt,
  };
  if (thread.lastActivityAt !== undefined) copy.lastActivityAt = thread.lastActivityAt;
  if (thread.activeTurnId !== undefined) copy.activeTurnId = thread.activeTurnId;
  if (thread.model !== undefined) copy.model = thread.model;
  if (thread.source !== undefined) copy.source = thread.source;
  if (thread.isSubagent !== undefined) copy.isSubagent = thread.isSubagent;
  if (thread.canAcceptDirectInput !== undefined) {
    copy.canAcceptDirectInput = thread.canAcceptDirectInput;
  }
  return copy;
}

/** Live titles also cover cached workspace pages; later reads can replace them. */
export class ThreadNameTracker {
  private entries: Map<string, TrackedThreadName> = new Map();
  private previews: Map<string, TrackedThreadPreview> = new Map();
  revision: number = 0;

  private recordName(thread: ThreadName): void {
    this.entries.delete(thread.id);
    this.entries.set(thread.id, {
      id: thread.id,
      title: thread.title,
      revision: ++this.revision,
    });
    while (this.entries.size > 500) {
      const oldest = Array.from(this.entries.keys())[0];
      if (!oldest) break;
      this.entries.delete(oldest);
      this.previews.delete(oldest);
    }
  }

  /** An explicit live empty preview is authoritative; a rename-only reply is not. */
  record(thread: ThreadNameInput): void {
    this.recordName(thread);
    if (thread.preview !== undefined) {
      const previous = this.previews.get(thread.id);
      this.previews.set(thread.id, {
        value: thread.preview,
        updatedAt:
          thread.updatedAt !== undefined ? thread.updatedAt : previous ? previous.updatedAt : 0,
        revision: this.revision,
      });
    }
  }

  reconcile(threads: ThreadSummary[], started: number): ThreadSummary[] {
    return threads.map((thread: ThreadSummary): ThreadSummary => {
      const latest = this.entries.get(thread.id);
      let title = thread.title;
      if (latest && latest.revision > started) title = latest.title;
      else this.recordName(thread);
      const preview = this.previews.get(thread.id);
      if (
        preview &&
        (preview.revision > started || (!thread.preview && thread.updatedAt <= preview.updatedAt))
      ) {
        return title === thread.title && preview.value === thread.preview
          ? thread
          : copySummary(thread, title, preview.value);
      }
      this.previews.set(thread.id, {
        value: thread.preview,
        updatedAt: thread.updatedAt,
        revision: ++this.revision,
      });
      return title === thread.title ? thread : copySummary(thread, title, thread.preview);
    });
  }

  values(): ThreadName[] {
    const list: ThreadName[] = [];
    this.entries.forEach((entry: TrackedThreadName) => {
      const preview = this.previews.get(entry.id);
      if (preview !== undefined) {
        list.push({ id: entry.id, title: entry.title, preview: preview.value });
      } else {
        list.push({ id: entry.id, title: entry.title });
      }
    });
    return list;
  }

  clear(): void {
    this.entries.clear();
    this.previews.clear();
    this.revision++;
  }
}

/** Expanded workspace pages retain their pagination while live summaries are refreshed. */
export function applyThreadNames(threads: ThreadSummary[], latest: ThreadName[]): ThreadSummary[] {
  const names = new Map<string, ThreadName>();
  latest.forEach((thread: ThreadName) => names.set(thread.id, thread));
  return threads.map((thread: ThreadSummary): ThreadSummary => {
    const summary = names.get(thread.id);
    if (!summary) return thread;
    const preview = summary.preview !== undefined ? summary.preview : thread.preview;
    return summary.title === thread.title && preview === thread.preview
      ? thread
      : copySummary(thread, summary.title, preview);
  });
}

export function threadNameError(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) return '名称不能包含换行或控制字符。';
  if (!value.trim()) return '请输入会话名称。';
  if (value.trim().length > 200) return '会话名称不能超过 200 个字符。';
  return '';
}

export function renamedThreadTitle(result: unknown, threadId: string): string | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const envelope = result as RenameReplyEnvelope;
  const thread = envelope.thread;
  if (!thread || typeof thread !== 'object') return undefined;
  if (thread.id !== threadId || typeof thread.title !== 'string' || threadNameError(thread.title)) {
    return undefined;
  }
  return thread.title;
}

/** A lost reply must be checked before another write to the same thread. */
export class ThreadNameChanges {
  private entries: Map<string, ThreadNameChange> = new Map();

  get(threadId: string): ThreadNameChange | undefined {
    return this.entries.get(threadId);
  }

  begin(threadId: string, name: string): ThreadNameChange | undefined {
    if (this.entries.has(threadId) || threadNameError(name)) return undefined;
    const change: ThreadNameChange = { threadId: threadId, name: name.trim(), state: 'sending' };
    this.entries.set(threadId, change);
    return change;
  }

  finish(change: ThreadNameChange, unknown: boolean = false): boolean {
    if (this.entries.get(change.threadId) !== change) return false;
    if (unknown) change.state = 'unknown';
    else this.entries.delete(change.threadId);
    return true;
  }

  observe(threadId: string, title: string): boolean {
    const change = this.entries.get(threadId);
    if (!change || change.state !== 'unknown' || change.name !== title) return false;
    this.entries.delete(threadId);
    return true;
  }

  checked(change: ThreadNameChange): boolean {
    if (change.state !== 'unknown') return false;
    return this.finish(change);
  }

  clear(): void {
    this.entries.clear();
  }
}
