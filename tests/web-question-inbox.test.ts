import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationItem, ThreadSnapshot } from '../shared/protocol.js';
import { AsyncAnswerSubmissions } from '../web/async-questions.js';
import {
  AsyncQuestionInbox,
  AsyncQuestionList,
  pendingAsyncQuestions,
} from '../web/AsyncQuestionInbox.js';
import { CompactSyncStatus } from '../web/CompactSyncStatus.js';
import { SnapshotTracker } from '../web/state.js';

const questions: ConversationItem = {
  id: 'original-card',
  turnId: 'turn',
  type: 'agentMessage',
  role: 'assistant',
  text: '',
  questions: [0, 3].map((index) => ({
    id: JSON.stringify(['request_user_input_async', 'original-card', index]),
    question: `问题 ${index}`,
    options: [{ label: '绿色' }, { label: '紫色' }],
  })),
};
const snapshot = (items: ConversationItem[]): ThreadSnapshot => ({
  thread: {
    id: 'thread',
    title: '测试会话',
    preview: '',
    cwd: '/project',
    status: 'idle',
    updatedAt: 1,
  },
  items,
  nextCursor: null,
  pendingRequests: [],
});
const state = () => undefined;

test('pending questions survive 100 later messages and latest-page resynchronization, then leave individually after accepted answers', () => {
  const tracker = new SnapshotTracker();
  const later = Array.from({ length: 100 }, (_, index): ConversationItem => ({
    id: `later-${index}`,
    turnId: 'turn',
    type: 'agentMessage',
    role: 'assistant',
    text: '后续进展',
  }));
  const current = snapshot([questions, ...later]);
  const refreshed = tracker.reconcile(current, snapshot(later.slice(-60)));
  assert.deepEqual(
    pendingAsyncQuestions(refreshed.items, state).map((entry) => entry.question.id),
    questions.questions!.map((question) => question.id),
  );
  const reply: ConversationItem = {
    id: 'answer',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: '绿色',
    answeredQuestionIds: [questions.questions![0]!.id],
  };
  const partial = tracker.reconcile(refreshed, snapshot([...later.slice(-60), reply]));
  assert.deepEqual(
    pendingAsyncQuestions(partial.items, state).map((entry) => entry.question.id),
    [questions.questions![1]!.id],
  );
  const answered = tracker.reconcile(
    partial,
    snapshot([
      { ...reply, answeredQuestionIds: questions.questions!.map((question) => question.id) },
    ]),
  );
  assert.deepEqual(pendingAsyncQuestions(answered.items, state), []);
  assert.deepEqual(pendingAsyncQuestions(snapshot(later).items, state), []);
});

test('sending, acknowledged and unknown answers remain in the inbox until accepted history resolves them', () => {
  const submissions = new AsyncAnswerSubmissions();
  const entry = submissions.begin(
    'thread',
    questions.id,
    questions.questions!.map((question) => question.id),
  )!;
  for (const phase of ['sending', 'sent', 'unknown'] as const) {
    if (phase !== 'sending') submissions.finish(entry, phase);
    const pending = pendingAsyncQuestions([questions], (itemId) =>
      submissions.get('thread', itemId),
    );
    assert.equal(pending.length, 2);
    const list = renderToStaticMarkup(
      createElement(AsyncQuestionList, { entries: pending, locate() {} }),
    );
    assert.match(list, phase === 'sending' ? /提交中/ : /待确认/);
    assert.doesNotMatch(list, /已回答|<input|<textarea/);
  }
});

test('question inbox counts questions, offers navigation without duplicating answer controls, and disappears when empty', () => {
  const entries = pendingAsyncQuestions([questions], state);
  const inbox = renderToStaticMarkup(createElement(AsyncQuestionInbox, { entries, locate() {} }));
  assert.match(inbox, /2 个问题待处理/);
  assert.match(inbox, /aria-haspopup="dialog"/);
  assert.match(inbox, /aria-expanded="false"/);
  assert.doesNotMatch(inbox, /<input|<textarea/);
  const list = renderToStaticMarkup(createElement(AsyncQuestionList, { entries, locate() {} }));
  assert.equal((list.match(/查看原问题/g) || []).length, 2);
  assert.equal((list.match(/待回答/g) || []).length, 2);
  assert.equal(
    renderToStaticMarkup(createElement(AsyncQuestionInbox, { entries: [], locate() {} })),
    '',
  );
});

test('sync details start collapsed for normal activity and open for connection problems, with confirmation outside the disclosure', () => {
  for (const phase of [
    'live',
    'syncing',
    'connecting',
    'error',
    'offline',
    'history',
    'confirming',
  ]) {
    const html = renderToStaticMarkup(
      createElement(CompactSyncStatus, {
        view: {
          phase,
          label: '同步状态',
          detail: '详细说明与最近同步时间',
          canWrite: phase === 'live',
        },
        outcomeUnknown: phase === 'confirming',
        exportingDiagnostics: false,
        confirmOutcome() {},
        exportDiagnostics() {},
      }),
    );
    const expanded = ['error', 'offline', 'history', 'confirming'].includes(phase);
    assert.match(html, new RegExp(`aria-expanded="${expanded}"`));
    assert.equal(/class="sync-status-details" hidden/.test(html), !expanded);
    if (phase === 'confirming') {
      assert.ok(html.indexOf('我已核对') < html.indexOf('class="sync-status-details"'));
    }
  }
});
