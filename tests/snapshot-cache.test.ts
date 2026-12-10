import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as historySync from '../shared/history-sync';
import type { ThreadSnapshot } from '../shared/protocol';

interface Cache {
  put(scope: string, snapshot: ThreadSnapshot): void;
  get(scope: string, threadId: string): ThreadSnapshot | undefined;
  dump(): string;
  restore(encoded: string): void;
  clearScope(scope: string): void;
  clearServer(serverId: string): void;
  clear(): void;
}
const exports: Record<string, unknown> = {};
const source = readFileSync(resolve('harmony/entry/src/main/ets/model/SnapshotCache.ets'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
new Function('exports', 'require', compiled)(exports, () => historySync);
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

test('native history replica restores an isolated checksummed tail without authority or stale pagination', () => {
  const cache = new SnapshotCache();
  const input = snapshot();
  cache.put('scope', input);
  const preview = cache.get('scope', 'thread')!;
  assert.equal(preview.readOnly, true);
  assert.deepEqual(preview.pendingRequests, []);
  for (const field of ['metadata', 'eventCursor', 'warning', 'settings'] as const)
    assert.equal(preview[field], undefined);
  assert.equal(preview.nextCursor, null);
  assert.deepEqual(preview.items, input.items);
  assert.deepEqual(preview.contextUser, input.contextUser);
  assert.ok(historySync.validHistoryBase(preview));
  assert.equal(input.readOnly, false);
  input.items[0].text = 'changed input';
  preview.items[0].questions![0].options![0].label = 'changed copy';
  assert.equal(cache.get('scope', 'thread')!.items[0].text, 'Saved reply');
  assert.equal(cache.get('scope', 'thread')!.items[0].questions![0].options![0].label, 'A');
});

test('native history survives months and cache rehydration, with scopes bound to authorization', () => {
  let now = 1000;
  const cache = new SnapshotCache(() => now);
  cache.put('["server","target","origin","auth1"]', snapshot());
  now += 365 * 86400000;
  assert.ok(cache.get('["server","target","origin","auth1"]', 'thread'));
  const restored = new SnapshotCache();
  restored.restore(cache.dump());
  assert.equal(
    restored.get('["server","target","origin","auth1"]', 'thread')!.items[0].text,
    'Saved reply',
  );
  assert.equal(restored.get('["server","target","origin","auth2"]', 'thread'), undefined);
  restored.put('["other","target","origin","auth1"]', snapshot());
  restored.clearServer('server');
  assert.equal(restored.get('["server","target","origin","auth1"]', 'thread'), undefined);
  assert.ok(restored.get('["other","target","origin","auth1"]', 'thread'));
});

test('native history tail trimming preserves nearest user context and excludes expanded old pages', () => {
  const cache = new SnapshotCache();
  const input = snapshot();
  input.items = Array.from({ length: 250 }, (_, index) => ({
    id: String(index),
    turnId: 'turn',
    type: index === 169 ? 'userMessage' : 'agentMessage',
    role: index === 169 ? ('user' as const) : ('assistant' as const),
    text: String(index),
  }));
  cache.put('scope', input);
  const result = cache.get('scope', 'thread')!;
  assert.equal(result.items.length, 80);
  assert.equal(result.items[0].id, '170');
  assert.equal(result.contextUser!.id, '169');
  assert.ok(historySync.validHistoryBase(result));
});

test('native history LRU bounds recent conversations without expiration', () => {
  const cache = new SnapshotCache();
  for (let index = 0; index < 10; index++) cache.put('scope', snapshot(String(index)));
  cache.get('scope', '0');
  cache.put('scope', snapshot('10'));
  assert.equal(cache.get('scope', '1'), undefined);
  assert.ok(cache.get('scope', '0'));
  assert.ok(cache.get('scope', '10'));
});

test('native history validates persisted checksums and isolates damaged entries', () => {
  const cache = new SnapshotCache();
  cache.put('scope', snapshot('a'));
  cache.put('scope', snapshot('b'));
  const stored = JSON.parse(cache.dump());
  const changed = JSON.parse(stored[0].encoded);
  changed.items[0].text = 'corruption';
  stored[0].encoded = JSON.stringify(changed);
  const restored = new SnapshotCache();
  restored.restore(JSON.stringify(stored));
  assert.equal(restored.get('scope', 'a'), undefined);
  assert.ok(restored.get('scope', 'b'));
  restored.restore('broken');
  assert.equal(restored.get('scope', 'b'), undefined);
});

test('native history rejects raw patches and removes oversized stale replacements', () => {
  const cache = new SnapshotCache();
  cache.put('scope', snapshot());
  const patch = snapshot('patch');
  patch.delta = { baseRevision: 'x', order: [] };
  cache.put('scope', patch);
  assert.equal(cache.get('scope', 'patch'), undefined);
  cache.put('scope', snapshot('thread', 'x'.repeat(3 * 1024 * 1024)));
  assert.equal(cache.get('scope', 'thread'), undefined);
  cache.put('', snapshot());
  assert.equal(cache.get('', 'thread'), undefined);
});

test('native durable history preserves user delivery states without treating them as confirmation', () => {
  for (const delivery of ['sending', 'submitted', 'unknown', 'failed', 'confirmed'] as const) {
    const cache = new SnapshotCache();
    const original = snapshot(delivery);
    original.items = [
      {
        id: 'user',
        turnId: 'turn',
        type: 'userMessage',
        role: 'user',
        text: 'original input',
        delivery,
        status: delivery,
      },
    ];
    cache.put('scope', original);
    const restored = new SnapshotCache();
    restored.restore(cache.dump());
    const saved = restored.get('scope', delivery)!;
    assert.equal(saved.items[0].text, 'original input');
    assert.equal(saved.items[0].delivery, delivery);
    assert.equal(saved.items[0].status, delivery);
    assert.equal(saved.readOnly, true);
    assert.ok(historySync.validHistoryBase(saved));
  }
});
