import type { HistorySyncCursor, ThreadSnapshot } from '../shared/protocol';
import { applyHistoryDelta, validHistoryBase } from '../shared/history-sync';
import { StaleTargetRequest } from './targets';

export interface HistoryReadOptions {
  history?: HistorySyncCursor;
  retryWrite?: boolean;
  forceRefresh?: boolean;
}

/** Capture one immutable base for the entire read. Only malformed read results get one fallback. */
export async function readIncrementalHistory(
  read: (options: HistoryReadOptions) => Promise<ThreadSnapshot>,
  candidate: ThreadSnapshot | undefined,
  isCurrent: () => boolean,
  retryWrite = false,
  forceRefresh = false,
): Promise<{ snapshot: ThreadSnapshot; base?: ThreadSnapshot }> {
  const current = () => {
    if (!isCurrent()) throw new StaleTargetRequest();
  };
  const base = candidate && validHistoryBase(candidate) ? candidate : undefined;
  current();
  const reply = await read({
    ...(!forceRefresh && base ? { history: base.history } : {}),
    ...(retryWrite ? { retryWrite: true } : {}),
    ...(forceRefresh ? { forceRefresh: true } : {}),
  });
  current();
  let complete = applyHistoryDelta(base, reply);
  let retainedBase = forceRefresh ? undefined : base;
  if (!complete && !retryWrite) {
    // Re-read the current gateway snapshot once. Do not trigger a second upstream full refresh.
    retainedBase = undefined;
    const full = await read({});
    current();
    complete = applyHistoryDelta(undefined, full);
  }
  if (!complete) throw new Error('会话增量校验失败，请重新同步。');
  return { snapshot: complete, base: retainedBase };
}
