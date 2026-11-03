import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import type { EventEnvelope, ThreadSnapshot } from '../shared/protocol';

interface Destination {
  serverId: string;
  targetId: string;
  threadId: string;
}
interface NativeNotifications {
  enabled: boolean;
  authorized: boolean;
  ready: boolean;
  message: string;
  publications: Promise<void>;
  writes: Promise<void>;
  initialize(context: object): Promise<void>;
  enable(): Promise<void>;
  disable(): Promise<void>;
  seed(scope: string, snapshot: ThreadSnapshot): void;
  observe(
    scope: string,
    event: EventEnvelope,
    destination: Destination,
    title: string,
    current: () => boolean,
    replay?: boolean,
  ): void;
  test(destination: Destination): Promise<void>;
  clearThread(destination: Destination): Promise<void>;
}
interface NativeModule {
  SessionNotifications: new () => NativeNotifications;
  captureNotificationWant(want: object): void;
  takeNotificationDestination(): Destination | undefined;
}
const destination: Destination = { serverId: 'server', targetId: 'remote', threadId: 'thread' };
const scope = JSON.stringify(['server', 'remote']);
const completed = (seq: number, turnId = `turn-${seq}`): EventEnvelope => ({
  type: 'event',
  epoch: 'epoch',
  seq,
  event: { type: 'turn.completed', threadId: 'thread', turnId, status: 'completed' },
});

function fixture(storage = new Map<string, unknown>()) {
  const published: Record<string, any>[] = [];
  const agents: Record<string, any>[] = [];
  const canceled: number[] = [];
  const slots: number[] = [];
  let authorized = false;
  let requests = 0;
  let writes = 0;
  let getAgent = async (value: Record<string, any>): Promise<object> => value;
  let publish = async (_value: Record<string, any>): Promise<void> => {};
  let cancel = async (_id: number): Promise<void> => {};
  const kits = new Map<string, object>([
    [
      '@kit.ArkData',
      {
        preferences: {
          getPreferences: async () => ({
            get: async (key: string, fallback: unknown) => storage.get(key) ?? fallback,
            put: async (key: string, value: unknown) => {
              storage.set(key, value);
              writes++;
            },
            flush: async () => {},
          }),
        },
      },
    ],
    [
      '@kit.NotificationKit',
      {
        notificationManager: {
          isNotificationEnabled: async () => authorized,
          requestEnableNotification: async () => {
            requests++;
            authorized = true;
          },
          openNotificationSettings: async () => {},
          addSlot: async (slot: number) => {
            slots.push(slot);
          },
          publish: async (value: Record<string, any>) => {
            await publish(value);
            published.push(value);
          },
          cancel: async (id: number) => {
            await cancel(id);
            canceled.push(id);
          },
          SlotType: { SERVICE_INFORMATION: 2 },
          ContentType: { NOTIFICATION_CONTENT_BASIC_TEXT: 0 },
        },
      },
    ],
    [
      '@kit.AbilityKit',
      {
        wantAgent: {
          getWantAgent: async (value: Record<string, any>) => {
            agents.push(value);
            return getAgent(value);
          },
          OperationType: { START_ABILITY: 1 },
          WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 },
        },
      },
    ],
  ]);
  const cache = new Map<string, object>();
  function load(file: string): object {
    const hit = cache.get(file);
    if (hit) return hit;
    const exports = {};
    cache.set(file, exports);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    new Function('exports', 'require', code)(exports, (name: string) => {
      const kit = kits.get(name);
      if (kit) return kit;
      if (name.startsWith('.')) return load(resolve(dirname(file), `${name}.ets`));
      throw new Error(`Unexpected kit: ${name}`);
    });
    return exports;
  }
  const module = load(
    resolve('harmony/entry/src/main/ets/transport/SessionNotifications.ets'),
  ) as NativeModule;
  const controller = new module.SessionNotifications();
  const initialize = () =>
    controller.initialize({ abilityInfo: { bundleName: 'com.example.phone' } });
  const drain = async () => {
    await controller.publications;
    await controller.writes;
  };
  return {
    module,
    controller,
    initialize,
    drain,
    published,
    agents,
    canceled,
    slots,
    storage,
    requests: () => requests,
    writes: () => writes,
    setAuthorized(value: boolean) {
      authorized = value;
    },
    setGetAgent(value: typeof getAgent) {
      getAgent = value;
    },
    setPublish(value: typeof publish) {
      publish = value;
    },
    setCancel(value: typeof cancel) {
      cancel = value;
    },
  };
}

