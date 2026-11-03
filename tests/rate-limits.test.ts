import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeRateLimits } from '../server/rate-limits.js';

const reset = (id: string, expiresAt: unknown = 1793300272) => ({
  id,
  status: 'available',
  resetType: 'codexRateLimits',
  expiresAt,
  title: 'private-title',
  description: 'private-description',
});

test('reset quotas retain authoritative counts and group safe expiration details without IDs or paid balances', () => {
  const value = normalizeRateLimits(
    {
      accountId: 'private-account',
      credits: { balance: 'private-balance' },
      rateLimitResetCredits: {
        availableCount: 8,
        credits: [
          reset('first'),
          reset('same-time'),
          reset('first'),
          reset('later', 1794007655),
          reset('unlimited', null),
          reset('invalid-expiry', -1),
          { ...reset('redeemed'), status: 'redeemed' },
          { ...reset('unknown-type'), resetType: 'unknown' },
        ],
      },
    },
    123,
  );
  assert.deepEqual(value, {
    status: 'ready',
    updatedAt: 123,
    buckets: [],
    resetCredits: {
      availableCount: 8,
      expirations: [
        { count: 2, expiresAt: 1793300272000 },
        { count: 1, expiresAt: 1794007655000 },
        { count: 1, expiresAt: null },
        { count: 1 },
      ],
    },
  });
  assert.doesNotMatch(
    JSON.stringify(value),
    /private|first|same-time|later|unlimited|invalid-expiry|redeemed|unknown-type/,
  );
});

test('reset summaries distinguish unknown, zero, partial and contradictory details', () => {
  for (const availableCount of [
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '2',
    undefined,
  ]) {
    assert.equal(
      normalizeRateLimits({ rateLimitResetCredits: { availableCount } }, 123).resetCredits,
      undefined,
    );
  }
  for (const credits of [null, undefined]) {
    assert.deepEqual(
      normalizeRateLimits({ rateLimitResetCredits: { availableCount: 2, credits } }, 123)
        .resetCredits,
      { availableCount: 2 },
    );
  }
  for (const availableCount of [0, 2]) {
    assert.deepEqual(
      normalizeRateLimits({ rateLimitResetCredits: { availableCount, credits: [] } }, 123)
        .resetCredits,
      { availableCount, expirations: [] },
    );
  }
  assert.deepEqual(
    normalizeRateLimits(
      { rateLimitResetCredits: { availableCount: 1, credits: [reset('a'), reset('b')] } },
      123,
    ).resetCredits,
    { availableCount: 1, expirations: [] },
  );
});

test('weekly quota follows duration in either window and converts reset seconds to milliseconds', () => {
  assert.deepEqual(
    normalizeRateLimits(
      {
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            primary: { usedPercent: 75, windowDurationMins: 10080, resetsAt: 1793082993 },
            secondary: null,
          },
          model: {
            normalModelSlug: 'gpt-model',
            limitName: 'Model quota',
            primary: { usedPercent: 10, windowDurationMins: 300 },
            secondary: { usedPercent: 20.5, windowDurationMins: 10080 },
          },
        },
        accountId: 'secret-account',
        rateLimitResetCredits: { secret: 'credits' },
      },
      1234,
    ),
    {
      status: 'ready',
      updatedAt: 1234,
      buckets: [
        { id: 'codex', label: 'Codex', weekly: { remainingPercent: 25, resetsAt: 1793082993000 } },
        {
          id: 'model',
          label: 'Model quota',
          model: 'gpt-model',
          weekly: { remainingPercent: 79.5 },
        },
      ],
    },
  );
});

test('invalid, missing and ambiguous weekly usage stays unknown, including a real model bucket without weekly quota', () => {
  for (const usedPercent of [-1, 101, NaN, Infinity, '20', undefined]) {
    const result = normalizeRateLimits(
      { rateLimits: { limitId: 'codex', secondary: { usedPercent, windowDurationMins: 10080 } } },
      1,
    );
    assert.equal(result.buckets[0]!.weekly, undefined);
  }
  for (const windowDurationMins of [undefined, null, 300, '10080']) {
    const result = normalizeRateLimits(
      { rateLimits: { limitId: 'codex', secondary: { usedPercent: 0, windowDurationMins } } },
      1,
    );
    assert.equal(result.buckets[0]!.weekly, undefined);
  }
  const window = { usedPercent: 0, windowDurationMins: 10080 };
  const result = normalizeRateLimits(
    {
      rateLimitsByLimitId: {
        model: {
          normalModelSlug: 'gpt-special',
          primary: { usedPercent: 0, windowDurationMins: 300 },
        },
        codex: { primary: window, secondary: window },
      },
    },
    1,
  );
  assert.deepEqual(result.buckets, [
    { id: 'model', label: 'model', model: 'gpt-special' },
    { id: 'codex', label: 'Codex' },
  ]);
});

test('legacy single bucket is explicitly identified as default; absent data never becomes 100 percent', () => {
  assert.deepEqual(
    normalizeRateLimits(
      { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: -1 } } },
      9,
    ),
    {
      status: 'ready',
      updatedAt: 9,
      buckets: [{ id: 'default', label: '账户', weekly: { remainingPercent: 0 } }],
    },
  );
  for (const raw of [null, {}, { rateLimits: null }, { rateLimitsByLimitId: {} }]) {
    assert.equal(normalizeRateLimits(raw, 9).status, 'unavailable');
    assert.deepEqual(normalizeRateLimits(raw, 9).buckets, []);
    assert.equal(normalizeRateLimits(raw, 9).updatedAt, undefined);
  }
});
