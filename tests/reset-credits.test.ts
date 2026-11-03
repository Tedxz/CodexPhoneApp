import assert from 'node:assert/strict';
import test from 'node:test';
import type { RateLimitsSnapshot } from '../shared/protocol.js';
import { resetCreditsView } from '../shared/reset-credits.js';

const now = new Date(2026, 9, 27, 12).getTime();
const future = new Date(2026, 9, 30, 2, 57).getTime();
const snapshot = (resetCredits: RateLimitsSnapshot['resetCredits']): RateLimitsSnapshot => ({
  status: 'ready',
  updatedAt: now,
  buckets: [],
  resetCredits,
});

test('reset view preserves authoritative count with truncated details and explicit no-expiry credits', () => {
  const view = resetCreditsView(
    snapshot({
      availableCount: 5,
      expirations: [{ count: 2, expiresAt: future }, { count: 1, expiresAt: null }, { count: 1 }],
    }),
    true,
    now,
  );
  assert.equal(view.remainingLabel, '5 次');
  assert.equal(
    view.expiryLabel,
    '2 次 · 2026/10/30 02:57\n1 次 · 无到期时间\n2 次 · 到期时间未提供',
  );
  assert.match(view.note, /部分额度未提供/);
});

test('zero and unknown reset balances are distinct; missing expiry never means perpetual validity', () => {
  assert.deepEqual(resetCreditsView(snapshot({ availableCount: 0 }), true, now), {
    remainingLabel: '0 次',
    expiryLabel: '—',
    note: '当前没有可用的重置额度。',
  });
  assert.equal(resetCreditsView(snapshot(undefined), true, now).remainingLabel, '—');
  for (const expirations of [undefined, []]) {
    const view = resetCreditsView(snapshot({ availableCount: 2, expirations }), true, now);
    assert.equal(view.remainingLabel, '2 次');
    assert.equal(view.expiryLabel, '未提供');
    assert.doesNotMatch(view.note, /无到期时间/);
  }
});

test('offline, stale, invalidated or expired reset information never advertises an available balance', () => {
  const data = snapshot({ availableCount: 2, expirations: [{ count: 2, expiresAt: future }] });
  for (const view of [
    resetCreditsView(data, false, now),
    resetCreditsView(data, true, now + 300001),
    resetCreditsView({ ...data, status: 'unavailable' }, true, now),
    resetCreditsView({ ...data, updatedAt: undefined }, true, now),
    resetCreditsView(undefined, true, now),
  ]) {
    assert.equal(view.remainingLabel, '—');
    assert.equal(view.expiryLabel, '—');
  }
  const expired = resetCreditsView({ ...data, updatedAt: future }, true, future);
  assert.equal(expired.remainingLabel, '待刷新');
  assert.match(expired.expiryLabel, /已到期/);
  assert.match(expired.note, /等待刷新/);
});

test('weekly-window reset does not invalidate earned resets and inconsistent expiration counts stay unknown', () => {
  const view = resetCreditsView(
    {
      ...snapshot({ availableCount: 3 }),
      buckets: [{ id: 'codex', label: 'Codex', weekly: { remainingPercent: 0, resetsAt: now } }],
    },
    true,
    now,
  );
  assert.equal(view.remainingLabel, '3 次');
  const inconsistent = resetCreditsView(
    snapshot({ availableCount: 1, expirations: [{ count: 2, expiresAt: future }] }),
    true,
    now,
  );
  assert.equal(inconsistent.remainingLabel, '1 次');
  assert.equal(inconsistent.expiryLabel, '未提供');
});
