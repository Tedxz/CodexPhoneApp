// Generated from shared/message-delivery.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import { ConversationItem, ThreadSnapshot } from './Protocol';

/** Visible user-message delivery states stay distinct from backend completion. */
export function messageDeliveryLabel(item: ConversationItem): string {
  if (item.role !== 'user' || !item.delivery) return '';
  if (item.delivery === 'sending') return '正在提交';
  if (item.delivery === 'submitted') return '已提交，等待后端确认';
  if (item.delivery === 'unknown') return '结果待确认';
  if (item.delivery === 'failed') return '发送失败';
  return '';
}

/** Transport uncertainty stays scoped to one message until checked or confirmed. */
export class MessageDeliveries {
  private pending: Map<string, Set<string>> = new Map();
  private acknowledged: Set<string> = new Set();

  reconcileSnapshot(snapshot: ThreadSnapshot): void {
    if (!snapshot.cache) this.reconcile(snapshot.thread.id, snapshot.items);
  }

  reconcile(threadId: string, items: ConversationItem[]): void {
    const pending = this.pending.get(threadId) || new Set<string>();
    for (const item of items) {
      if (item.role !== 'user') continue;
      if (item.delivery === 'unknown') {
        if (!this.wasAcknowledged(threadId, item.id)) pending.add(item.id);
      } else if (
        item.delivery === undefined ||
        item.delivery === 'confirmed' ||
        item.delivery === 'failed'
      ) {
        pending.delete(item.id);
      }
    }
    if (pending.size > 0) this.pending.set(threadId, pending);
    else this.pending.delete(threadId);
  }

  hasUnknown(threadId: string | null | undefined): boolean {
    if (!threadId) return false;
    const set = this.pending.get(threadId);
    return !!set && set.size > 0;
  }

  wasAcknowledged(threadId: string, itemId: string): boolean {
    return this.acknowledged.has(JSON.stringify([threadId, itemId]));
  }

  confirmUnknown(threadId: string): void {
    const pending = this.pending.get(threadId);
    if (pending) {
      pending.forEach((id: string) => {
        this.acknowledged.add(JSON.stringify([threadId, id]));
      });
    }
    this.pending.delete(threadId);
  }

  clear(): void {
    this.pending.clear();
    this.acknowledged.clear();
  }
}
