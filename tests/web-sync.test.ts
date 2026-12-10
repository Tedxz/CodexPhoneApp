import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveReadError, LiveCommandError } from '../web/api.js';
import { readLatestSnapshot, SnapshotReads } from '../web/sync.js';
import { StaleTargetRequest } from '../web/targets.js';
import { setImmediate } from 'node:timers/promises';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test('in-flight snapshots join only the same versioned scope and stale completion cannot evict a replacement', async () => {
  const reads = new SnapshotReads<string>();
  const first = deferred<string>();
  const second = deferred<string>();
  let calls = 0;
  const one = reads.run('auth:selection:connection-1', () => {
    calls++;
    return first.promise;
  });
  const joined = reads.run('auth:selection:connection-1', async () => {
    throw new Error('duplicate');
  });
  assert.equal(joined, one);
  const two = reads.run('auth:selection:connection-2', () => {
    calls++;
    return second.promise;
  });
  first.resolve('old');
  await one;
  assert.equal(
    reads.run('auth:selection:connection-2', async () => 'duplicate'),
    two,
  );
  second.resolve('new');
  assert.equal(await two, 'new');
  assert.equal(calls, 2);
  const pending = deferred<string>();
  const oldScope = reads.run('same', () => pending.promise);
  reads.clear();
  const fresh = reads.run('same', async () => 'fresh');
  assert.notEqual(fresh, oldScope);
  assert.equal(await fresh, 'fresh');
  pending.resolve('old scope');
  await oldScope;
});

test('ordinary subscription transport failures fall back once and keep writer access distinct from history transport', async () => {
  let reads = 0;
  const snapshot = { readOnly: false, items: ['last long response'] };
  const result = await readLatestSnapshot(
    async () => {
      throw new LiveReadError('disconnected');
    },
    async () => {
      reads++;
      return snapshot;
    },
    () => true,
  );
  assert.equal(reads, 1);
  assert.equal(result.historyOnly, true);
  assert.equal(result.snapshot, snapshot);
  assert.equal(result.snapshot.readOnly, false);
  const restored = await readLatestSnapshot(
    async () => snapshot,
    async () => {
      throw new Error('must not read');
    },
    () => true,
  );
  assert.equal(restored.historyOnly, false);
});

test('explicit write recovery and definite backend rejections never fall back to HTTP', async () => {
  for (const [retry, error] of [
    [true, new LiveReadError('transport')],
    [true, new LiveCommandError('uncertain')],
    [false, new Error('permission denied')],
  ] as const) {
    let reads = 0;
    await assert.rejects(
      readLatestSnapshot(
        async () => {
          throw error;
        },
        async () => {
          reads++;
          return {};
        },
        () => true,
        retry,
      ),
      (actual) => actual === error,
    );
    assert.equal(reads, 0);
  }
});

test('auth, target or selection invalidation prevents fallback and ignores late successful or failed history responses', async () => {
  const live = deferred<object>();
  let current = true;
  let reads = 0;
  const first = readLatestSnapshot(
    () => live.promise,
    async () => {
      reads++;
      return {};
    },
    () => current,
  );
  current = false;
  live.reject(new LiveReadError('disconnected'));
  await assert.rejects(first, StaleTargetRequest);
  assert.equal(reads, 0);
  for (const failure of [false, true]) {
    current = true;
    const history = deferred<object>();
    const second = readLatestSnapshot(
      async () => {
        throw new LiveReadError('timeout');
      },
      () => history.promise,
      () => current,
    );
    await Promise.resolve();
    current = false;
    if (failure) history.reject(new Error('late old target error'));
    else history.resolve({ text: 'old thread contents' });
    await assert.rejects(second, StaleTargetRequest);
  }
});

