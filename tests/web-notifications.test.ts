import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EventEnvelope, GatewayEvent, ThreadSnapshot } from '../shared/protocol.js';
import {
  BrowserSessionNotifications,
  notificationStorageKey,
  type BrowserNotificationPermission,
  type BrowserNotificationPlatform,
} from '../web/session-notifications.js';
import { NotificationSettings } from '../web/NotificationSettings.js';

function fixture() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) || null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  let permission: BrowserNotificationPermission = 'default';
  let requests = 0;
  let focuses = 0;
  const opened: string[] = [];
  const shown: {
    title: string;
    options: NotificationOptions;
    click(): void;
    failed(): void;
    closed: boolean;
  }[] = [];
  const platform: BrowserNotificationPlatform = {
    permission: () => permission,
    request: async () => {
      requests++;
      permission = 'granted';
      return 'granted';
    },
    show(title, options, click, failed) {
      const entry = { title, options, click, failed, closed: false };
      shown.push(entry);
      return {
        close: () => {
          entry.closed = true;
        },
      };
    },
    focus: () => {
      focuses++;
    },
  };
  const make = (target = 'local') =>
    new BrowserSessionNotifications(
      'https://phone.example',
      target,
      storage,
      (id) => opened.push(id),
      () => {},
      platform,
    );
  return {
    values,
    storage,
    platform,
    shown,
    opened,
    make,
    requests: () => requests,
    focuses: () => focuses,
    permission: (value: BrowserNotificationPermission) => {
      permission = value;
    },
  };
}
const event = (seq: number, event: GatewayEvent, epoch = 'epoch'): EventEnvelope => ({
  type: 'event',
  epoch,
  seq,
  event,
});
const complete = (seq: number, turnId = `turn-${seq}`, threadId = 'thread') =>
  event(seq, { type: 'turn.completed', threadId, turnId, status: 'completed' });
const question = (seq: number, id = 'question-item') =>
  event(seq, {
    type: 'item.updated',
    threadId: 'thread',
    item: {
      id,
      turnId: 'turn',
      type: 'agentMessage',
      role: 'assistant',
      text: 'secret body',
      questions: [{ id: 'question', question: 'secret question /private/work' }],
    },
  });
const snapshot = (seq = 10): ThreadSnapshot => ({
  thread: {
    id: 'thread',
    title: '测试会话',
    cwd: '/private/work',
    preview: 'private preview',
    updatedAt: 1,
    status: 'active',
  },
  items: [],
  pendingRequests: [],
  nextCursor: null,
  eventCursor: { epoch: 'epoch', seq },
});

test('notifications require an explicit enable gesture and never replay events received while disabled', async () => {
  const f = fixture();
  const notifications = f.make();
  notifications.observe(complete(1));
  assert.equal(f.requests(), 0);
  assert.equal(f.shown.length, 0);
  await notifications.enable();
  assert.equal(f.requests(), 1);
  assert.equal(notifications.state().enabled, true);
  notifications.observe(complete(2, 'turn-1'));
  assert.equal(f.shown.length, 0);
  notifications.seed(snapshot(2));
  notifications.observe(complete(3));
  assert.equal(f.shown.length, 1);
  assert.match(f.shown[0]!.title, /测试会话.*回复完成/);
  assert.equal(
    f.shown[0]!.options.silent,
    undefined,
    'Use system sound settings, not a custom sound bypass',
  );
  assert.doesNotMatch(JSON.stringify(f.shown), /private|secret/);
  f.shown[0]!.click();
  assert.deepEqual(f.opened, ['thread']);
  assert.equal(f.focuses(), 1);
});

test('history, reconnect and reopening deduplicate notifications while targets remain independent', async () => {
  const f = fixture();
  const notifications = f.make();
  await notifications.enable();
  const history = snapshot(10);
  const q = question(11);
  assert.equal(q.event.type, 'item.updated');
  if (q.event.type === 'item.updated') history.items = [q.event.item];
  notifications.seed(history);
  notifications.observe(q);
  notifications.observe(complete(12, 'finished'));
  assert.equal(f.shown.length, 1);
  notifications.deactivate();
  assert.equal(f.shown[0]!.closed, true);
  const reopened = f.make();
  reopened.observe({ ...complete(1, 'finished'), epoch: 'reconnected' });
  assert.equal(f.shown.length, 1);
  const remote = f.make('dsw');
  assert.equal(remote.state().enabled, false);
  await remote.enable();
  remote.observe(complete(1, 'finished'));
  assert.equal(f.shown.length, 2);
  assert.notEqual(
    notificationStorageKey('https://phone.example', 'local'),
    notificationStorageKey('https://other.example', 'local'),
  );
});