test('native notifications request permission only explicitly and use the system high-priority channel and opaque routing', async () => {
  const f = fixture();
  await f.initialize();
  assert.equal(f.requests(), 0);
  assert.equal(f.controller.authorized, false);
  await f.controller.enable();
  assert.equal(f.requests(), 1);
  f.controller.observe(scope, completed(1), destination, 'Session title', () => true);
  await f.drain();
  assert.deepEqual(f.slots, [2]);
  assert.equal(f.published.length, 1);
  const request = f.published[0]!;
  assert.equal(request.notificationSlotType, 2);
  assert.equal(request.isAlertOnce, false);
  assert.equal(request.tapDismissed, true);
  assert.equal(request.content.normal.title, 'Codex 回复已完成');
  assert.equal(request.sound, undefined, 'Do not override the user ringtone');
  assert.equal(request.bypassDnd, undefined);
  assert.deepEqual(f.agents[0]!.wants[0].parameters, {
    codexNotificationServer: 'server',
    codexNotificationTarget: 'remote',
    codexNotificationThread: 'thread',
  });
  assert.ok(!JSON.stringify(request).includes('cookie'));
});

test('native notifications persist deduplication across restart, do not replay while disabled, and avoid token-by-token preference writes', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  f.controller.observe(scope, completed(1), destination, '', () => true);
  await f.drain();
  await f.controller.disable();
  f.controller.observe(scope, completed(2), destination, '', () => true);
  await f.drain();
  await f.controller.enable();
  f.controller.observe(scope, completed(3, 'turn-2'), destination, '', () => true);
  await f.drain();
  assert.equal(f.published.length, 1);
  const writes = f.writes();
  for (let seq = 4; seq < 104; seq++)
    f.controller.observe(
      scope,
      {
        type: 'event',
        epoch: 'epoch',
        seq,
        event: {
          type: 'item.delta',
          threadId: 'thread',
          itemId: 'item',
          turnId: 'turn',
          delta: 'token',
        },
      },
      destination,
      '',
      () => true,
    );
  await f.drain();
  assert.equal(f.writes(), writes);
  const restarted = fixture(f.storage);
  restarted.setAuthorized(true);
  await restarted.initialize();
  restarted.controller.observe(
    scope,
    { ...completed(1), epoch: 'reconnected' },
    destination,
    '',
    () => true,
  );
  await restarted.drain();
  assert.equal(restarted.published.length, 0);
});

test('native history seeding suppresses replay while fresh question alerts contain no question body', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  const question = {
    id: 'old',
    threadId: 'thread',
    kind: 'userInput' as const,
    title: 'secret question',
    detail: 'private details',
  };
  f.controller.seed(scope, {
    thread: { id: 'thread', title: 'T', preview: '', cwd: '/secret', updatedAt: 1, status: 'idle' },
    items: [],
    pendingRequests: [question],
    nextCursor: null,
    eventCursor: { epoch: 'epoch', seq: 5 },
  });
  f.controller.observe(
    scope,
    {
      type: 'event',
      epoch: 'epoch',
      seq: 6,
      event: { type: 'request.pending', request: question },
    },
    destination,
    '',
    () => true,
  );
  f.controller.observe(
    scope,
    {
      type: 'event',
      epoch: 'epoch',
      seq: 7,
      event: { type: 'request.pending', request: { ...question, id: 'new' } },
    },
    destination,
    '',
    () => true,
  );
  await f.drain();
  assert.equal(f.published.length, 1);
  assert.equal(f.published[0]!.content.normal.title, 'Codex 需要你的回答');
  assert.ok(!JSON.stringify(f.published).includes('secret'));
  assert.ok(!JSON.stringify(f.published).includes('private details'));
});

