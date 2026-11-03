import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PendingRequest, RateLimitsSnapshot, ThreadSnapshot } from '../shared/protocol.js';
import { RequestSubmissions, requestStatus } from '../web/approval-requests.js';
import {
  weeklyQuotaView,
  QUOTA_MAX_AGE_MS,
  WeeklyQuota,
  mergeRateLimitRead,
  SessionUsageDetails,
  usageNumber,
  approvalOptionLabels,
} from '../web/WeeklyQuota.js';
import { AsyncQuestionInbox, PendingRequestList } from '../web/AsyncQuestionInbox.js';
import { RequestCard } from '../web/components.js';

const request: PendingRequest = {
  id: 'approval-1',
  threadId: 'thread',
  kind: 'guardian',
  title: '批准一次重试',
  detail: '操作：读取项目文件\n拒绝理由：需要确认',
  decisions: ['accept', 'decline'],
};

test('approval response stays locked across navigation and acknowledgement until request resolution', () => {
  const submissions = new RequestSubmissions();
  const sent = submissions.begin('thread', request.id)!;
  assert.equal(submissions.hasSending('thread'), true);
  assert.equal(submissions.begin('thread', request.id), undefined);
  assert.equal(submissions.begin('thread', 'another'), undefined);
  assert.equal(submissions.finish(sent, 'sent'), true);
  assert.equal(submissions.hasSending('thread'), false);
  assert.equal(submissions.begin('thread', request.id), undefined);
  assert.deepEqual(submissions.reconcile('another-thread', []), []);
  assert.deepEqual(submissions.reconcile('thread', [request]), []);
  assert.equal(submissions.get('thread', request.id), 'sent');
  assert.deepEqual(submissions.reconcile('thread', []), [sent]);
  assert.equal(submissions.get('thread', request.id), undefined);
  // A delayed transport error cannot restore an already resolved approval.
  assert.equal(submissions.finish(sent, 'unknown'), false);
  assert.equal(submissions.hasUnknown('thread'), false);
});

test('uncertain approvals require explicit acknowledgement and late completions cannot mutate a replacement', () => {
  const submissions = new RequestSubmissions();
  const original = submissions.begin('thread', request.id)!;
  submissions.finish(original, 'unknown');
  assert.equal(submissions.hasUnknown('thread'), true);
  submissions.reconcile('thread', [request]);
  assert.equal(submissions.begin('thread', request.id), undefined);
  submissions.confirmUnknown('other');
  assert.equal(submissions.get('thread', request.id), 'unknown');
  submissions.confirmUnknown('thread');
  const next = submissions.begin('thread', request.id)!;
  assert.equal(submissions.finish(original, 'sent'), false);
  assert.equal(submissions.get('thread', request.id), 'sending');
  submissions.finish(next); // Definitive pre-dispatch rejection allows retry.
  assert.equal(submissions.get('thread', request.id), undefined);
  const cleared = submissions.begin('thread', request.id)!;
  submissions.clear();
  assert.equal(submissions.finish(cleared, 'unknown'), false);
});

test('request expiry before a delayed transport failure cannot erase an unknown approval outcome', () => {
  const submissions = new RequestSubmissions();
  const pending = submissions.begin('thread', request.id)!;
  // Disconnect emits request.resolved and the next snapshot has no live request.
  assert.deepEqual(submissions.reconcile('thread', []), []);
  assert.equal(submissions.get('thread', request.id), 'sending');
  assert.equal(submissions.finish(pending, 'unknown'), true);
  assert.equal(submissions.hasUnknown('thread'), true);
  assert.deepEqual(submissions.reconcile('thread', []), []);
  assert.equal(submissions.hasUnknown('thread'), true);
  submissions.confirmUnknown('thread');
  assert.equal(submissions.hasUnknown('thread'), false);

  const successful = submissions.begin('thread', 'successful')!;
  submissions.reconcile('thread', []);
  assert.equal(submissions.finish(successful, 'sent'), true);
  assert.equal(submissions.get('thread', 'successful'), undefined);
});

