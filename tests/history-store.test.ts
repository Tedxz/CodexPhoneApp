import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HistoryStore } from '../server/history-store.js';
import { CatalogCache } from '../server/catalog-cache.js';
import { historyReply, parseHistoryCursor } from '../server/history-reply.js';
import { applyHistoryDelta, validHistoryBase } from '../shared/history-sync.js';
import type { ThreadSnapshot } from '../shared/protocol.js';
const snapshot = (id = 't'): ThreadSnapshot => ({
  thread: { id, title: 'Saved', preview: 'request', cwd: '/project', updatedAt: 1, status: 'idle' },
  items: [
    { id: 'u', turnId: 'turn', type: 'userMessage', role: 'user', text: 'User '.repeat(1000) },
    {
      id: 'a',
      turnId: 'turn',
      type: 'agentMessage',
      role: 'assistant',
      text: 'Answer '.repeat(1000),
    },
  ],
  nextCursor: 'old-cursor',
  pendingRequests: [
    { id: 'approval', threadId: id, kind: 'command', title: 'run?', detail: 'old' },
  ],
  metadata: { permissions: { updatedAt: 1, approvalPolicy: 'never' } },
  readOnly: false,
  eventCursor: { epoch: 'old', seq: 5 },
});

test('history fingerprints send only changes and preserve removal/order plus fresh authority', () => {
  const base = historyReply(snapshot());
  const current = snapshot();
  current.items[1].text += 'changed';
  current.items.reverse();
  current.pendingRequests = [];
  const reply = historyReply(current, base.history);
  assert.equal(reply.items.length, 1);
  assert.ok(reply.delta);
  const restored = applyHistoryDelta(base, reply)!;
  assert.deepEqual(restored.items, current.items);
  assert.deepEqual(restored.pendingRequests, []);
  assert.equal(restored.readOnly, false);
  const unchanged = historyReply(current, restored.history);
  assert.equal(unchanged.items.length, 0);
  const removed = { ...current, items: [current.items[1]] };
  assert.deepEqual(
    applyHistoryDelta(restored, historyReply(removed, restored.history))!.items,
    removed.items,
  );
  assert.equal(parseHistoryCursor({ ...base.history, revision: '0'.repeat(64) }), undefined);
  assert.equal(historyReply(current, { items: [{ id: 'a', hash: 'bad' }] }).delta, undefined);
  const corrupt = structuredClone(base);
  corrupt.items[0].text = 'corrupt';
  assert.equal(applyHistoryDelta(corrupt, reply), undefined);
});

test('persistent history survives gateway restart but never restores control state or backend cursors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'history-replica-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = new HistoryStore(dir);
  await first.put('node-a', snapshot());
  await first.close();
  const restored = new HistoryStore(dir);
  t.after(() => restored.close());
  const value = (await restored.get('node-a', 't'))!;
  assert.ok(value);
  assert.deepEqual(value.items, snapshot().items);
  assert.equal(value.readOnly, true);
  assert.deepEqual(value.pendingRequests, []);
  assert.equal(value.metadata, undefined);
  assert.equal(value.eventCursor, undefined);
  assert.equal(value.nextCursor, null);
  assert.ok(value.cache?.savedAt);
  assert.ok(validHistoryBase(value));
  assert.equal(await restored.get('node-b', 't'), undefined);
  const path = join(dir, 'history-cache-v1', (await readdir(join(dir, 'history-cache-v1')))[0]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('ordered streaming changes persist without losing concurrent deltas or treating gaps as authority', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'history-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new HistoryStore(dir);
  await store.put('scope', snapshot());
  await Promise.all(
    ['first', 'second'].map((delta) =>
      store.event('scope', {
        type: 'item.delta',
        threadId: 't',
        itemId: 'a',
        turnId: 'turn',
        delta,
      }),
    ),
  );
  assert.ok((await store.get('scope', 't'))!.items[1].text.endsWith('firstsecond'));
  await store.close();
  const restored = new HistoryStore(dir);
  t.after(() => restored.close());
  assert.ok((await restored.get('scope', 't'))!.items[1].text.endsWith('firstsecond'));
});

test('damaged persistent history is ignored and bounded LRU evicts only cache files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'history-bounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new HistoryStore(dir, { entries: 2, bytes: 100000, entryBytes: 50000 });
  await store.put('scope', snapshot('one'));
  await store.put('scope', snapshot('two'));
  await store.get('scope', 'one');
  await store.put('scope', snapshot('three'));
  assert.equal(await store.get('scope', 'two'), undefined);
  assert.ok(await store.get('scope', 'one'));
  await store.close();
  const directory = join(dir, 'history-cache-v1');
  const file = join(directory, (await readdir(directory))[0]);
  const raw = JSON.parse(await readFile(file, 'utf8'));
  raw.snapshot.items[0].text = 'corrupt';
  await writeFile(file, JSON.stringify(raw));
  const restored = new HistoryStore(dir);
  t.after(() => restored.close());
  assert.equal(await restored.get(raw.scope, raw.threadId), undefined);
});

