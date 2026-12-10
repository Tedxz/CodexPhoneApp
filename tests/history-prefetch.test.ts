import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryPrefetchLedger, recentHistoryCandidates } from '../shared/history-prefetch.js';
import { THREAD_INACTIVITY_MS } from '../shared/thread-visibility.js';
import type { ThreadVisibilitySummary } from '../shared/protocol.js';

const now = 10 * THREAD_INACTIVITY_MS;
const thread = (id: string, ago = 0): ThreadVisibilitySummary => ({
  id,
  status: 'idle',
  updatedAt: now - ago,
});

test('prefetch selects at most three unique visible sessions by actual activity', () => {
  const values = [
    thread('hidden'),
    thread('old', THREAD_INACTIVITY_MS),
    thread('third', 300),
    { ...thread('first', 5000), lastActivityAt: now - 10 },
    thread('second', 100),
    thread('fourth', 500),
    thread('second', 600),
  ];
  const before = structuredClone(values);
  assert.deepEqual(
    recentHistoryCandidates(values, [{ id: 'hidden', mode: 'hidden' }], now).map(
      (value) => value.id,
    ),
    ['first', 'second', 'third'],
  );
  assert.deepEqual(values, before, 'candidate selection cannot reorder or mutate the catalog');
});

test('prefetch follows manual restore and active-session visibility while tolerating unknown times', () => {
  const old = thread('restored', THREAD_INACTIVITY_MS + 1);
  const active = { ...thread('active', THREAD_INACTIVITY_MS + 2), status: 'active' as const };
  const unknown = { ...thread('unknown'), updatedAt: 0 };
  const values = [old, active, unknown];
  assert.deepEqual(
    recentHistoryCandidates(values, [], now).map((value) => value.id),
    ['active', 'unknown'],
  );
  assert.deepEqual(
    recentHistoryCandidates(values, [{ id: old.id, mode: 'visible' }], now).map(
      (value) => value.id,
    ),
    ['restored', 'active', 'unknown'],
  );
  assert.deepEqual(
    recentHistoryCandidates(values, [{ id: active.id, mode: 'hidden' }], now).map(
      (value) => value.id,
    ),
    ['unknown'],
  );
});

test('prefetch admission is scoped, bounded in frequency, and reacts immediately to activity changes', () => {
  const ledger = new HistoryPrefetchLedger();
  const candidate = thread('one');
  assert.equal(ledger.shouldRead('server-a', candidate, now), true);
  ledger.mark('server-a', candidate, now);
  assert.equal(ledger.shouldRead('server-a', { ...candidate }, now + 29999), false);
  assert.equal(ledger.shouldRead('server-a', candidate, now + 30000), true);
  assert.equal(ledger.shouldRead('server-b', candidate, now + 1), true);
  assert.equal(ledger.shouldRead('server-a', { ...candidate, updatedAt: now + 1 }, now + 1), true);
  assert.equal(
    ledger.shouldRead('server-a', { ...candidate, lastActivityAt: now + 1 }, now + 1),
    true,
  );
  assert.equal(ledger.shouldRead('server-a', { ...candidate, status: 'active' }, now + 1), true);
  assert.equal(
    ledger.shouldRead('server-a', { ...candidate, activeTurnId: 'new-turn' }, now + 1),
    true,
  );
  assert.equal(
    ledger.shouldRead('server-a', candidate, now - 1),
    true,
    'clock rollback does not freeze checks',
  );
  assert.equal(ledger.shouldRead('', candidate, now), false);
  ledger.clear();
  assert.equal(ledger.shouldRead('server-a', candidate, now + 1), true);
});

test('failed prefetch backs off even when an active conversation keeps changing', () => {
  const ledger = new HistoryPrefetchLedger();
  const candidate = thread('busy');
  ledger.mark('scope', candidate, now);
  ledger.markFailure('scope', candidate, now + 100);
  const updated = { ...candidate, updatedAt: now + 1000, status: 'active' as const };
  assert.equal(ledger.shouldRead('scope', updated, now + 1000), false);
  assert.equal(ledger.shouldRead('scope', updated, now + 30099), false);
  assert.equal(ledger.shouldRead('scope', updated, now + 30100), true);
  assert.equal(ledger.shouldRead('other', updated, now + 1000), true);
  ledger.mark('scope', updated, now + 30100);
  assert.equal(
    ledger.shouldRead('scope', { ...updated, updatedAt: now + 31000 }, now + 31000),
    true,
  );
});

test('uncacheable histories do not repeatedly download the same full window', () => {
  const ledger = new HistoryPrefetchLedger();
  const candidate = thread('large');
  ledger.markUncacheable('scope', candidate, now);
  assert.equal(ledger.shouldRead('scope', candidate, now + 86400000), false);
  assert.equal(ledger.shouldRead('scope', { ...candidate, updatedAt: now + 1 }, now + 1), true);
  assert.equal(ledger.shouldRead('other', candidate, now + 1), true);
  ledger.clear();
  assert.equal(ledger.shouldRead('scope', candidate, now + 1), true);
});
