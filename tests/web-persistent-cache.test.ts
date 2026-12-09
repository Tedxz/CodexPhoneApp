import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PersistentWorkspaceCache,
  persistentTail,
  type CacheRecord,
  type CacheStorage,
} from '../web/persistent-cache.js';
import { validHistoryBase } from '../shared/history-sync.js';
import type { ThreadSnapshot } from '../shared/protocol.js';
function snapshot(id = 'thread', count = 2): ThreadSnapshot {
  return {
    thread: { id, title: id, preview: '', cwd: '/project', status: 'idle', updatedAt: 1 },
    items: Array.from({ length: count }, (_, i) => ({
      id: String(i),
      turnId: 'turn',
      type: i % 2 ? 'agentMessage' : 'userMessage',
      role: i % 2 ? 'assistant' : 'user',
      text: 'Message ' + i,
    })),
    readOnly: false,
    pendingRequests: [
      { id: 'approval', threadId: id, kind: 'command', title: 'allow', detail: '' },
    ],
    metadata: { permissions: { updatedAt: 1, approvalPolicy: 'never' } },
    settings: { model: 'model' },
    nextCursor: 'old-backend-cursor',
    eventCursor: { epoch: 'old', seq: 3 },
  };
}
function fixture() {
  const records = new Map<string, CacheRecord>();
  const storage: CacheStorage = {
    async read(scope) {
      return structuredClone(records.get(scope));
    },
    async write(record) {
      records.set(record.scope, structuredClone(record));
    },
    async removeOwner(owner) {
      for (const [key, record] of records) if (record.owner === owner) records.delete(key);
    },
  };
  return { records, storage };
}
test('persisted history survives restarts and arbitrary time, with target and authorization separation', async () => {
  const { storage } = fixture();
  let now = 1;
  const first = new PersistentWorkspaceCache('owner', 'target', storage, () => now);
  await first.ready;
  first.putSnapshot(snapshot());
  first.putCatalog('all', { threads: [snapshot().thread], nextCursor: 'old' });
  await first.flush();
  now += 365 * 86400000;
  const second = new PersistentWorkspaceCache('owner', 'target', storage, () => now);
  await second.ready;
  assert.equal(second.snapshot('thread')?.items.length, 2);
  assert.equal(second.catalog('all')?.threads?.length, 1);
  const other = new PersistentWorkspaceCache('other', 'target', storage);
  await other.ready;
  assert.equal(other.snapshot('thread'), undefined);
  const node = new PersistentWorkspaceCache('owner', 'different-target', storage);
  await node.ready;
  assert.equal(node.snapshot('thread'), undefined);
  await first.revoke();
  await second.revoke();
});
test('persisted tail excludes old authority, backend cursors and expanded pages but retains context', () => {
  const tail = persistentTail(snapshot('t', 110), 42);
  assert.equal(tail.items.length, 80);
  assert.equal(tail.items[0].id, '30');
  assert.equal(tail.contextUser?.id, '28');
  assert.equal(tail.readOnly, true);
  assert.deepEqual(tail.pendingRequests, []);
  assert.equal(tail.metadata, undefined);
  assert.equal(tail.settings, undefined);
  assert.equal(tail.eventCursor, undefined);
  assert.equal(tail.nextCursor, null);
  assert.equal(tail.cache?.savedAt, 42);
  assert.ok(validHistoryBase(tail));
});
test('LRU keeps recently used tails and bounds total storage without a time expiry', async () => {
  const { storage } = fixture();
  let now = 0;
  const cache = new PersistentWorkspaceCache('o', 's', storage, () => ++now);
  await cache.ready;
  for (let i = 0; i < 10; i++) cache.putSnapshot(snapshot(String(i)));
  assert.ok(cache.snapshot('0'));
  cache.putSnapshot(snapshot('ten'));
  assert.equal(cache.snapshot('1'), undefined);
  assert.ok(cache.snapshot('0'));
  const huge = snapshot('huge');
  huge.items[0].text = 'x'.repeat(9 * 1024 * 1024);
  cache.putSnapshot(huge);
  assert.equal(cache.snapshot('huge'), undefined);
  await cache.flush();
  await cache.revoke();
});
test('revocation clears all cached targets and prevents a queued save from resurrecting them', async () => {
  const { storage, records } = fixture();
  const a = new PersistentWorkspaceCache('o', 'a', storage),
    b = new PersistentWorkspaceCache('o', 'b', storage),
    c = new PersistentWorkspaceCache('other', 'c', storage);
  await Promise.all([a.ready, b.ready, c.ready]);
  for (const cache of [a, b, c]) cache.putSnapshot(snapshot());
  await Promise.all([a.flush(), b.flush(), c.flush()]);
  a.putSnapshot(snapshot('queued'));
  await a.revoke();
  assert.equal(records.has('a'), false);
  assert.equal(records.has('b'), false);
  assert.equal(records.has('c'), true);
  a.putSnapshot(snapshot('late'));
  await a.flush();
  assert.equal(records.has('a'), false);
  await b.revoke();
  await c.revoke();
});
test('storage errors and damaged history never become a synchronization baseline', async () => {
  const { storage, records } = fixture();
  const cache = new PersistentWorkspaceCache('o', 's', storage);
  await cache.ready;
  cache.putSnapshot(snapshot());
  await cache.flush();
  const record = records.get('s')!;
  const damaged = JSON.parse(record.snapshots[0].json);
  damaged.items[0].text = 'corrupt';
  record.snapshots[0].json = JSON.stringify(damaged);
  const restored = new PersistentWorkspaceCache('o', 's', storage);
  await restored.ready;
  assert.equal(restored.snapshot('thread'), undefined);
  await restored.revoke();
  const failed = new PersistentWorkspaceCache('x', 'x', {
    read: async () => {
      throw Error('disk');
    },
    write: async () => {
      throw Error('disk');
    },
    removeOwner: async () => {
      throw Error('disk');
    },
  });
  await failed.ready;
  failed.putSnapshot(snapshot());
  assert.ok(failed.snapshot('thread'));
  await failed.flush();
  await failed.revoke();
});

test('live summaries update cached list previews without another catalog fetch', async () => {
  const { storage } = fixture();
  const cache = new PersistentWorkspaceCache('owner', 'target', storage);
  await cache.ready;
  const key = JSON.stringify(['all', null, '']);
  cache.putCatalog(key, { threads: [snapshot().thread] });
  cache.updateThread({ ...snapshot().thread, preview: 'latest user message', updatedAt: 2 });
  await cache.flush();
  const restored = new PersistentWorkspaceCache('owner', 'target', storage);
  await restored.ready;
  assert.equal(restored.catalog(key)?.threads?.[0].preview, 'latest user message');
  await cache.revoke();
  await restored.revoke();
});