test('catalog caches completed reads, shares in-flight work and revalidates while indexed data remains available', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = 100000,
    reads = 0;
  const cache = new CatalogCache(dir, () => now, 1000);
  const load = async () => {
    reads++;
    return { data: [{ id: String(reads) }] };
  };
  const [one, two] = await Promise.all([
    cache.read('scope', 'query', false, load),
    cache.read('scope', 'query', false, load),
  ]);
  assert.deepEqual(one, two);
  assert.equal(reads, 1);
  await cache.read('scope', 'query', false, load);
  assert.equal(reads, 1);
  now += 1001;
  assert.deepEqual(await cache.read('scope', 'query', true, load), one);
  assert.equal(reads, 1);
  await cache.read('scope', 'query', false, load);
  assert.equal(reads, 2);
  cache.invalidate('scope');
  await cache.read('scope', 'query', false, load);
  assert.equal(reads, 3);
  await cache.flush();
  const restored = new CatalogCache(dir, () => now + 86400000);
  assert.deepEqual(
    await restored.read('scope', 'query', true, async () => {
      throw Error('must not reload index');
    }),
    { data: [{ id: '3' }] },
  );
  await restored.flush();
});

test('dual gateways sharing dataDir preserve each other HistoryStore, CatalogCache and AgySentMessageStore entries', async (t) => {
  const { AgySentMessageStore } = await import('../server/agy-sent-messages.js');
  const dir = await mkdtemp(join(tmpdir(), 'dual-gateway-stores-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. HistoryStore: Gateway B reads history persisted by Gateway A after startup.
  const historyA = new HistoryStore(dir);
  const historyB = new HistoryStore(dir);
  t.after(() => Promise.all([historyA.close(), historyB.close()]));
  await historyA.put('shared-target', snapshot('from-a'));
  await historyA.flush();
  const loadedByB = await historyB.get('shared-target', 'from-a');
  assert.ok(loadedByB);
  assert.equal(loadedByB.thread.id, 'from-a');

  // 2. CatalogCache: flushing Gateway B preserves entries written earlier by Gateway A.
  const catalogA = new CatalogCache(dir, () => 200_000, 60_000);
  const catalogB = new CatalogCache(dir, () => 200_100, 60_000);
  await catalogA.read('scope-a', { kind: 'workspaces' }, false, async () => ({
    data: [{ cwd: '/a' }],
  }));
  await catalogA.flush();
  await catalogB.read('scope-b', { kind: 'workspaces' }, false, async () => ({
    data: [{ cwd: '/b' }],
  }));
  await catalogB.flush();
  const catalogC = new CatalogCache(dir, () => 200_200, 60_000);
  assert.deepEqual(await catalogC.peek('scope-a', { kind: 'workspaces' }), {
    data: [{ cwd: '/a' }],
  });
  assert.deepEqual(await catalogC.peek('scope-b', { kind: 'workspaces' }), {
    data: [{ cwd: '/b' }],
  });

  // 3. AgySentMessageStore: Gateway B reloads Gateway A's saved receipt before saving its own.
  const sentA = new AgySentMessageStore(dir, 'target-agy');
  const sentB = new AgySentMessageStore(dir, 'target-agy');
  await sentA.save('thread-shared', {
    id: 'msg-a',
    turnId: 'turn-1',
    type: 'userMessage',
    role: 'user',
    text: 'from LAN',
    createdAt: 1000,
    delivery: 'confirmed',
    status: 'confirmed',
  });
  assert.equal((await sentB.load('thread-shared')).length, 1);
  await sentB.save('thread-shared', {
    id: 'msg-b',
    turnId: 'turn-2',
    type: 'userMessage',
    role: 'user',
    text: 'from Funnel',
    createdAt: 2000,
    delivery: 'confirmed',
    status: 'confirmed',
  });
  const combined = await sentA.load('thread-shared');
  assert.deepEqual(
    combined.map((entry) => entry.item.id),
    ['msg-a', 'msg-b'],
  );
});

test('concurrent HistoryStore.get() during live item.updated, item.delta, or cold disk load preserves newer updates and valid history hashes', async (t) => {
  // 1. Concurrent get() + item.updated while awaiting disk stat() must not overwrite the newer entry.
  {
    const dir = await mkdtemp(join(tmpdir(), 'history-read-race-updated-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new HistoryStore(dir);
    try {
      await store.put('scope', {
        thread: {
          id: 'thread',
          title: 'test',
          cwd: '/test',
          preview: '',
          status: 'active',
          updatedAt: 1,
        },
        items: [
          {
            id: 'item',
            turnId: 'turn',
            type: 'agentMessage',
            role: 'assistant',
            text: 'base',
          },
        ],
        pendingRequests: [],
        nextCursor: null,
      });
      await store.flush();

      const reading = store.get('scope', 'thread');
      const updating = store.event('scope', {
        type: 'item.updated',
        threadId: 'thread',
        item: {
          id: 'new-message',
          turnId: 'turn',
          type: 'agentMessage',
          role: 'assistant',
          text: 'new response',
        },
      });
      const [first] = await Promise.all([reading, updating]);
      assert.ok(first);
      assert.equal(validHistoryBase(first), true);
      await store.flush();

      const next = await store.get('scope', 'thread');
      assert.ok(next);
      assert.deepEqual(
        next.items.map((item) => item.id),
        ['item', 'new-message'],
      );
      assert.equal(validHistoryBase(next), true);
    } finally {
      await store.close();
    }

    const reopened = new HistoryStore(dir);
    try {
      const persisted = await reopened.get('scope', 'thread');
      assert.ok(persisted);
      assert.deepEqual(
        persisted.items.map((item) => item.id),
        ['item', 'new-message'],
      );
      assert.equal(validHistoryBase(persisted), true);
    } finally {
      await reopened.close();
    }
  }

  // 2. Concurrent get() + item.delta must return consistent text and history hash.
  {
    const dir = await mkdtemp(join(tmpdir(), 'history-read-race-delta-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new HistoryStore(dir);
    try {
      await store.put('scope', {
        thread: {
          id: 'thread',
          title: 'test',
          cwd: '/test',
          preview: '',
          status: 'active',
          updatedAt: 1,
        },
        items: [
          {
            id: 'item',
            turnId: 'turn',
            type: 'agentMessage',
            role: 'assistant',
            text: 'base',
          },
        ],
        pendingRequests: [],
        nextCursor: null,
      });
      await store.flush();

      const reading = store.get('scope', 'thread');
      const streaming = store.event('scope', {
        type: 'item.delta',
        threadId: 'thread',
        turnId: 'turn',
        itemId: 'item',
        delta: '+live',
      });
      const [first] = await Promise.all([reading, streaming]);
      assert.ok(first);
      assert.equal(first.items[0]?.text, 'base+live');
      assert.equal(validHistoryBase(first), true);
      await store.flush();
    } finally {
      await store.close();
    }

    const reopened = new HistoryStore(dir);
    try {
      const persisted = await reopened.get('scope', 'thread');
      assert.ok(persisted);
      assert.equal(persisted.items[0]?.text, 'base+live');
      assert.equal(validHistoryBase(persisted), true);
    } finally {
      await reopened.close();
    }
  }

  // 3. Cold loadFromDisk() racing with a local put() + item.updated must not clobber the local update.
  {
    const dir = await mkdtemp(join(tmpdir(), 'history-read-race-cold-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const writer = new HistoryStore(dir);
    await writer.put('scope', {
      thread: {
        id: 'thread',
        title: 'old-disk',
        cwd: '/test',
        preview: '',
        status: 'idle',
        updatedAt: 1,
      },
      items: [
        {
          id: 'disk-item',
          turnId: 'turn-1',
          type: 'agentMessage',
          role: 'assistant',
          text: 'stale disk text',
        },
      ],
      pendingRequests: [],
      nextCursor: null,
    });
    await writer.close();

    const coldStore = new HistoryStore(dir);
    try {
      const coldRead = coldStore.get('scope', 'thread');
      const localPut = coldStore.put('scope', {
        thread: {
          id: 'thread',
          title: 'fresh-local',
          cwd: '/test',
          preview: '',
          status: 'active',
          updatedAt: 2,
        },
        items: [
          {
            id: 'disk-item',
            turnId: 'turn-1',
            type: 'agentMessage',
            role: 'assistant',
            text: 'updated local text',
          },
        ],
        pendingRequests: [],
        nextCursor: null,
      });
      const localEvent = coldStore.event('scope', {
        type: 'item.updated',
        threadId: 'thread',
        item: {
          id: 'follow-up',
          turnId: 'turn-2',
          type: 'agentMessage',
          role: 'assistant',
          text: 'live follow-up',
        },
      });
      const [first] = await Promise.all([coldRead, localPut, localEvent]);
      assert.ok(first);
      assert.equal(validHistoryBase(first), true);
      assert.equal(first.thread.title, 'fresh-local');
      assert.deepEqual(
        first.items.map((item) => item.id),
        ['disk-item', 'follow-up'],
      );
      await coldStore.flush();
    } finally {
      await coldStore.close();
    }

    const reopened = new HistoryStore(dir);
    try {
      const persisted = await reopened.get('scope', 'thread');
      assert.ok(persisted);
      assert.equal(persisted.thread.title, 'fresh-local');
      assert.deepEqual(
        persisted.items.map((item) => item.id),
        ['disk-item', 'follow-up'],
      );
      assert.equal(validHistoryBase(persisted), true);
    } finally {
      await reopened.close();
    }
  }
});
