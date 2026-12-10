import type { ConversationItem, ThreadSnapshot } from '../shared/protocol';

/** Transport uncertainty stays scoped to one message until checked or confirmed. */
export class MessageDeliveries {
  private pending = new Map<string, Set<string>>();
  private acknowledged = new Set<string>();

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
    if (pending.size) this.pending.set(threadId, pending);
    else this.pending.delete(threadId);
  }

  hasUnknown(threadId: string | null): boolean {
    return !!threadId && !!this.pending.get(threadId)?.size;
  }

  wasAcknowledged(threadId: string, itemId: string): boolean {
    return this.acknowledged.has(JSON.stringify([threadId, itemId]));
  }

  confirmUnknown(threadId: string): void {
    for (const id of this.pending.get(threadId) || [])
      this.acknowledged.add(JSON.stringify([threadId, id]));
    this.pending.delete(threadId);
  }

  clear(): void {
    this.pending.clear();
    this.acknowledged.clear();
  }
}
