import type {
  RateLimitBucket,
  RateLimitResetCredits,
  RateLimitResetExpiration,
  RateLimitsSnapshot,
} from '../shared/protocol.js';

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

function resetCredits(value: unknown): RateLimitResetCredits | undefined {
  const raw = record(value);
  const availableCount = raw.availableCount;
  if (
    typeof availableCount !== 'number' ||
    !Number.isSafeInteger(availableCount) ||
    availableCount < 0
  )
    return undefined;
  const summary: RateLimitResetCredits = { availableCount };
  if (!Array.isArray(raw.credits)) return summary;
  const groups = new Map<string, RateLimitResetExpiration>();
  const seen = new Set<string>();
  // Details may be capped by the service; never infer the total from this list.
  for (const value of raw.credits.slice(0, 1000)) {
    const credit = record(value);
    const id = text(credit.id);
    if (
      !id ||
      seen.has(id) ||
      credit.status !== 'available' ||
      credit.resetType !== 'codexRateLimits'
    )
      continue;
    seen.add(id);
    const rawExpiry = credit.expiresAt;
    const expiresAt =
      rawExpiry === null
        ? null
        : typeof rawExpiry === 'number' &&
            Number.isSafeInteger(rawExpiry) &&
            rawExpiry >= 0 &&
            rawExpiry <= 8_640_000_000_000
          ? rawExpiry * 1000
          : undefined;
    const key =
      expiresAt === null ? 'none' : expiresAt === undefined ? 'unknown' : String(expiresAt);
    const current = groups.get(key);
    if (current) current.count++;
    else groups.set(key, { count: 1, ...(expiresAt !== undefined ? { expiresAt } : {}) });
  }
  // Contradictory detail rows cannot override the authoritative count.
  summary.expirations =
    seen.size > availableCount
      ? []
      : [...groups.values()].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return summary;
}

/** Keep displayable usage only; identity, redemption IDs and paid balances stay on the host. */
export function normalizeRateLimits(value: unknown, now: number): RateLimitsSnapshot {
  const response = record(value);
  const resets = resetCredits(response.rateLimitResetCredits);
  const multiple = Object.entries(record(response.rateLimitsByLimitId));
  const values: [string | undefined, unknown][] = multiple.length
    ? multiple
    : [[undefined, response.rateLimits]];
  const buckets: RateLimitBucket[] = [];
  for (const [key, value] of values) {
    const raw = record(value);
    if (!Object.keys(raw).length) continue;
    const id = key ?? text(raw.limitId) ?? 'default';
    const model = text(raw.normalModelSlug);
    const bucket: RateLimitBucket = {
      id,
      label: text(raw.limitName) ?? (id === 'codex' ? 'Codex' : id === 'default' ? '账户' : id),
      ...(model ? { model } : {}),
    };
    const weeks = [record(raw.primary), record(raw.secondary)].filter(
      (window) =>
        window.windowDurationMins === 10_080 &&
        typeof window.usedPercent === 'number' &&
        Number.isFinite(window.usedPercent) &&
        window.usedPercent >= 0 &&
        window.usedPercent <= 100,
    );
    // Ambiguous duplicate weekly windows must not select an arbitrary quota.
    if (weeks.length === 1) {
      const weekly = weeks[0]!;
      const resetsAt = weekly.resetsAt;
      bucket.weekly = {
        remainingPercent: 100 - (weekly.usedPercent as number),
        ...(typeof resetsAt === 'number' &&
        Number.isSafeInteger(resetsAt) &&
        resetsAt >= 0 &&
        resetsAt <= 8_640_000_000_000
          ? { resetsAt: resetsAt * 1000 }
          : {}),
      };
    }
    buckets.push(bucket);
  }
  if (!buckets.length && !resets)
    return { status: 'unavailable', buckets: [], message: '当前账户未提供额度信息' };
  return { status: 'ready', updatedAt: now, buckets, ...(resets ? { resetCredits: resets } : {}) };
}
