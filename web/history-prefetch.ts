import type {
  GatewayEvent,
  HistorySyncCursor,
  ThreadSnapshot,
  ThreadVisibilitySummary,
} from '../shared/protocol';
import { HistoryPrefetchLedger } from '../shared/history-prefetch';
import { validHistoryBase } from '../shared/history-sync';
import { ApiError } from './api';
import { readIncrementalHistory } from './history-read';
import { persistentTail } from './persistent-cache';

interface PrefetchOptions {
  scope: string;
  read(
    id: string,
    history: HistorySyncCursor | undefined,
    signal: AbortSignal,
  ): Promise<ThreadSnapshot>;
  base(id: string): ThreadSnapshot | undefined;
  revision?(id: string): number;
  save(snapshot: ThreadSnapshot): boolean;
  unauthorized?(): void;
  now?: () => number;
}

/** Metadata and a read's own resync notification do not invalidate its body. */
export class HistoryContentVersions {
  private readonly versions = new Map<string, number>();
  private sequence = 0;

  observe(event: GatewayEvent): void {
    if (
      event.type !== 'item.delta' &&
      event.type !== 'item.updated' &&
      event.type !== 'turn.completed'
    )
      return;
    this.sequence++;
    if (this.versions.has(event.threadId)) this.versions.set(event.threadId, this.sequence);
  }

  get(id: string): number {
    if (!this.versions.has(id)) this.versions.set(id, this.sequence);
    while (this.versions.size > 256) this.versions.delete(this.versions.keys().next().value!);
    return this.versions.get(id)!;
  }

  clear(): void {
    this.versions.clear();
  }
}

/** Background reads only fill display caches; interactive subscriptions have a separate path. */
export class HistoryPrefetcher {
  private readonly ledger = new HistoryPrefetchLedger();
  private readonly now: () => number;
  private candidates: ThreadVisibilitySummary[] = [];
  private enabled = false;
  private stopped = false;
  private unsupported = false;
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private active?: { id: string; controller: AbortController };

  constructor(private readonly options: PrefetchOptions) {
    this.now = options.now ?? Date.now;
  }

  update(candidates: ThreadVisibilitySummary[], enabled: boolean): void {
    this.candidates = candidates.slice(0, 3).map((thread) => ({ ...thread }));
    if (!enabled || !this.candidates.length || this.stopped || this.unsupported) {
      this.pause();
      return;
    }
    this.enabled = true;
    if (this.active && !this.candidates.some((thread) => thread.id === this.active!.id)) {
      this.generation++;
      this.active.controller.abort();
    }
    this.schedule(500);
  }

  pause(): void {
    this.enabled = false;
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.active?.controller.abort();
  }

  dispose(): void {
    this.stopped = true;
    this.pause();
    this.candidates = [];
    this.ledger.clear();
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.enabled || this.stopped || this.unsupported || this.active) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, delay);
  }

  private cacheVersion(value: ThreadSnapshot | undefined): string {
    return JSON.stringify([value?.history?.revision, value?.cache?.savedAt]);
  }

  private async run(): Promise<void> {
    if (!this.enabled || this.stopped || this.unsupported || this.active) return;
    const thread = this.candidates.find((candidate) =>
      this.ledger.shouldRead(this.options.scope, candidate, this.now()),
    );
    if (!thread) {
      this.schedule(30_000);
      return;
    }
    this.ledger.mark(this.options.scope, thread, this.now());
    const generation = this.generation;
    const controller = new AbortController();
    const active = { id: thread.id, controller };
    this.active = active;
    const current = () =>
      this.enabled &&
      !this.stopped &&
      !controller.signal.aborted &&
      generation === this.generation &&
      this.candidates.some((entry) => entry.id === thread.id);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 15_000);
    let rejectAborted: (() => void) | undefined;
    try {
      const base = this.options.base(thread.id);
      const version = this.cacheVersion(base);
      const revision = this.options.revision?.(thread.id);
      const aborted = new Promise<never>((_resolve, reject) => {
        rejectAborted = () => reject(new Error('History prefetch canceled'));
        controller.signal.addEventListener('abort', rejectAborted, { once: true });
      });
      const result = await readIncrementalHistory(
        (options) =>
          Promise.race([this.options.read(thread.id, options.history, controller.signal), aborted]),
        base,
        current,
      );
      if (!current()) return;
      if (
        result.snapshot.thread.id !== thread.id ||
        result.snapshot.readOnly !== true ||
        !Number.isFinite(result.snapshot.cache?.savedAt) ||
        result.snapshot.cache!.savedAt < 0 ||
        result.snapshot.items.length > 80 ||
        !validHistoryBase(result.snapshot)
      )
        throw new Error('Invalid read-only history preview');
      // A live subscription or another confirmed read may have updated this replica meanwhile.
      if (version !== this.cacheVersion(this.options.base(thread.id))) return;
      if (revision !== this.options.revision?.(thread.id)) return;
      if (!this.options.save(persistentTail(result.snapshot, this.now())))
        this.ledger.markUncacheable(this.options.scope, thread, this.now());
    } catch (error) {
      if (timedOut || current()) this.ledger.markFailure(this.options.scope, thread, this.now());
      if (!current()) return;
      if (error instanceof ApiError && error.status === 404) {
        this.unsupported = true;
        this.pause();
      } else if (error instanceof ApiError && error.status === 401) {
        this.pause();
        this.options.unauthorized?.();
      }
      // Optional prefetch failures never replace list/chat errors or retry a user operation.
    } finally {
      clearTimeout(timeout);
      if (rejectAborted) controller.signal.removeEventListener('abort', rejectAborted);
      if (this.active === active) this.active = undefined;
      this.schedule(500);
    }
  }
}
