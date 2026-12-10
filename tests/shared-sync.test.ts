import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { describeSync, type SyncInputs } from '../shared/sync';
import {
  DiagnosticLog,
  diagnosticOperation,
  sanitizeDiagnosticReport,
  utf8Bytes,
  type DiagnosticEvent,
  type DiagnosticReport,
} from '../shared/diagnostics';
import type { EventEnvelope, ThreadSnapshot } from '../shared/protocol';
import {
  applyDeltaBatch,
  DeltaBatcher,
  DraftBuffer,
  EventCursor,
  readDraft,
  SnapshotTracker,
  storeDraft,
} from '../web/state';
import { loadNativeModule } from './helpers/native-module';

const nativeSync = loadNativeModule<typeof import('../shared/sync')>('model/Sync');
const nativeDiagnostics =
  loadNativeModule<typeof import('../shared/diagnostics')>('model/Diagnostics');
const nativeState = loadNativeModule<{
  EventCursor: typeof EventCursor;
  SnapshotTracker: typeof SnapshotTracker;
}>('model/State');

const ready: SyncInputs = {
  live: true,
  backendConnected: true,
  syncing: false,
  hasSnapshot: true,
  historyOnly: false,
  writerReadOnly: false,
  syncFailed: false,
  outcomeUnknown: false,
};

test('generated native sync and diagnostics remain exact copies of canonical logic', () => {
  for (const [source, destination] of [
    ['shared/sync.ts', 'harmony/entry/src/main/ets/model/Sync.ets'],
    ['shared/diagnostics.ts', 'harmony/entry/src/main/ets/model/Diagnostics.ets'],
  ]) {
    assert.equal(
      readFileSync(destination, 'utf8'),
      `// Generated from ${source}; run npm run generate:shared. Do not edit.\n${readFileSync(source, 'utf8')}`,
    );
  }
});

test('both clients distinguish connection, snapshot completion, historical access and writer ownership', () => {
  const cases = [
    { name: 'ready', changed: {}, phase: 'live', label: '实时连接正常', canWrite: true },
    {
      name: 'socket open before snapshot',
      changed: { hasSnapshot: false },
      phase: 'connecting',
      label: '等待首次同步',
      canWrite: false,
    },
    {
      name: 'reconciling',
      changed: { syncing: true },
      phase: 'syncing',
      label: '正在同步会话',
      canWrite: false,
    },
    {
      name: 'historical HTTP fallback',
      changed: { historyOnly: true, live: false },
      phase: 'history',
      label: '仅能读取历史',
      canWrite: false,
    },
    {
      name: 'writer held elsewhere',
      changed: { writerReadOnly: true },
      phase: 'live',
      label: '实时连接正常 · 只读',
      canWrite: false,
    },
    {
      name: 'backend lost while socket open',
      changed: { backendConnected: false },
      phase: 'offline',
      label: '后端暂不可用',
      canWrite: false,
    },
    {
      name: 'socket disconnected',
      changed: { live: false },
      phase: 'offline',
      label: '实时连接已断开',
      canWrite: false,
    },
    {
      name: 'snapshot failed while socket open',
      changed: { syncFailed: true },
      phase: 'error',
      label: '会话同步未完成',
      canWrite: false,
    },
    {
      name: 'HTTP history refresh failed while socket disconnected',
      changed: { syncFailed: true, historyOnly: true, live: false },
      phase: 'error',
      label: '会话同步未完成',
      canWrite: false,
    },
    {
      name: 'uncertain action after recovery',
      changed: { outcomeUnknown: true },
      phase: 'confirming',
      label: '操作结果待确认',
      canWrite: true,
    },
    {
      name: 'uncertain action during resync',
      changed: { outcomeUnknown: true, syncing: true },
      phase: 'confirming',
      label: '操作结果待确认',
      canWrite: false,
    },
  ];
  for (const fixture of cases) {
    const input = { ...ready, ...fixture.changed };
    for (const describe of [describeSync, nativeSync.describeSync]) {
      const view = describe(input);
      assert.equal(view.phase, fixture.phase, fixture.name);
      assert.equal(view.label, fixture.label, fixture.name);
      assert.equal(view.canWrite, fixture.canWrite, fixture.name);
    }
  }
  assert.doesNotMatch(describeSync({ ...ready, historyOnly: true }).detail, /其他客户端/);
  const failedHistory = describeSync({
    ...ready,
    syncFailed: true,
    historyOnly: true,
    live: false,
  });
  assert.match(failedHistory.detail, /上次同步的内容/);
  assert.doesNotMatch(failedHistory.detail, /正在通过历史接口读取/);
  assert.doesNotMatch(
    describeSync({ ...ready, syncFailed: true, hasSnapshot: false }).detail,
    /上次同步的内容/,
  );
  assert.match(describeSync({ ...ready, writerReadOnly: true }).detail, /其他客户端/);
  assert.doesNotMatch(describeSync(ready).detail, /全部历史|所有消息/);
});

