import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { activityRows, type ActivityRow } from '../shared/activity-groups';
import type { ConversationItem, EventEnvelope, ThreadSnapshot } from '../shared/protocol';

function nativeModule<T>(entry: string): T {
  const base = resolve('harmony/entry/src/main/ets');
  const cache = new Map<string, object>();
  function load(filename: string): object {
    const existing = cache.get(filename);
    if (existing) return existing;
    const exports: Record<string, unknown> = {};
    cache.set(filename, exports);
    const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    new Function('exports', 'require', 'Observed', compiled)(
      exports,
      (name: string) => load(resolve(dirname(filename), `${name}.ets`)),
      (value: object) => value,
    );
    return exports;
  }
  return load(resolve(base, `${entry}.ets`)) as T;
}

interface ItemModel {
  item: ConversationItem;
  expanded: boolean;
}
interface RowModel {
  row: ActivityRow;
  items: ItemModel[];
  expanded: boolean;
}
interface RowsCache {
  update(rows: ActivityRow[], groups: string[], tools: string[]): RowModel[];
  clear(): void;
}
const { TimelineRows } = nativeModule<{ TimelineRows: new () => RowsCache }>('model/TimelineRows');
const state = nativeModule<{
  applyEvent(snapshot: ThreadSnapshot, event: EventEnvelope['event']): ThreadSnapshot;
  applyDeltaBatch(snapshot: ThreadSnapshot, events: EventEnvelope[]): ThreadSnapshot;
}>('model/State');
const timeline = nativeModule<{
  activityRowRenderKey(row: ActivityRow, imageVersion: number, scope?: string): string;
}>('model/Timeline');

function message(id: string, text = id): ConversationItem {
  return { id, turnId: 'turn', type: 'agentMessage', role: 'assistant', text };
}
function snapshot(items: ConversationItem[]): ThreadSnapshot {
  return {
    thread: { id: 'thread', title: '', preview: '', cwd: '', updatedAt: 0, status: 'active' },
    items,
    nextCursor: null,
    pendingRequests: [],
    eventCursor: { epoch: 'epoch', seq: 10 },
  };
}
function delta(seq: number, text: string, itemId = 'reply'): EventEnvelope {
  return {
    type: 'event',
    epoch: 'epoch',
    seq,
    event: { type: 'item.delta', threadId: 'thread', itemId, turnId: 'turn', delta: text },
  };
}

test('Harmony a text burst merges once with the same content and ordering as individual deltas', () => {
  const before = snapshot([message('previous'), message('reply', 'start')]);
  const events = Array.from({ length: 100 }, (_, index) =>
    delta(index + 11, ` ${index}`, index % 2 ? 'reply' : 'second'),
  );
  const expected = events.reduce(
    (current, event) => state.applyEvent(current, event.event),
    before,
  );
  const actual = state.applyDeltaBatch(before, events);
  assert.deepEqual(actual, expected);
  assert.equal(actual.items[0], before.items[0], 'unchanged history keeps its object identity');
  assert.equal(before.items[1].text, 'start', 'buffering does not mutate an existing snapshot');
  assert.equal(actual.eventCursor, before.eventCursor, 'the snapshot cursor remains authoritative');
});

test('Harmony batched text filters old cursors and foreign threads without consuming control events', () => {
  const before = snapshot([message('reply', 'start')]);
  const foreign = delta(12, 'foreign');
  assert.equal(foreign.event.type, 'item.delta');
  if (foreign.event.type === 'item.delta') foreign.event.threadId = 'another-thread';
  const metadata: EventEnvelope = {
    type: 'event',
    epoch: 'epoch',
    seq: 13,
    event: { type: 'resync' },
  };
  assert.equal(state.applyDeltaBatch(before, [delta(9, 'old'), foreign, metadata]), before);
  const actual = state.applyDeltaBatch(before, [delta(9, 'old'), delta(11, ' new'), foreign]);
  assert.equal(actual.items[0].text, 'start new');
});

test('Harmony growing message text updates the observed model while keeping row and component identities', () => {
  const cache = new TimelineRows();
  const previous = message('previous');
  const initial = message('reply', 'first');
  const rows = activityRows([previous, initial]);
  const before = cache.update(rows, [], []);
  const row = before[1];
  const item = row.items[0];
  const updated = message('reply', 'first second');
  const nextRows = activityRows([previous, updated]);
  const after = cache.update(nextRows, [], []);
  assert.equal(after, before, 'the list array does not change for an existing message');
  assert.equal(after[1], row);
  assert.equal(after[1].items[0], item);
  assert.equal(item.item, updated, 'ObjectLink sees the new item for MessageCard props');
  assert.equal(after[0].items[0].item, previous);
  assert.equal(
    timeline.activityRowRenderKey(rows[1], 0),
    timeline.activityRowRenderKey(nextRows[1], 0),
  );
});

