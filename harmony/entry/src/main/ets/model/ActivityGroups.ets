// Generated from shared/activity-groups.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import { ConversationItem } from './Protocol';

export interface ActivityRow {
  id: string;
  kind: 'item' | 'activity';
  items: ConversationItem[];
  /** Inclusive indexes in the original item array. */
  startIndex: number;
  endIndex: number;
}

/** Only activity followed by a conversation boundary is eligible for folding. */
export function activityRows(items: ConversationItem[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  let start = 0;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    // Preserve every question-bearing item, including an empty question array.
    if (!item.role && item.questions === undefined) continue;
    if (start < index) {
      rows.push({
        id: `activity:${item.id}`,
        kind: 'activity',
        items: items.slice(start, index),
        startIndex: start,
        endIndex: index - 1,
      });
    }
    rows.push({
      id: `item:${item.id}`,
      kind: 'item',
      items: [item],
      startIndex: index,
      endIndex: index,
    });
    start = index + 1;
  }
  // The live tail remains individually visible until a later boundary arrives.
  for (let index = start; index < items.length; index++) {
    rows.push({
      id: `item:${items[index].id}`,
      kind: 'item',
      items: [items[index]],
      startIndex: index,
      endIndex: index,
    });
  }
  return rows;
}

function activityCategory(type: string): number {
  switch (type) {
    case 'commandExecution':
      return 0;
    case 'reasoning':
      return 1;
    case 'fileChange':
    case 'diff':
      return 2;
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'functionCallOutput':
    case 'sleep':
      return 3;
    case 'collabAgentToolCall':
    case 'subAgentActivity':
      return 4;
    case 'webSearch':
      return 5;
    case 'plan':
      return 6;
    case 'imageView':
    case 'imageGeneration':
      return 7;
    case 'contextCompaction':
      return 8;
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return 9;
    case 'turnStatus':
    case 'error':
      return 10;
    default:
      return 11;
  }
}

/** Summarize types and explicit statuses without inspecting tool output text. */
export function activitySummary(items: ConversationItem[], includeStatus: boolean = true): string {
  const labels: string[] = [
    '命令',
    '思考',
    '文件',
    '工具',
    '子代理',
    '搜索',
    '计划',
    '图片',
    '上下文',
    '审查',
    '状态',
    '其他',
  ];
  const counts: number[] = labels.map((): number => 0);
  let running = 0;
  let abnormal = 0;
  for (const item of items) {
    counts[activityCategory(item.type)]++;
    if (item.status === 'inProgress') running++;
    if (
      item.type === 'error' ||
      item.status === 'failed' ||
      item.status === 'declined' ||
      item.status === 'interrupted'
    ) {
      abnormal++;
    }
  }
  const parts: string[] = [`${items.length} 项活动`];
  let shown = 0;
  let remaining = 0;
  for (let index = 0; index < counts.length; index++) {
    if (!counts[index]) continue;
    if (shown < 3) {
      parts.push(`${counts[index]} ${labels[index]}`);
      shown++;
    } else {
      remaining += counts[index];
    }
  }
  if (remaining) parts.push(`另 ${remaining} 项`);
  if (includeStatus && running) parts.push(`${running} 运行中`);
  if (includeStatus && abnormal) parts.push(`${abnormal} 异常`);
  return parts.join(' · ');
}
