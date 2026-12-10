import { ConversationItem } from './Protocol';

/** Submission is distinct from the backend confirming that it accepted the message. */
export function messageDeliveryLabel(item: ConversationItem): string {
  if (item.role !== 'user') return '';
  if (item.delivery === 'sending') return '正在提交';
  if (item.delivery === 'submitted') return '已提交，等待后端确认';
  if (item.delivery === 'unknown') return '结果待确认';
  if (item.delivery === 'failed') return '发送失败';
  return '';
}
