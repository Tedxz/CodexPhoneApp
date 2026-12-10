import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  ConversationItem,
  EventEnvelope,
  GatewayEvent,
  ThreadSnapshot,
} from '../shared/protocol.js';
import { SessionReminderTracker } from '../shared/session-reminders.js';

const scope = JSON.stringify(['server-a', 'local']);
const anotherScope = JSON.stringify(['server-b', 'local']);
const question: ConversationItem = {
  id: 'async-1',
  turnId: 'turn-1',
  type: 'agentMessage',
  role: 'assistant',
  text: '',
  questions: [
    { id: 'q1', question: 'private question' },
    { id: 'q2', question: 'another question' },
  ],
};
const snapshot = (): ThreadSnapshot => ({
  thread: {
    id: 'thread-1',
    title: 'private title',
    preview: '',
    cwd: '/private',
    status: 'active',
    activeTurnId: 'turn-1',
    updatedAt: 1,
  },
  items: [question],
  pendingRequests: [
    {
      id: 'request-1',
      threadId: 'thread-1',
      kind: 'userInput',
      title: 'private title',
      detail: '',
    },
  ],
  nextCursor: null,
  eventCursor: { epoch: 'epoch-1', seq: 10 },
});
const envelope = (event: GatewayEvent, seq: number, epoch = 'epoch-1'): EventEnvelope => ({
  type: 'event',
  epoch,
  seq,
  event,
});
const done = (turnId = 'turn-1'): GatewayEvent => ({
  type: 'turn.completed',
  threadId: 'thread-1',
  turnId,
  status: 'completed',
});
const ask = (item = question): GatewayEvent => ({
  type: 'item.updated',
  threadId: 'thread-1',
  item,
});

test('child threads stay silent for completions, questions and approvals, across sparse updates', () => {
  for (const metadata of [{ isSubagent: true }, { source: 'subAgent' }]) {
    const tracker = new SessionReminderTracker();
    tracker.observe(
      scope,
      envelope({ type: 'thread.changed', thread: { ...snapshot().thread, ...metadata } }, 1),
    );
    tracker.observe(scope, envelope({ type: 'thread.changed', thread: snapshot().thread }, 2));
    assert.deepEqual(tracker.observe(scope, envelope(done(), 3)), []);
    assert.deepEqual(tracker.observe(scope, envelope(ask(), 4)), []);
    assert.deepEqual(
      tracker.observe(
        scope,
        envelope(
          {
            type: 'request.pending',
            request: { ...snapshot().pendingRequests[0], kind: 'command' },
          },
          5,
        ),
      ),
      [],
    );
    assert.equal(tracker.observe(anotherScope, envelope(done(), 1)).length, 1);
    const restored = new SessionReminderTracker();
    restored.restore(tracker.dump());
    assert.deepEqual(
      restored.observe(scope, envelope(done(), 1)),
      [],
      'silenced events still consume dedupe keys',
    );
    assert.deepEqual(restored.observe(scope, envelope(ask(), 2)), []);
    tracker.clear();
    assert.equal(tracker.observe(scope, envelope(done(), 1)).length, 1);
  }
});

test('snapshot lineage and explicit event eligibility silence children without silencing parent completion', () => {
  const tracker = new SessionReminderTracker();
  const child = snapshot();
  child.thread.isSubagent = true;
  tracker.seed(scope, child);
  assert.deepEqual(tracker.observe(scope, envelope(done(), 11)), []);
  assert.equal(
    tracker.observe(
      scope,
      envelope(
        {
          type: 'turn.completed',
          threadId: 'parent',
          turnId: 'turn-1',
          status: 'completed',
          notificationEligible: true,
        },
        12,
      ),
    ).length,
    1,
  );
  const unknown = new SessionReminderTracker();
  const events: GatewayEvent[] = [
    done(),
    ask(),
    { type: 'request.pending', request: snapshot().pendingRequests[0] },
  ];
  events.forEach((event, index) => {
    assert.deepEqual(
      unknown.observe(scope, envelope({ ...event, notificationEligible: false }, index + 1)),
      [],
    );
  });
  events.forEach((event, index) => {
    assert.deepEqual(
      unknown.observe(scope, envelope({ ...event, notificationEligible: true }, index + 10)),
      [],
      'no delayed reminder when source becomes known',
    );
  });
});

