import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  applyHistoryDelta,
  historyCursor,
  historyItemHash,
  sha256,
  rebaseHistoryWindow,
  validHistoryBase,
} from '../shared/history-sync.js';
import type { ConversationItem, ThreadSnapshot } from '../shared/protocol.js';
const item = (id: string, text = id): ConversationItem => ({
  id,
  turnId: 't',
  type: 'agentMessage',
  role: 'assistant',
  text,
});
function snapshot(items: ConversationItem[]): ThreadSnapshot {
  return {
    thread: {
      id: 'thread',
      title: 'Title',
      preview: '',
      cwd: '/tmp',
      status: 'idle',
      updatedAt: 1,
    },
    items,
    pendingRequests: [],
    nextCursor: null,
    history: historyCursor(items),
  };
}
test('history SHA256 matches Node crypto across UTF8, malformed surrogates and block boundaries', () => {
  for (const text of [
    '',
    'abc',
    '中文 🐈',
    '\ud800',
    '\udc00',
    '\ud800x\udc00',
    ...[55, 56, 63, 64, 65, 120, 4096].map((n) => 'a'.repeat(n)),
  ])
    assert.equal(sha256(text), createHash('sha256').update(text).digest('hex'));
});
test('history item hashes ignore object key order but include mutable content and questions', () => {
  const a: ConversationItem = {
    ...item('1'),
    questions: [{ id: 'q', question: 'Which?', options: [{ label: 'A', description: 'option' }] }],
  };
  const b = {
    questions: [{ options: [{ description: 'option', label: 'A' }], question: 'Which?', id: 'q' }],
    text: a.text,
    role: a.role,
    type: a.type,
    turnId: a.turnId,
    id: a.id,
  };
  assert.equal(historyItemHash(a), historyItemHash(b));
  for (const changed of [
    { ...a, text: 'new' },
    { ...a, status: 'completed' },
    { ...a, createdAt: 2 },
    { ...a, answeredQuestionIds: ['q'] },
  ])
    assert.notEqual(historyItemHash(a), historyItemHash(changed));
});
test('reused item hashes still detect in-place and nested edits in parsed history replicas', () => {
  const original: ConversationItem = {
    ...item('memo-mutable'),
    questions: [{ id: 'q', question: 'Which?', options: [{ label: 'A', description: 'first' }] }],
    images: ['/api/v1/uploads/first.png'],
  };
  const base = snapshot([original]);
  const replica = JSON.parse(JSON.stringify(base)) as ThreadSnapshot;
  assert.ok(validHistoryBase(replica));
  const originalHash = historyItemHash(original);
  const edits: ((value: ConversationItem) => void)[] = [
    (value) => {
      value.text += ' edited';
    },
    (value) => {
      value.questions![0].options![0].description = 'edited';
    },
    (value) => {
      value.images![0] = '/api/v1/uploads/edited.png';
    },
    (value) => {
      value.answeredQuestionIds = ['q'];
    },
    (value) => {
      value.status = 'completed';
    },
  ];
  for (const edit of edits) {
    const changed = JSON.parse(JSON.stringify(base)) as ThreadSnapshot;
    assert.equal(historyItemHash(changed.items[0]), originalHash);
    edit(changed.items[0]);
    assert.notEqual(historyItemHash(changed.items[0]), originalHash);
    assert.equal(validHistoryBase(changed), false);
    assert.ok(validHistoryBase(replica));
  }
});
test('item hash reuse remains correct after capacity churn and for oversized messages', () => {
  const original = item('memo-evicted', 'original');
  const expected = historyItemHash(original);
  for (let index = 0; index < 300; index++) {
    historyItemHash(item(`memo-pressure-${index}`, 'x'.repeat(16 * 1024)));
  }
  assert.equal(historyItemHash({ ...original }), expected);
  const huge = item(original.id, 'x'.repeat(1024 * 1024 + 1));
  assert.equal(
    historyItemHash(huge),
    createHash('sha256').update(JSON.stringify(huge)).digest('hex'),
  );
  assert.equal(historyItemHash({ ...original }), expected);
});
test('delta reconstructs edits, appends, deletes and reordering using a verified base', () => {
  const base = snapshot([item('1'), item('2'), item('3')]);
  const target = snapshot([item('3'), item('2', 'edited'), item('4')]);
  const delta = {
    ...target,
    items: [item('2', 'edited'), item('4')],
    delta: { baseRevision: base.history!.revision, order: ['3', '2', '4'] },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(applyHistoryDelta(base, delta))), target);
  assert.deepEqual(
    base.items.map((x) => x.text),
    ['1', '2', '3'],
  );
});
test('unchanged history sends zero items and replaces authority only from current response', () => {
  const base = { ...snapshot([item('1')]), readOnly: true };
  const incoming = {
    ...snapshot([item('1')]),
    readOnly: false,
    pendingRequests: [],
    items: [],
    delta: { baseRevision: base.history!.revision, order: ['1'] },
  };
  assert.equal(applyHistoryDelta(base, incoming)?.readOnly, false);
});
test('corrupt caches and invalid deltas cannot silently retain stale content', () => {
  const base = snapshot([item('1')]);
  const target = snapshot([item('1'), item('2')]);
  const delta = {
    ...target,
    items: [item('2')],
    delta: { baseRevision: base.history!.revision, order: ['1', '2'] },
  };
  assert.equal(validHistoryBase({ ...base, items: [item('1', 'corrupt')] }), false);
  assert.equal(applyHistoryDelta({ ...base, items: [item('1', 'corrupt')] }, delta), undefined);
  assert.equal(applyHistoryDelta(undefined, delta), undefined);
  assert.equal(
    applyHistoryDelta(base, { ...delta, thread: { ...delta.thread, id: 'other' } }),
    undefined,
  );
  assert.equal(
    applyHistoryDelta(base, { ...delta, delta: { ...delta.delta, baseRevision: 'wrong' } }),
    undefined,
  );
  assert.equal(
    applyHistoryDelta(base, { ...delta, delta: { ...delta.delta, order: ['1', '2', '2'] } }),
    undefined,
  );
  assert.equal(applyHistoryDelta(base, { ...delta, items: [] }), undefined);
  assert.equal(applyHistoryDelta(base, { ...delta, items: [item('2', 'corrupt')] }), undefined);
  assert.equal(applyHistoryDelta(base, { ...delta, items: [item('2'), item('extra')] }), undefined);
  assert.equal(
    applyHistoryDelta(base, { ...delta, history: { ...target.history!, revision: 'wrong' } }),
    undefined,
  );
});
test('full old-server snapshots remain compatible; new full snapshots must verify', () => {
  const old = { ...snapshot([item('1')]), history: undefined };
  assert.equal(applyHistoryDelta(undefined, old), old);
  const fresh = snapshot([item('1')]);
  assert.equal(applyHistoryDelta(undefined, fresh), fresh);
  assert.equal(applyHistoryDelta(undefined, { ...fresh, items: [] }), undefined);
});

