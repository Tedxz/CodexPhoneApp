import { RateLimitBucket, RateLimitsSnapshot } from './Protocol';

export interface WeeklyQuotaView {
  label: string;
  detail: string;
}

export function weeklyQuota(snapshot: RateLimitsSnapshot | undefined, model: string,
  connected: boolean, now: number = Date.now()): WeeklyQuotaView {
  const bucket = snapshot?.buckets.find((entry: RateLimitBucket) => !!model && entry.model === model) ||
    snapshot?.buckets.find((entry: RateLimitBucket) => entry.id === 'codex') ||
    snapshot?.buckets.find((entry: RateLimitBucket) => entry.id === 'default');
  const weekly = bucket?.weekly;
  let reason = '';
  if (!connected) reason = '连接恢复后更新额度。';
  else if (!snapshot) reason = '正在读取周额度。';
  else if (snapshot.status !== 'ready') reason = snapshot.message || '当前账号暂未提供额度信息。';
  else if (!snapshot.updatedAt || now - snapshot.updatedAt > 300000) reason = '额度信息已过期，正在等待更新。';
  else if (!weekly || !Number.isFinite(weekly.remainingPercent) || weekly.remainingPercent < 0 || weekly.remainingPercent > 100) {
    reason = '当前模型暂无周额度信息。';
  } else if (weekly.resetsAt !== undefined && weekly.resetsAt <= now) reason = '已到额度重置时间，正在等待更新。';
  const label = reason ? '— left' : `${Math.round(weekly!.remainingPercent)}% left`;
  const lines: string[] = [reason || `周额度剩余 ${Math.round(weekly!.remainingPercent)}%`];
  if (bucket) lines.push(`来源：${bucket.label || bucket.id}`);
  if (weekly?.resetsAt) lines.push(`重置时间：${new Date(weekly.resetsAt).toLocaleString()}`);
  if (snapshot?.updatedAt) lines.push(`更新时间：${new Date(snapshot.updatedAt).toLocaleString()}`);
  return { label: label, detail: lines.join('\n') };
}
