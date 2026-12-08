import test from 'node:test';
import assert from 'node:assert/strict';
import { userMessagePreview } from '../server/thread-preview.js';

test('user previews are compact text and do not turn blank messages into a guessed summary', () => {
  assert.equal(
    userMessagePreview('  最后一个问题\n\n请检查\t这处错误\r\n'),
    '最后一个问题 请检查 这处错误',
  );
  assert.equal(userMessagePreview('\n \t\u0000'), '');
  assert.equal(userMessagePreview('检查 \u0000错误\u0007'), '检查 错误');
  assert.equal(userMessagePreview('0'), '0');
  assert.equal(userMessagePreview('[图片]'), '[图片]');
});

test('long user previews preserve Unicode characters and have a bounded display length', () => {
  assert.equal(userMessagePreview('🙂'.repeat(240)), '🙂'.repeat(240));
  const preview = userMessagePreview('🙂'.repeat(241));
  assert.equal(Array.from(preview).length, 240);
  assert.equal(preview, '🙂'.repeat(239) + '…');
  assert.equal(preview.includes('\uFFFD'), false);
});

test('asynchronous answers use readable user text only for a complete valid answer envelope', () => {
  const reply = (rows: unknown) =>
    `<send_user_message_question_reply>${JSON.stringify(rows)}</send_user_message_question_reply>`;
  const row = {
    questionItemId: JSON.stringify(['request_user_input_async', 'question', 0]),
    question: '选择颜色？',
    answer: '紫色',
  };
  assert.equal(userMessagePreview(reply([row])), '选择颜色？ 紫色');
  assert.match(
    userMessagePreview(reply([{ ...row, extra: true }])),
    /send_user_message_question_reply/,
  );
  assert.match(userMessagePreview(reply([row, row])), /send_user_message_question_reply/);
  assert.match(
    userMessagePreview(reply([{ ...row, questionItemId: 'invalid' }])),
    /send_user_message_question_reply/,
  );
});
