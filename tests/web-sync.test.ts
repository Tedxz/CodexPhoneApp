import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveReadError, LiveCommandError } from '../web/api.js';
import { readLatestSnapshot } from '../web/sync.js';
import { StaleTargetRequest } from '../web/targets.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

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