test('approval inbox is persistent, navigates to original details, and never adds approval controls to its list', () => {
  const inbox = renderToStaticMarkup(
    createElement(AsyncQuestionInbox, {
      entries: [],
      requests: [request],
      locate() {},
    }),
  );
  assert.match(inbox, /1 项待处理/);
  assert.match(inbox, /1 项审批/);
  assert.match(inbox, /查看待办/);
  for (const state of [undefined, 'sending', 'sent', 'unknown'] as const) {
    const list = renderToStaticMarkup(
      createElement(PendingRequestList, {
        requests: [request],
        requestState: () => state,
        locate() {},
      }),
    );
    assert.match(list, /查看详情/);
    assert.doesNotMatch(list, /class="primary"|<input|<textarea/);
    assert.ok(list.includes(requestStatus(request, state)));
  }
  assert.equal(requestStatus({ ...request, responding: true }), '待确认');
});

test('guardian cards show the one-retry scope, lock submitted or remotely responding decisions, and respect unavailable actions', () => {
  const render = (
    value: PendingRequest,
    connected: boolean,
    state?: 'sending' | 'sent' | 'unknown',
  ) =>
    renderToStaticMarkup(
      createElement(RequestCard, {
        request: value,
        connected,
        state,
        async answer() {},
      }),
    );
  assert.match(render(request, true), /批准一次重试/);
  assert.match(render(request, true), /忽略/);
  assert.doesNotMatch(render(request, true), /disabled=""/);
  for (const state of ['sending', 'sent', 'unknown'] as const) {
    const card = render(request, true, state);
    assert.equal((card.match(/disabled=""/g) || []).length, 2);
    assert.match(card, /role="status"/);
  }
  assert.equal(
    (render({ ...request, responding: true }, true).match(/disabled=""/g) || []).length,
    2,
  );
  assert.equal((render(request, false).match(/disabled=""/g) || []).length, 2);
  const unsupported = render({ ...request, decisions: [] }, true);
  assert.doesNotMatch(unsupported, /<button/);
  assert.match(unsupported, /请在电脑查看/);
});

test('MCP access confirmation exposes one-time decisions and distinguishes cancel from stopping a task', () => {
  const approval: PendingRequest = {
    id: 'mcp-access',
    threadId: 'thread',
    kind: 'elicitation',
    title: '工具访问审批',
    detail: 'Allow access to the notes app?',
    decisions: ['accept', 'decline', 'cancel'],
  };
  const render = (responding = false) =>
    renderToStaticMarkup(
      createElement(RequestCard, {
        request: { ...approval, responding },
        connected: true,
        async answer() {},
      }),
    );
  const html = render();
  assert.match(html, /允许本次/);
  assert.match(html, />拒绝<|>拒绝<\/button>/);
  assert.match(html, />取消<\/button>/);
  assert.doesNotMatch(html, /取消任务|disabled|请在电脑查看/);
  assert.equal(requestStatus(approval), '待批准');
  assert.equal((render(true).match(/disabled=""/g) || []).length, 3);
});

const now = 1_800_000_000_000;
const data: RateLimitsSnapshot = {
  status: 'ready',
  updatedAt: now,
  buckets: [
    { id: 'codex', label: 'Codex', weekly: { remainingPercent: 25, resetsAt: now + 86_400_000 } },
    { id: 'fast', model: 'special-model', label: '专属模型', weekly: { remainingPercent: 0 } },
  ],
};

test('a late quota read or failure cannot restore old account data after an invalidating event', () => {
  const invalidated: RateLimitsSnapshot = {
    status: 'unavailable',
    buckets: [],
    message: '账户已变化',
  };
  assert.equal(mergeRateLimitRead(invalidated, data, 1, 2), invalidated);
  assert.equal(mergeRateLimitRead(data, invalidated, 1, 2), data);
  assert.equal(mergeRateLimitRead(invalidated, data, 2, 2), data);
  const newer = { ...data, updatedAt: data.updatedAt! + 1 };
  assert.equal(mergeRateLimitRead(newer, data, 2, 2), newer);
});