test('native pending notification creation is canceled when its connection is left before the system agent resolves', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  let resolveAgent!: (value: object) => void;
  f.setGetAgent(
    () =>
      new Promise((resolve) => {
        resolveAgent = resolve;
      }),
  );
  let current = true;
  f.controller.observe(scope, completed(1), destination, '', () => current);
  while (!resolveAgent) await new Promise<void>((resolve) => setImmediate(resolve));
  current = false;
  resolveAgent({});
  await f.drain();
  assert.equal(f.published.length, 0);
});

test('native notifications reuse thread/category IDs and retain at most twenty notification entries', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  f.controller.observe(scope, completed(1), destination, '', () => true);
  f.controller.observe(scope, completed(2), destination, '', () => true);
  await f.drain();
  assert.equal(f.published[0]!.id, f.published[1]!.id);
  assert.notEqual(f.published[0]!.appMessageId, f.published[1]!.appMessageId);
  for (let index = 3; index < 26; index++) {
    const event = completed(index);
    if (event.event.type === 'turn.completed') event.event.threadId = `thread-${index}`;
    f.controller.observe(
      scope,
      event,
      { ...destination, threadId: `thread-${index}` },
      '',
      () => true,
    );
  }
  await f.drain();
  const registry = JSON.parse(String(f.storage.get('reminders.registry')));
  assert.equal(registry.entries.length, 20);
  assert.equal(f.canceled.length, 4);
});

test('native notification launch route is consumed once and rejects missing or oversized opaque IDs', () => {
  const f = fixture();
  for (const parameters of [
    {},
    { codexNotificationServer: 's', codexNotificationTarget: 3, codexNotificationThread: 't' },
    {
      codexNotificationServer: 's'.repeat(257),
      codexNotificationTarget: 't',
      codexNotificationThread: 't',
    },
  ]) {
    f.module.captureNotificationWant({ parameters });
    assert.equal(f.module.takeNotificationDestination(), undefined);
  }
  f.module.captureNotificationWant({
    parameters: {
      codexNotificationServer: 'server',
      codexNotificationTarget: 'remote',
      codexNotificationThread: 'thread',
      ignoredUrl: 'https://evil.invalid',
    },
  });
  assert.deepEqual(f.module.takeNotificationDestination(), destination);
  assert.equal(f.module.takeNotificationDestination(), undefined);
});

test('opening a thread clears all its persisted notification categories without touching other routes', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  f.controller.observe(scope, completed(1), destination, '', () => true);
  for (const [index, kind] of (['userInput', 'command'] as const).entries()) {
    f.controller.observe(
      scope,
      {
        type: 'event',
        epoch: 'epoch',
        seq: index + 2,
        event: {
          type: 'request.pending',
          request: { id: kind, threadId: 'thread', kind, title: '', detail: '' },
        },
      },
      destination,
      '',
      () => true,
    );
  }
  await f.controller.test(destination);
  const clearedIds = f.published.map((request) => request.id);
  assert.equal(clearedIds.length, 4);
  for (const route of [
    { ...destination, serverId: 'other-server' },
    { ...destination, targetId: 'other-target' },
    { ...destination, threadId: 'other-thread' },
  ]) {
    f.controller.observe(
      JSON.stringify([route.serverId, route.targetId]),
      {
        ...completed(10),
        event: {
          type: 'turn.completed',
          threadId: route.threadId,
          turnId: 'other',
          status: 'completed',
        },
      },
      route,
      '',
      () => true,
    );
  }
  await f.drain();
  const restarted = fixture(f.storage);
  restarted.setAuthorized(true);
  await restarted.initialize();
  await restarted.controller.clearThread(destination);
  assert.deepEqual(restarted.canceled, clearedIds);
  assert.equal(JSON.parse(String(f.storage.get('reminders.registry'))).entries.length, 3);
  restarted.controller.observe(
    scope,
    { ...completed(20, 'turn-1'), epoch: 'restarted' },
    destination,
    '',
    () => true,
  );
  await restarted.drain();
  assert.equal(
    restarted.published.length,
    0,
    'Clearing a notification does not forget deduplication',
  );
});