test('all sync input combinations retain cross-platform phase, explanation and write gating parity', () => {
  const keys = Object.keys(ready) as (keyof typeof ready)[];
  for (let mask = 0; mask < 1 << keys.length; mask++) {
    const input = { ...ready };
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (key !== 'lastSyncedAt') input[key] = Boolean(mask & (1 << index));
    }
    assert.deepEqual(nativeSync.describeSync(input), describeSync(input), `flags ${mask}`);
    if (
      !input.live ||
      !input.backendConnected ||
      input.syncing ||
      !input.hasSnapshot ||
      input.historyOnly ||
      input.writerReadOnly ||
      input.syncFailed
    ) {
      assert.equal(describeSync(input).canWrite, false, `unsafe writable flags ${mask}`);
    }
  }
});

test('last successful sync remains visible through disconnection with an explicit local UTC offset', () => {
  const time = new Date(2026, 9, 22, 15, 4, 9).getTime();
  for (const describe of [describeSync, nativeSync.describeSync]) {
    const result = describe({ ...ready, live: false, lastSyncedAt: time });
    assert.match(result.detail, /最近同步：2026-10-22 15:04:09（UTC[+-]\d{2}:\d{2}）/);
    for (const invalid of [undefined, 0, -1, NaN, Infinity, 1e20]) {
      assert.doesNotMatch(describe({ ...ready, lastSyncedAt: invalid }).detail, /最近同步/);
    }
  }
});

const diagnosticFixture: DiagnosticEvent = {
  at: 1792652649000,
  layer: 'websocket',
  action: 'close',
  outcome: 'disconnected',
  operation: 'connection',
  durationMs: 120,
  bytes: 4096,
  closeCode: 1006,
  attempt: 2,
};

test('diagnostic export uses the same bounded metadata allowlist in both clients', () => {
  const event = {
    ...diagnosticFixture,
    action: 'authorization: bearer secret-token',
    outcome: '/private/project/path',
    operation: '/api/v1/threads/private-id?token=secret-token',
    message: 'private conversation contents',
    cookie: 'codex_phone=secret-token',
    headers: { Cookie: 'secret-token' },
    durationMs: Infinity,
    bytes: 1e30,
    attempt: -1,
    closeCode: 1e30,
    status: 9999,
  };
  const reports: DiagnosticReport[] = [];
  for (const Log of [DiagnosticLog, nativeDiagnostics.DiagnosticLog]) {
    const log = new Log();
    log.record(event);
    const text = log.export('web');
    assert.doesNotMatch(text, /secret-token|private|cookie|headers|message/);
    const report = JSON.parse(text) as DiagnosticReport;
    reports.push(report);
    assert.equal(report.version, 1);
    assert.equal(report.client, 'web');
    assert.ok(Number.isFinite(report.exportedAt));
    assert.deepEqual(report.events, [
      {
        at: diagnosticFixture.at,
        layer: 'websocket',
        action: 'other',
        outcome: 'other',
        operation: 'other',
        bytes: 1073741824,
        closeCode: 65535,
        attempt: 0,
        status: 599,
      },
    ]);
    for (let index = 0; index < 230; index++) log.record({ ...diagnosticFixture, at: index });
    const bounded = JSON.parse(log.export('web')) as DiagnosticReport;
    assert.equal(bounded.events.length, 200);
    assert.equal(bounded.events[0].at, 30);
    assert.equal(bounded.events[199].at, 229);
    log.clear();
    assert.deepEqual((JSON.parse(log.export('web')) as DiagnosticReport).events, []);
  }
  assert.deepEqual(reports[0].events, reports[1].events);
});

test('gateway report import strips arbitrary metadata and tolerates corrupt input on both platforms', () => {
  for (const sanitize of [sanitizeDiagnosticReport, nativeDiagnostics.sanitizeDiagnosticReport]) {
    const text = sanitize(
      JSON.stringify({
        client: 'secret hostname',
        exportedAt: 'secret token',
        target: '/private/project',
        events: [
          null,
          'secret',
          [],
          { ...diagnosticFixture, token: 'secret' },
          {
            at: 'secret timestamp',
            layer: 'secret layer',
            action: 'secret action',
            outcome: 'secret outcome',
            bytes: 'secret bytes',
          },
        ],
      }),
      'gateway',
    );
    assert.doesNotMatch(text, /secret|private|target|token/);
    const report = JSON.parse(text) as DiagnosticReport;
    assert.equal(report.client, 'gateway');
    assert.equal(report.events.length, 2);
    assert.deepEqual(report.events[0], diagnosticFixture);
    assert.deepEqual(report.events[1], {
      at: 0,
      layer: 'backend',
      action: 'other',
      outcome: 'other',
    });
    for (const malformed of ['', '{', 'null', '[]', '{"events":{}}', ' '.repeat(262145)]) {
      const empty = JSON.parse(sanitize(malformed, 'harmony')) as DiagnosticReport;
      assert.equal(empty.client, 'harmony');
      assert.deepEqual(empty.events, []);
    }
  }
});

