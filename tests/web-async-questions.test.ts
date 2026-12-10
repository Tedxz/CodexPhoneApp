import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationItem, InputQuestion, ThreadSnapshot } from '../shared/protocol.js';
import { unansweredQuestions } from '../shared/async-questions.js';
import { AsyncQuestionCard } from '../web/AsyncQuestionCard.js';
import { AsyncAnswerSubmissions, prepareAsyncAnswer } from '../web/async-questions.js';

const question: InputQuestion = {
  id: JSON.stringify(['request_user_input_async', 'question-source', 0]),
  header: '颜色',
  question: '请选择一种颜色',
  options: [{ label: '绿色', description: '用于验证异步回答' }, { label: '蓝色' }],
};
const questionItem: ConversationItem = {
  id: 'question-card',
  turnId: 'turn',
  type: 'agentMessage',
  role: 'assistant',
  text: '请回答下面的问题。',
  questions: [question],
};
const answerItem: ConversationItem = {
  id: 'answer',
  turnId: 'turn',
  type: 'userMessage',
  role: 'user',
  text: '请选择一种颜色：绿色',
  answeredQuestionIds: [question.id],
};
const snapshot = (): ThreadSnapshot => ({
  thread: {
    id: 'thread',
    title: '问答',
    preview: '',
    cwd: '/project',
    status: 'active',
    activeTurnId: 'active-turn',
    updatedAt: 1,
  },
  items: [questionItem],
  nextCursor: null,
  pendingRequests: [],
  settings: { model: 'session-model', effort: 'high', mode: 'plan' },
});

test('Web asynchronous answers use the desktop wrapper and current turn without composer content or settings', () => {
  const current = snapshot();
  const before = JSON.stringify(current);
  const prepared = prepareAsyncAnswer(current, questionItem.id, [
    { id: question.id, answers: ['绿色'] },
  ]);
  assert.deepEqual(Object.keys(prepared.params).sort(), [
    'expectedTurnId',
    'imageIds',
    'text',
    'threadId',
  ]);
  assert.equal(prepared.params.expectedTurnId, 'active-turn');
  assert.deepEqual(prepared.params.imageIds, []);
  const text = prepared.params.text as string;
  const replies = JSON.parse(text.split('\n')[1]!);
  assert.deepEqual(replies, [
    { questionItemId: question.id, question: question.question, answer: '绿色' },
  ]);
  assert.equal(JSON.stringify(current), before);
  current.thread.status = 'idle';
  assert.equal(
    'expectedTurnId' in
      prepareAsyncAnswer(current, questionItem.id, [{ id: question.id, answers: ['自由输入'] }])
        .params,
    false,
  );
});

test('Web answers reject stale questions, known answers and an active turn whose identity has not synchronized', () => {
  const current = snapshot();
  const answers = [{ id: question.id, answers: ['绿色'] }];
  assert.throws(() => prepareAsyncAnswer(current, 'old-card', answers), /问题已更新/);
  current.thread.activeTurnId = undefined;
  assert.throws(() => prepareAsyncAnswer(current, questionItem.id, answers), /状态尚未同步/);
  current.thread.activeTurnId = 'active-turn';
  current.items.push(answerItem);
  assert.throws(() => prepareAsyncAnswer(current, questionItem.id, answers), /已经回答/);
});

test('Web sent and uncertain answers stay locked across reads, while definite failure and explicit scoped acknowledgement permit another attempt', () => {
  const tracker = new AsyncAnswerSubmissions();
  const first = tracker.begin('thread', 'card', [question.id])!;
  assert.equal(tracker.hasSending('thread'), true);
  assert.equal(tracker.hasSending('other-thread'), false);
  const concurrentThread = tracker.begin('other-thread', 'card', [question.id])!;
  assert.ok(concurrentThread);
  tracker.finish(concurrentThread);
  assert.equal(tracker.begin('thread', 'card', [question.id]), undefined);
  assert.equal(tracker.begin('thread', 'other-card', ['other-question']), undefined);
  tracker.finish(first, 'sent');
  tracker.reconcile('thread', [questionItem]);
  tracker.confirmUnknown('thread');
  assert.equal(tracker.get('thread', 'card'), 'sent');
  assert.equal(tracker.begin('thread', 'card', [question.id]), undefined);
  const uncertain = tracker.begin('other-thread', 'card', [question.id])!;
  tracker.finish(uncertain, 'unknown');
  tracker.confirmUnknown('thread');
  assert.equal(tracker.get('other-thread', 'card'), 'unknown');
  tracker.confirmUnknown('other-thread');
  const definiteFailure = tracker.begin('other-thread', 'card', [question.id])!;
  tracker.finish(definiteFailure);
  assert.ok(tracker.begin('other-thread', 'card', [question.id]));
  tracker.reconcile('thread', [questionItem, answerItem]);
  assert.equal(tracker.get('thread', 'card'), undefined);
  assert.deepEqual(unansweredQuestions(questionItem, [answerItem, questionItem]), []);
});

test('Web accepted metadata and replaced authorization cannot be undone by a late acknowledgement', () => {
  const tracker = new AsyncAnswerSubmissions();
  const first = tracker.begin('thread', 'card', [question.id])!;
  assert.deepEqual(tracker.reconcile('thread', [answerItem]), [first]);
  assert.equal(tracker.finish(first, 'sent'), false);
  assert.equal(tracker.finish(first, 'unknown'), false);
  assert.equal(tracker.get('thread', 'card'), undefined);
  const stale = tracker.begin('thread', 'card', [question.id])!;
  tracker.clear();
  const replacement = tracker.begin('thread', 'card', [question.id])!;
  assert.equal(tracker.finish(stale, 'unknown'), false);
  assert.equal(tracker.get('thread', 'card'), 'sending');
  tracker.finish(replacement, 'sent');
  assert.equal(tracker.get('thread', 'card'), 'sent');
});

