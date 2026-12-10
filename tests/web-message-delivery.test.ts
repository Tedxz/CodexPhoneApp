import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationItem, ThreadSnapshot } from '../shared/protocol.js';
import { Message } from '../web/components.js';
import { MessageDeliveries } from '../web/message-delivery.js';
import { remainingDraftAttachments, remainingDraftText } from '../web/draft-submission.js';
import { SnapshotTracker, applyEvent } from '../web/state.js';
import { snapshotPreview } from '../web/snapshot-preview.js';
import { persistentTail } from '../web/persistent-cache.js';

const message = (delivery?: ConversationItem['delivery'], id = 'message'): ConversationItem => ({
  id,
  turnId: 'turn',
  type: 'userMessage',
  role: 'user',
  text: '请执行一个耗时任务',
  delivery,
  status: delivery,
});
const snapshot = (): ThreadSnapshot => ({
  thread: {
    id: 'thread',
    title: 'test',
    cwd: '/',
    preview: '',
    status: 'active',
    activeTurnId: 'new-turn',
    updatedAt: 1,
  },
  items: [],
  pendingRequests: [],
  nextCursor: null,
  eventCursor: { epoch: 'epoch', seq: 1 },
});

test('user delivery states keep the full message in its own bubble without claiming execution success', () => {
  const labels = {
    sending: '正在提交',
    submitted: '已提交，等待后端确认',
    unknown: '结果待确认',
    failed: '发送失败',
  } as const;
  for (const [delivery, label] of Object.entries(labels)) {
    const html = renderToStaticMarkup(
      createElement(Message, { item: message(delivery as ConversationItem['delivery']) }),
    );
    assert.match(html, /<article class="message user"/);
    assert.match(html, /请执行一个耗时任务/);
    assert.ok(html.includes(label));
    assert.doesNotMatch(html, /<details|已执行|已成功|已确认/);
  }
  for (const delivery of [undefined, 'confirmed'] as const) {
    const html = renderToStaticMarkup(createElement(Message, { item: message(delivery) }));
    assert.doesNotMatch(html, /message-delivery/);
  }
});

test('unknown delivery requires a scoped acknowledgement once per item and never treats submitted as uncertain', () => {
  const tracker = new MessageDeliveries();
  tracker.reconcile('thread', [message('sending'), message('submitted', 'second')]);
  assert.equal(tracker.hasUnknown('thread'), false);
  tracker.reconcile('thread', [message('unknown')]);
  tracker.reconcile('other-thread', [message('unknown')]);
  assert.equal(tracker.hasUnknown('thread'), true);
  tracker.confirmUnknown('thread');
  assert.equal(tracker.wasAcknowledged('thread', 'message'), true);
  assert.equal(tracker.wasAcknowledged('other-thread', 'message'), false);
  tracker.reconcile('thread', [message('unknown')]);
  assert.equal(tracker.hasUnknown('thread'), false);
  assert.equal(tracker.hasUnknown('other-thread'), true);
  tracker.reconcile('thread', [message('unknown', 'new-message')]);
  assert.equal(tracker.hasUnknown('thread'), true);
  tracker.reconcile('thread', [message('confirmed', 'new-message')]);
  assert.equal(tracker.hasUnknown('thread'), false);
  tracker.reconcile('other-thread', [message('failed')]);
  assert.equal(tracker.hasUnknown('other-thread'), false);
  tracker.clear();
  assert.equal(tracker.wasAcknowledged('thread', 'message'), false);
  tracker.reconcile('thread', [message('unknown')]);
  assert.equal(tracker.hasUnknown('thread'), true);
});

test('a delayed receipt preserves a newly edited draft and only removes submitted attachments', () => {
  assert.equal(remainingDraftText('original', 'original'), '');
  assert.equal(remainingDraftText('new edit', 'original'), 'new edit');
  assert.equal(remainingDraftText('', 'original'), '');
  const sent = { id: 'sent', name: 'one.png' };
  const fresh = { id: 'new', name: 'two.png' };
  const images = [sent, fresh];
  assert.deepEqual(remainingDraftAttachments(images, [sent]), [fresh]);
  assert.deepEqual(images, [sent, fresh]);
  assert.deepEqual(remainingDraftAttachments([fresh], [sent]), [fresh]);
});

test('cached snapshots cannot create or settle an unknown delivery gate', () => {
  const tracker = new MessageDeliveries();
  const unknown = { ...snapshot(), items: [message('unknown')] };
  tracker.reconcileSnapshot(persistentTail(unknown));
  assert.equal(tracker.hasUnknown('thread'), false);
  tracker.reconcileSnapshot(unknown);
  assert.equal(tracker.hasUnknown('thread'), true);
  const confirmed = { ...unknown, items: [message('confirmed')] };
  tracker.reconcileSnapshot(persistentTail(confirmed));
  assert.equal(tracker.hasUnknown('thread'), true);
  tracker.confirmUnknown('thread');
  tracker.reconcileSnapshot(unknown);
  assert.equal(tracker.hasUnknown('thread'), false);
});

test('late completion cannot settle a newer active turn directly or during snapshot replay', () => {
  const initial = snapshot();
  const old = {
    type: 'turn.completed' as const,
    threadId: 'thread',
    turnId: 'old-turn',
    status: 'completed' as const,
  };
  assert.equal(applyEvent(initial, old), initial);
  assert.equal(applyEvent(initial, { ...old, threadId: 'other' }), initial);
  const tracker = new SnapshotTracker();
  tracker.record({ type: 'event', epoch: 'epoch', seq: 2, event: old });
  assert.equal(tracker.reconcile(null, initial).thread.activeTurnId, 'new-turn');
  for (const status of ['completed', 'failed', 'interrupted'] as const) {
    const complete = applyEvent(initial, { ...old, turnId: 'new-turn', status })!;
    assert.equal(complete.thread.activeTurnId, undefined);
    assert.equal(complete.thread.status, status === 'failed' ? 'systemError' : 'idle');
  }
});

test('display caches preserve submitted or uncertain delivery without upgrading it to confirmed', () => {
  for (const delivery of ['sending', 'submitted', 'unknown', 'failed'] as const) {
    const current = { ...snapshot(), items: [message(delivery)] };
    assert.equal(snapshotPreview(current).items[0].delivery, delivery);
    const cached = JSON.parse(JSON.stringify(persistentTail(current))) as ThreadSnapshot;
    assert.equal(cached.items[0].delivery, delivery);
    assert.equal(cached.readOnly, true);
    assert.deepEqual(cached.pendingRequests, []);
  }
});
