import assert from 'node:assert/strict';
import test from 'node:test';
import { historyCursor } from '../shared/history-sync.js';
import type { ThreadSnapshot } from '../shared/protocol.js';
import { readIncrementalHistory, type HistoryReadOptions } from '../web/history-read.js';
import { StaleTargetRequest } from '../web/targets.js';
function snapshot(text: string): ThreadSnapshot {
  const items = [{ id: 'i', turnId: 't', type: 'agentMessage', text }];
  return {
    thread: { id: 't', title: 'T', preview: '', cwd: '/p', status: 'idle', updatedAt: 1 },
    items,
    history: historyCursor(items),
    nextCursor: null,
    pendingRequests: [],
  };
}
test('incremental read captures one verified base and reconstructs a changed message', async () => {
  const base = snapshot('old'),
    next = snapshot('new');
  const calls: HistoryReadOptions[] = [];
  const result = await readIncrementalHistory(
    async (options) => {
      calls.push(options);
      return { ...next, delta: { baseRevision: base.history!.revision, order: ['i'] } };
    },
    base,
    () => true,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].history, base.history);
  assert.equal(result.snapshot.items[0].text, 'new');
  assert.equal(result.base, base);
  assert.equal(base.items[0].text, 'old');
});
test('invalid delta falls back once without history or a second forced upstream refresh', async () => {
  for (const force of [false, true]) {
    const base = snapshot('old'),
      next = snapshot('new');
    const calls: HistoryReadOptions[] = [];
    const result = await readIncrementalHistory(
      async (options) => {
        calls.push(options);
        return calls.length === 1
          ? { ...next, delta: { baseRevision: 'invalid', order: ['i'] } }
          : next;
      },
      base,
      () => true,
      false,
      force,
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], {});
    assert.equal(calls[0].forceRefresh, force ? true : undefined);
    assert.equal(!!calls[0].history, !force);
    assert.equal(result.base, undefined);
    assert.equal(result.snapshot, next);
  }
});
test('writer recovery, backend errors and stale scope never repeat a command', async () => {
  let calls = 0;
  await assert.rejects(
    readIncrementalHistory(
      async () => {
        calls++;
        return { ...snapshot('bad'), delta: { baseRevision: 'invalid', order: ['i'] } };
      },
      snapshot('old'),
      () => true,
      true,
    ),
  );
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(
    readIncrementalHistory(
      async () => {
        calls++;
        throw Error('backend');
      },
      snapshot('old'),
      () => true,
    ),
    /backend/,
  );
  assert.equal(calls, 1);
  let current = true;
  calls = 0;
  await assert.rejects(
    readIncrementalHistory(
      async () => {
        calls++;
        current = false;
        return snapshot('late');
      },
      snapshot('old'),
      () => current,
    ),
    StaleTargetRequest,
  );
  assert.equal(calls, 1);
});
test('old-server full replies and a missing/corrupt local base remain compatible', async () => {
  const old = { ...snapshot('legacy'), history: undefined };
  const calls: HistoryReadOptions[] = [];
  const corrupt = { ...snapshot('old'), items: snapshot('corrupt').items };
  const result = await readIncrementalHistory(
    async (options) => {
      calls.push(options);
      return old;
    },
    corrupt,
    () => true,
  );
  assert.deepEqual(calls, [{}]);
  assert.equal(result.snapshot, old);
  assert.equal(result.base, undefined);
});