test('authoritative tail replacement cannot resurrect deleted items or stale order', () => {
  const base = { ...snapshot([item('a'), item('b'), item('c')]), nextCursor: 'history:v1:80' };
  const current = {
    ...snapshot([item('older'), ...base.items, item('live')]),
    eventCursor: { epoch: 'e', seq: 4 },
  };
  const next = {
    ...snapshot([item('a'), item('c', 'new')]),
    nextCursor: 'history:v1:80',
    eventCursor: { epoch: 'e', seq: 5 },
  };
  assert.deepEqual(
    rebaseHistoryWindow(current, base, next)?.items.map((item) => item.id),
    ['older'],
  );
  assert.equal(
    rebaseHistoryWindow(current, base, { ...next, eventCursor: { epoch: 'other', seq: 1 } }),
    undefined,
  );
  assert.equal(rebaseHistoryWindow(current, base, snapshot([item('new-first')])), undefined);
  assert.equal(rebaseHistoryWindow(current, undefined, next), undefined);
});

test('full recovery with edits before the tail invalidates the retained older prefix', () => {
  const all = Array.from({ length: 120 }, (_, index) => item(String(index)));
  const base = {
    ...snapshot(all.slice(40)),
    nextCursor: 'agy-history:t:1:40',
    eventCursor: { epoch: 'e', seq: 1 },
  };
  const current = { ...snapshot(all), nextCursor: null, eventCursor: { epoch: 'e', seq: 1 } };
  const changed = all.map((entry, index) => (index < 20 ? { ...entry, text: 'rewritten' } : entry));
  const recovered = {
    ...snapshot(changed.slice(40)),
    nextCursor: 'agy-history:t:2:40',
    eventCursor: { epoch: 'e', seq: 2 },
  };
  assert.equal(base.items[0].id, recovered.items[0].id);
  assert.equal(rebaseHistoryWindow(current, base, recovered), undefined);
  assert.equal(rebaseHistoryWindow(current, { ...base, nextCursor: null }, recovered), undefined);
});

test('delivery changes use the legacy status hash while rejecting a corrupted delivery alias', () => {
  const submitted: ConversationItem = {
    ...item('user'),
    role: 'user',
    type: 'userMessage',
    status: 'submitted',
    delivery: 'submitted',
  };
  const legacy = { ...submitted };
  delete legacy.delivery;
  assert.equal(historyItemHash(submitted), historyItemHash(legacy));
  const base = snapshot([submitted]);
  assert.ok(validHistoryBase(base));
  const confirmed: ConversationItem = { ...submitted, status: 'confirmed', delivery: 'confirmed' };
  assert.notEqual(historyItemHash(submitted), historyItemHash(confirmed));
  assert.equal(
    validHistoryBase({ ...base, items: [{ ...submitted, delivery: 'confirmed' }] }),
    false,
  );
  const next = snapshot([confirmed]);
  assert.equal(
    applyHistoryDelta(base, {
      ...next,
      delta: { baseRevision: base.history!.revision, order: ['user'] },
    })?.items[0].delivery,
    'confirmed',
  );
});
