import type { ThreadSummary, WorkspaceSummary } from '../shared/protocol';

function complete(workspace: WorkspaceSummary): boolean {
  const entries = workspace.visibilityThreads;
  return (
    !!entries &&
    entries.length === workspace.threadCount &&
    new Set(entries.map((thread) => thread.id)).size === workspace.threadCount
  );
}

function applyThread(workspaces: WorkspaceSummary[], thread: ThreadSummary): WorkspaceSummary[] {
  let found = false;
  const result = workspaces.map((workspace) => {
    const entries = workspace.visibilityThreads;
    const contained = entries?.some((item) => item.id === thread.id);
    if (workspace.cwd !== thread.cwd && !contained) return workspace;
    if (workspace.cwd === thread.cwd) found = true;
    const { visibilityThreads: _, ...summary } = workspace;
    const updatedAt =
      workspace.cwd === thread.cwd
        ? Math.max(workspace.updatedAt, thread.updatedAt)
        : workspace.updatedAt;
    if (!complete(workspace)) return { ...summary, updatedAt };
    const next = entries!.filter((item) => item.id !== thread.id);
    if (workspace.cwd === thread.cwd)
      next.push({
        id: thread.id,
        status: thread.status,
        updatedAt: thread.updatedAt,
        activeTurnId: thread.activeTurnId,
        lastActivityAt: thread.lastActivityAt,
      });
    return {
      ...summary,
      updatedAt,
      threadCount: next.length,
      activeCount: next.filter((item) => item.status === 'active' || !!item.activeTurnId).length,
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
  private pending = new Map<string, { thread: ThreadSummary; expiresAt: number }>();

  record(thread: ThreadSummary, now = Date.now()): void {
    this.pending.delete(thread.id);
    this.pending.set(thread.id, { thread, expiresAt: now + 30_000 });
    if (this.pending.size > 500) this.pending.delete(this.pending.keys().next().value!);
  }
  clear(): void {
    this.pending.clear();
  }

  apply(workspaces: WorkspaceSummary[]): WorkspaceSummary[] {
    for (const { thread } of this.pending.values()) workspaces = applyThread(workspaces, thread);
    return workspaces;
  }

  reconcile(workspaces: WorkspaceSummary[], now = Date.now()): WorkspaceSummary[] {
    for (const { thread, expiresAt } of this.pending.values()) {
      // A later successful catalog must eventually win for archived/deleted or unindexed threads.
      if (now >= expiresAt) {
        this.pending.delete(thread.id);
        continue;
      }
      const workspace = workspaces.find((item) => item.cwd === thread.cwd);
      const entry = workspace?.visibilityThreads?.find((item) => item.id === thread.id);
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
