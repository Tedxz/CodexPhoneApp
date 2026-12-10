import type { ModelOption, RateLimitBucket, RateLimitsSnapshot } from '../shared/protocol.js';
import { remotePath, type SshAgyTargetConfig } from './config.js';
import { CodexError } from './errors.js';
import type { CommandSpawner } from './ssh.js';
import { isValidSshHost, runSshCommand, shellQuote } from './ssh-exec.js';
import { asRecord } from './validators.js';

const MAX_USAGE_BYTES = 512 * 1024;
type Obj = Record<string, unknown>;
const obj = asRecord;
const unavailable = (message: string) => new CodexError('RATE_LIMITS_UNAVAILABLE', message);
const safeLabel = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : undefined;

function resetTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return;
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!parts) return;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > days[month - 1] ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return;
  if (parts[7] !== 'Z' && (Number(parts[7].slice(1, 3)) > 23 || Number(parts[7].slice(4, 6)) > 59))
    return;
  const timestamp = Date.parse(value);
  // agy uses the Unix epoch when an unused bucket has no scheduled reset yet.
  // Other valid, elapsed reset times must survive so clients can reject stale data.
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined;
}

/** Only the explicit weekly quota data from the official `agy usage --json` command. */
export function parseAgyUsage(output: string, now = Date.now()): RateLimitsSnapshot {
  if (Buffer.byteLength(output) > MAX_USAGE_BYTES)
    throw unavailable('Antigravity 额度信息超过接收限制');
  let value: Obj;
  try {
    value = obj(JSON.parse(output));
  } catch {
    throw unavailable('Antigravity 未返回有效的额度数据');
  }
  const command = obj(value.command);
  const groups = obj(command.data).groups;
  if (value.status !== 'SUCCESS' || command.name !== 'usage' || !Array.isArray(groups))
    throw unavailable('Antigravity 未提供可读取的账户额度，请检查 CLI 版本和登录方式');

  const buckets = new Map<string, RateLimitBucket>();
  const conflicting = new Set<string>();
  for (const rawGroup of groups) {
    const group = obj(rawGroup);
    if (!Array.isArray(group.buckets)) continue;
    for (const rawBucket of group.buckets) {
      const bucket = obj(rawBucket);
      const id = bucket.id;
      const fraction = bucket.remaining_fraction;
      if (
        bucket.window !== 'weekly' ||
        typeof id !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) ||
        id === 'codex' ||
        id === 'default' ||
        typeof fraction !== 'number' ||
        !Number.isFinite(fraction) ||
        fraction < 0 ||
        fraction > 1 ||
        conflicting.has(id)
      )
        continue;
      const resetsAt = resetTime(bucket.reset_time);
      const normalized: RateLimitBucket = {
        id,
        label: safeLabel(group.name) ?? safeLabel(bucket.name) ?? 'Antigravity 周额度',
        weekly: {
          remainingPercent: fraction * 100,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        },
      };
      const prior = buckets.get(id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(normalized)) {
        // An ambiguous ID must not arbitrarily choose one account/model group's value.
        buckets.delete(id);
        conflicting.add(id);
      } else buckets.set(id, normalized);
    }
  }
  return buckets.size
    ? { status: 'ready', updatedAt: now, buckets: [...buckets.values()] }
    : { status: 'unavailable', buckets: [], message: 'Antigravity 当前未提供有效的周额度信息' };
}

/** Keep group buckets and expose exact model associations understood by existing clients. */
export function associateAgyQuota(
  snapshot: RateLimitsSnapshot,
  models: ModelOption[],
): RateLimitsSnapshot {
  const result = structuredClone(snapshot);
  result.buckets = result.buckets.filter((bucket) => bucket.model === undefined);
  if (result.status !== 'ready') return result;
  const seen = new Set<string>();
  for (const model of models) {
    const id = model.id;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const groupId = /^gemini-.+/.test(id)
      ? 'gemini-weekly'
      : /^(claude|gpt)-.+/.test(id)
        ? '3p-weekly'
        : undefined;
    const group = result.buckets.find((bucket) => bucket.id === groupId && !bucket.model);
    if (!group?.weekly) continue;
    result.buckets.push({ ...structuredClone(group), id: `${group.id}:model:${id}`, model: id });
  }
  return result;
}

export async function loadAgyRateLimits(
  config: SshAgyTargetConfig,
  options: { spawn?: CommandSpawner; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RateLimitsSnapshot> {
  if (!isValidSshHost(config.sshHost)) throw unavailable('Antigravity 需要有效的 SSH Host 别名');
  const executable = remotePath(config.agy.executable, 'agy.executable');
  if (executable === '/') throw unavailable('Antigravity 可执行文件路径无效');
  const cwd = remotePath(config.agy.cwd, 'agy.cwd');
  const output = await runSshCommand({
    sshHost: config.sshHost,
    remoteCommand: `cd ${shellQuote(cwd, unavailable)} && exec ${shellQuote(executable, unavailable)} usage --json`,
    timeoutMs: options.timeoutMs ?? 30_000,
    maxOutputBytes: MAX_USAGE_BYTES,
    spawn: options.spawn,
    signal: options.signal,
    createError: unavailable,
    messages: {
      aborted: 'Antigravity 额度查询已取消',
      spawnFailed: '无法启动 Antigravity 额度查询',
      timeout: 'Antigravity 额度读取超时，请稍后刷新',
      maxOutput: 'Antigravity 额度信息超过接收限制',
      ioError: 'Antigravity 额度读取连接已中断',
      nonZeroExit: 'Antigravity 额度读取失败，请检查远端登录状态和 CLI 版本',
    },
  });
  return parseAgyUsage(output);
}