test('slow subscriptions can display one read-only history preview before final confirmation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = deferred<{ text: string }>();
  const history = deferred<{ text: string }>();
  const shown: string[] = [];
  let reads = 0;
  const task = readLatestSnapshot(
    () => live.promise,
    () => {
      reads++;
      return history.promise;
    },
    () => true,
    false,
    { show: (value) => shown.push(value.text) },
  );
  t.mock.timers.tick(399);
  await setImmediate();
  assert.equal(reads, 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(reads, 1);
  history.resolve({ text: 'preview' });
  await setImmediate();
  assert.deepEqual(shown, ['preview']);
  live.reject(new LiveReadError('disconnected'));
  assert.deepEqual(await task, { snapshot: { text: 'preview' }, historyOnly: true });
  assert.equal(reads, 1, 'the same history read serves fallback, without another request');
});

test('quick subscriptions and explicit writer recovery do not start speculative history reads', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  for (const retryWrite of [false, true]) {
    const live = deferred<string>();
    const task = readLatestSnapshot(
      () => live.promise,
      async () => {
        reads++;
        return 'history';
      },
      () => true,
      retryWrite,
      { show: () => assert.fail('unexpected preview') },
    );
    if (retryWrite) t.mock.timers.tick(1000);
    live.resolve('confirmed');
    assert.deepEqual(await task, { snapshot: 'confirmed', historyOnly: false });
    t.mock.timers.tick(1000);
    await setImmediate();
  }
  assert.equal(reads, 0);
});

test('late history previews never replace a completed subscription or a different selection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const invalidate of [false, true]) {
    let current = true;
    const live = deferred<string>();
    const history = deferred<string>();
    const shown: string[] = [];
    const task = readLatestSnapshot(
      () => live.promise,
      () => history.promise,
      () => current,
      false,
      { show: (value) => shown.push(value) },
    );
    t.mock.timers.tick(400);
    await setImmediate();
    if (invalidate) current = false;
    live.resolve('confirmed');
    if (invalidate) await assert.rejects(task, StaleTargetRequest);
    else assert.equal((await task).snapshot, 'confirmed');
    history.resolve('stale preview');
    await setImmediate();
    assert.deepEqual(shown, []);
  }
});

test('preview failures are observable but do not mask successful subscription or backend rejection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const rejection of [false, true]) {
    const live = deferred<string>();
    const failed: unknown[] = [];
    const previewError = new Error('HTTP failed');
    const task = readLatestSnapshot(
      () => live.promise,
      async () => {
        throw previewError;
      },
      () => true,
      false,
      { show: () => assert.fail('unexpected preview'), failed: (e) => failed.push(e) },
    );
    t.mock.timers.tick(400);
    await setImmediate();
    assert.deepEqual(failed, [previewError]);
    if (rejection) {
      const error = new Error('permission denied');
      live.reject(error);
      await assert.rejects(task, (actual) => actual === error);
    } else {
      live.resolve('confirmed');
      assert.equal((await task).snapshot, 'confirmed');
    }
  }
});

test('a stalled HTTP fallback times out without issuing another read or accepting its late result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const history = deferred<string>();
  let reads = 0;
  const task = readLatestSnapshot(
    async () => {
      throw new LiveReadError('disconnected');
    },
    () => {
      reads++;
      return history.promise;
    },
    () => true,
  );
  const rejected = assert.rejects(task, /读取历史消息超时/);
  await setImmediate();
  t.mock.timers.tick(15_000);
  await rejected;
  history.resolve('late history');
  await setImmediate();
  assert.equal(reads, 1);
});

test('a preview timeout cannot hide a later successful live subscription', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = deferred<string>();
  const history = deferred<string>();
  const failures: unknown[] = [];
  const task = readLatestSnapshot(
    () => live.promise,
    () => history.promise,
    () => true,
    false,
    { show: () => assert.fail('stalled preview must not show'), failed: (e) => failures.push(e) },
  );
  t.mock.timers.tick(400);
  await setImmediate();
  t.mock.timers.tick(15_000);
  await setImmediate();
  assert.equal(failures.length, 1);
  live.resolve('confirmed');
  assert.deepEqual(await task, { snapshot: 'confirmed', historyOnly: false });
  history.resolve('late preview');
  await setImmediate();
});