test('diagnostic operation categories preserve parity without leaking scoped IDs or queries', () => {
  const fixtures = [
    ['/bootstrap', 'bootstrap'],
    ['/api/v1/threads?cwd=/private/project', 'threads'],
    ['/api/v1/threads/private-thread?cursor=private-cursor', 'snapshot'],
    ['/targets/private-target/threads/private-thread', 'snapshot'],
    ['/api/v1/targets/private-target/threads/private-thread/snapshot', 'snapshot'],
    ['/api/v1/targets/private-target/workspaces', 'workspaces'],
    ['/api/v1/targets/private-target/models', 'models'],
    ['/api/v1/devices/private-device', 'devices'],
    ['/api/v1/targets', 'targets'],
    ['/api/v1/targets/private-target/diagnostics?token=secret', 'diagnostics'],
    ['/api/v1/uploads/private-file.png', 'uploads'],
    ['/api/v1/unknown/private', 'other'],
    ['https://private-host/api/v1/threads', 'other'],
  ];
  for (const [path, expected] of fixtures) {
    assert.equal(diagnosticOperation(path), expected);
    assert.equal(nativeDiagnostics.diagnosticOperation(path), expected);
  }
});

test('UTF-8 response size matches real encoding for CJK, emoji and malformed UTF-16 on both platforms', () => {
  for (const text of [
    '',
    'ascii',
    '最后的大段信息',
    '😀𠮷',
    '\ud800',
    '\udc00',
    '\ud800a',
    '\ud800\ud800',
    'a\u0000é',
  ]) {
    assert.equal(utf8Bytes(text), Buffer.byteLength(text, 'utf8'));
    assert.equal(nativeDiagnostics.utf8Bytes(text), Buffer.byteLength(text, 'utf8'));
  }
});

function event(seq: number, delta = '，后续内容', epoch = 'gateway-a'): EventEnvelope {
  return {
    type: 'event',
    epoch,
    seq,
    event: { type: 'item.delta', threadId: 'thread', itemId: 'answer', turnId: 'turn', delta },
  };
}

function snapshot(text: string, seq: number, readOnly = false): ThreadSnapshot {
  return {
    thread: {
      id: 'thread',
      title: '同步测试',
      preview: '',
      cwd: '/project',
      status: 'active',
      updatedAt: 1,
    },
    items: [{ id: 'answer', turnId: 'turn', type: 'agentMessage', role: 'assistant', text }],
    nextCursor: null,
    pendingRequests: [],
    settings: {
      model: 'gpt-5',
      effort: 'medium',
      mode: 'default',
    },
    readOnly,
    eventCursor: { epoch: 'gateway-a', seq },
  };
}

// These fixtures execute the actual independently maintained client state engines.
// They protect ordering/access behavior as well as the generated presentation logic.
test('shared duplicate, event gap and restarted gateway fixtures produce identical cursor decisions', () => {
  const fixtures = [
    { input: event(5), outcome: 'apply' },
    { input: event(5), outcome: 'duplicate' },
    { input: event(3), outcome: 'duplicate' },
    { input: event(7), outcome: 'resync' },
    { input: event(8), outcome: 'apply' },
    { input: event(1, '', 'gateway-b'), outcome: 'resync' },
    { input: event(1, '', 'gateway-b'), outcome: 'duplicate' },
    { input: event(2, '', 'gateway-b'), outcome: 'apply' },
  ];
  for (const Cursor of [EventCursor, nativeState.EventCursor]) {
    const cursor = new Cursor();
    for (const fixture of fixtures) assert.equal(cursor.accept(fixture.input), fixture.outcome);
  }
});

