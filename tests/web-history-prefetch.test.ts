import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type {
  HistorySyncCursor,
  ThreadSnapshot,
  ThreadVisibilitySummary,
} from '../shared/protocol';
import { recentHistoryCandidates } from '../shared/history-prefetch';
import { historyCursor } from '../shared/history-sync';
import { HistoryContentVersions, HistoryPrefetcher } from '../web/history-prefetch';
import { ApiError } from '../web/api';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function summary(id: string, updatedAt = 1000): ThreadVisibilitySummary {
  return { id, updatedAt, status: 'idle' };
}
function snapshot(id: string, text = 'latest', count = 1): ThreadSnapshot {
  const items = Array.from({ length: count }, (_, index) => ({
    id: `${id}-${index}`,
    turnId: 'turn',
    type: 'agentMessage',
    role: 'assistant' as const,
    text,
  }));
  return {
    thread: { ...summary(id), title: id, preview: '', cwd: '/project' },
    items,
    readOnly: true,
    pendingRequests: [],
    nextCursor: null,
    history: historyCursor(items),
    cache: { savedAt: 1000 },
  };
}

test('list prefetch waits for idle, reads only the three visible recent candidates serially and saves display-only tails', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads: { id: string; resolve(value: ThreadSnapshot): void }[] = [];
  const saved = new Map<string, ThreadSnapshot>();
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    now: () => 1000,
    read: (id) => {
      const pending = deferred<ThreadSnapshot>();
      reads.push({ id, resolve: pending.resolve });
      return pending.promise;
    },
    base: (id) => saved.get(id),
    save: (value) => {
      saved.set(value.thread.id, value);
      return true;
    },
  });
  t.after(() => prefetch.dispose());
  const candidates = recentHistoryCandidates(
    [
      summary('hidden', 2000),
      summary('one', 1999),
      summary('two', 1998),
      summary('three', 1997),
      summary('four', 1996),
    ],
    [{ id: 'hidden', mode: 'hidden' }],
    2000,
  );
  prefetch.update(candidates, true);
  t.mock.timers.tick(499);
  await setImmediate();
  assert.equal(reads.length, 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(
    reads.map((read) => read.id),
    ['one'],
  );
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(reads.length, 1, 'the next conversation waits for this read to finish');
  for (const id of ['one', 'two', 'three']) {
    const value = snapshot(id, 'cached messages', 80);
    value.metadata = { permissions: { updatedAt: 1, approvalPolicy: 'never' } };
    value.pendingRequests = [
      { id: 'approval', threadId: id, kind: 'command', title: 'Run?', detail: '' },
    ];
    value.eventCursor = { epoch: 'old', seq: 2 };
    value.nextCursor = 'old-pagination';
    reads.at(-1)!.resolve(value);
    await setImmediate();
    t.mock.timers.tick(500);
    await setImmediate();
  }
  assert.deepEqual(
    reads.map((read) => read.id),
    ['one', 'two', 'three'],
  );
  assert.deepEqual([...saved.keys()], ['one', 'two', 'three']);
  for (const value of saved.values()) {
    assert.equal(value.items.length, 80);
    assert.equal(value.readOnly, true);
    assert.deepEqual(value.pendingRequests, []);
    assert.equal(value.metadata, undefined);
    assert.equal(value.eventCursor, undefined);
    assert.equal(value.nextCursor, null);
  }
});

test('prefetch sends a validated cache cursor and reconstructs an unchanged delta without fetching full content', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = snapshot('one', 'saved long message '.repeat(500));
  const hints: (HistorySyncCursor | undefined)[] = [];
  let saved: ThreadSnapshot | undefined;
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    read: async (_id, history) => {
      hints.push(history);
      return {
        ...base,
        items: [],
        delta: { baseRevision: base.history!.revision, order: base.items.map((item) => item.id) },
      };
    },
    base: () => base,
    save: (value) => {
      saved = value;
      return true;
    },
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  assert.deepEqual(hints, [base.history]);
  assert.deepEqual(saved?.items, base.items);
  assert.equal(saved?.delta, undefined);
});

test('invalid prefetch deltas get at most one normal read without a history hint', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = snapshot('one');
  const hints: (HistorySyncCursor | undefined)[] = [];
  let saved: ThreadSnapshot | undefined;
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    read: async (_id, hint) => {
      hints.push(hint);
      return hints.length === 1
        ? { ...base, items: [], delta: { baseRevision: 'wrong', order: ['missing'] } }
        : snapshot('one', 'recovered');
    },
    base: () => base,
    save: (value) => {
      saved = value;
      return true;
    },
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  assert.deepEqual(hints, [base.history, undefined]);
  assert.equal(saved?.items[0].text, 'recovered');
});

test('entering a chat aborts the speculative request immediately and ignores late data without running the queue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred<ThreadSnapshot>();
  let signal: AbortSignal | undefined;
  let reads = 0;
  let saves = 0;
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    read: (_id, _hint, current) => {
      reads++;
      signal = current;
      return pending.promise;
    },
    base: () => undefined,
    save: () => {
      saves++;
      return true;
    },
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one'), summary('two')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  prefetch.pause();
  assert.equal(signal?.aborted, true);
  pending.resolve(snapshot('one'));
  await setImmediate();
  t.mock.timers.tick(100_000);
  await setImmediate();
  assert.equal(reads, 1);
  assert.equal(saves, 0);
});

