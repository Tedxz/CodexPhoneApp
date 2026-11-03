import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationItem, ThreadSnapshot } from '../shared/protocol.js';
import { readQuestionDismissals, storeQuestionDismissal } from '../web/question-dismissals.js';
import { AsyncAnswerSubmissions, prepareAsyncAnswer } from '../web/async-questions.js';
import { AsyncQuestionCard } from '../web/AsyncQuestionCard.js';
import { AsyncQuestionList, pendingAsyncQuestions } from '../web/AsyncQuestionInbox.js';

const item: ConversationItem = {
  id: 'card',
  turnId: 'turn',
  type: 'agentMessage',
  role: 'assistant',
  text: '',
  questions: [
    { id: 'q1', question: 'Earlier question' },
    { id: 'q2', question: 'Still relevant' },
  ],
};
const snapshot: ThreadSnapshot = {
  thread: {
    id: 'thread',
    title: 'Test',
    preview: '',
    cwd: '/project',
    status: 'active',
    activeTurnId: 'active',
    updatedAt: 1,
  },
  items: [item],
  pendingRequests: [],
  nextCursor: null,
};

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) || null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

test('ignored questions persist independently by server, target and thread and are reversible without sending', () => {
  const storage = memoryStorage();
  const saved = storeQuestionDismissal('https://a', 'local', 'thread', 'q1', true, storage);
  assert.deepEqual(readQuestionDismissals('https://a', 'local', storage), saved);
  assert.deepEqual(readQuestionDismissals('https://a', 'dsw', storage), []);
  assert.deepEqual(readQuestionDismissals('https://b', 'local', storage), []);
  storeQuestionDismissal('https://a', 'local', 'other', 'q1', true, storage);
  const restored = storeQuestionDismissal('https://a', 'local', 'thread', 'q1', false, storage);
  assert.deepEqual(restored, [{ threadId: 'other', questionId: 'q1' }]);
  const denied = {
    ...storage,
    setItem() {
      throw new Error('quota');
    },
  };
  assert.throws(
    () => storeQuestionDismissal('https://a', 'local', 'thread', 'q2', true, denied),
    /quota/,
  );
  assert.deepEqual(readQuestionDismissals('https://a', 'local', storage), restored);
});

test('one ignored question leaves the inbox and only remaining questions are submitted, with restore preserving answer requirements', () => {
  const pending = pendingAsyncQuestions([item], () => undefined, ['q1']);
  assert.deepEqual(
    pending.map((entry) => entry.question.id),
    ['q2'],
  );
  const prepared = prepareAsyncAnswer(
    snapshot,
    'card',
    [{ id: 'q2', answers: ['Continue'] }],
    ['q1'],
  );
  assert.deepEqual(prepared.questionIds, ['q2']);
  assert.equal(prepared.params.expectedTurnId, 'active');
  assert.doesNotMatch(String(prepared.params.text), /Earlier question/);
  assert.throws(
    () => prepareAsyncAnswer(snapshot, 'card', [{ id: 'q2', answers: ['Continue'] }]),
    /请回答所有问题/,
  );
  assert.throws(
    () =>
      prepareAsyncAnswer(
        snapshot,
        'card',
        [
          { id: 'q1', answers: ['Ignored'] },
          { id: 'q2', answers: ['Continue'] },
        ],
        ['q1'],
      ),
    /未知或重复/,
  );
  assert.throws(() => prepareAsyncAnswer(snapshot, 'card', [], ['q1', 'q2']), /已忽略/);
});

test('ignored card is accurately labelled with restore controls, while offline dismissal stays available', () => {
  const render = (ignoredQuestionIds: string[], connected = false) =>
    renderToStaticMarkup(
      createElement(AsyncQuestionCard, {
        itemId: item.id,
        questions: item.questions!,
        ignoredQuestionIds,
        connected,
        async answer() {},
        dismiss() {},
      }),
    );
  const all = render(['q1', 'q2']);
  assert.match(all, /已忽略/);
  assert.equal((all.match(/恢复回答/g) || []).length, 2);
  assert.doesNotMatch(all, /已回答|<input|提交回答|disabled/);
  const partial = render(['q1']);
  assert.match(partial, /恢复回答/);
  assert.match(partial, /忽略该问题/);
  assert.equal((partial.match(/<input/g) || []).length, 1);
  assert.match(partial, /class="text-action async-question-ignore">忽略该问题/);
});

test('pending submissions remain protected from dismissal without reviving previously ignored siblings', () => {
  const submissions = new AsyncAnswerSubmissions();
  const entry = submissions.begin('thread', 'card', ['q2'])!;
  for (const phase of ['sending', 'sent', 'unknown'] as const) {
    if (phase !== 'sending') submissions.finish(entry, phase);
    const pending = pendingAsyncQuestions(
      [item],
      (id) => submissions.get('thread', id),
      ['q1', 'q2'],
      (id) => submissions.questionIds('thread', id),
    );
    assert.deepEqual(
      pending.map((value) => value.question.id),
      ['q2'],
    );
    const list = renderToStaticMarkup(
      createElement(AsyncQuestionList, { entries: pending, locate() {}, dismiss() {} }),
    );
    assert.match(list, /class="async-inbox-dismiss" disabled=""/);
    const card = renderToStaticMarkup(
      createElement(AsyncQuestionCard, {
        questions: item.questions!,
        ignoredQuestionIds: ['q1'],
        connected: true,
        state: phase,
        async answer() {},
        dismiss() {},
      }),
    );
    assert.match(card, /class="text-action async-question-ignore" disabled=""/);
    assert.match(card, /class="text-action" disabled=""/);
  }
});