test('shared delayed snapshot and older page fixtures preserve latest text, message order and writer access', () => {
  const results: object[] = [];
  for (const Tracker of [SnapshotTracker, nativeState.SnapshotTracker]) {
    const tracker = new Tracker();
    // A live delta reaches the client before its older subscription reply.
    tracker.record(event(2));
    tracker.record(event(2));
    let current = tracker.reconcile(null, snapshot('回答', 1, false));
    assert.equal(current.items[0].text, '回答，后续内容');
    // A subsequent HTTP reply already contains the delta; it must not append twice.
    current = tracker.reconcile(current, snapshot('回答，后续内容', 2, false));
    assert.equal(current.items[0].text, '回答，后续内容');
    // Historical access was read-only at query time; it cannot revoke current writer access.
    const older = snapshot('较早回答', 1, true);
    older.items[0].id = 'older-answer';
    older.contextUser = {
      id: 'earlier-user',
      turnId: 'older-turn',
      type: 'userMessage',
      role: 'user',
      text: '较早问题',
    };
    current = tracker.reconcile(current, older, true);
    assert.equal(current.readOnly, false);
    assert.deepEqual(
      current.items.map((item) => item.id),
      ['older-answer', 'answer'],
    );
    assert.equal(current.items[1].text, '回答，后续内容');
    assert.equal(current.contextUser?.id, 'earlier-user');
    // Repeated latest-page sync retains older pages and their reading context.
    current = tracker.reconcile(current, snapshot('回答，后续内容', 2, false));
    assert.deepEqual(
      current.items.map((item) => item.id),
      ['older-answer', 'answer'],
    );
    assert.equal(current.contextUser?.id, 'earlier-user');
    results.push(JSON.parse(JSON.stringify(current)) as object);
    // A reply from the old gateway must never overwrite the newly connected epoch.
    tracker.record(event(1, '', 'gateway-b'));
    assert.throws(() => tracker.reconcile(current, snapshot('过期回答', 2)), /重新同步/);
  }
  assert.deepEqual(results[0], results[1]);
});

test('Web animation-frame delta batching interleaved with snapshot reconciliation never duplicates streamed text', () => {
  let scheduled: (() => void) | null = null;
  let nextHandle = 1;
  const tracker = new SnapshotTracker();
  let current: ThreadSnapshot | null = snapshot('Hello', 10, false);
  const batcher = new DeltaBatcher(
    (batch) => {
      current = applyDeltaBatch(current, batch);
    },
    (cb) => {
      scheduled = cb;
      return nextHandle++;
    },
    () => {
      scheduled = null;
    },
  );

  // Delta seq=11 arrives before syncSnapshot(seq=10) resolves and queues an animation frame.
  const worldDelta = event(11, ' world');
  tracker.record(worldDelta);
  batcher.push(worldDelta);
  assert.ok(scheduled, 'delta is queued for animation frame');

  // Snapshot response (still at cursor seq=10, text="Hello") arrives before rAF fires.
  batcher.flush();
  current = tracker.reconcile(current, snapshot('Hello', 10, false));
  assert.equal(current.items[0].text, 'Hello world');
  assert.equal(scheduled, null, 'flush cancels the pending animation frame');

  // Even if an old frame callback had been invoked, nothing remains queued to re-apply seq=11.
  batcher.flush();
  assert.equal(current.items[0].text, 'Hello world');

  // Prepending an older history page while another delta seq=12 is buffered preserves it once.
  const bangDelta = event(12, '!');
  tracker.record(bangDelta);
  batcher.push(bangDelta);
  const olderPage = snapshot('Earlier', 12, true);
  olderPage.items[0].id = 'older-item';
  batcher.flush();
  current = tracker.reconcile(current, olderPage, true);
  assert.equal(current.items[1].text, 'Hello world!');
});

test('Web DraftBuffer preserves previous thread draft across new thread creation and thread switches', async () => {
  const backing = new Map<string, string>();
  const previousStorage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    },
  });
  try {
    // Case 1: Draft already persisted (> debounce), then user creates a brand-new thread.
    const bufferA = new DraftBuffer(5);
    bufferA.schedule('thread-old', 'local', '未发送的重要草稿');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(readDraft('thread-old', 'local'), '未发送的重要草稿');

    // Simulate createThread: flush old composer, initialize new thread draft to '', unmount old composer.
    bufferA.flush();
    storeDraft('thread-new', '', 'local');
    bufferA.flush();
    assert.equal(readDraft('thread-old', 'local'), '未发送的重要草稿');
    assert.equal(readDraft('thread-new', 'local'), '');

    // Case 2: Draft typed < debounce window immediately before creating a new thread.
    const bufferB = new DraftBuffer(5000);
    bufferB.schedule('thread-fast', 'local', '刚输入未满250ms的草稿');
    bufferB.flush();
    storeDraft('thread-new-2', '', 'local');
    assert.equal(readDraft('thread-fast', 'local'), '刚输入未满250ms的草稿');
    assert.equal(readDraft('thread-new-2', 'local'), '');
  } finally {
    if (previousStorage === undefined) {
      delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: previousStorage,
      });
    }
  }
});
