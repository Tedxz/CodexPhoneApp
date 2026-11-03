// Generated from shared/reset-credits.ts; run npm run generate:shared. Do not edit.
import { RateLimitResetExpiration, RateLimitsSnapshot } from './Protocol';

export interface ResetCreditsView {
  remainingLabel: string;
  expiryLabel: string;
  note: string;
}

function expiryTime(value: number): string {
  const date = new Date(value);
  const pad = (part: number): string => part.toString().padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function resetCreditsView(
  data: RateLimitsSnapshot | undefined,
  connected: boolean,
  now: number = Date.now(),
): ResetCreditsView {
  let reason = '';
  const credits = data?.resetCredits;
  if (!connected) reason = '连接恢复后更新重置额度。';
  else if (!data) reason = '正在读取重置额度。';
  else if (data.status !== 'ready') reason = '当前账户暂未提供重置额度信息。';
  else if (!data.updatedAt || now - data.updatedAt > 300000) reason = '额度信息已过期，等待更新。';
  else if (!credits || !Number.isSafeInteger(credits.availableCount) || credits.availableCount < 0)
    reason = '当前账户未提供重置额度信息。';
  if (reason || !credits) return { remainingLabel: '—', expiryLabel: '—', note: reason };
  if (credits.availableCount === 0)
    return { remainingLabel: '0 次', expiryLabel: '—', note: '当前没有可用的重置额度。' };

  const rows = (credits.expirations || []).filter(
    (row: RateLimitResetExpiration): boolean => Number.isSafeInteger(row.count) && row.count > 0,
  );
  const lines: string[] = [];
  let covered = 0;
  let unknownExpiry = 0;
  let expired = false;
  for (const row of rows) {
    covered += row.count;
    if (row.expiresAt === null) lines.push(`${row.count} 次 · 无到期时间`);
    else if (
      row.expiresAt !== undefined &&
      Number.isSafeInteger(row.expiresAt) &&
      row.expiresAt >= 0 &&
      row.expiresAt <= 8_640_000_000_000_000
    ) {
      const ended = row.expiresAt <= now;
      if (ended) expired = true;
      lines.push(`${row.count} 次 · ${expiryTime(row.expiresAt)}${ended ? '（已到期）' : ''}`);
    } else unknownExpiry += row.count;
  }
  if (covered > credits.availableCount) {
    return {
      remainingLabel: `${credits.availableCount} 次`,
      expiryLabel: '未提供',
      note: '到期详情待刷新。',
    };
  }
  const missing = credits.availableCount - covered;
  unknownExpiry += missing;
  if (unknownExpiry > 0 && covered > 0) lines.push(`${unknownExpiry} 次 · 到期时间未提供`);
  let note =
    covered === 0
      ? '后端暂未提供到期详情。'
      : unknownExpiry > 0
        ? '部分额度未提供到期详情；剩余次数以账户返回值为准。'
        : '到期时间按当前设备时区显示。';
  if (expired) note = '部分额度已到期，等待刷新剩余次数。';
  return {
    remainingLabel: expired ? '待刷新' : `${credits.availableCount} 次`,
    expiryLabel: lines.length ? lines.join('\n') : '未提供',
    note,
  };
}
