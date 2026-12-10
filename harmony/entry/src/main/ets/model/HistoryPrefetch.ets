// Generated from shared/history-prefetch.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import { ThreadVisibilitySummary } from './Protocol';
import { ThreadVisibilityOverride, threadHiddenReason } from './ThreadVisibility';

function activityAt(thread: ThreadVisibilitySummary): number {
  if (Number.isFinite(thread.lastActivityAt) && (thread.lastActivityAt || 0) > 0)
    return thread.lastActivityAt!;
  return Number.isFinite(thread.updatedAt) ? thread.updatedAt : 0;
}

/** Preload only the three most recently active, non-hidden conversations in this view. */
export function recentHistoryCandidates(
  threads: ThreadVisibilitySummary[],
  overrides: ThreadVisibilityOverride[],
  now: number = Date.now(),
): ThreadVisibilitySummary[] {
  const byId: Map<string, ThreadVisibilitySummary> = new Map<string, ThreadVisibilitySummary>();
  for (const thread of threads) {
    if (!thread.id) continue;
    const previous = byId.get(thread.id);
    if (
      !previous ||
      activityAt(thread) > activityAt(previous) ||
      (activityAt(thread) === activityAt(previous) && thread.updatedAt > previous.updatedAt)
    )
      byId.set(thread.id, thread);
  }
  return Array.from(byId.values())
    .filter((thread: ThreadVisibilitySummary) => !threadHiddenReason(thread, overrides, now))
    .sort(
      (a: ThreadVisibilitySummary, b: ThreadVisibilitySummary) =>
        activityAt(b) - activityAt(a) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    )
    .slice(0, 3);
}

interface PrefetchCheck {
  fingerprint: string;
  checkedAt: number;
  failedAt?: number;
  uncacheable?: boolean;
}

/** This throttles validation attempts, never expires or authorizes cached messages. */
export class HistoryPrefetchLedger {
  private checks: Map<string, PrefetchCheck> = new Map<string, PrefetchCheck>();

  private fingerprint(thread: ThreadVisibilitySummary): string {
    return JSON.stringify([
      thread.updatedAt,
      thread.lastActivityAt,
      thread.status,
      thread.activeTurnId,
    ]);
  }

  shouldRead(scope: string, thread: ThreadVisibilitySummary, now: number = Date.now()): boolean {
    if (!scope || !thread.id || !Number.isFinite(now)) return false;
    const previous = this.checks.get(JSON.stringify([scope, thread.id]));
    if (previous?.uncacheable && previous.fingerprint === this.fingerprint(thread)) return false;
    if (
      previous?.failedAt !== undefined &&
      now >= previous.failedAt &&
      now - previous.failedAt < 30000
    )
      return false;
    return (
      !previous ||
      previous.fingerprint !== this.fingerprint(thread) ||
      now < previous.checkedAt ||
      now - previous.checkedAt >= 30000
    );
  }

  /** Mark before dispatch so failures and timeouts cannot create a tight retry loop. */
  mark(scope: string, thread: ThreadVisibilitySummary, now: number = Date.now()): void {
    if (!scope || !thread.id || !Number.isFinite(now)) return;
    const key = JSON.stringify([scope, thread.id]);
    this.checks.delete(key);
    this.checks.set(key, { fingerprint: this.fingerprint(thread), checkedAt: now });
    while (this.checks.size > 256) this.checks.delete(Array.from(this.checks.keys())[0]);
  }

  /** Even a rapidly changing conversation must back off after a failed read. */
  markFailure(scope: string, thread: ThreadVisibilitySummary, now: number = Date.now()): void {
    this.mark(scope, thread, now);
    const entry = this.checks.get(JSON.stringify([scope, thread.id]));
    if (entry && Number.isFinite(now)) entry.failedAt = now;
  }

  /** Avoid repeatedly downloading a window that cannot fit the local cache. */
  markUncacheable(scope: string, thread: ThreadVisibilitySummary, now: number = Date.now()): void {
    this.mark(scope, thread, now);
    const entry = this.checks.get(JSON.stringify([scope, thread.id]));
    if (entry) entry.uncacheable = true;
  }

  clear(): void {
    this.checks.clear();
  }
}
