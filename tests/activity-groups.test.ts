import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConversationItem } from '../shared/protocol';
import { activityDetailText, activityRows, activitySummary } from '../shared/activity-groups';

const item = (id: string, type = 'commandExecution'): ConversationItem => ({
  id,
  turnId: 'turn',
  type,
  text: id,
});
const dialogue = (id: string, role: 'user' | 'assistant' = 'assistant'): ConversationItem => ({
  ...item(id, role === 'user' ? 'userMessage' : 'agentMessage'),
  role,
});

test('activity details retain nonempty output exactly regardless of activity type or status', () => {
  const text = '  第一段摘要\n\n第二段 <原文>\t ';
  for (const type of ['reasoning', 'commandExecution', 'futureTool']) {
    for (const status of ['inProgress', 'completed', 'failed', undefined]) {
      assert.equal(activityDetailText({ ...item(type, type), text, status }), text);
    }
  }
});

test('empty activity details distinguish explicit progress from missing final or unknown output', () => {
  for (const text of ['', ' \n\t\u3000 ']) {
    for (const status of [
      'inProgress',
      'completed',
      'failed',
      'interrupted',
      '',
      undefined,
      'unknown',
    ]) {
      assert.equal(
        activityDetailText({ ...item('reason', 'reasoning'), text, status }),
        status === 'inProgress' ? '正在思考，等待摘要…' : '未提供思考摘要',
      );
      for (const type of ['commandExecution', 'collabAgentToolCall', 'futureTool']) {
        assert.equal(
          activityDetailText({ ...item(type, type), text, status }),
          status === 'inProgress' ? '正在处理…' : '未提供详细内容',
        );
      }
    }
  }
});

test('empty and conversation-only timelines retain every individual boundary', () => {
  assert.deepEqual(activityRows([]), []);
  const items = [dialogue('u', 'user'), dialogue('a'), dialogue('b')];
  assert.deepEqual(
    activityRows(items).map((row) => [row.id, row.kind, row.startIndex, row.endIndex]),
    [
      ['item:u', 'item', 0, 0],
      ['item:a', 'item', 1, 1],
      ['item:b', 'item', 2, 2],
    ],
  );
});

test('closed activity runs fold before the next dialogue without crossing any boundary', () => {
  const items = [
    item('r', 'reasoning'),
    item('c'),
    dialogue('a'),
    item('f', 'fileChange'),
    dialogue('u', 'user'),
    dialogue('b'),
  ];
  assert.deepEqual(
    activityRows(items).map((row) => ({
      id: row.id,
      kind: row.kind,
      items: row.items.map((entry) => entry.id),
      range: [row.startIndex, row.endIndex],
    })),
    [
      { id: 'activity:a', kind: 'activity', items: ['r', 'c'], range: [0, 1] },
      { id: 'item:a', kind: 'item', items: ['a'], range: [2, 2] },
      { id: 'activity:u', kind: 'activity', items: ['f'], range: [3, 3] },
      { id: 'item:u', kind: 'item', items: ['u'], range: [4, 4] },
      { id: 'item:b', kind: 'item', items: ['b'], range: [5, 5] },
    ],
  );
});

test('all activity types including unknown and cross-turn live tails fold together', () => {
  const tail = [
    { ...item('reason', 'reasoning'), status: 'inProgress' },
    item('sleep', 'sleep'),
    item('mcp', 'mcpToolCall'),
    { ...item('agent', 'collabAgentToolCall'), status: 'failed' },
    { ...item('unknown', 'futureTool'), turnId: 'another-turn' },
  ];
  for (const items of [tail, [dialogue('a'), ...tail]]) {
    const rows = activityRows(items);
    assert.equal(rows.length, items.length === tail.length ? 1 : 2);
    const group = rows.at(-1)!;
    assert.equal(group.kind, 'activity');
    assert.deepEqual(group.items, tail);
    assert.equal(group.id, 'activity:tail:reason');
    assert.match(activitySummary(group.items), /1 运行中 · 1 异常$/);
    assert.deepEqual(
      rows.flatMap((row) => row.items),
      items,
    );
  }
  for (const type of ['reasoning', 'collabAgentToolCall', 'subAgentActivity']) {
    const rows = activityRows([item('single', type)]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'activity', 'even a single trailing activity uses the summary');
  }
  assert.deepEqual(activityRows([...tail, dialogue('answer')])[0].items, tail);
});

