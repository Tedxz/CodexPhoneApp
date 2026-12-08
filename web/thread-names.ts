import type { ThreadSummary } from '../shared/protocol';

export interface ThreadNameChange {
  threadId: string;
  name: string;
  state: 'sending' | 'unknown';
}

export type ThreadName = Pick<ThreadSummary, 'id' | 'title'> &
  Partial<Pick<ThreadSummary, 'preview'>>;

/** Live titles also cover cached workspace pages; later reads can replace them. */
export class ThreadNameTracker {
  private entries = new Map<string, ThreadName & { revision: number }>();
  private previews = new Map<string, { value: string; updatedAt: number; revision: number }>();
  revision = 0;

  private recordName(thread: ThreadName): void {
    this.entries.delete(thread.id);
    this.entries.set(thread.id, { id: thread.id, title: thread.title, revision: ++this.revision });
    while (this.entries.size > 500) {
      const id = this.entries.keys().next().value!;
      this.entries.delete(id);
      this.previews.delete(id);
    }
  }

  /** An explicit live empty preview is authoritative; a rename-only reply is not. */
  record(thread: ThreadName & Partial<Pick<ThreadSummary, 'updatedAt'>>): void {
    this.recordName(thread);
    if (thread.preview !== undefined)
      this.previews.set(thread.id, {
        value: thread.preview,
        updatedAt: thread.updatedAt ?? this.previews.get(thread.id)?.updatedAt ?? 0,
        revision: this.revision,
      });
  }

  reconcile(threads: ThreadSummary[], started: number): ThreadSummary[] {
    return threads.map((thread) => {
      const latest = this.entries.get(thread.id);
      let next = thread;
      if (latest && latest.revision > started) next = { ...thread, title: latest.title };
      else this.recordName(thread);
      const preview = this.previews.get(thread.id);
      if (
        preview &&
        (preview.revision > started || (!thread.preview && thread.updatedAt <= preview.updatedAt))
      )
        return { ...next, preview: preview.value };
      this.previews.set(thread.id, {
        value: thread.preview,
        updatedAt: thread.updatedAt,
        revision: ++this.revision,
      });
      return next;
    });
  }

  values(): ThreadName[] {
    return [...this.entries.values()].map(({ id, title }) => ({
      id,
      title,
      ...(this.previews.has(id) ? { preview: this.previews.get(id)!.value } : {}),
    }));
  }

  clear(): void {
    this.entries.clear();
    this.previews.clear();
    this.revision++;
  }
}

/** Expanded workspace pages retain their pagination while live summaries are refreshed. */
export function applyThreadNames(threads: ThreadSummary[], latest: ThreadName[]): ThreadSummary[] {
  const names = new Map(latest.map((thread) => [thread.id, thread]));
  return threads.map((thread) => {
    const summary = names.get(thread.id);
    if (!summary) return thread;
    const preview = summary.preview ?? thread.preview;
    return summary.title === thread.title && preview === thread.preview
      ? thread
      : { ...thread, title: summary.title, preview };
  });
}

export function threadNameError(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) return '名称不能包含换行或控制字符。';
  if (!value.trim()) return '请输入会话名称。';
  if (value.trim().length > 200) return '会话名称不能超过 200 个字符。';
  return '';
}

export function renamedThreadTitle(result: unknown, threadId: string): string | undefined {
  if (!result || typeof result !== 'object' || !('thread' in result)) return;
  const thread = result.thread;
  if (
    !thread ||
    typeof thread !== 'object' ||
    !('id' in thread) ||
    thread.id !== threadId ||
    !('title' in thread) ||
    typeof thread.title !== 'string' ||
    threadNameError(thread.title)
  )
    return;
  return thread.title;
}

/** A lost reply must be checked before another write to the same thread. */
export class ThreadNameChanges {
  private entries = new Map<string, ThreadNameChange>();

  get(threadId: string): ThreadNameChange | undefined {
    return this.entries.get(threadId);
  }

  begin(threadId: string, name: string): ThreadNameChange | undefined {
    if (this.entries.has(threadId) || threadNameError(name)) return;
    const change: ThreadNameChange = { threadId, name: name.trim(), state: 'sending' };
    this.entries.set(threadId, change);
    return change;
  }

  finish(change: ThreadNameChange, unknown = false): boolean {
    if (this.entries.get(change.threadId) !== change) return false;
    if (unknown) change.state = 'unknown';
    else this.entries.delete(change.threadId);
    return true;
  }

  observe(threadId: string, title: string): boolean {
    const change = this.entries.get(threadId);
    if (change?.state !== 'unknown' || change.name !== title) return false;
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