test('only a successful completed turn emits completion; idle transitions and assistant chunks do not', () => {
  const tracker = new SessionReminderTracker();
  const idle = { ...snapshot().thread, status: 'idle' as const };
  assert.deepEqual(
    tracker.observe(scope, envelope({ type: 'thread.changed', thread: idle }, 1)),
    [],
  );
  assert.deepEqual(
    tracker.observe(
      scope,
      envelope(ask({ ...question, questions: undefined, status: 'completed' }), 2),
    ),
    [],
  );
  assert.deepEqual(
    tracker.observe(
      scope,
      envelope(
        { type: 'item.delta', threadId: 'thread-1', turnId: 'turn-1', itemId: 'a', delta: 'text' },
        3,
      ),
    ),
    [],
  );
  const notice = tracker.observe(scope, envelope(done(), 4));
  assert.equal(notice.length, 1);
  assert.equal(notice[0].kind, 'completed');
  assert.equal(notice[0].threadId, 'thread-1');
  assert.deepEqual(tracker.observe(scope, envelope(done(), 5)), []);
  for (const [index, status] of (['interrupted', 'failed'] as const).entries()) {
    assert.deepEqual(
      tracker.observe(
        scope,
        envelope(
          { type: 'turn.completed', threadId: 'thread-1', turnId: status, status },
          6 + index,
        ),
      ),
      [],
    );
  }
});

test('questions are grouped once per assistant item and approvals are independently actionable', () => {
  const tracker = new SessionReminderTracker();
  const result = tracker.observe(scope, envelope(ask(), 1));
  assert.equal(result.length, 1);
  assert.equal(result[0].kind, 'question');
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.deepEqual(
    tracker.observe(scope, envelope(ask({ ...question, text: 'new streamed text' }), 2)),
    [],
  );
  const request = snapshot().pendingRequests[0];
  assert.equal(
    tracker.observe(scope, envelope({ type: 'request.pending', request }, 3))[0].kind,
    'question',
  );
  assert.equal(
    tracker.observe(
      scope,
      envelope(
        { type: 'request.pending', request: { ...request, id: 'approval', kind: 'command' } },
        4,
      ),
    )[0].kind,
    'approval',
  );
  assert.deepEqual(
    tracker.observe(
      scope,
      envelope(
        { type: 'request.pending', request: { ...request, id: 'responding', responding: true } },
        5,
      ),
    ),
    [],
  );
  assert.deepEqual(
    tracker.observe(
      scope,
      envelope({ type: 'request.pending', request: { ...request, id: 'responding' } }, 6),
    ),
    [],
  );
});

test('answered questions and resolved requests stay quiet even when their late pending events arrive', () => {
  const tracker = new SessionReminderTracker();
  const answer: ConversationItem = {
    id: 'answer',
    turnId: 'turn-1',
    type: 'userMessage',
    role: 'user',
    text: 'secret answer',
    answeredQuestionIds: ['q1', 'q2'],
  };
  assert.deepEqual(tracker.observe(scope, envelope(ask(answer), 1)), []);
  assert.deepEqual(tracker.observe(scope, envelope(ask(), 2)), []);
  const request = snapshot().pendingRequests[0];
  tracker.observe(
    scope,
    envelope({ type: 'request.resolved', threadId: 'thread-1', requestId: request.id }, 3),
  );
  assert.deepEqual(tracker.observe(scope, envelope({ type: 'request.pending', request }, 4)), []);
  const partial = new SessionReminderTracker();
  partial.observe(scope, envelope(ask({ ...answer, answeredQuestionIds: ['q1'] }), 1));
  assert.equal(partial.observe(scope, envelope(ask(), 2))[0].kind, 'question');
  assert.ok(!tracker.dump().includes('secret answer'));
});

test('seeding history and snapshot cursors prevents backlog without suppressing the active turn completion', () => {
  const tracker = new SessionReminderTracker();
  tracker.seed(scope, snapshot());
  assert.deepEqual(tracker.observe(scope, envelope(ask(), 11)), []);
  assert.deepEqual(
    tracker.observe(
      scope,
      envelope({ type: 'request.pending', request: snapshot().pendingRequests[0] }, 12),
    ),
    [],
  );
  // A resolved request absent from the snapshot can still be in a buffered older event.
  const buffered = new SessionReminderTracker();
  buffered.seed(scope, snapshot());
  assert.deepEqual(
    buffered.observe(
      scope,
      envelope(
        {
          type: 'request.pending',
          request: { ...snapshot().pendingRequests[0], id: 'already-resolved' },
        },
        9,
      ),
    ),
    [],
  );
  assert.equal(tracker.observe(scope, envelope(done(), 13))[0].kind, 'completed');
  const newQuestion = {
    ...question,
    id: 'new-question',
    questions: [{ id: 'new-q', question: 'new' }],
  };
  assert.equal(tracker.observe(scope, envelope(ask(newQuestion), 14))[0].kind, 'question');
});

