// Generated from shared/sync.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
export interface SyncInputs {
  live: boolean;
  backendConnected: boolean;
  syncing: boolean;
  hasSnapshot: boolean;
  historyOnly: boolean;
  writerReadOnly: boolean;
  syncFailed: boolean;
  outcomeUnknown: boolean;
  lastSyncedAt?: number;
}

export interface SyncView {
  phase: string;
  label: string;
  detail: string;
  canWrite: boolean;
}

function lastSyncDetail(value?: number): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const offset = -date.getTimezoneOffset();
  const offsetHours = Math.floor(Math.abs(offset) / 60)
    .toString()
    .padStart(2, '0');
  const offsetMinutes = (Math.abs(offset) % 60).toString().padStart(2, '0');
  const day = `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}-${date.getDate().toString().padStart(2, '0')}`;
  const time = `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}:${date.getSeconds().toString().padStart(2, '0')}`;
  return ` 最近同步：${day} ${time}（UTC${offset >= 0 ? '+' : '-'}${offsetHours}:${offsetMinutes}）。`;
}

export function describeSync(input: SyncInputs): SyncView {
  const canWrite =
    input.live &&
    input.backendConnected &&
    input.hasSnapshot &&
    !input.syncing &&
    !input.historyOnly &&
    !input.writerReadOnly &&
    !input.syncFailed;
  let phase = 'live';
  let label = '实时连接正常';
  let detail = '当前已载入的消息已同步，较早的历史可继续加载。';
  if (input.outcomeUnknown) {
    phase = 'confirming';
    label = '操作结果待确认';
    detail = '连接中断时的操作可能已执行。请同步并核对会话后再决定是否重试。';
  } else if (input.syncing) {
    phase = 'syncing';
    label = '正在同步会话';
    detail = '正在补齐当前会话的消息，完成后恢复可用操作。';
  } else if (!input.backendConnected) {
    phase = 'offline';
    label = '后端暂不可用';
    detail = '网关尚未连接到会话后端，连接恢复后会重新同步。';
  } else if (input.syncFailed) {
    phase = 'error';
    label = '会话同步未完成';
    detail = input.hasSnapshot
      ? '尚未取得最新消息，当前显示上次同步的内容。请重新同步后再操作。'
      : '尚未取得当前会话的消息，请重新同步后再操作。';
  } else if (input.historyOnly) {
    phase = 'history';
    label = '仅能读取历史';
    detail = '正在通过历史接口读取消息。实时连接恢复并同步后才能发送。';
  } else if (!input.live) {
    phase = 'offline';
    label = '实时连接已断开';
    detail = '正在恢复实时连接；当前显示的消息可能不是最新内容。';
  } else if (!input.hasSnapshot) {
    phase = 'connecting';
    label = '等待首次同步';
    detail = '实时连接已建立，正在等待当前会话的消息。';
  } else if (input.writerReadOnly) {
    label = '实时连接正常 · 只读';
    detail = '其他客户端正在使用此会话，当前仅可查看。';
  }
  return {
    phase: phase,
    label: label,
    detail: detail + lastSyncDetail(input.lastSyncedAt),
    canWrite: canWrite,
  };
}