test('question-bearing items are standalone boundaries even without a role or with no questions yet', () => {
  const question: ConversationItem = {
    ...item('q', 'futureInteractiveTool'),
    questions: [{ id: 'question', question: '请选择', options: [{ label: '一' }] }],
  };
  const emptyQuestion: ConversationItem = { ...item('empty'), questions: [] };
  const rows = activityRows([
    item('before'),
    question,
    item('between'),
    emptyQuestion,
    item('after'),
    dialogue('answer'),
  ]);
  assert.deepEqual(
    rows.map((row) => [row.id, row.kind]),
    [
      ['activity:q', 'activity'],
      ['item:q', 'item'],
      ['activity:empty', 'activity'],
      ['item:empty', 'item'],
      ['activity:answer', 'activity'],
      ['item:answer', 'item'],
    ],
  );
  assert.equal(rows[1].items[0], question);
  assert.equal(rows[3].items[0], emptyQuestion);
});

test('grouping preserves original object references, order, metadata and inclusive source indexes', () => {
  const items = [
    dialogue('u', 'user'),
    { ...item('tool'), createdAt: 123, status: 'failed' },
    item('future', 'futureTool'),
    { ...dialogue('a'), images: ['/image'], answeredQuestionIds: ['question'] },
    item('tail'),
  ];
  const original = JSON.stringify(items);
  for (const entry of items) Object.freeze(entry);
  Object.freeze(items);
  const rows = activityRows(items);
  const flattened = rows.flatMap((row) => row.items);
  assert.deepEqual(flattened, items);
  flattened.forEach((entry, index) => assert.equal(entry, items[index]));
  for (const row of rows) {
    assert.deepEqual(row.items, items.slice(row.startIndex, row.endIndex + 1));
  }
  assert.equal(JSON.stringify(items), original);
});

test('group IDs survive streamed content and prepended history while source indexes track new positions', () => {
  const initial = [item('c'), dialogue('answer'), item('tail')];
  const before = activityRows(initial);
  const streamed = activityRows([
    { ...initial[0], text: 'longer output', status: 'completed' },
    { ...initial[1], text: 'streamed answer' },
    initial[2],
  ]);
  assert.deepEqual(
    streamed.map((row) => row.id),
    before.map((row) => row.id),
  );
  const prepended = activityRows([dialogue('older', 'user'), item('earlier'), ...initial]);
  const group = prepended.find((row) => row.kind === 'activity')!;
  assert.equal(group.id, before[0].id);
  assert.deepEqual(
    group.items.map((entry) => entry.id),
    ['earlier', 'c'],
  );
  assert.deepEqual([group.startIndex, group.endIndex], [1, 2]);
  const completed = activityRows([...initial, dialogue('next')]);
  assert.equal(completed[2].id, 'activity:next');
  assert.deepEqual(completed[2].items, [initial[2]]);
  assert.equal(completed[0].id, before[0].id);
});