test('Web accepted history settles only its submitted question and preserves other pending outcomes', () => {
  const tracker = new AsyncAnswerSubmissions();
  const confirmed = tracker.begin('thread', 'card', [question.id])!;
  tracker.finish(confirmed, 'unknown');
  const otherQuestion = tracker.begin('thread', 'second-card', ['other-question'])!;
  tracker.finish(otherQuestion, 'unknown');
  const otherThread = tracker.begin('other-thread', 'card', [question.id])!;
  tracker.finish(otherThread, 'unknown');
  assert.equal(tracker.hasUnknown('thread'), true);
  assert.deepEqual(tracker.reconcile('thread', [questionItem]), []);
  assert.equal(tracker.hasUnknown('thread'), true);
  assert.deepEqual(tracker.reconcile('thread', [questionItem, answerItem]), [confirmed]);
  assert.equal(tracker.get('thread', 'card'), undefined);
  assert.equal(tracker.get('thread', 'second-card'), 'unknown');
  assert.equal(tracker.hasUnknown('thread'), true);
  assert.equal(tracker.hasUnknown('other-thread'), true);
  tracker.confirmUnknown('thread');
  assert.equal(tracker.hasUnknown('thread'), false);
  assert.equal(tracker.hasUnknown('other-thread'), true);
});

test('Web provisional answer metadata cannot confirm a submitted answer, and its receipt tracks delivery by message ID', () => {
  const tracker = new AsyncAnswerSubmissions();
  const entry = tracker.begin('thread', 'card', [question.id])!;
  tracker.finish(entry, 'sent', answerItem.id);
  for (const delivery of ['sending', 'submitted', 'unknown', 'failed'] as const) {
    const otherMessage = { ...answerItem, id: 'duplicate-text', delivery };
    assert.deepEqual(tracker.reconcile('thread', [questionItem, otherMessage]), []);
    assert.equal(tracker.get('thread', 'card'), 'sent');
  }
  tracker.reconcile('thread', [{ ...answerItem, delivery: 'unknown' }]);
  assert.equal(tracker.get('thread', 'card'), 'unknown');
  tracker.confirmUnknown('thread');
  assert.equal(tracker.get('thread', 'card'), undefined);
  const retry = tracker.begin('thread', 'card', [question.id])!;
  tracker.finish(retry, 'sent', 'new-attempt');
  tracker.reconcile('thread', [{ ...answerItem, delivery: 'failed' }]);
  assert.equal(tracker.get('thread', 'card'), 'sent');
  tracker.reconcile('thread', [{ ...answerItem, id: 'new-attempt', delivery: 'failed' }]);
  assert.equal(tracker.get('thread', 'card'), undefined);
});

test('Web submitted answers remain pending until confirmed metadata arrives, without claiming successful execution', () => {
  const tracker = new AsyncAnswerSubmissions();
  const entry = tracker.begin('thread', 'card', [question.id])!;
  tracker.finish(entry, 'sent', answerItem.id);
  tracker.reconcile('thread', [{ ...answerItem, delivery: 'submitted' }]);
  assert.equal(tracker.get('thread', 'card'), 'sent');
  const html = renderToStaticMarkup(
    createElement(AsyncQuestionCard, {
      questions: [question],
      connected: true,
      state: 'sent',
      answer: async () => {},
    }),
  );
  assert.match(html, /回答已提交，等待后端确认/);
  assert.doesNotMatch(html, /已回答|已执行|已成功/);
  assert.deepEqual(tracker.reconcile('thread', [{ ...answerItem, delivery: 'confirmed' }]), [
    entry,
  ]);
  assert.equal(tracker.get('thread', 'card'), undefined);
});

test('Web question cards show options and free text, disable offline submission, and render confirmed answers without a resend button', () => {
  const offline = renderToStaticMarkup(
    createElement(AsyncQuestionCard, {
      questions: [question],
      connected: false,
      answer: async () => {},
    }),
  );
  assert.match(offline, /请选择一种颜色/);
  assert.match(offline, /绿色/);
  assert.match(offline, /用于验证异步回答/);
  assert.match(offline, /也可以输入你的回答/);
  assert.match(offline, /<input[^>]+disabled=""/);
  assert.equal((offline.match(/<button/g) || []).length, 3);
  assert.equal((offline.match(/<button[^>]+disabled=""/g) || []).length, 3);
  const answered = renderToStaticMarkup(
    createElement(AsyncQuestionCard, {
      questions: [],
      connected: true,
      answer: async () => {},
    }),
  );
  assert.match(answered, /已回答/);
  assert.doesNotMatch(answered, /<button|<input/);
  for (const state of ['sending', 'sent', 'unknown'] as const) {
    const locked = renderToStaticMarkup(
      createElement(AsyncQuestionCard, {
        questions: [question],
        connected: true,
        state,
        answer: async () => {},
      }),
    );
    assert.equal((locked.match(/<button[^>]+disabled=""/g) || []).length, 3);
    assert.match(locked, /<input[^>]+disabled=""/);
  }
});
