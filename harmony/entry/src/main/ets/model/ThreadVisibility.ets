// Generated from shared/thread-visibility.ts; run npm run generate:shared. Do not edit.
import { ThreadSummary, ThreadVisibilitySummary, WorkspaceSummary } from './Protocol';

export const THREAD_INACTIVITY_MS = 3 * 24 * 60 * 60 * 1000;

export interface ThreadVisibilityOverride {
  id: string;
  mode: 'hidden' | 'visible';
}

/** Unknown activity times stay visible; hiding is a presentation preference only. */
export function threadHiddenReason(
  thread: ThreadVisibilitySummary,
  overrides: ThreadVisibilityOverride[],
  now: number = Date.now(),
): 'manual' | 'inactive' | '' {
  const preference = overrides.find((entry: ThreadVisibilityOverride) => entry.id === thread.id);
  if (preference?.mode === 'hidden') return 'manual';
  if (preference?.mode === 'visible') return '';
  if (thread.status === 'active' || !!thread.activeTurnId) return '';
  const activity =
    thread.lastActivityAt !== undefined &&
    Number.isFinite(thread.lastActivityAt) &&
    thread.lastActivityAt > 0
      ? thread.lastActivityAt
      : thread.updatedAt;
  if (!Number.isFinite(activity) || activity <= 0 || !Number.isFinite(now)) return '';
  return now - activity >= THREAD_INACTIVITY_MS ? 'inactive' : '';
}

export function visibleThreads(
  threads: ThreadSummary[],
  overrides: ThreadVisibilityOverride[],
  includeHidden: boolean,
  now: number = Date.now(),
): ThreadSummary[] {
  return includeHidden
    ? threads.slice()
    : threads.filter((thread: ThreadSummary) => !threadHiddenReason(thread, overrides, now));
}

/** Never infer an empty workspace from a partial page or an older gateway's totals. */
export function workspaceHasVisibleThreads(
  workspace: WorkspaceSummary,
  overrides: ThreadVisibilityOverride[],
  includeHidden: boolean,
  now: number = Date.now(),
): boolean {
  if (includeHidden) return true;
  const threads = workspace.visibilityThreads;
  if (!threads || threads.length !== workspace.threadCount) return true;
  if (
    new Set(threads.map((thread: ThreadVisibilitySummary) => thread.id)).size !==
    workspace.threadCount
  )
    return true;
  return threads.some(
    (thread: ThreadVisibilitySummary) => !threadHiddenReason(thread, overrides, now),
  );
}

/** Explicit restore overrides automatic inactivity hiding until the next manual hide. */
export function setThreadVisibility(
  overrides: ThreadVisibilityOverride[],
  id: string,
  mode: 'hidden' | 'visible',
): ThreadVisibilityOverride[] {
  if (!id || (mode !== 'hidden' && mode !== 'visible')) return overrides.slice();
  return overrides
    .filter((entry: ThreadVisibilityOverride) => entry.id !== id)
    .concat([{ id: id, mode: mode }]);
}

export function parseThreadVisibility(raw: string): ThreadVisibilityOverride[] {
  try {
    const entries = JSON.parse(raw) as ThreadVisibilityOverride[];
    if (!Array.isArray(entries)) return [];
    const result = new Map<string, ThreadVisibilityOverride>();
    entries.forEach((entry: ThreadVisibilityOverride) => {
      if (
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof entry.id === 'string' &&
        entry.id.length > 0 &&
        (entry.mode === 'hidden' || entry.mode === 'visible')
      ) {
        result.set(entry.id, { id: entry.id, mode: entry.mode });
      }
    });
    return Array.from(result.values());
  } catch {
    return [];
  }
}

export function threadVisibilityKey(server: string, target: string): string {
  return `codex-phone:thread-visibility:v1:${JSON.stringify([server, target])}`;
}
