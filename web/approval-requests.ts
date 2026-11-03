import type { PendingRequest } from '../shared/protocol';

export type RequestSubmissionState = 'sending' | 'sent' | 'unknown';
export interface RequestSubmission {
  threadId: string;
  requestId: string;
  state: RequestSubmissionState;
  /** Pending requests can expire on disconnect without proving the response outcome. */
  absent?: boolean;
}

/** Only a successful response or explicit acknowledgement settles an uncertain submission. */
export class RequestSubmissions {
  private entries = new Map<string, RequestSubmission>();

  get(threadId: string, requestId: string): RequestSubmissionState | undefined {
    return this.entries.get(JSON.stringify([threadId, requestId]))?.state;
  }

  hasSending(threadId: string | null): boolean {
    return [...this.entries.values()].some(
      (entry) => entry.threadId === threadId && entry.state === 'sending',
    );
  }

  hasUnknown(threadId: string | null): boolean {
    return [...this.entries.values()].some(
      (entry) => entry.threadId === threadId && entry.state === 'unknown',
    );
  }

  begin(threadId: string, requestId: string): RequestSubmission | undefined {
    const key = JSON.stringify([threadId, requestId]);
    if (this.entries.has(key) || this.hasSending(threadId)) return;
    const entry: RequestSubmission = { threadId, requestId, state: 'sending' };
    this.entries.set(key, entry);
    return entry;
  }

  finish(entry: RequestSubmission, state?: 'sent' | 'unknown'): boolean {
    const key = JSON.stringify([entry.threadId, entry.requestId]);
    if (this.entries.get(key) !== entry) return false;
    if (state) {
      entry.state = state;
      if (state === 'sent' && entry.absent) this.entries.delete(key);
    } else this.entries.delete(key);
    return true;
  }

  reconcile(threadId: string, pending: PendingRequest[]): RequestSubmission[] {
    const resolved: RequestSubmission[] = [];
    const ids = new Set(pending.map((request) => request.id));
    for (const [key, entry] of this.entries) {
      if (entry.threadId === threadId && !ids.has(entry.requestId)) {
        entry.absent = true;
        // A server-side expiry can arrive before the response transport fails.
        // Keep sending/unknown entries until this RPC succeeds or the user checks.
        if (entry.state === 'sent') {
          this.entries.delete(key);
          resolved.push(entry);
        }
      }
    }
    return resolved;
  }

  confirmUnknown(threadId: string): void {
    for (const [key, entry] of this.entries)
      if (entry.threadId === threadId && entry.state === 'unknown') this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export function requestStatus(request: PendingRequest, state?: RequestSubmissionState): string {
  if (state === 'sending') return '提交中';
  if (state || request.responding) return '待确认';
  if (request.kind === 'userInput') return '待回答';
  return request.decisions?.includes('accept') ? '待批准' : '待处理';
}
