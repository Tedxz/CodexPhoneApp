import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { ConversationItem } from '../shared/protocol.js';
import {
  applyAgyMessageTimes,
  type AgyMessageTimeHistory,
  type AgyMessageTimeRecord,
} from '../server/agy-message-time-match.js';

const epoch = Date.UTC(2026, 11, 9, 12);
const message = (
  id: string,
  text: string,
  role: 'user' | 'assistant' = 'user',
  createdAt?: number,
): ConversationItem => ({
  id,
  turnId: 'turn',
  type: role === 'user' ? 'userMessage' : 'agentMessage',
  role,
  text,
  ...(createdAt !== undefined ? { createdAt } : {}),
});
const record = (
  item: ConversationItem,
  stepIndex: number,
  createdAt: number | undefined = epoch + stepIndex * 1000,
): AgyMessageTimeRecord => ({
  type: item.type as AgyMessageTimeRecord['type'],
  stepIndex,
  textSha256: createHash('sha256').update(item.text, 'utf8').digest('hex'),
  ...(createdAt !== undefined ? { createdAt } : {}),
});
const history = (items: ConversationItem[]): AgyMessageTimeHistory => ({
  complete: true,
  records: items.map((item, index) => record(item, index * 3)),
});
const times = (items: ConversationItem[]) => items.map((item) => item.createdAt);

test('complete exact dialogues map repeated messages in order and keep missing-time positions', () => {
  const messages = [
    message('one', '继续'),
    message('two', '完成', 'assistant'),
    message('three', '继续'),
    message('four', '完成', 'assistant'),
  ];
  const stored = history(messages);
  delete stored.records[1].createdAt;
  const tool: ConversationItem = { id: 'tool', turnId: 'turn', type: 'toolCall', text: 'check' };
  const items = [messages[0], tool, ...messages.slice(1)];
  const result = applyAgyMessageTimes(items, { history: stored });
  assert.deepEqual(times(result), [epoch, undefined, undefined, epoch + 6000, epoch + 9000]);
  assert.equal(result[1], tool);
  assert.equal(result[2], messages[1]);
  assert.equal(messages[0].createdAt, undefined);
  assert.equal(stored.records[1].createdAt, undefined);
});

test('persistence requires exact raw Unicode and whitespace, never normalized preview text', () => {
  const original = [message('a', '  第一行\n🙂 e\u0301\t')];
  const stored = history(original);
  assert.equal(applyAgyMessageTimes(original, { history: stored })[0].createdAt, epoch);
  for (const text of ['第一行 🙂 e\u0301', '  第一行\n🙂 é\t', '  第一行\n🙂 e\u0301']) {
    const edited = [message('a', text)];
    assert.equal(applyAgyMessageTimes(edited, { history: stored })[0], edited[0]);
  }
});

test('missing, reordered, edited, split or merged dialogue messages reject all persisted associations', () => {
  const originals = [
    message('a', '继续'),
    message('b', '第一段\n第二段', 'assistant'),
    message('c', '继续'),
    message('d', '结束', 'assistant'),
  ];
  const stored = history(originals);
  for (const incoming of [
    originals.slice(0, 2),
    originals.slice(1),
    [originals[2], originals[3], originals[0], originals[1]],
    [originals[0], { ...originals[1], text: '修改' }, ...originals.slice(2)],
    [
      originals[0],
      message('b1', '第一段', 'assistant'),
      message('b2', '第二段', 'assistant'),
      ...originals.slice(2),
    ],
    [message('merged', '继续\n第一段\n第二段'), ...originals.slice(2)],
  ]) {
    const result = applyAgyMessageTimes(incoming, { history: stored });
    assert.ok(result.every((item, index) => item === incoming[index]));
    assert.ok(result.every((item) => item.createdAt === undefined));
  }
});

test('incomplete histories and invalid ordering, hashes, types, or dates cannot assign any time', () => {
  const items = [message('a', '用户'), message('b', '助手', 'assistant')];
  const valid = history(items);
  const invalid: AgyMessageTimeHistory[] = [
    { ...valid, complete: false },
    { ...valid, records: [valid.records[0], { ...valid.records[1], stepIndex: 0 }] },
    { ...valid, records: [{ ...valid.records[0], stepIndex: 5 }, valid.records[1]] },
    { ...valid, records: [{ ...valid.records[0], stepIndex: -1 }, valid.records[1]] },
    { ...valid, records: [{ ...valid.records[0], stepIndex: 0.5 }, valid.records[1]] },
    { ...valid, records: [{ ...valid.records[0], textSha256: 'invalid' }, valid.records[1]] },
    { ...valid, records: [{ ...valid.records[0], type: 'agentMessage' }, valid.records[1]] },
  ];
  for (const createdAt of [NaN, Infinity, -1, 0, 1.5, 8_640_000_000_000_001])
    invalid.push({
      ...valid,
      records: [valid.records[0], { ...valid.records[1], createdAt }],
    });
  for (const candidate of invalid)
    assert.ok(
      applyAgyMessageTimes(items, { history: candidate }).every((item, i) => item === items[i]),
    );
});