test('initial subscription buffers replayed questions until history is seeded and suppresses unverifiable failed reads', async () => {
  const f = fixture();
  const notifications = f.make();
  await notifications.enable();
  notifications.beginSnapshot('thread');
  notifications.observe(question(9, 'historical'));
  notifications.observe(question(11, 'new'));
  notifications.observe(event(12, { type: 'thread.changed', thread: snapshot().thread }));
  assert.equal(f.shown.length, 0);
  notifications.seed(snapshot(10));
  assert.equal(f.shown.length, 1);
  assert.match(f.shown[0]!.title, /等待回答/);
  assert.doesNotMatch(JSON.stringify(f.shown), /secret|private/);
  const failed = f.make('failed-read');
  await failed.enable();
  failed.beginSnapshot('thread');
  failed.observe(question(12, 'unknown-age'));
  failed.snapshotFailed('thread');
  failed.observe(question(13, 'unknown-age'));
  assert.equal(f.shown.length, 1);
});

test('ignored async questions stay quiet while remaining questions still notify, and storage failures retain in-memory deduplication', async () => {
  const f = fixture();
  const notifications = f.make();
  await notifications.enable();
  notifications.setIgnoredQuestions([{ threadId: 'thread', questionId: 'question' }]);
  notifications.observe(question(1, 'ignored'));
  assert.equal(f.shown.length, 0);
  notifications.setIgnoredQuestions([]);
  notifications.observe(question(2, 'ignored'));
  assert.equal(f.shown.length, 0, 'Restoring an old question does not replay a notification');
  f.storage.setItem = () => {
    throw new Error('storage denied');
  };
  notifications.observe(question(3, 'new'));
  notifications.observe(question(4, 'new'));
  assert.equal(f.shown.length, 1);
  assert.match(notifications.state().error, /未能保存通知记录/);
});

test('enabling during an initial history read never publishes a buffered question received while disabled', async () => {
  const f = fixture();
  const notifications = f.make();
  notifications.beginSnapshot('thread');
  notifications.observe(question(11));
  await notifications.enable();
  notifications.seed(snapshot(10));
  notifications.observe(question(12));
  assert.equal(f.shown.length, 0);
});

test('late notification permission and clicks cannot revive an old target or logged-out session', async () => {
  const f = fixture();
  let resolvePermission!: (value: NotificationPermission) => void;
  f.platform.request = () =>
    new Promise((resolve) => {
      resolvePermission = resolve;
    });
  const notifications = f.make();
  const enabling = notifications.enable();
  notifications.deactivate();
  resolvePermission('granted');
  await enabling;
  assert.equal(notifications.state().enabled, false);
  assert.equal(f.values.get(notificationStorageKey('https://phone.example', 'local')), undefined);
  notifications.activate();
  f.permission('granted');
  await notifications.enable();
  notifications.observe(complete(1));
  notifications.deactivate();
  f.shown[0]!.click();
  assert.equal(f.opened.length, 0);
  assert.equal(f.focuses(), 0);
  notifications.activate();
  f.shown[0]!.click();
  assert.equal(
    f.opened.length,
    0,
    'Re-pairing must not activate a notification from the previous authorization',
  );
});

test('opening a visible focused conversation clears only that conversation in its target', async () => {
  const f = fixture();
  const local = f.make();
  const remote = f.make('dsw');
  await local.enable();
  await remote.enable();
  local.observe(complete(1));
  local.observe(complete(2, 'other-turn', 'other-thread'));
  remote.observe(complete(1));
  local.setView({ threadId: 'thread', visible: true, focused: true });
  assert.deepEqual(
    f.shown.map((entry) => entry.closed),
    [true, false, false],
  );
  local.observe(complete(3));
  assert.equal(f.shown.length, 3, 'The currently read conversation stays quiet');
  local.observe(complete(4, 'another-turn', 'other-thread'));
  remote.observe(complete(2));
  assert.equal(f.shown.length, 5, 'Other conversations and targets continue notifying');
});