test('weekly quota matches the current model before the shared Codex bucket, preserves zero, and does not infer unrelated usage', () => {
  assert.equal(weeklyQuotaView(data, 'ordinary-model', true, now).label, '25% left');
  assert.equal(weeklyQuotaView(data, 'special-model', true, now).label, '0% left');
  assert.equal(
    weeklyQuotaView({ ...data, buckets: [data.buckets[1]!] }, 'ordinary-model', true, now)
      .remaining,
    undefined,
  );
  assert.equal(
    weeklyQuotaView(
      {
        ...data,
        buckets: [{ id: 'ordinary-model', label: '未知归属', weekly: { remainingPercent: 90 } }],
      },
      'ordinary-model',
      true,
      now,
    ).remaining,
    undefined,
  );
  assert.equal(
    weeklyQuotaView(
      { ...data, buckets: [{ id: 'default', label: '账户', weekly: { remainingPercent: 73 } }] },
      undefined,
      true,
      now,
    ).remaining,
    73,
  );
  // An explicitly model-specific bucket without a weekly window does not borrow another quota.
  assert.equal(
    weeklyQuotaView(
      {
        ...data,
        buckets: [{ id: 'fast', model: 'special-model', label: '独立额度' }, data.buckets[0]!],
      },
      'special-model',
      true,
      now,
    ).remaining,
    undefined,
  );
});

test('weekly quota is unknown offline, unavailable, stale, after a reset, or without a valid weekly measurement', () => {
  const unknown = [
    weeklyQuotaView(data, undefined, false, now),
    weeklyQuotaView(undefined, undefined, true, now),
    weeklyQuotaView({ status: 'unavailable', buckets: [] }, undefined, true, now),
    weeklyQuotaView({ ...data, updatedAt: undefined }, undefined, true, now),
    weeklyQuotaView(data, undefined, true, now + QUOTA_MAX_AGE_MS + 1),
    weeklyQuotaView(
      {
        ...data,
        buckets: [{ id: 'codex', label: '账户', weekly: { remainingPercent: 25, resetsAt: now } }],
      },
      undefined,
      true,
      now,
    ),
    weeklyQuotaView({ ...data, buckets: [{ id: 'codex', label: '账户' }] }, undefined, true, now),
    weeklyQuotaView(
      { ...data, buckets: [{ id: 'codex', label: '账户', weekly: { remainingPercent: NaN } }] },
      undefined,
      true,
      now,
    ),
  ];
  for (const view of unknown) {
    assert.equal(view.label, '— left');
    assert.equal(view.remaining, undefined);
  }
});

test('quota chip uses the compact English label and opens usage and permissions without expanding by default', () => {
  const current = Date.now();
  const html = renderToStaticMarkup(
    createElement(WeeklyQuota, {
      data: {
        ...data,
        updatedAt: current,
        buckets: [
          { ...data.buckets[0]!, weekly: { remainingPercent: 25, resetsAt: current + 86_400_000 } },
        ],
      },
      model: 'ordinary-model',
      connected: true,
    }),
  );
  assert.match(html, /25% left/);
  assert.match(html, /查看会话用量与权限/);
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /role="dialog"/);
});

const usageSnapshot: ThreadSnapshot = {
  thread: {
    id: 'usage-thread',
    title: '用量会话',
    preview: '',
    cwd: '/project',
    status: 'idle',
    updatedAt: now,
  },
  items: [],
  nextCursor: null,
  pendingRequests: [request],
  metadata: {
    tokenUsage: {
      updatedAt: now,
      contextWindow: 200000,
      contextUsedTokens: 12000,
      contextRemainingTokens: 188000,
      last: {
        totalTokens: 12000,
        inputTokens: 10000,
        cachedInputTokens: 8000,
        outputTokens: 2000,
        reasoningOutputTokens: 500,
      },
      total: {
        totalTokens: 300000,
        inputTokens: 280000,
        cachedInputTokens: 200000,
        outputTokens: 20000,
        reasoningOutputTokens: 5000,
      },
    },
    permissions: {
      updatedAt: now,
      approvalPolicy: 'never',
      approvalsReviewer: 'auto_review',
      sandboxMode: 'workspace-write',
      networkAccess: false,
      writableRoots: ['/project'],
      permissionProfile: { id: 'restricted', extends: 'workspace' },
    },
  },
};