test('a live tail keeps its identity through growth, completion and prepended history without opening the next tail', () => {
  const reason = item('reason', 'reasoning');
  const agent = { ...item('agent', 'collabAgentToolCall'), status: 'inProgress' };
  const before = activityRows([reason]);
  const streamed = activityRows([{ ...reason, text: 'continued thought' }, agent], before);
  assert.equal(streamed[0].id, before[0].id);
  assert.deepEqual(
    streamed[0].items.map((entry) => entry.id),
    ['reason', 'agent'],
  );
  const answer = dialogue('answer');
  const completed = activityRows([reason, { ...agent, status: 'completed' }, answer], streamed);
  assert.equal(completed[0].id, before[0].id, 'an arriving answer must not reset manual expansion');
  assert.equal(completed[1].kind, 'item');
  const older = item('older', 'commandExecution');
  const prepended = activityRows([older, reason, agent, answer], completed);
  assert.equal(prepended[0].id, before[0].id);
  assert.deepEqual(
    prepended[0].items.map((entry) => entry.id),
    ['older', 'reason', 'agent'],
  );
  const next = activityRows([older, reason, agent, answer, item('next', 'reasoning')], prepended);
  assert.equal(next[0].id, before[0].id);
  assert.equal(next[2].kind, 'activity');
  assert.notEqual(
    next[2].id,
    before[0].id,
    'new tail must not inherit the previous group disclosure',
  );
});

test('a late question boundary splits a live activity group without duplicate IDs or folding controls', () => {
  const first = item('first');
  const pending = item('pending', 'dynamicToolCall');
  const last = item('last', 'reasoning');
  const before = activityRows([first, pending, last]);
  const question = { ...pending, questions: [{ id: 'q', question: 'Choose' }] };
  const after = activityRows([first, question, last], before);
  assert.deepEqual(
    after.map((row) => row.kind),
    ['activity', 'item', 'activity'],
  );
  assert.equal(after[0].id, before[0].id);
  assert.equal(after[1].items[0], question);
  assert.notEqual(after[2].id, before[0].id);
  assert.equal(new Set(after.map((row) => row.id)).size, after.length);
  assert.deepEqual(
    after.flatMap((row) => row.items),
    [first, question, last],
  );
});

test('summaries count known categories compactly and include explicit running and abnormal statuses', () => {
  assert.equal(activitySummary([]), '0 项活动');
  const items = [
    { ...item('command'), status: 'inProgress' },
    { ...item('denied-command'), status: 'declined' },
    item('thinking', 'reasoning'),
    item('file', 'fileChange'),
    item('mcp', 'mcpToolCall'),
    { ...item('agent', 'collabAgentToolCall'), status: 'interrupted' },
    { ...item('failure', 'error'), status: 'failed' },
    { ...item('unknown', 'futureTool'), text: 'failed inProgress sleep' },
  ];
  assert.equal(
    activitySummary(items),
    '8 项活动 · 2 命令 · 1 思考 · 1 文件 · 另 4 项 · 1 运行中 · 3 异常',
  );
  assert.equal(activitySummary(items, false), '8 项活动 · 2 命令 · 1 思考 · 1 文件 · 另 4 项');
  assert.equal(
    activitySummary(
      ['mcpToolCall', 'dynamicToolCall', 'functionCallOutput', 'sleep'].map((type) =>
        item(type, type),
      ),
    ),
    '4 项活动 · 4 工具',
  );
  assert.equal(
    activitySummary([item('collab', 'collabAgentToolCall'), item('sub', 'subAgentActivity')]),
    '2 项活动 · 2 子代理',
  );
  assert.equal(activitySummary([item('unknown', 'futureTool')]), '1 项活动 · 1 其他');
});

test('pending user input remains visible with both old and new gateways', () => {
  const legacy = {
    ...item('pending', 'turnStatus'),
    status: 'pending',
    text: '消息待确认\n\noriginal input',
  };
  const modern = {
    ...dialogue('modern', 'user'),
    delivery: 'submitted' as const,
    status: 'submitted',
  };
  assert.deepEqual(
    activityRows([item('tool'), legacy, dialogue('answer'), modern]).map((r) => [
      r.kind,
      r.items[0].id,
    ]),
    [
      ['activity', 'tool'],
      ['item', 'pending'],
      ['item', 'answer'],
      ['item', 'modern'],
    ],
  );
});
