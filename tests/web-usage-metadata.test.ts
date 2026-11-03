import test from 'node:test';
import assert from 'node:assert/strict';
import type { ThreadMetadata, ThreadSnapshot } from '../shared/protocol.js';
import { applyEvent, SnapshotTracker } from '../web/state.js';

const initialMetadata: ThreadMetadata = {
  tokenUsage: {
    updatedAt: 100,
    contextWindow: 200000,
    contextUsedTokens: 12000,
    contextRemainingTokens: 188000,
  },
  permissions: { updatedAt: 100, approvalPolicy: 'on-request', sandboxMode: 'workspace-write' },
};
const snapshot = (
  threadId = 'current',
  metadata: ThreadMetadata = initialMetadata,
  seq = 1,
): ThreadSnapshot => ({
  thread: {
    id: threadId,
    title: threadId,
    preview: '',
    cwd: '/project',
    status: 'idle',
    updatedAt: 1,
  },
  items: [],
  nextCursor: null,
  pendingRequests: [],
  metadata,
  eventCursor: { epoch: 'epoch', seq },
});

test('thread metadata is a scoped full replacement and an empty update clears prior usage and permissions', () => {
  const original = snapshot();
  assert.equal(
    applyEvent(original, { type: 'thread.metadata.updated', threadId: 'another', metadata: {} }),
    original,
  );
  const replacement: ThreadMetadata = { tokenUsage: { updatedAt: 101, contextWindow: 100000 } };
  const changed = applyEvent(original, {
    type: 'thread.metadata.updated',
    threadId: 'current',
    metadata: replacement,
  });
  assert.deepEqual(changed?.metadata, replacement);
  assert.equal(changed?.metadata?.permissions, undefined);
  const cleared = applyEvent(changed, {
    type: 'thread.metadata.updated',
    threadId: 'current',
    metadata: {},
  });
  assert.deepEqual(cleared?.metadata, {});
});

test('metadata events ahead of a snapshot win and old pages cannot regress current measurements', () => {
  const tracker = new SnapshotTracker();
  const latest: ThreadMetadata = { tokenUsage: { updatedAt: 200, contextUsedTokens: 20000 } };
  tracker.record({
    type: 'event',
    epoch: 'epoch',
    seq: 2,
    event: { type: 'thread.metadata.updated', threadId: 'current', metadata: latest },
  });
  const reconciled = tracker.reconcile(snapshot(), snapshot());
  assert.deepEqual(reconciled.metadata, latest);
  const page = tracker.reconcile(snapshot('current', latest, 3), snapshot(), true);
  assert.deepEqual(page.metadata, latest);
  tracker.record({
    type: 'event',
    epoch: 'epoch',
    seq: 4,
    event: { type: 'thread.metadata.updated', threadId: 'current', metadata: {} },
  });
  assert.deepEqual(tracker.reconcile(page, snapshot()).metadata, {});
});

test('fresh missing metadata and a newly selected thread never inherit the previous thread measurements', () => {
  const tracker = new SnapshotTracker();
  assert.deepEqual(tracker.reconcile(snapshot(), snapshot('current', {})).metadata, {});
  assert.deepEqual(tracker.reconcile(snapshot(), snapshot('another', {})).metadata, {});
  const missing = snapshot('current');
  delete missing.metadata;
  assert.equal(tracker.reconcile(snapshot(), missing).metadata, undefined);
});