test('session details distinguish context from cumulative tokens and expose actual permissions with navigation-only approvals', () => {
  const html = renderToStaticMarkup(
    createElement(SessionUsageDetails, {
      data,
      model: 'ordinary-model',
      connected: true,
      snapshot: usageSnapshot,
      now,
    }),
  );
  for (const label of [
    '本周额度',
    '上下文',
    'Token 用量',
    '权限与审批',
    '额度来源：Codex',
    '重置时间：',
    '200,000',
    '12,000',
    '188,000',
    '300,000',
    '最近一次',
    '会话累计',
    '不请求用户审批',
    '自动审查',
    '工作区可写',
    '禁止',
    '/project',
    'restricted',
    '批准一次重试 / 忽略',
  ]) {
    assert.ok(html.includes(label), label);
  }
  assert.doesNotMatch(html, /<select|<input|type="submit"|自动允许全部/);
  assert.match(html, /查看详情/);
  assert.equal(usageNumber(0), '0');
  assert.equal(usageNumber(undefined), '—');
  assert.equal(usageNumber(-1), '—');
  assert.equal(approvalOptionLabels({ ...request, responding: true }), '提交结果待确认');
});

test('missing usage and permissions remain unknown, and older metadata is explicitly a historical observation', () => {
  const missing = renderToStaticMarkup(
    createElement(SessionUsageDetails, {
      connected: true,
      snapshot: { ...usageSnapshot, metadata: {}, pendingRequests: [] },
      now,
    }),
  );
  assert.match(missing, /当前会话暂未提供上下文统计/);
  assert.match(missing, /未提供/);
  assert.doesNotMatch(missing, /188,000|300,000|工作区可写/);
  assert.match(missing, /当前没有待处理的批准请求/);
  const historical = renderToStaticMarkup(
    createElement(SessionUsageDetails, {
      connected: false,
      snapshot: usageSnapshot,
      now: now + QUOTA_MAX_AGE_MS + 1,
    }),
  );
  assert.match(historical, /最近记录（非实时）/);
  assert.match(historical, /188,000/);
  assert.match(historical, /周剩余 —/);
});

test('usage details show reset credits and expiry separately from the existing weekly reset, without redemption controls', () => {
  const expiry = now + 86400000;
  const html = renderToStaticMarkup(
    createElement(SessionUsageDetails, {
      data: {
        ...data,
        resetCredits: {
          availableCount: 3,
          expirations: [
            { count: 2, expiresAt: expiry },
            { count: 1, expiresAt: null },
          ],
        },
      },
      connected: true,
      now,
    }),
  );
  const section = html.match(/<section[^>]+aria-label="使用限额重置"[\s\S]*?<\/section>/)?.[0];
  assert.ok(section);
  assert.match(section, /剩余重置额度/);
  assert.match(section, /3 次/);
  assert.match(section, /到期时间/);
  assert.ok(section.includes(String(new Date(expiry).getFullYear())));
  assert.match(section, /white-space:pre-line/);
  assert.doesNotMatch(section, /<button|<input|<select/);
  assert.match(html, /重置时间：/);

  const unavailable = renderToStaticMarkup(
    createElement(SessionUsageDetails, {
      data: { ...data, resetCredits: { availableCount: 3 } },
      connected: false,
      now,
    }),
  );
  const offlineSection = unavailable.match(
    /<section[^>]+aria-label="使用限额重置"[\s\S]*?<\/section>/,
  )?.[0];
  assert.ok(offlineSection);
  assert.doesNotMatch(offlineSection, /3 次/);
});
