import { ThreadPage, ThreadSummary, ThreadVisibilitySummary, WorkspacePage, WorkspaceSummary } from './Protocol';

export interface CatalogCacheEntry { scope: string; query: string; encoded: string }

/** Display-only list pages, separated by authorization and exact query. */
export class CatalogCache {
  private entries: Map<string, CatalogCacheEntry> = new Map();
  private bytes: number = 0;
  put(scope: string, query: string, encoded: string): void {
    if (!scope || !query || !encoded || encoded.length > 512 * 1024) return;
    const key = JSON.stringify([scope, query]);
    this.remove(key);
    while (this.entries.size >= 64 || this.bytes + encoded.length * 2 > 4 * 1024 * 1024) {
      const first = Array.from(this.entries.keys())[0];
      if (!first) return;
      this.remove(first);
    }
    this.entries.set(key, { scope: scope, query: query, encoded: encoded });
    this.bytes += encoded.length * 2;
  }
  get(scope: string, query: string): string | undefined {
    const key = JSON.stringify([scope, query]);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key); this.entries.set(key, entry);
    return entry.encoded;
  }
  records(): CatalogCacheEntry[] { return Array.from(this.entries.values()); }
  dump(): string { return JSON.stringify(this.records()); }
  restore(encoded: string): void {
    this.clear();
    if (!encoded || encoded.length > 4 * 1024 * 1024) return;
    try {
      const entries = JSON.parse(encoded) as CatalogCacheEntry[];
      if (!Array.isArray(entries) || entries.length > 64) return;
      for (const entry of entries) {
        if (entry && typeof entry.scope === 'string' && entry.scope.length <= 2048 &&
          typeof entry.query === 'string' && entry.query.length <= 8192 && typeof entry.encoded === 'string')
          this.put(entry.scope, entry.query, entry.encoded);
      }
    } catch {}
  }
  clearServer(serverId: string): void {
    for (const key of Array.from(this.entries.keys())) {
      try { if ((JSON.parse(this.entries.get(key)!.scope) as string[])[0] === serverId) this.remove(key); } catch {}
    }
  }
  clear(): void { this.entries.clear(); this.bytes = 0; }
  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (entry) { this.bytes -= entry.encoded.length * 2; this.entries.delete(key); }
  }
}


function validTime(value: number): boolean { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }
function visibility(row: ThreadVisibilitySummary): ThreadVisibilitySummary | undefined {
  if (!row || Array.isArray(row) || typeof row.id !== 'string' || !row.id ||
    !['notLoaded', 'idle', 'active', 'systemError'].includes(row.status) || !validTime(row.updatedAt) ||
    (row.activeTurnId !== undefined && typeof row.activeTurnId !== 'string') ||
    (row.lastActivityAt !== undefined && !validTime(row.lastActivityAt))) return undefined;
  return { id: row.id, status: row.status, updatedAt: row.updatedAt,
    activeTurnId: row.activeTurnId, lastActivityAt: row.lastActivityAt };
}

/** Treat malformed local metadata as a miss, never as a partially trusted UI object. */
export function parseCachedThreadPage(encoded: string): ThreadPage | undefined {
  if (!encoded || encoded.length > 512 * 1024) return undefined;
  try {
    const page = JSON.parse(encoded) as ThreadPage;
    if (!page || Array.isArray(page) || !Array.isArray(page.data) || page.data.length > 10000 ||
      (page.nextCursor !== null && typeof page.nextCursor !== 'string')) return undefined;
    const rows: ThreadSummary[] = [];
    const ids: Set<string> = new Set();
    for (const row of page.data) {
      const valid = visibility(row);
      if (!valid || ids.has(row.id) || typeof row.title !== 'string' || typeof row.preview !== 'string' ||
        typeof row.cwd !== 'string' || (row.model !== undefined && typeof row.model !== 'string') ||
        (row.source !== undefined && typeof row.source !== 'string') ||
        (row.isSubagent !== undefined && typeof row.isSubagent !== 'boolean') ||
        (row.canAcceptDirectInput !== undefined && typeof row.canAcceptDirectInput !== 'boolean')) return undefined;
      ids.add(row.id);
      rows.push({ id: row.id, title: row.title, preview: row.preview, cwd: row.cwd, status: row.status,
        updatedAt: row.updatedAt, activeTurnId: row.activeTurnId, lastActivityAt: row.lastActivityAt,
        model: row.model, source: row.source, isSubagent: row.isSubagent, canAcceptDirectInput: row.canAcceptDirectInput });
    }
    // Paging must be re-established by the current gateway generation.
    return { data: rows, nextCursor: null };
  } catch { return undefined; }
}

export function parseCachedWorkspacePage(encoded: string): WorkspacePage | undefined {
  if (!encoded || encoded.length > 512 * 1024) return undefined;
  try {
    const page = JSON.parse(encoded) as WorkspacePage;
    if (!page || Array.isArray(page) || !Array.isArray(page.data) || page.data.length > 10000) return undefined;
    const rows: WorkspaceSummary[] = [];
    const paths: Set<string> = new Set();
    for (const row of page.data) {
      if (!row || Array.isArray(row) || typeof row.cwd !== 'string' || paths.has(row.cwd) || !validTime(row.updatedAt) ||
        typeof row.threadCount !== 'number' || !Number.isSafeInteger(row.threadCount) || row.threadCount < 0 ||
        typeof row.activeCount !== 'number' || !Number.isSafeInteger(row.activeCount) || row.activeCount < 0 || row.activeCount > row.threadCount) return undefined;
      paths.add(row.cwd);
      let members: ThreadVisibilitySummary[] | undefined = undefined;
      if (row.visibilityThreads !== undefined) {
        if (!Array.isArray(row.visibilityThreads) || row.visibilityThreads.length !== row.threadCount) return undefined;
        members = [];
        const ids: Set<string> = new Set();
        for (const member of row.visibilityThreads) {
          const valid = visibility(member);
          if (!valid || ids.has(valid.id)) return undefined;
          ids.add(valid.id); members.push(valid);
        }
      }
      rows.push({ cwd: row.cwd, threadCount: row.threadCount, activeCount: row.activeCount,
        updatedAt: row.updatedAt, visibilityThreads: members });
    }
    return { data: rows };
  } catch { return undefined; }
}
