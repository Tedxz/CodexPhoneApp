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
