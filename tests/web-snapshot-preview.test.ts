import assert from 'node:assert/strict';
import test from 'node:test';
import type { ThreadSnapshot } from '../shared/protocol';
import {
  compatiblePreview,
  confirmedSnapshot,
  SnapshotPreviewCache,
  snapshotPreview,
} from '../web/snapshot-preview';
import { SnapshotTracker } from '../web/state';

const snapshot = (id = 'thread', seq = 1, text = 'history', epoch = 'one'): ThreadSnapshot => ({
  thread: { id, title: id, preview: '', cwd: '/project', status: 'idle', updatedAt: 1 },
  items: [{ id: 'item', turnId: 'turn', type: 'agentMessage', role: 'assistant', text }],
  nextCursor: null,
  eventCursor: { epoch, seq },
  pendingRequests: [
    { id: 'approval', threadId: id, kind: 'command', title: 'Approve', detail: '' },
  ],
  metadata: { permissions: { updatedAt: 1, approvalPolicy: 'never' } },
  settings: { model: 'model' },
  warning: 'old warning',
});

test('cached previews keep only display state, are independent copies and never cross cache scopes', () => {
  const first = new SnapshotPreviewCache();
  const second = new SnapshotPreviewCache();
  const source = snapshot();
  first.put(source);
  source.items[0].text = 'mutated after caching';
  const value = first.get('thread')!;
  assert.equal(value.items[0].text, 'history');
  assert.deepEqual(value.pendingRequests, []);
  assert.equal(value.metadata, undefined);
  assert.equal(value.settings, undefined);
  assert.equal(value.warning, undefined);
  value.items[0].text = 'mutated returned preview';
  assert.equal(first.get('thread')?.items[0].text, 'history');
  assert.equal(second.get('thread'), null);
  first.clear();
  assert.equal(first.get('thread'), null);
});

test('snapshot cache bounds memory and entry count while history survives arbitrary age', () => {
  let now = 0;
  const cache = new SnapshotPreviewCache(2, 5000, () => now);
  cache.put(snapshot('one'));
  cache.put(snapshot('two'));
  assert.ok(cache.get('one'));
  cache.put(snapshot('three'));
  assert.equal(cache.get('two'), null);
  assert.ok(cache.get('one'));
  cache.put(snapshot('huge', 1, 'x'.repeat(5000)));
  assert.equal(cache.get('huge'), null);
  assert.ok(cache.get('three'));
  now = 101;
  assert.ok(cache.get('one'));
  assert.ok(cache.get('three'));
});

test('newer authenticated preview stays paired with its latest cursor and pending requests after writer confirmation', () => {
  const subscribed = snapshot('thread', 1, 'old');
  const preview = snapshot('thread', 3, 'latest');
  preview.pendingRequests = [{ ...preview.pendingRequests[0], id: 'latest-approval' }];
  const latest = confirmedSnapshot(subscribed, preview);
  assert.equal(latest.items[0].text, 'latest');
  assert.equal(latest.eventCursor?.seq, 3);
  assert.equal(latest.pendingRequests[0].id, 'latest-approval');
  const readonly = confirmedSnapshot({ ...subscribed, readOnly: true }, preview);
  assert.equal(readonly.readOnly, true);
  assert.deepEqual(readonly.pendingRequests, []);
  assert.equal(confirmedSnapshot(preview, subscribed), preview);
  assert.equal(confirmedSnapshot(subscribed, snapshot('another', 9)), subscribed);
  assert.equal(
    confirmedSnapshot(subscribed, snapshot('thread', 9, 'old epoch', 'old')),
    subscribed,
  );
});

test('preview generations do not leak into confirmed snapshots and newer live deltas are applied exactly once', () => {
  const old = snapshot('thread', 100, 'old gateway text', 'old');
  const incoming = snapshot('thread', 1, 'new');
  assert.equal(compatiblePreview(old, incoming), null);
  const tracker = new SnapshotTracker();
  const preview = snapshot('thread', 3, 'latest');
  tracker.record({
    type: 'event',
    epoch: 'one',
    seq: 4,
    event: {
      type: 'item.delta',
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      delta: ' delta',
    },
  });
  const confirmed = tracker.reconcile(null, confirmedSnapshot(incoming, preview));
  assert.equal(confirmed.items[0].text, 'latest delta');
  assert.equal(snapshotPreview(confirmed).items[0].text, 'latest delta');
});

test('a prefetched replica survives saving an older retained chat view until a new authoritative sync', () => {
  const cache = new SnapshotPreviewCache();
  const oldView = snapshot('one', 1, 'old visible messages');
  cache.put(oldView);
  cache.putPrefetched(snapshot('one', 2, 'background update'), 'one');
  cache.put(oldView);
  cache.put(snapshot('two', 1, 'other conversation'));
  assert.equal(cache.get('one')?.items[0].text, 'background update');
  assert.equal(cache.isPrefetched('one'), true);
  cache.acceptAuthoritative('one');
  cache.put(snapshot('one', 3, 'confirmed current messages'));
  assert.equal(cache.get('one')?.items[0].text, 'confirmed current messages');
  assert.equal(cache.isPrefetched('one'), false);
});

test('prefetch protection outlives the in-memory LRU and oversized reads preserve an existing replica', () => {
  const cache = new SnapshotPreviewCache(1, 5000);
  cache.putPrefetched(snapshot('one', 2, 'new durable messages'), 'one');
  cache.put(snapshot('two'));
  assert.equal(cache.get('one'), null, 'the in-memory tier evicted the entry');
  assert.equal(cache.isPrefetched('one'), true, 'the durable tier still needs protection');
  assert.equal(cache.put(snapshot('one', 1, 'old retained view')), false);
  cache.putPrefetched(snapshot('one', 3, 'fresh preview'), 'one');
  assert.equal(cache.putPrefetched(snapshot('one', 4, 'x'.repeat(6000)), 'one'), false);
  assert.equal(cache.get('one')?.items[0].text, 'fresh preview');
  assert.equal(cache.isPrefetched('one'), true);
  cache.clear();
  assert.equal(cache.isPrefetched('one'), false);
});
