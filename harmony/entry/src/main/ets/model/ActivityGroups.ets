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

/** Empty output only implies waiting when the activity is explicitly running. */
export function activityDetailText(item: ConversationItem): string {
  if (item.text.trim()) return item.text;
  if (item.type === 'reasoning') {
    return item.status === 'inProgress' ? '正在思考，等待摘要…' : '未提供思考摘要';
  }
  return item.status === 'inProgress' ? '正在处理…' : '未提供详细内容';
}

/** Fold each activity run, including the live tail; dialogue and questions stay visible. */
export function activityRows(
  items: ConversationItem[],
  previousRows: ActivityRow[] = [],
): ActivityRow[] {
  const rows: ActivityRow[] = [];
  const previousGroups = new Map<string, string>();
  for (const row of previousRows) {
    if (row.kind !== 'activity') continue;
    for (const item of row.items) previousGroups.set(item.id, row.id);
  }
  const usedIds = new Set<string>();
  let start = 0;
  const appendActivity = (end: number, fallbackId: string): void => {
    const groupItems = items.slice(start, end);
    let id = fallbackId;
    // Reuse an overlapping group when history grows or a live tail gains its
    // following reply. A newly split group must not inherit the same ID twice.
    for (const item of groupItems) {
      const previous = previousGroups.get(item.id);
      if (previous && !usedIds.has(previous)) {
        id = previous;
        break;
      }
    }
    let suffix = 0;
    while (usedIds.has(id)) id = `${fallbackId}:${++suffix}`;
    usedIds.add(id);
    rows.push({ id, kind: 'activity', items: groupItems, startIndex: start, endIndex: end - 1 });
  };
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    // Preserve every question-bearing item, including an empty question array.
    // Old gateways represented submitted input as a pending status card. Keep
    // that original text visible during rolling client/server upgrades too.
    const legacyPendingInput =
      item.type === 'turnStatus' &&
      item.status === 'pending' &&
      item.text.startsWith('消息待确认\n\n');
    if (!item.role && item.questions === undefined && !legacyPendingInput) continue;
    if (start < index) {
      appendActivity(index, `activity:${item.id}`);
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
  if (start < items.length) {
    appendActivity(items.length, `activity:tail:${items[start].id}`);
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
