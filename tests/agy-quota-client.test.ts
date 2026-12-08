import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { RateLimitsSnapshot } from '../shared/protocol.js';
import { associateAgyQuota, parseAgyUsage } from '../server/agy-quota.js';
import { weeklyQuotaView } from '../web/WeeklyQuota.js';

// Run the existing pure ArkTS formatter: this verifies compatibility with the
// installed native client rather than adding a new mobile protocol dependency.
const nativeExports: Record<string, unknown> = {};
const nativeSource = readFileSync('harmony/entry/src/main/ets/model/WeeklyQuota.ets', 'utf8');
new Function(
  'exports',
  ts.transpileModule(nativeSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText,
)(nativeExports);
const nativeQuota = nativeExports.weeklyQuota as (
  snapshot: RateLimitsSnapshot,
  model: string,
  connected: boolean,
  now: number,
) => { label: string; detail: string };

const now = Date.parse('2030-01-01T12:00:00Z');
const reset = '2030-01-05T12:00:00Z';
const models = ['gemini-test', 'claude-test', 'gpt-test', 'other-model'].map((id) => ({
  id,
  label: id,
  efforts: [],
}));

function usage(geminiFraction = 0.931, geminiReset = reset): RateLimitsSnapshot {
  return associateAgyQuota(
    parseAgyUsage(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    window: 'weekly',
                    remaining_fraction: geminiFraction,
                    reset_time: geminiReset,
                  },
                  {
                    id: 'gemini-5h',
                    window: '5h',
                    remaining_fraction: 0.42,
                    reset_time: '2030-01-01T13:00:00Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-weekly',
                    window: 'weekly',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      }),
      now,
    ),
    models,
  );
}

test('agy model-group quotas select the same exact model on Web and the existing native client', () => {
  const snapshot = usage();
  for (const [model, expected] of [
    ['gemini-test', '93% left'],
    ['claude-test', '100% left'],
    ['gpt-test', '100% left'],
  ]) {
    assert.equal(weeklyQuotaView(snapshot, model, true, now).label, expected);
    assert.equal(nativeQuota(snapshot, model, true, now).label, expected);
  }
  const web = weeklyQuotaView(snapshot, 'gemini-test', true, now);
  assert.equal(web.resetsAt, Date.parse(reset));
  assert.equal(web.source, 'Gemini Models');
  assert.doesNotMatch(web.detail, /Codex/);
  const native = nativeQuota(snapshot, 'gemini-test', true, now);
  assert.match(native.detail, /Gemini Models/);
  assert.match(native.detail, /重置时间/);
});

test('agy sentinel reset time is omitted in both clients without losing a full weekly balance', () => {
  const snapshot = usage();
  const web = weeklyQuotaView(snapshot, 'claude-test', true, now);
  const native = nativeQuota(snapshot, 'claude-test', true, now);
  assert.equal(web.resetsAt, undefined);
  assert.equal(web.label, '100% left');
  assert.equal(native.label, '100% left');
  assert.doesNotMatch(native.detail, /1970|重置时间/);
});

test('agy grouped quotas never become a default quota for unassociated or unknown models', () => {
  const snapshot = usage();
  for (const model of ['other-model', 'gemini-not-in-catalog', '']) {
    assert.equal(weeklyQuotaView(snapshot, model, true, now).label, '— left');
    assert.equal(nativeQuota(snapshot, model, true, now).label, '— left');
  }
});

test('agy zero weekly quota remains visible while stale, reset, and offline balances stay unknown', () => {
  const zero = usage(0);
  assert.equal(weeklyQuotaView(zero, 'gemini-test', true, now).label, '0% left');
  assert.equal(nativeQuota(zero, 'gemini-test', true, now).label, '0% left');
  const expiredWindow = usage(0.75, '2030-01-01T11:00:00Z');
  for (const [snapshot, connected, at] of [
    [zero, false, now],
    [zero, true, now + 300_001],
    [expiredWindow, true, now],
  ] as const) {
    assert.equal(weeklyQuotaView(snapshot, 'gemini-test', connected, at).label, '— left');
    assert.equal(nativeQuota(snapshot, 'gemini-test', connected, at).label, '— left');
  }
});
