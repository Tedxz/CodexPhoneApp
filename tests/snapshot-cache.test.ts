import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import type { ThreadSnapshot } from '../shared/protocol';

interface Cache {
  put(scope: string, snapshot: ThreadSnapshot): void;
  get(scope: string, threadId: string): ThreadSnapshot | undefined;
  clearScope(scope: string): void;
  clear(): void;
}
const exports: Record<string, unknown> = {};
const source = readFileSync(resolve('harmony/entry/src/main/ets/model/SnapshotCache.ets'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
new Function('exports', compiled)(exports);
const SnapshotCache = exports.SnapshotCache as new (now?: () => number) => Cache;

const snapshot = (id = 'thread', text = 'Saved reply'): ThreadSnapshot => ({
  thread: {
    id,
    title: 'Saved session',
    preview: '',
    cwd: '/project',
    updatedAt: 1,
    status: 'idle',
  },
  items: [
    {
      id: 'message',
      turnId: 'turn',
      type: 'agentMessage',
      role: 'assistant',
      text,
      questions: [{ id: 'question', question: 'Choose', options: [{ label: 'A' }] }],
      images: ['image'],
      answeredQuestionIds: ['earlier'],
    },
  ],
  contextUser: { id: 'user', turnId: 'turn', type: 'userMessage', role: 'user', text: 'Request' },
  nextCursor: 'earlier-page',
  pendingRequests: [
    { id: 'approval', threadId: id, kind: 'command', title: 'Approval', detail: 'Run command' },
  ],
  metadata: { permissions: { updatedAt: 1, approvalPolicy: 'never' } },
  eventCursor: { epoch: 'epoch', seq: 10 },
  settings: { model: 'model', effort: 'high' },
  warning: 'Old warning',
  readOnly: false,
});

test('native snapshot cache returns isolated read-only previews without stale approvals, usage or cursors', () => {
  const cache = new SnapshotCache();
  const input = snapshot();
  cache.put('server/target/origin', input);
  const preview = cache.get('server/target/origin', 'thread')!;
  assert.equal(preview.readOnly, true);
  assert.deepEqual(preview.pendingRequests, []);
  assert.equal(preview.metadata, undefined);
  assert.equal(preview.eventCursor, undefined);
  assert.equal(preview.warning, undefined);
  assert.deepEqual(preview.items, input.items);
  assert.deepEqual(preview.contextUser, input.contextUser);
  assert.equal(preview.nextCursor, input.nextCursor);
  assert.deepEqual(preview.settings, input.settings);
  assert.equal(input.readOnly, false);
  assert.equal(input.pendingRequests.length, 1);

  input.thread.title = 'Changed source';
  input.items[0].text = 'Changed source';
  input.items[0].questions![0].options![0].label = 'Changed source';
  preview.thread.title = 'Changed preview';
  preview.items[0].images!.push('other');
  preview.items[0].answeredQuestionIds!.push('other');
  preview.contextUser!.text = 'Changed preview';
  preview.settings!.model = 'Changed preview';
  const next = cache.get('server/target/origin', 'thread')!;
  assert.equal(next.thread.title, 'Saved session');
  assert.equal(next.items[0].text, 'Saved reply');
  assert.equal(next.items[0].questions![0].options![0].label, 'A');
  assert.deepEqual(next.items[0].images, ['image']);
  assert.deepEqual(next.items[0].answeredQuestionIds, ['earlier']);
  assert.equal(next.contextUser!.text, 'Request');
  assert.equal(next.settings!.model, 'model');
});

test('native snapshot cache keeps routing scopes independent and clears only the requested scope', () => {
  const cache = new SnapshotCache();
  cache.put('a|b', snapshot('c', 'first'));
  cache.put('a', snapshot('b|c', 'second'));
  cache.put('other-server', snapshot('c', 'third'));
  assert.equal(cache.get('a|b', 'c')?.items[0].text, 'first');
  assert.equal(cache.get('a', 'b|c')?.items[0].text, 'second');
  assert.equal(cache.get('other-server', 'c')?.items[0].text, 'third');
  cache.clearScope('a|b');
  assert.equal(cache.get('a|b', 'c'), undefined);
  assert.equal(cache.get('a', 'b|c')?.items[0].text, 'second');
  cache.clear();
  assert.equal(cache.get('a', 'b|c'), undefined);
  assert.equal(cache.get('other-server', 'c'), undefined);
  cache.put('fresh', snapshot());
  assert.ok(cache.get('fresh', 'thread'));
});

test('native snapshot cache evicts least recently read sessions after six entries', () => {
  const cache = new SnapshotCache();
  for (let index = 0; index < 6; index++) cache.put('scope', snapshot(String(index)));
  assert.ok(cache.get('scope', '0'));
  cache.put('scope', snapshot('6'));
  assert.equal(cache.get('scope', '1'), undefined);
  assert.ok(cache.get('scope', '0'));
  for (const id of ['2', '3', '4', '5', '6']) assert.ok(cache.get('scope', id));
  cache.put('scope', snapshot('2', 'updated'));
  assert.equal(cache.get('scope', '2')?.items[0].text, 'updated');
  assert.ok(cache.get('scope', '3'), 'replacing an entry does not evict an extra session');
});

test('native snapshot cache expires ten minutes after saving, without extending age on reads', () => {
  let now = 1000;
  const cache = new SnapshotCache(() => now);
  cache.put('scope', snapshot());
  now += 599999;
  assert.ok(cache.get('scope', 'thread'));
  now++;
  assert.equal(cache.get('scope', 'thread'), undefined);
  cache.put('scope', snapshot('fresh'));
  now += 599999;
  cache.put('scope', snapshot('fresh', 'new generation'));
  now += 2;
  assert.equal(cache.get('scope', 'fresh')?.items[0].text, 'new generation');
  now = 0;
  assert.equal(
    cache.get('scope', 'fresh'),
    undefined,
    'a backward clock jump cannot prolong stale data',
  );
});

test('native snapshot cache enforces a total text budget and removes obsolete oversized replacements', () => {
  const cache = new SnapshotCache();
  const text = '中'.repeat(600000);
  for (const id of ['a', 'b', 'c']) cache.put('scope', snapshot(id, text));
  assert.ok(cache.get('scope', 'a'));
  cache.put('scope', snapshot('d', text));
  assert.equal(
    cache.get('scope', 'b'),
    undefined,
    'total budget evicts before the entry count limit',
  );
  assert.ok(cache.get('scope', 'a'));
  assert.ok(cache.get('scope', 'c'));
  assert.ok(cache.get('scope', 'd'));
  cache.put('scope', snapshot('a', 'x'.repeat(2 * 1024 * 1024)));
  assert.equal(
    cache.get('scope', 'a'),
    undefined,
    'do not expose an older snapshot when the new one is oversized',
  );
  assert.ok(cache.get('scope', 'c'), 'an oversized item does not evict unrelated entries');
  cache.put('scope', snapshot('small'));
  assert.ok(cache.get('scope', 'small'));
});

test('native snapshot cache ignores missing routing and fails closed on unencodable snapshots', () => {
  const cache = new SnapshotCache();
  cache.put('', snapshot());
  cache.put('scope', snapshot(''));
  assert.equal(cache.get('', 'thread'), undefined);
  assert.equal(cache.get('scope', ''), undefined);
  cache.put('scope', snapshot());
  const circular = snapshot();
  (circular.items[0] as unknown as Record<string, unknown>).cycle = circular.items;
  cache.put('scope', circular);
  assert.equal(cache.get('scope', 'thread'), undefined);
});
