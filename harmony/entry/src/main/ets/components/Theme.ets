// Keep resource references so existing views follow system color-mode changes.
export const PAGE_BACKGROUND: Resource = $r('app.color.page_background');
export const CARD_BACKGROUND: Resource = $r('app.color.card_background');
export const SURFACE_SUBTLE: Resource = $r('app.color.surface_subtle');
export const CODE_BACKGROUND: Resource = $r('app.color.code_background');
export const INK: Resource = $r('app.color.text_primary');
export const MUTED: Resource = $r('app.color.text_secondary');
export const GREEN: Resource = $r('app.color.accent');
export const PALE_GREEN: Resource = $r('app.color.accent_subtle');
export const PRIMARY_BACKGROUND: Resource = $r('app.color.primary_background');
export const ON_PRIMARY: Resource = $r('app.color.on_primary');
export const BORDER: Resource = $r('app.color.border');
export const HAIRLINE: Resource = $r('app.color.hairline');
export const ERROR: Resource = $r('app.color.error');
export const ERROR_BACKGROUND: Resource = $r('app.color.error_background');
export const DANGER_BACKGROUND: Resource = $r('app.color.danger_background');
export const ON_DANGER: Resource = $r('app.color.on_danger');
export const WARNING: Resource = $r('app.color.warning');
export const WARNING_BACKGROUND: Resource = $r('app.color.warning_background');
export const REQUEST_FIELD: Resource = $r('app.color.request_field');
export const REQUEST_BORDER: Resource = $r('app.color.request_border');
export const COMPOSER_BORDER: Resource = $r('app.color.composer_border');
export const FLOATING_SHADOW: Resource = $r('app.color.floating_shadow');
export const SUBTLE_SHADOW: Resource = $r('app.color.subtle_shadow');
export const DIFF_ADDED_BG: Resource = $r('app.color.diff_added_bg');
export const DIFF_ADDED_TEXT: Resource = $r('app.color.diff_added_text');
export const DIFF_REMOVED_BG: Resource = $r('app.color.diff_removed_bg');
export const DIFF_REMOVED_TEXT: Resource = $r('app.color.diff_removed_text');
export const RADIUS_CARD: number = 20;
export const RADIUS_CONTROL: number = 14;
export const RADIUS_FIELD: number = 24;

export function workspaceName(path: string): string {
  if (!path) return '未指定工作路径';
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || path;
}

export function threadStatus(status: string): string {
  if (status === 'active') return '运行中';
  if (status === 'systemError') return '需要关注';
  if (status === 'notLoaded') return '历史会话';
  return '就绪';
}

export function shortTime(time: number): string {
  if (!time) return '';
  const date = new Date(time);
  const minute = date.getMinutes().toString().padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${minute}`;
}

export function clientTypeLabel(type?: string): string {
  if (type === 'harmony') return 'HarmonyOS App';
  if (type === 'browser') return '浏览器';
  return '旧版授权';
}

export function lastUsedLabel(time?: number): string {
  if (!time || !Number.isFinite(time) || time <= 0) return '最近使用未知';
  return `最近使用 · ${shortTime(time)}`;
}

export function toolLabel(type: string): string {
  if (type === 'commandExecution') return '命令执行';
  if (type === 'fileChange') return '文件变更';
  if (type === 'reasoning') return '思考摘要';
  if (type === 'plan') return '执行计划';
  if (type === 'diff') return '变更汇总';
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') return '工具调用';
  if (type === 'error') return '执行异常';
  if (type === 'turnStatus') return '任务状态';
  if (type === 'contextCompaction') return '上下文整理';
  return type || '执行记录';
}

export function itemStatus(status: string): string {
  if (status === 'pending') return '待确认';
  if (status === 'inProgress') return '进行中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'interrupted') return '已停止';
  return status;
}