test('deduplication survives reconnect and persistence but keeps targets and threads independent', () => {
  const tracker = new SessionReminderTracker();
  const first = tracker.observe(scope, envelope(done(), 20));
  assert.deepEqual(tracker.observe(scope, envelope(done(), 1, 'epoch-2')), []);
  const reloaded = new SessionReminderTracker();
  reloaded.restore(tracker.dump());
  assert.deepEqual(reloaded.observe(scope, envelope(done(), 1, 'epoch-3')), []);
  const other = reloaded.observe(anotherScope, envelope(done(), 1, 'epoch-3'));
  assert.equal(other.length, 1);
  assert.notEqual(other[0].id, first[0].id);
  const event: GatewayEvent = {
    type: 'turn.completed',
    threadId: 'thread-2',
    turnId: 'turn-1',
    status: 'completed',
  };
  assert.equal(reloaded.observe(scope, envelope(event, 2, 'epoch-3')).length, 1);
  reloaded.clear();
  assert.equal(reloaded.observe(scope, envelope(done(), 1)).length, 1);
});

test('initial-sync buffered questions replay after seeding without being dropped behind unrelated live events', () => {
  const tracker = new SessionReminderTracker();
  const buffered = envelope(ask({ ...question, id: 'fresh-item' }), 12);
  tracker.observe(scope, envelope({ type: 'thread.changed', thread: snapshot().thread }, 13));
  tracker.seed(scope, snapshot());
  assert.deepEqual(tracker.observe(scope, buffered), []);
  assert.equal(tracker.replay(scope, buffered)[0].kind, 'question');
  assert.deepEqual(tracker.replay(scope, buffered), []);
  assert.deepEqual(tracker.replay(scope, envelope(ask({ ...question, id: 'old-item' }), 9)), []);
  const request = { ...snapshot().pendingRequests[0], id: 'resolved-before-replay' };
  tracker.observe(
    scope,
    envelope({ type: 'request.resolved', threadId: 'thread-1', requestId: request.id }, 15),
  );
  assert.deepEqual(tracker.replay(scope, envelope({ type: 'request.pending', request }, 14)), []);
});

test('snapshot floors are thread scoped and storage is bounded and tolerant of invalid preferences', () => {
  const tracker = new SessionReminderTracker();
  tracker.seed(scope, snapshot());
  assert.equal(
    tracker.observe(
      scope,
      envelope(
        { type: 'turn.completed', threadId: 'thread-2', turnId: 'turn-2', status: 'completed' },
        8,
      ),
    ).length,
    1,
  );
  tracker.restore('{broken');
  tracker.restore('{}');
  tracker.restore('[null,1,{},""]');
  for (let n = 0; n < 1100; n++) tracker.observe(scope, envelope(done(`turn-${n}`), 20 + n));
  assert.equal(JSON.parse(tracker.dump()).length, 1000);
  assert.deepEqual(tracker.observe(scope, envelope(done('turn-1099'), 1119)), []);
  assert.deepEqual(tracker.observe(scope, envelope(done('stale'), 1)), []);
});

test('unconfirmed input cannot silence an unanswered question notification', () => {
  for (const delivery of ['sending', 'submitted', 'unknown', 'failed', 'confirmed'] as const) {
    const tracker = new SessionReminderTracker();
    const initial = snapshot();
    initial.items = [];
    initial.pendingRequests = [];
    tracker.seed(scope, initial);
    tracker.observe(
      scope,
      envelope(
        {
          type: 'item.updated',
          threadId: 'thread-1',
          item: {
            id: 'receipt',
            turnId: 'turn-1',
            type: 'userMessage',
            role: 'user',
            text: 'answer',
            answeredQuestionIds: ['q1'],
            delivery,
            status: delivery,
          },
        },
        11,
      ),
    );
    const notices = tracker.observe(
      scope,
      envelope(ask({ ...question, questions: question.questions!.slice(0, 1) }), 12),
    );
    assert.equal(notices.length, delivery === 'confirmed' ? 0 : 1);
  }
});

test('seenVersion stays stable across streaming deltas and advances only when deduplication state changes', () => {
  const tracker = new SessionReminderTracker();
  const initialVersion = tracker.seenVersion();
  tracker.observe(
    scope,
    envelope(
      { type: 'item.delta', threadId: 'thread-1', itemId: 'm1', turnId: 't1', delta: 'a' },
      1,
    ),
  );
  tracker.observe(
    scope,
    envelope(
      { type: 'item.delta', threadId: 'thread-1', itemId: 'm1', turnId: 't1', delta: 'b' },
      2,
    ),
  );
  assert.equal(tracker.seenVersion(), initialVersion);
  tracker.observe(
    scope,
    envelope(
      { type: 'turn.completed', threadId: 'thread-1', turnId: 't1', status: 'completed' },
      3,
    ),
  );
  const afterTurn = tracker.seenVersion();
  assert.ok(afterTurn > initialVersion);
  tracker.observe(
    scope,
    envelope(
      { type: 'item.delta', threadId: 'thread-1', itemId: 'm2', turnId: 't2', delta: 'c' },
      4,
    ),
  );
  assert.equal(tracker.seenVersion(), afterTurn);
  tracker.clear();
  assert.ok(tracker.seenVersion() > afterTurn);
});
