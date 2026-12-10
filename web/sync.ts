import { LiveReadError } from './api';
import { StaleTargetRequest } from './targets';

interface SnapshotPreview<T> {
  show(snapshot: T): void;
  failed?(error: unknown): void;
  delayMs?: number;
}

/** Coalesce reads only within an explicitly versioned connection/selection scope. */
export class SnapshotReads<T> {
  private pending: { key: string; task: Promise<T> } | undefined;

  run(key: string, read: () => Promise<T>): Promise<T> {
    if (this.pending?.key === key) return this.pending.task;
    const task = read().finally(() => {
      if (this.pending?.task === task) this.pending = undefined;
    });
    this.pending = { key, task };
    return task;
  }

  clear(): void {
    this.pending = undefined;
  }
}

/** Only an ordinary subscription transport failure can fall back to history. */
export async function readLatestSnapshot<T>(
  subscribe: () => Promise<T>,
  history: () => Promise<T>,
  isCurrent: () => boolean,
  retryWrite = false,
  preview?: SnapshotPreview<T>,
): Promise<{ snapshot: T; historyOnly: boolean }> {
  const current = () => {
    if (!isCurrent()) throw new StaleTargetRequest();
  };
  let finished = false;
  let historyRead: Promise<T> | undefined;
  let historyTimeout: ReturnType<typeof setTimeout> | undefined;
  const readHistory = () =>
    (historyRead ??= new Promise<T>((resolve, reject) => {
      // A stalled HTTP preview must not leave the fallback (and spinner) pending forever.
      historyTimeout = setTimeout(
        () => reject(new LiveReadError('读取历史消息超时，请重新同步。')),
        15_000,
      );
      void Promise.resolve()
        .then(history)
        .then(resolve, reject)
        .finally(() => clearTimeout(historyTimeout));
    }));
  const timer =
    preview && !retryWrite
      ? setTimeout(() => {
          if (finished || !isCurrent()) return;
          void readHistory()
            .then(
              (snapshot) => {
                if (!finished && isCurrent()) preview.show(snapshot);
              },
              (error) => {
                // A best-effort preview must not replace the subscription result.
                if (!finished && isCurrent()) preview.failed?.(error);
              },
            )
            .catch(() => {});
        }, preview.delayMs ?? 400)
      : undefined;
  try {
    current();
    const snapshot = await subscribe();
    current();
    return { snapshot, historyOnly: false };
  } catch (error) {
    current();
    if (retryWrite || !(error instanceof LiveReadError)) throw error;
    try {
      const snapshot = await readHistory();
      current();
      return { snapshot, historyOnly: true };
    } catch (fallbackError) {
      current();
      throw fallbackError;
    }
  } finally {
    finished = true;
    clearTimeout(timer);
    clearTimeout(historyTimeout);
  }
}