test('opening cancels queued and preparing publications even if the user immediately leaves again', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  let resolveAgent!: (value: object) => void;
  f.setGetAgent(
    () =>
      new Promise((resolve) => {
        resolveAgent = resolve;
      }),
  );
  f.controller.observe(scope, completed(1), destination, '', () => true);
  f.controller.observe(scope, completed(2), destination, '', () => true);
  f.controller.observe(
    scope,
    {
      ...completed(3),
      event: {
        type: 'turn.completed',
        threadId: 'other-thread',
        turnId: 'other',
        status: 'completed',
      },
    },
    { ...destination, threadId: 'other-thread' },
    '',
    () => true,
  );
  while (!resolveAgent) await new Promise<void>((resolve) => setImmediate(resolve));
  const clearing = f.controller.clearThread(destination);
  f.setGetAgent(async (value) => value);
  resolveAgent({});
  await clearing;
  await f.drain();
  assert.equal(f.published.length, 1);
  assert.equal(
    f.agents.length,
    2,
    'The second target publication is canceled before preparing a WantAgent',
  );
  assert.equal(f.agents[1]!.wants[0].parameters.codexNotificationThread, 'other-thread');
});

test('clearing waits for an in-flight OS publish before canceling and persists its ID before publish', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  let finishPublish!: () => void;
  f.setPublish(
    () =>
      new Promise<void>((resolve) => {
        finishPublish = resolve;
      }),
  );
  f.controller.observe(scope, completed(1), destination, '', () => true);
  while (!finishPublish) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(JSON.parse(String(f.storage.get('reminders.registry'))).entries.length, 1);
  let cleared = false;
  const clearing = f.controller.clearThread(destination).then(() => {
    cleared = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cleared, false);
  assert.deepEqual(f.canceled, []);
  finishPublish();
  await clearing;
  assert.deepEqual(f.canceled, [f.published[0]!.id]);
  assert.equal(JSON.parse(String(f.storage.get('reminders.registry'))).entries.length, 0);
});

test('failed notification cancellation retains the persisted route for a later retry', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  f.controller.observe(scope, completed(1), destination, '', () => true);
  await f.drain();
  f.setCancel(async () => {
    throw new Error('temporarily unavailable');
  });
  await f.controller.clearThread(destination);
  assert.equal(JSON.parse(String(f.storage.get('reminders.registry'))).entries.length, 1);
  assert.match(f.controller.message, /重试/);
  f.setCancel(async () => {});
  await f.controller.clearThread(destination);
  assert.deepEqual(f.canceled, [f.published[0]!.id]);
  assert.equal(JSON.parse(String(f.storage.get('reminders.registry'))).entries.length, 0);
});

test('an already dismissed system notification is removed from the persisted registry without an error', async () => {
  const f = fixture();
  await f.initialize();
  await f.controller.enable();
  f.controller.observe(scope, completed(1), destination, '', () => true);
  await f.drain();
  f.setCancel(async () => {
    throw Object.assign(new Error('The notification does not exist.'), { code: 1600007 });
  });
  await f.controller.clearThread(destination);
  assert.equal(JSON.parse(String(f.storage.get('reminders.registry'))).entries.length, 0);
  assert.equal(f.controller.message, '');
});