for (const metadata of [{ isSubagent: true }, { source: 'subAgent' }]) {
  for (const delivery of ['snapshot', 'thread.changed'] as const) {
    test(`${delivery} removes existing child notifications using ${Object.keys(metadata)[0]}`, async () => {
      const f = fixture();
      const local = f.make();
      const remote = f.make('dsw');
      await local.enable();
      await remote.enable();
      local.observe(complete(1));
      local.observe(complete(2, 'other-turn', 'other-thread'));
      remote.observe(complete(1));
      const child = snapshot(2);
      Object.assign(child.thread, metadata);
      if (delivery === 'snapshot') local.seed(child);
      else local.observe(event(3, { type: 'thread.changed', thread: child.thread }));
      assert.deepEqual(
        f.shown.map((entry) => entry.closed),
        [true, false, false],
      );
      local.observe(complete(4));
      assert.equal(f.shown.length, 3, 'Known child conversations remain silent');
      local.observe(complete(5, 'new-main-turn', 'other-thread'));
      remote.observe(complete(2));
      assert.equal(f.shown.length, 5, 'Other conversations and targets remain unaffected');
    });
  }
}

test('background, unfocused and hidden chat views still notify, then clear on return', async () => {
  const f = fixture();
  const notifications = f.make();
  await notifications.enable();
  notifications.setView({ threadId: 'thread', visible: false, focused: false });
  notifications.observe(complete(1));
  notifications.setView({ threadId: 'thread', visible: true, focused: false });
  assert.equal(f.shown[0]!.closed, false);
  notifications.observe(complete(2));
  notifications.setView({ visible: true, focused: true });
  notifications.observe(complete(3));
  assert.equal(f.shown.length, 3, 'The mobile conversation list is not a viewed chat');
  notifications.setView({ threadId: 'thread', visible: true, focused: true });
  assert.ok(f.shown.every((entry) => entry.closed));
  notifications.observe(complete(4));
  assert.equal(f.shown.length, 3);
  notifications.setView({ threadId: 'thread', visible: false, focused: false });
  notifications.observe(complete(5));
  assert.equal(f.shown.length, 4);
  notifications.deactivate();
  notifications.setView({ threadId: 'thread', visible: true, focused: true });
  notifications.activate();
  notifications.observe(complete(6));
  assert.equal(f.shown.length, 5, 'A stale view callback cannot survive deactivation');
});

test('clicking a notification clears every reminder for that conversation only', async () => {
  const f = fixture();
  const notifications = f.make();
  await notifications.enable();
  notifications.observe(complete(1));
  notifications.observe(question(2));
  notifications.observe(complete(3, 'other-turn', 'other-thread'));
  f.shown[0]!.click();
  assert.deepEqual(
    f.shown.map((entry) => entry.closed),
    [true, true, false],
  );
  assert.deepEqual(f.opened, ['thread']);
  assert.equal(f.focuses(), 1);
});

test('viewed buffered questions remain quiet after leaving the chat before a delayed snapshot', async () => {
  const f = fixture();
  const notifications = f.make();
  await notifications.enable();
  notifications.beginSnapshot('thread');
  notifications.observe(question(11, 'before-open'));
  notifications.setView({ threadId: 'thread', visible: true, focused: true });
  notifications.observe(question(12, 'while-open'));
  notifications.setView({ visible: false, focused: false });
  notifications.seed(snapshot(10));
  assert.equal(f.shown.length, 0);
  notifications.observe(question(13, 'while-open'));
  assert.equal(f.shown.length, 0, 'Already viewed events remain deduplicated');
  notifications.observe(question(14, 'after-leaving'));
  assert.equal(f.shown.length, 1);
});

test('unsupported, denied and failed browser notifications are explicit and never repeatedly request permission', async () => {
  const f = fixture();
  const notifications = f.make();
  f.permission('unsupported');
  await notifications.enable();
  assert.match(notifications.state().error, /不支持/);
  f.permission('denied');
  await notifications.enable();
  assert.equal(f.requests(), 0);
  assert.equal(notifications.state().enabled, false);
  f.permission('granted');
  await notifications.enable();
  f.platform.show = () => {
    throw new TypeError('mobile notification constructor unavailable');
  };
  notifications.observe(complete(1));
  assert.match(notifications.state().error, /原生 App/);
  assert.equal(f.requests(), 0);
  notifications.disable();
  assert.equal(notifications.state().enabled, false);
});

test('settings describe actual browser permission and foreground limitations without claiming push delivery', () => {
  const render = (permission: BrowserNotificationPermission, enabled = false) =>
    renderToStaticMarkup(
      createElement(NotificationSettings, {
        state: { permission, enabled, requesting: false, error: '' },
        enable() {},
        disable() {},
      }),
    );
  assert.match(render('default'), /开启提醒/);
  assert.match(render('granted', true), /关闭提醒/);
  assert.match(render('denied'), /已阻止/);
  assert.match(render('unsupported'), /disabled/);
  assert.match(render('granted', true), /网页须保持运行与连接/);
  assert.match(render('granted', true), /声音和振动遵循浏览器及系统设置/);
});
