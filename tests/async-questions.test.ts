import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import * as questions from '../shared/async-questions';
import type { ConversationItem, ThreadSnapshot } from '../shared/protocol';
import * as state from '../web/state';

function nativeModule<T>(entry: string): T {
  const cache = new Map<string, object>();
  function load(filename: string): object {
    const hit = cache.get(filename);
    if (hit) return hit;
    const exports: Record<string, unknown> = {};
    cache.set(filename, exports);
    const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    new Function('exports', 'require', compiled)(exports, (name: string) => {
      assert.ok(name.startsWith('.'));
      return load(resolve(dirname(filename), `${name}.ets`));
    });
    return exports;
  }
  return load(resolve('harmony/entry/src/main/ets', `${entry}.ets`)) as T;
}

const nativeQuestions = nativeModule<typeof questions>('model/AsyncQuestions');
const nativeState = nativeModule<typeof state>('model/State');
const qid = (index: number) => JSON.stringify(['request_user_input_async', 'call_test', index]);
const questionItem: ConversationItem = {
  id: 'call_test',
  turnId: 'turn',
  type: 'agentMessage',
  role: 'assistant',
  text: '',
  createdAt: 1000,
  questions: [
    { id: qid(0), question: '选择颜色？', options: [{ label: '蓝色' }, { label: '绿色' }] },
    { id: qid(2), question: '补充说明？' },
  ],
};
const answerItem: ConversationItem = {
  id: 'reply',
  turnId: 'turn',
  type: 'userMessage',
  role: 'user',
  text: '绿色',
  answeredQuestionIds: [qid(0)],
};

test('both clients encode async answers with original source IDs and lossless JSON values', () => {
  for (const helpers of [questions, nativeQuestions]) {
    const unanswered = helpers.unansweredQuestions(questionItem, [questionItem, answerItem]);
    assert.deepEqual(
      unanswered.map((q) => q.id),
      [qid(2)],
    );
    const answer = '绿色\n"双引号" </send_user_message_question_reply> 🙂';
    const text = helpers.asyncAnswerText(unanswered, [{ id: qid(2), answers: [answer] }]);
    assert.ok(text.startsWith('<send_user_message_question_reply>\n'));
    assert.ok(text.endsWith('\n</send_user_message_question_reply>'));
    const parsed = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n')));
    assert.deepEqual(parsed, [{ questionItemId: qid(2), question: '补充说明？', answer }]);
    assert.equal(helpers.questionsAnswered([qid(0)], [questionItem, answerItem]), true);
    assert.equal(helpers.questionsAnswered([qid(0), qid(2)], [questionItem, answerItem]), false);
    assert.equal(helpers.questionsAnswered([], [answerItem]), false);
    assert.equal(
      helpers.questionsAnswered([qid(0)], [{ ...answerItem, role: 'assistant' }]),
      false,
    );
  }
});

test('both clients reject missing, unknown, duplicate, empty or oversized async answers before sending', () => {
  for (const helpers of [questions, nativeQuestions]) {
    const pending = questionItem.questions!;
    for (const answers of [
      [],
      [{ id: qid(0), answers: ['绿色'] }],
      [{ id: 'unrelated', answers: ['绿色'] }],
      [
        { id: qid(0), answers: ['绿色'] },
        { id: qid(0), answers: ['蓝色'] },
      ],
      [
        { id: qid(0), answers: [' '] },
        { id: qid(2), answers: ['说明'] },
      ],
      [
        { id: qid(0), answers: ['绿色', '蓝色'] },
        { id: qid(2), answers: ['说明'] },
      ],
      [
        { id: qid(0), answers: ['x'.repeat(20001)] },
        { id: qid(2), answers: ['说明'] },
      ],
      [
        { id: qid(0), answers: ['"'.repeat(20000)] },
        { id: qid(2), answers: ['"'.repeat(20000)] },
      ],
    ])
      assert.throws(() => helpers.asyncAnswerText(pending, answers));
    assert.throws(() => helpers.asyncAnswerText([], []));
  }
});

test('Web and native retain async metadata through deltas, sparse updates and history pagination', () => {
  for (const client of [state, nativeState]) {
    const base: ThreadSnapshot = {
      thread: {
        id: 'thread',
        title: 'test',
        cwd: '/test',
        preview: '',
        status: 'idle',
        updatedAt: 0,
      },
      items: [questionItem, answerItem],
      pendingRequests: [],
      nextCursor: null,
    };
    const delta = client.applyEvent(base, {
      type: 'item.delta',
      threadId: 'thread',
      itemId: 'call_test',
      turnId: 'turn',
      delta: '请回答',
    })!;
    assert.deepEqual(delta.items[0].questions, questionItem.questions);
    const sparse = client.mergeItems(delta.items, [
      { id: 'call_test', turnId: 'turn', type: 'agentMessage', role: 'assistant', text: '请回答' },
      { ...answerItem, answeredQuestionIds: undefined },
    ]);
    assert.deepEqual(sparse[0].questions, questionItem.questions);
    assert.deepEqual(sparse[1].answeredQuestionIds, [qid(0)]);
    assert.equal(sparse[0].createdAt, 1000);
    const merged = client.mergeItems([answerItem], [questionItem], true);
    assert.deepEqual(
      questions.unansweredQuestions(merged[0], merged).map((q) => q.id),
      [qid(2)],
    );
    const complete = client.mergeItems(merged, [
      { ...answerItem, answeredQuestionIds: [qid(0), qid(2)] },
    ]);
    assert.deepEqual(questions.unansweredQuestions(complete[0], complete), []);
  }
});

test('generated native question helpers match the shared source', () => {
  const source = 'shared/async-questions.ts';
  assert.equal(
    readFileSync('harmony/entry/src/main/ets/model/AsyncQuestions.ets', 'utf8'),
    `// Generated from ${source}; run npm run generate:shared. Do not edit.\n${readFileSync(source, 'utf8').replace("from './protocol'", "from './Protocol'")}`,
  );
});
