import { PendingRequest, PermissionProfileOption, ThreadMetadata, TokenUsageBreakdown } from './Protocol';

export interface UsageDetailRow {
  label: string;
  value: string;
}

export interface UsageDetailSection {
  id: string;
  title: string;
  rows: UsageDetailRow[];
  note: string;
}

function count(value: number | undefined): string {
  return value !== undefined && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ?
    value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',') : '未提供';
}

function measurementNote(updatedAt: number | undefined, connected: boolean, now: number): string {
  if (!updatedAt || !Number.isFinite(updatedAt)) return '后端尚未提供此会话的数据。';
  const label = !connected ? '离线，显示最近记录' : now - updatedAt > 300000 ? '最近上报（非实时）' : '最近上报';
  return `${label}：${new Date(updatedAt).toLocaleString()}`;
}

function approvalPolicyLabel(value: string | undefined): string {
  if (value === 'untrusted') return '仅受信任操作免审批';
  if (value === 'on-request') return '按需申请批准';
  if (value === 'never') return '不申请批准';
  if (value === 'on-failure') return '失败后申请批准';
  if (value === 'granular') return '按类别配置';
  return '未提供';
}

function reviewerLabel(value: string | undefined): string {
  if (value === 'user') return '用户确认';
  if (value === 'auto_review') return '自动审查';
  if (value === 'guardian_subagent') return 'Guardian 审查';
  return '未提供';
}

function sandboxLabel(value: string | undefined): string {
  if (value === 'read-only') return '只读';
  if (value === 'workspace-write') return '工作区可写';
  if (value === 'danger-full-access') return '完全访问';
  if (value === 'external-sandbox') return '外部沙箱';
  return '未提供';
}

function enabledLabel(value: boolean | undefined): string {
  return value === undefined ? '未提供' : value ? '开启' : '关闭';
}

function profileLabel(id: string, profiles: PermissionProfileOption[]): string {
  const offered = profiles.find((profile: PermissionProfileOption) => profile.id === id)?.label;
  if (offered) return offered;
  if (id === ':read-only') return '只读';
  if (id === ':workspace') return '工作区读写';
  if (id === ':danger-full-access') return '完全访问';
  return id;
}

export function approvalOptions(request: PendingRequest): string {
  const labels = (request.decisions || []).map((decision: string): string => {
    if (decision === 'accept') return request.kind === 'guardian' ? '批准一次重试' : '允许本次';
    if (decision === 'decline') return request.kind === 'guardian' ? '忽略' : '拒绝';
    return decision === 'cancel' ? '取消任务' : decision;
  });
  return labels.length ? labels.join(' · ') : '请在电脑处理';
}

export function sessionUsage(metadata: ThreadMetadata | undefined, connected: boolean,
  now: number = Date.now(), profiles: PermissionProfileOption[] = []): UsageDetailSection[] {
  const usage = metadata?.tokenUsage;
  const last: TokenUsageBreakdown | undefined = usage?.last;
  const total: TokenUsageBreakdown | undefined = usage?.total;
  let remaining = count(usage?.contextRemainingTokens);
  if (usage?.contextWindow !== undefined && usage.contextWindow > 0 && usage.contextRemainingTokens !== undefined &&
    usage.contextRemainingTokens >= 0 && usage.contextRemainingTokens <= usage.contextWindow) {
    remaining += `（${Math.round(usage.contextRemainingTokens / usage.contextWindow * 1000) / 10}%）`;
  }
  const context: UsageDetailRow[] = [
    { label: '已使用', value: count(usage?.contextUsedTokens) },
    { label: '上下文上限', value: count(usage?.contextWindow) },
    { label: '剩余空间', value: remaining }
  ];
  const tokens: UsageDetailRow[] = [
    { label: '总量', value: `${count(last?.totalTokens)} / ${count(total?.totalTokens)}` },
    { label: '输入', value: `${count(last?.inputTokens)} / ${count(total?.inputTokens)}` },
    { label: '缓存读取', value: `${count(last?.cachedInputTokens)} / ${count(total?.cachedInputTokens)}` },
    { label: '缓存写入', value: `${count(last?.cacheWriteInputTokens)} / ${count(total?.cacheWriteInputTokens)}` },
    { label: '输出', value: `${count(last?.outputTokens)} / ${count(total?.outputTokens)}` },
    { label: '推理输出', value: `${count(last?.reasoningOutputTokens)} / ${count(total?.reasoningOutputTokens)}` }
  ];
  const permissions = metadata?.permissions;
  const permissionRows: UsageDetailRow[] = [
    { label: '批准策略', value: approvalPolicyLabel(permissions?.approvalPolicy) },
    { label: '审批方式', value: reviewerLabel(permissions?.approvalsReviewer) },
    { label: '执行权限', value: sandboxLabel(permissions?.sandboxMode) },
    { label: '网络访问', value: permissions?.networkAccess === undefined ? '未提供' : permissions.networkAccess ? '允许' : '不允许' },
    { label: '可写路径', value: permissions?.writableRoots === undefined ? '未提供' : permissions.writableRoots.length ? permissions.writableRoots.join('\n') : '无额外可写路径' }
  ];
  if (permissions?.permissionProfile) {
    const id = permissions.permissionProfile.id;
    permissionRows.push({ label: '权限配置', value: profileLabel(id, profiles) });
    if (permissions.permissionProfile.extends) permissionRows.push({ label: '继承配置', value: profileLabel(permissions.permissionProfile.extends, profiles) });
  }
  if (permissions?.granular) {
    permissionRows.push({ label: '沙箱审批', value: enabledLabel(permissions.granular.sandboxApproval) });
    permissionRows.push({ label: '规则审批', value: enabledLabel(permissions.granular.rules) });
    permissionRows.push({ label: '技能审批', value: enabledLabel(permissions.granular.skillApproval) });
    permissionRows.push({ label: '权限申请审批', value: enabledLabel(permissions.granular.requestPermissions) });
    permissionRows.push({ label: 'MCP 询问审批', value: enabledLabel(permissions.granular.mcpElicitations) });
  }
  return [
    { id: 'context', title: '上下文', rows: context, note: `单位：Token。${measurementNote(usage?.updatedAt, connected, now)}` },
    { id: 'tokens', title: 'Token 用量', rows: tokens, note: `最近一次 / 会话累计。${measurementNote(usage?.updatedAt, connected, now)}` },
    { id: 'permissions', title: '权限与审批', rows: permissionRows, note: measurementNote(permissions?.updatedAt, connected, now) }
  ];
}
