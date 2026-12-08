import type { ChildProcess } from 'node:child_process';
import type { ModelOption, RateLimitBucket, RateLimitsSnapshot } from '../shared/protocol.js';
import { remotePath, type SshAgyTargetConfig } from './config.js';
import { CodexError } from './codex.js';
import { spawnManaged, sshOptions, type CommandSpawner } from './ssh.js';

const MAX_USAGE_BYTES = 512 * 1024;
type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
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
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(config.sshHost))
    throw unavailable('Antigravity 需要有效的 SSH Host 别名');
  const executable = remotePath(config.agy.executable, 'agy.executable');
  if (executable === '/') throw unavailable('Antigravity 可执行文件路径无效');
  const cwd = remotePath(config.agy.cwd, 'agy.cwd');
  const quote = (path: string) => "'" + path.replace(/'/g, "'\\''") + "'";
  if (options.signal?.aborted) throw unavailable('Antigravity 额度查询已取消');
  return new Promise<RateLimitsSnapshot>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = (options.spawn ?? spawnManaged)('ssh', [
        ...sshOptions(),
        '-T',
        '-o',
        'ClearAllForwardings=yes',
        config.sshHost,
        `cd ${quote(cwd)} && exec ${quote(executable)} usage --json`,
      ]);
    } catch {
      reject(unavailable('无法启动 Antigravity 额度查询'));
      return;
    }
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else {
        try {
          resolve(parseAgyUsage(Buffer.concat(chunks).toString('utf8')));
        } catch (parseError) {
          reject(parseError);
        }
      }
      chunks.length = 0;
    };
    const stop = (message: string) => {
      if (settled) return;
      done(unavailable(message));
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
    };
    const abort = () => stop('Antigravity 额度查询已取消');
    timer = setTimeout(
      () => stop('Antigravity 额度读取超时，请稍后刷新'),
      options.timeoutMs ?? 30_000,
    );
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > MAX_USAGE_BYTES) stop('Antigravity 额度信息超过接收限制');
      else chunks.push(data);
    });
    child.stdout?.on('error', () => stop('Antigravity 额度读取连接已中断'));
    // Diagnostics can include account data. Drain them without exposing them in errors or logs.
    child.stderr?.on('error', () => stop('Antigravity 额度读取连接已中断'));
    child.stderr?.resume();
    child.stdin?.on('error', () => stop('Antigravity 额度读取连接已中断'));
    child.stdin?.end();
    child.once('error', () => stop('无法启动 Antigravity 额度查询'));
    child.once('close', (code) => {
      if (code !== 0) done(unavailable('Antigravity 额度读取失败，请检查远端登录状态和 CLI 版本'));
      else done();
    });
    options.signal?.addEventListener('abort', abort, { once: true });
    // A custom spawner may abort synchronously; adding a listener alone would miss that.
    if (options.signal?.aborted) abort();
  });
}