test('original stored times replace receive times and untouched items retain their references', () => {
  const items = [
    message('a', '用户', 'user', epoch + 99_000),
    message('b', '助手', 'assistant', epoch + 3000),
  ];
  const stored = history(items);
  const result = applyAgyMessageTimes(items, { history: stored });
  assert.equal(result[0].createdAt, epoch);
  assert.notEqual(result[0], items[0]);
  assert.equal(items[0].createdAt, epoch + 99_000);
  assert.equal(result[1], items[1]);
});

test('complete unchanged replay preserves prior times even when generated IDs change', () => {
  const previous = [
    message('live-1', '继续', 'user', epoch),
    message('live-2', '完成', 'assistant', epoch + 1000),
    message('live-3', '继续', 'user', epoch + 2000),
  ];
  const incoming = previous.map((item, index) =>
    message(`replayed-${index}`, item.text, item.role),
  );
  const result = applyAgyMessageTimes(incoming, { previous, previousComplete: true });
  assert.deepEqual(times(result), times(previous));
  assert.ok(incoming.every((item) => item.createdAt === undefined));
  assert.ok(applyAgyMessageTimes(incoming, { previous }).every((item, i) => item === incoming[i]));
});

test('changed or partial dialogue never recovers time by repeated text or synthetic ID alone', () => {
  const previous = [
    message('generated-1', '继续', 'user', epoch),
    message('generated-2', '完成', 'assistant', epoch + 1000),
    message('generated-3', '继续', 'user', epoch + 2000),
  ];
  for (const incoming of [
    [message('generated-1', '继续')],
    [message('new', '继续'), message('answer', '完成', 'assistant')],
    [
      message('generated-1', '继续'),
      message('generated-2', '编辑后', 'assistant'),
      message('generated-3', '继续'),
    ],
  ])
    assert.ok(
      applyAgyMessageTimes(incoming, { previous, previousComplete: true }).every(
        (item, index) => item === incoming[index],
      ),
    );
});

test('explicit stable upstream message and tool IDs preserve times only for identical type, role and text', () => {
  const tool: ConversationItem = {
    id: 'upstream-tool',
    turnId: 'old-turn',
    type: 'commandExecution',
    text: 'printf OK',
    createdAt: epoch + 1000,
  };
  const previous = [message('upstream-message', '稳定消息', 'user', epoch), tool];
  const incoming = [
    message('different', '新消息'),
    message('upstream-message', '稳定消息'),
    { ...tool, turnId: 'new-turn', status: 'completed', createdAt: undefined },
  ];
  const stableIds = new Set(previous.map((item) => item.id));
  const options = { previous, stableIds, previousStableIds: stableIds };
  assert.deepEqual(times(applyAgyMessageTimes(incoming, options)), [
    undefined,
    epoch,
    epoch + 1000,
  ]);
  for (const changed of [
    { ...incoming[2], type: 'toolCall' },
    { ...incoming[2], text: 'printf EDITED' },
    { ...incoming[2], role: 'assistant' as const },
  ])
    assert.equal(applyAgyMessageTimes([changed], options)[0], changed);
  assert.equal(applyAgyMessageTimes([incoming[2]], { previous, stableIds })[0], incoming[2]);
  assert.equal(
    applyAgyMessageTimes([incoming[2]], { previous, previousStableIds: stableIds })[0],
    incoming[2],
  );
});

test('ambiguous stable IDs and invalid prior dates are never reused', () => {
  const item: ConversationItem = { id: 'tool', turnId: 'turn', type: 'toolCall', text: 'check' };
  const stableIds = new Set(['tool']);
  const options = { stableIds, previousStableIds: stableIds };
  const prior = { ...item, createdAt: epoch };
  assert.equal(applyAgyMessageTimes([item], { ...options, previous: [prior, prior] })[0], item);
  assert.ok(
    applyAgyMessageTimes([item, item], { ...options, previous: [prior] }).every(
      (entry) => entry === item,
    ),
  );
  for (const createdAt of [NaN, Infinity, -1, 0, 1.5, 8_640_000_000_000_001])
    assert.equal(
      applyAgyMessageTimes([item], { ...options, previous: [{ ...item, createdAt }] })[0],
      item,
    );
});

test('unknown stored times preserve known current or safely matched prior times without using the clock', () => {
  const items = [message('a', '用户', 'user', epoch), message('b', '助手', 'assistant')];
  const stored = history(items);
  stored.records.forEach((entry) => delete entry.createdAt);
  const previous = [
    message('x', '用户', 'user', epoch - 1000),
    message('y', '助手', 'assistant', epoch + 1000),
  ];
  const result = applyAgyMessageTimes(items, { history: stored, previous, previousComplete: true });
  assert.deepEqual(times(result), [epoch, epoch + 1000]);
  assert.equal(result[0], items[0]);
  const unknown = message('unknown', '没有可用时间');
  assert.equal(applyAgyMessageTimes([unknown])[0], unknown);
});