test('Harmony history prepend retains question and expanded activity models and clear isolates another chat', () => {
  const cache = new TimelineRows();
  const question: ConversationItem = {
    id: 'question',
    turnId: 'turn',
    type: 'requestUserInput',
    text: '',
    questions: [{ id: 'choice', question: 'Choose', options: [{ label: 'One' }] }],
  };
  const tool: ConversationItem = {
    id: 'tool',
    turnId: 'turn',
    type: 'commandExecution',
    text: 'working',
  };
  const first = cache.update(activityRows([tool, question]), ['activity:question'], ['tool']);
  const group = first[0];
  const questionModel = first[1];
  const toolModel = group.items[0];
  const earlier = message('earlier');
  const second = cache.update(
    activityRows([earlier, tool, question]),
    ['activity:question'],
    ['tool'],
  );
  assert.equal(second[1], group);
  assert.equal(second[2], questionModel);
  assert.equal(second[1].items[0], toolModel);
  assert.equal(group.expanded, true);
  assert.equal(toolModel.expanded, true);
  cache.update(activityRows([earlier, tool, question]), [], []);
  assert.equal(group.expanded, false);
  assert.equal(toolModel.expanded, false);
  cache.clear();
  const other = cache.update(activityRows([tool, question]), [], []);
  assert.notEqual(other[1], questionModel);
  assert.notEqual(other[0].items[0], toolModel);
  assert.notEqual(
    timeline.activityRowRenderKey(questionModel.row, 0, 'server-a:target:thread'),
    timeline.activityRowRenderKey(other[1].row, 0, 'server-b:target:thread'),
    'identical item IDs in another chat must not reuse the previous ObjectLink or question form',
  );
});

test('Harmony trailing activities start collapsed and retain row models and manual disclosure as the turn grows', () => {
  const cache = new TimelineRows();
  const reason: ConversationItem = {
    id: 'reason',
    turnId: 'turn',
    type: 'reasoning',
    text: 'thinking',
    status: 'inProgress',
  };
  const agent: ConversationItem = {
    id: 'agent',
    turnId: 'turn',
    type: 'collabAgentToolCall',
    text: 'working',
    status: 'inProgress',
  };
  const initialRows = activityRows([reason]);
  const initial = cache.update(initialRows, [], []);
  const group = initial[0];
  assert.equal(group.row.kind, 'activity');
  assert.equal(group.expanded, false);
  const reasoningModel = group.items[0];
  cache.update(initialRows, [group.row.id], [reason.id]);
  const grownRows = activityRows([{ ...reason, text: 'thinking further' }, agent], initialRows);
  const grown = cache.update(grownRows, [group.row.id], [reason.id]);
  assert.equal(grown, initial);
  assert.equal(grown[0], group);
  assert.equal(group.items[0], reasoningModel);
  assert.equal(reasoningModel.item.text, 'thinking further');
  assert.equal(group.expanded, true);
  assert.equal(reasoningModel.expanded, true);
  const answer = message('answer');
  const completedRows = activityRows(
    [reason, { ...agent, status: 'completed' }, answer],
    grownRows,
  );
  const completed = cache.update(completedRows, [group.row.id], [reason.id]);
  assert.equal(completed[0], group);
  assert.equal(group.expanded, true);
  assert.equal(
    timeline.activityRowRenderKey(initialRows[0], 0),
    timeline.activityRowRenderKey(completedRows[0], 0),
  );
  const nextRows = activityRows(
    [reason, agent, answer, { ...reason, id: 'next-reason' }],
    completedRows,
  );
  const next = cache.update(nextRows, [group.row.id], [reason.id]);
  assert.equal(next[0], group);
  assert.equal(next[0].expanded, true);
  assert.equal(next[2].row.kind, 'activity');
  assert.equal(next[2].expanded, false, 'the next live group uses the collapsed default');
});

test('Harmony image completion retains its existing invalidation rule without keying rows on message bodies', () => {
  const textRow = activityRows([message('text', 'x'.repeat(100_000))])[0];
  const image = { ...message('image'), images: ['/api/v1/uploads/image.png'] };
  const imageRow = activityRows([image])[0];
  assert.ok(timeline.activityRowRenderKey(textRow, 0).length < 100);
  assert.equal(
    timeline.activityRowRenderKey(textRow, 0),
    timeline.activityRowRenderKey(textRow, 1),
  );
  assert.notEqual(
    timeline.activityRowRenderKey(imageRow, 0),
    timeline.activityRowRenderKey(imageRow, 1),
  );
});
