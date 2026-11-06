// Generated from shared/workspace-visibility.ts; run npm run generate:shared. Do not edit.
import { ThreadSummary, ThreadVisibilitySummary, WorkspaceSummary } from './Protocol';

interface PendingWorkspaceThread {
  thread: ThreadSummary;
  expiresAt: number;
}

function complete(workspace: WorkspaceSummary): boolean {
  const entries = workspace.visibilityThreads;
  return (
    !!entries &&
    entries.length === workspace.threadCount &&
    new Set(entries.map((thread: ThreadVisibilitySummary) => thread.id)).size ===
      workspace.threadCount
  );
}

function applyThread(workspaces: WorkspaceSummary[], thread: ThreadSummary): WorkspaceSummary[] {
  let found = false;
  const result = workspaces.map((workspace: WorkspaceSummary): WorkspaceSummary => {
    const entries = workspace.visibilityThreads;
    const contained = entries?.some((item: ThreadVisibilitySummary) => item.id === thread.id);
    if (workspace.cwd !== thread.cwd && !contained) return workspace;
    if (workspace.cwd === thread.cwd) found = true;
    const updatedAt =
      workspace.cwd === thread.cwd
        ? Math.max(workspace.updatedAt, thread.updatedAt)
        : workspace.updatedAt;
    if (!complete(workspace))
      return {
        cwd: workspace.cwd,
        threadCount: workspace.threadCount,
        activeCount: workspace.activeCount,
        updatedAt,
      };
    const next = entries!.filter((item: ThreadVisibilitySummary) => item.id !== thread.id);
    if (workspace.cwd === thread.cwd)
      next.push({
        id: thread.id,
        status: thread.status,
        updatedAt: thread.updatedAt,
        activeTurnId: thread.activeTurnId,
        lastActivityAt: thread.lastActivityAt,
      });
    return {
      cwd: workspace.cwd,
      updatedAt,
      threadCount: next.length,
      activeCount: next.filter(
        (item: ThreadVisibilitySummary) => item.status === 'active' || !!item.activeTurnId,
      ).length,
      visibilityThreads: next,
    };
  });
  // A new path may contain other, as yet unscanned threads. Keep its membership unknown.
  if (!found)
    result.push({
      cwd: thread.cwd,
      threadCount: 1,
      updatedAt: thread.updatedAt,
      activeCount: thread.status === 'active' || thread.activeTurnId ? 1 : 0,
    });
  return result;
}

/** Preserve live changes until a complete catalog confirms them, including reused older scans. */
export class WorkspaceVisibilityTracker {
  private pending = new Map<string, PendingWorkspaceThread>();

  record(thread: ThreadSummary, now: number = Date.now()): void {
    this.pending.delete(thread.id);
    this.pending.set(thread.id, { thread, expiresAt: now + 30_000 });
    if (this.pending.size > 500) this.pending.delete(this.pending.keys().next().value!);
  }
  clear(): void {
    this.pending.clear();
  }

  apply(workspaces: WorkspaceSummary[]): WorkspaceSummary[] {
    for (const pending of this.pending.values())
      workspaces = applyThread(workspaces, pending.thread);
    return workspaces;
  }

  reconcile(workspaces: WorkspaceSummary[], now: number = Date.now()): WorkspaceSummary[] {
    for (const pending of this.pending.values()) {
      const thread = pending.thread;
      // A later successful catalog must eventually win for archived/deleted or unindexed threads.
      if (now >= pending.expiresAt) {
        this.pending.delete(thread.id);
        continue;
      }
      const workspace = workspaces.find((item: WorkspaceSummary) => item.cwd === thread.cwd);
      const entry = workspace?.visibilityThreads?.find(
        (item: ThreadVisibilitySummary) => item.id === thread.id,
      );
      if (
        workspace &&
        complete(workspace) &&
        entry &&
        (entry.updatedAt > thread.updatedAt ||
          (entry.updatedAt === thread.updatedAt &&
            entry.status === thread.status &&
            entry.activeTurnId === thread.activeTurnId &&
            entry.lastActivityAt === thread.lastActivityAt))
      )
        this.pending.delete(thread.id);
    }
    return this.apply(workspaces);
  }
}