test('hiding the active candidate aborts it and the next queue uses only the new candidates', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred<ThreadSnapshot>();
  const reads: string[] = [];
  const saved: string[] = [];
  let signal: AbortSignal | undefined;
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    read: async (id, _hint, current) => {
      reads.push(id);
      signal = current;
      return id === 'one' ? pending.promise : snapshot(id);
    },
    base: () => undefined,
    save: (value) => {
      saved.push(value.thread.id);
      return true;
    },
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one'), summary('two')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  prefetch.update([summary('two')], true);
  assert.equal(signal?.aborted, true);
  await setImmediate();
  pending.resolve(snapshot('one'));
  t.mock.timers.tick(500);
  await setImmediate();
  assert.deepEqual(reads, ['one', 'two']);
  assert.deepEqual(saved, ['two']);
});

test('deadline and network errors back off even when conversation metadata keeps changing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000;
  let reads = 0;
  let signal: AbortSignal | undefined;
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    now: () => now,
    read: async (_id, _history, current) => {
      reads++;
      signal = current;
      return new Promise<ThreadSnapshot>(() => {});
    },
    base: () => undefined,
    save: () => assert.fail('a timed out read cannot save'),
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  now += 15_000;
  t.mock.timers.tick(15_000);
  await setImmediate();
  assert.equal(signal?.aborted, false, 'a slow backend history check gets more than 15 seconds');
  now += 15_000;
  t.mock.timers.tick(15_000);
  await setImmediate();
  assert.equal(signal?.aborted, true, 'the background read is still bounded at 30 seconds');
  for (let i = 0; i < 10; i++) {
    now += 1000;
    prefetch.update([summary('one', now)], true);
    t.mock.timers.tick(1000);
    await setImmediate();
  }
  assert.equal(reads, 1);
  now += 30_000;
  prefetch.update([summary('one', now)], true);
  t.mock.timers.tick(500);
  await setImmediate();
  assert.equal(reads, 2);
});

test('missing history endpoint disables prefetch without a subscription fallback or repeated errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const prefetch = new HistoryPrefetcher({
    scope: 'old-gateway',
    read: async () => {
      reads++;
      throw new ApiError('not found', 404);
    },
    base: () => undefined,
    save: () => assert.fail('missing endpoint cannot save'),
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one'), summary('two')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  prefetch.update([summary('two', 99999)], true);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(reads, 1);
});

test('late prefetch cannot overwrite a cache update or a live event not yet saved to disk', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const change of ['cache', 'event']) {
    let base = snapshot('one', 'initial');
    let revision = 0;
    let saves = 0;
    const pending = deferred<ThreadSnapshot>();
    const prefetch = new HistoryPrefetcher({
      scope: 'target',
      read: () => pending.promise,
      base: () => base,
      revision: () => revision,
      save: () => {
        saves++;
        return true;
      },
    });
    try {
      prefetch.update([summary('one')], true);
      t.mock.timers.tick(500);
      await setImmediate();
      if (change === 'cache') base = snapshot('one', 'new confirmed read');
      else revision++;
      pending.resolve(snapshot('one', 'old prefetch'));
      await setImmediate();
      assert.equal(saves, 0, change);
    } finally {
      prefetch.dispose();
    }
  }
});

test('prefetch rejects unverified, writable, oversized or mismatched new-endpoint replies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const bad of [
    { ...snapshot('one'), history: undefined },
    { ...snapshot('one'), cache: undefined },
    { ...snapshot('one'), readOnly: false },
    snapshot('one', 'oversized', 81),
    snapshot('another'),
  ]) {
    const prefetch = new HistoryPrefetcher({
      scope: 'target',
      read: async () => bad,
      base: () => undefined,
      save: () => assert.fail('invalid reply cannot supply a display replica'),
    });
    try {
      prefetch.update([summary('one')], true);
      t.mock.timers.tick(500);
      await setImmediate();
    } finally {
      prefetch.dispose();
    }
  }
});

test('prefetch can save after its own resync and preview metadata events while body events invalidate it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const versions = new HistoryContentVersions();
  const pending = deferred<ThreadSnapshot>();
  let saves = 0;
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    read: () => pending.promise,
    base: () => undefined,
    revision: (id) => versions.get(id),
    save: () => {
      saves++;
      return true;
    },
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  const revision = versions.get('one');
  versions.observe({ type: 'resync', threadId: 'one' });
  versions.observe({ type: 'thread.changed', thread: snapshot('one').thread });
  assert.equal(versions.get('one'), revision);
  pending.resolve(snapshot('one'));
  await setImmediate();
  assert.equal(saves, 1);
  versions.observe({
    type: 'item.delta',
    threadId: 'one',
    itemId: 'item',
    turnId: 'turn',
    delta: 'new',
  });
  assert.notEqual(versions.get('one'), revision);
});

test('an uncacheable response is not repeatedly downloaded until the catalog changes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000;
  let reads = 0;
  let saves = 0;
  const prefetch = new HistoryPrefetcher({
    scope: 'target',
    now: () => now,
    read: async () => {
      reads++;
      return snapshot('one');
    },
    base: () => undefined,
    save: () => {
      saves++;
      return false;
    },
  });
  t.after(() => prefetch.dispose());
  prefetch.update([summary('one')], true);
  t.mock.timers.tick(500);
  await setImmediate();
  for (let i = 0; i < 3; i++) {
    now += 60_000;
    prefetch.update([summary('one')], true);
    t.mock.timers.tick(500);
    await setImmediate();
  }
  assert.equal(reads, 1);
  assert.equal(saves, 1);
  prefetch.update([summary('one', now)], true);
  t.mock.timers.tick(500);
  await setImmediate();
  assert.equal(reads, 2);
});
