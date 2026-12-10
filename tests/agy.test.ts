import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgyAdapter } from '../server/agy.js';
import { AgySentMessageStore } from '../server/agy-sent-messages.js';
import { CodexError } from '../server/codex.js';
import type { AgyMessageTimeHistory } from '../server/agy-message-time-match.js';
import type { AcpTransport } from '../server/acp.js';
import type { GatewayEvent, RateLimitsSnapshot } from '../shared/protocol.js';

type Message = Record<string, any>;
const configOptions = () => [
  {
    id: 'model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-test',
    options: [
      { value: 'gemini-test', name: 'Gemini test' },
      { value: 'gemini-other', name: 'Gemini other' },
    ],
  },
  {
    id: 'thought_level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    id: 'mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
    ],
  },
];
class FakeAcp extends EventEmitter implements AcpTransport {
  sent: Message[] = [];
  closed = false;
  sessionId = 'saved';
  options = configOptions();
  history: Message[] = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '历史问题' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '历史回复' } },
  ];
  holdLoad = false;
  handler?: (message: Message) => boolean;
  async send(value: unknown): Promise<void> {
    if (this.closed) throw new Error('closed');
    const message = JSON.parse(JSON.stringify(value)) as Message;
    this.sent.push(message);
    if (this.handler?.(message)) return;
    queueMicrotask(() => {
      if (message.method === 'initialize')
        this.reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          agentInfo: { version: '1.5.26' },
        });
      if (message.method === 'session/list')
        this.reply(message.id, {
          sessions: [
            {
              sessionId: this.sessionId,
              cwd: '/project',
              title: '保存的会话',
              updatedAt: '2026-12-08T10:00:00Z',
            },
          ],
        });
      if (message.method === 'session/new')
        this.reply(message.id, { sessionId: 'created', configOptions: this.options });
      if (message.method === 'session/load' && !this.holdLoad) {
        for (const update of this.history) this.update(message.params.sessionId, update);
        this.reply(message.id, { configOptions: this.options });
      }
      if (message.method === 'session/set_config_option') {
        this.options = this.options.map((o) =>
          o.id === message.params.configId ? { ...o, currentValue: message.params.value } : o,
        );
        this.reply(message.id, { configOptions: this.options });
      }
    });
  }
  reply(id: string | number, result: unknown): void {
    this.emit('message', { jsonrpc: '2.0', id, result });
  }
  fail(id: string | number, code: number, message: string): void {
    this.emit('message', { jsonrpc: '2.0', id, error: { code, message } });
  }
  update(sessionId: string, update: Message): void {
    this.emit('message', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    });
  }
  request(id: number, method: string, params: Message): void {
    this.emit('message', { jsonrpc: '2.0', id, method, params });
  }
  close(): void {
    this.closed = true;
  }
  methods(method: string): Message[] {
    return this.sent.filter((m) => m.method === method);
  }
}
function fixture(
  t: test.TestContext,
  extra: Partial<ConstructorParameters<typeof AgyAdapter>[0]> = {},
) {
  const transport = new FakeAcp();
  const adapter = new AgyAdapter({
    command: 'agy',
    transportFactory: () => transport,
    reconnectDelayMs: 100_000,
    ...extra,
  });
  const events: GatewayEvent[] = [];
  adapter.on('event', (event) => events.push(event));
  t.after(() => adapter.close());
  return { adapter, transport, events };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const previewId = '00000000-0000-4000-8000-000000000001';

const recordedTimes = (
  messages: { type: 'userMessage' | 'agentMessage'; text: string }[],
): AgyMessageTimeHistory => ({
  complete: true,
  records: messages.map((message, stepIndex) => ({
    stepIndex,
    type: message.type,
    textSha256: createHash('sha256').update(message.text).digest('hex'),
    createdAt: 1_770_000_000_000 + stepIndex * 1000,
  })),
});

test('agy restores original historical times in the background without delaying snapshots or producing activity', async (t) => {
  let release!: (history: AgyMessageTimeHistory) => void;
  const pending = new Promise<AgyMessageTimeHistory>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const { adapter, events } = fixture(t, {
    loadMessageTimes: async () => {
      reads++;
      return pending;
    },
  });
  const snapshot = await adapter.snapshot('saved');
  assert.ok(snapshot.items.every((item) => item.createdAt === undefined));
  const eventStart = events.length;
  release(
    recordedTimes([
      { type: 'userMessage', text: '历史问题' },
      { type: 'agentMessage', text: '历史回复' },
    ]),
  );
  await tick();
  const updates = events.slice(eventStart).filter((event) => event.type === 'resync');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].type === 'resync' && updates[0].threadId, 'saved');
  assert.ok(!events.slice(eventStart).some((event) => event.type === 'item.updated'));
  assert.ok(updates.every((event) => event.notificationEligible === false));
  assert.ok(
    !events
      .slice(eventStart)
      .some((event) => event.type === 'thread.changed' || event.type === 'turn.completed'),
  );
  const refreshed = await adapter.snapshot('saved');
  assert.deepEqual(
    refreshed.items.map((item) => item.createdAt),
    [1_770_000_000_000, 1_770_000_001_000],
  );
  assert.equal(refreshed.thread.updatedAt, snapshot.thread.updatedAt);
  assert.ok(reads >= 1);
  await tick();
  assert.equal(events.slice(eventStart).filter((event) => event.type === 'resync').length, 1);
});

test("agy time enrichment requests one refresh without injecting another reader's older page or contextUser", async (t) => {
  let release!: (history: AgyMessageTimeHistory) => void;
  const { adapter, transport, events } = fixture(t, {
    loadMessageTimes: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  const messages = Array.from({ length: 121 }, (_, index) => ({
    type: (index % 2 ? 'agentMessage' : 'userMessage') as 'userMessage' | 'agentMessage',
    text: `message ${index}`,
  }));
  transport.history = messages.map((message) => ({
    sessionUpdate: message.type === 'userMessage' ? 'user_message_chunk' : 'agent_message_chunk',
    content: { type: 'text', text: message.text },
  }));
  const snapshot = await adapter.snapshot('saved');
  assert.ok(snapshot.nextCursor && snapshot.contextUser);
  const oldPage = await adapter.snapshot('saved', snapshot.nextCursor);
  assert.equal(oldPage.items.length, 41);
  const eventStart = events.length;
  release(recordedTimes(messages));
  await tick();
  const updates = events.slice(eventStart).filter((event) => event.type === 'item.updated');
  assert.equal(updates.length, 0);
  assert.equal(events.slice(eventStart).filter((event) => event.type === 'resync').length, 1);
  const earlier = await adapter.snapshot('saved', snapshot.nextCursor);
  assert.equal(earlier.items.length, 41);
  assert.ok(earlier.items.every((item) => item.createdAt !== undefined));
});

test('agy shares pending time reads but rejects their obsolete history after another reload', async (t) => {
  let release!: (history: AgyMessageTimeHistory) => void;
  let reads = 0;
  const pending = new Promise<AgyMessageTimeHistory>((resolve) => {
    release = resolve;
  });
  const { adapter, transport, events } = fixture(t, {
    loadMessageTimes: () => {
      reads++;
      return pending;
    },
  });
  await adapter.snapshot('saved');
  transport.history[0] = {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'edited history' },
  };
  const current = await adapter.refreshSnapshot('saved');
  assert.equal(reads, 1);
  const eventStart = events.length;
  release(
    recordedTimes([
      { type: 'userMessage', text: '历史问题' },
      { type: 'agentMessage', text: '历史回复' },
    ]),
  );
  await tick();
  assert.equal(
    events
      .slice(eventStart)
      .filter((event) => event.type === 'item.updated' || event.type === 'resync').length,
    0,
  );
  assert.ok(current.items.every((item) => item.createdAt === undefined));
});

test('agy bounds concurrent timestamp lookups and retries a skipped conversation on its next refresh', async (t) => {
  const ids = ['one', 'two', 'three', 'four', 'five'];
  const releases: (() => void)[] = [];
  const requested: string[] = [];
  const { adapter, transport } = fixture(t, {
    loadMessageTimes: (id) => {
      requested.push(id);
      return new Promise((resolve) => {
        releases.push(() => resolve({ complete: false, records: [] }));
      });
    },
  });
  transport.handler = (message) => {
    if (message.method !== 'session/list') return false;
    queueMicrotask(() =>
      transport.reply(message.id, {
        sessions: ids.map((sessionId) => ({ sessionId, title: sessionId, cwd: '/project' })),
      }),
    );
    return true;
  };
  await Promise.all(ids.map((id) => adapter.snapshot(id)));
  assert.equal(requested.length, 4);
  const skipped = ids.find((id) => !requested.includes(id))!;
  releases[0]();
  await tick();
  await adapter.snapshot(skipped);
  assert.equal(requested.length, 5);
  assert.equal(requested.at(-1), skipped);
  for (const release of releases) release();
  await tick();
});

test('agy metadata arriving after a new live message or close does not decorate an obsolete dialogue', async (t) => {
  for (const close of [false, true]) {
    let release!: (history: AgyMessageTimeHistory) => void;
    const { adapter, transport, events } = fixture(t, {
      loadMessageTimes: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    await adapter.snapshot('saved');
    if (close) adapter.close();
    else
      transport.update('saved', {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'newer question' },
      });
    const eventStart = events.length;
    release(
      recordedTimes([
        { type: 'userMessage', text: '历史问题' },
        { type: 'agentMessage', text: '历史回复' },
      ]),
    );
    await tick();
    assert.equal(
      events
        .slice(eventStart)
        .filter((event) => event.type === 'item.updated' || event.type === 'resync').length,
      0,
    );
  }
});

test('agy retains confirmed live message times across a complete identical replay despite generated IDs', async (t) => {
  const { adapter, transport, events } = fixture(t, {
    loadMessageTimes: async () => {
      throw new Error('offline metadata');
    },
  });
  await adapter.createThread({ cwd: '/project' });
  const sending = adapter.send({ threadId: 'created', text: 'hello' });
  await tick();
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'hello' },
  });
  await sending;
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'world' },
  });
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  const live = events
    .filter((event) => event.type === 'item.updated' && event.item.role)
    .map((event) => event.type === 'item.updated' && event.item);
  transport.history = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } },
  ];
  const refreshed = await adapter.refreshSnapshot('created');
  for (const item of refreshed.items) {
    const original = live.find(
      (value) => value && value.type === item.type && value.text === item.text,
    );
    assert.ok(original && original.createdAt);
    assert.equal(item.createdAt, original.createdAt);
  }
  await tick();
  assert.ok(adapter.connection.connected);
});

test('agy concurrent and successive listings reuse one catalog until its metadata validation interval', async (t) => {
  let now = 1_000;
  const { adapter, transport } = fixture(t, { now: () => now });
  transport.handler = (message) => message.method === 'session/list';
  const threads = adapter.listThreads(),
    workspaces = adapter.listWorkspaces(),
    health = adapter.listThreads({ includePreviews: false });
  await tick();
  assert.equal(transport.methods('session/list').length, 1);
  transport.reply(transport.methods('session/list')[0].id, {
    sessions: [{ sessionId: 'first', title: 'First', cwd: '/first' }],
    nextCursor: 'page-two',
  });
  await tick();
  assert.equal(transport.methods('session/list').length, 2);
  assert.deepEqual(transport.methods('session/list')[1].params, { cursor: 'page-two' });
  const late = adapter.listThreads({ cwd: '/second' });
  await tick();
  assert.equal(transport.methods('session/list').length, 2);
  transport.reply(transport.methods('session/list')[1].id, {
    sessions: [{ sessionId: 'second', title: 'Second', cwd: '/second' }],
  });
  const [listed, folders, checked, filtered] = await Promise.all([
    threads,
    workspaces,
    health,
    late,
  ]);
  assert.deepEqual(
    listed.data.map((thread) => thread.id),
    ['first', 'second'],
  );
  assert.equal(folders.length, 2);
  assert.deepEqual(checked, listed);
  assert.deepEqual(
    filtered.data.map((thread) => thread.id),
    ['second'],
  );
  assert.equal((await adapter.listThreads()).data.length, 2);
  now += 30_001;
  assert.equal((await adapter.listThreads({ indexed: true })).data.length, 2);
  assert.equal((await adapter.listWorkspaces(true)).length, 2);
  assert.equal(transport.methods('session/list').length, 2);
  const fresh = adapter.listThreads();
  await tick();
  assert.equal(transport.methods('session/list').length, 3);
  transport.reply(transport.methods('session/list')[2].id, { sessions: [] });
  assert.equal((await fresh).data.length, 0);
});

test('agy a shared catalog failure releases all callers and the next request retries', async (t) => {
  const { adapter, transport } = fixture(t);
  transport.handler = (message) => message.method === 'session/list';
  const first = adapter.listThreads(),
    second = adapter.listWorkspaces();
  const rejected = Promise.all([assert.rejects(first), assert.rejects(second)]);
  await tick();
  assert.equal(transport.methods('session/list').length, 1);
  transport.fail(transport.methods('session/list')[0].id, -32000, 'catalog unavailable');
  await rejected;
  const retry = adapter.listThreads();
  await tick();
  assert.equal(transport.methods('session/list').length, 2);
  transport.reply(transport.methods('session/list')[1].id, {
    sessions: [{ sessionId: 'recovered', title: 'Recovered', cwd: '/project' }],
  });
  assert.equal((await retry).data[0].id, 'recovered');
});

test('agy reconnect separates catalog flights and ignores old responses and cleanup', async (t) => {
  const first = new FakeAcp(),
    second = new FakeAcp();
  first.handler = second.handler = (message) => message.method === 'session/list';
  let connections = 0;
  const { adapter } = fixture(t, {
    transportFactory: () => (++connections === 1 ? first : second),
  });
  const original = adapter.listThreads();
  const rejected = assert.rejects(original);
  await tick();
  const originalId = first.methods('session/list')[0].id;
  first.emit('close', new Error('replaced'));
  const replacement = adapter.listThreads();
  await rejected;
  await tick();
  const shared = adapter.listWorkspaces();
  await tick();
  assert.equal(second.methods('session/list').length, 1);
  first.reply(originalId, { sessions: [{ sessionId: 'stale', title: 'Stale', cwd: '/stale' }] });
  second.reply(second.methods('session/list')[0].id, {
    sessions: [{ sessionId: 'current', title: 'Current', cwd: '/current' }],
  });
  assert.deepEqual(
    (await replacement).data.map((thread) => thread.id),
    ['current'],
  );
  assert.equal((await shared)[0].cwd, '/current');
  assert.equal(second.methods('session/list').length, 1);
});

test('agy list previews enrich in the background without loading history or changing title/recency', async (t) => {
  let release!: (previews: Record<string, string>) => void;
  let reads = 0;
  const gate = new Promise<Record<string, string>>((resolve) => {
    release = resolve;
  });
  const { adapter, transport, events } = fixture(t, {
    loadPreviews: async (ids) => {
      reads++;
      assert.deepEqual(ids, [previewId]);
      return gate;
    },
  });
  transport.sessionId = previewId;
  const first = await adapter.listThreads();
  assert.equal(first.data[0].preview, '');
  assert.equal(transport.methods('session/load').length, 0);
  release({ [previewId]: '  最后一条\n用户消息  ' });
  await tick();
  const next = await adapter.listThreads();
  assert.equal(next.data[0].preview, '最后一条 用户消息');
  assert.equal(next.data[0].title, first.data[0].title);
  assert.equal(next.data[0].updatedAt, first.data[0].updatedAt);
  assert.equal(reads, 1);
  assert.ok(
    events.some(
      (e) =>
        e.type === 'thread.changed' &&
        e.thread.preview === '最后一条 用户消息' &&
        e.notificationEligible === false,
    ),
  );
  transport.update(previewId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '最新助手回答' },
  });
  assert.equal((await adapter.listThreads()).data[0].preview, '最后一条 用户消息');
});

test('agy pending and rejected prompts keep the previous preview, and a confirmed user replaces it', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.subscribe('saved');
  assert.equal((await adapter.listThreads()).data[0].preview, '历史问题');
  const rejected = adapter.send({ threadId: 'saved', text: '尚未接收的消息' });
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, '历史问题');
  transport.fail(transport.methods('session/prompt')[0].id, -32602, 'not accepted');
  await rejected;
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, '历史问题');
  const accepted = adapter.send({ threadId: 'saved', text: '最终  用户\n提问' });
  await tick();
  transport.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '助手输出不能确认发送' },
  });
  assert.equal((await adapter.listThreads()).data[0].preview, '历史问题');
  transport.reply(transport.methods('session/prompt')[1].id, { stopReason: 'end_turn' });
  await accepted;
  assert.equal((await adapter.listThreads()).data[0].preview, '最终 用户 提问');
});

test('agy health checks can list catalog metadata without fetching previews', async (t) => {
  let reads = 0;
  const { adapter, transport } = fixture(t, {
    loadPreviews: async () => {
      reads++;
      return { [previewId]: '用户问题' };
    },
  });
  transport.sessionId = previewId;
  const health = await adapter.listThreads({ includePreviews: false });
  assert.equal(health.data.length, 1);
  assert.equal(health.data[0].preview, '');
  assert.equal(reads, 0);
  assert.equal(transport.methods('session/load').length, 0);
  await adapter.listThreads();
  await tick();
  assert.equal(reads, 1);
  assert.equal((await adapter.listThreads({ includePreviews: false })).data[0].preview, '用户问题');
  assert.equal(reads, 1);
});

test('agy preview batches skip unknown catalog IDs and list search continues to match titles only', async (t) => {
  const batches: string[][] = [];
  const { adapter, transport } = fixture(t, {
    loadPreviews: async (ids) => {
      batches.push(ids);
      return { [previewId]: 'preview-only-match' };
    },
  });
  transport.handler = (message) => {
    if (message.method !== 'session/list') return false;
    queueMicrotask(() =>
      transport.reply(message.id, {
        sessions: [
          { sessionId: 'unknown-layout', title: 'Other session' },
          { sessionId: previewId, title: 'Known session', cwd: '/cwd-only-match' },
        ],
      }),
    );
    return true;
  };
  assert.equal((await adapter.listThreads()).data.length, 2);
  await tick();
  assert.deepEqual(batches, [[previewId]]);
  assert.equal((await adapter.listThreads({ search: 'KNOWN session' })).data.length, 1);
  assert.equal((await adapter.listThreads({ search: 'preview-only-match' })).data.length, 0);
  assert.equal((await adapter.listThreads({ search: 'cwd-only-match' })).data.length, 0);
});

test('agy replay publishes only the final user preview and defeats a delayed disk preview', async (t) => {
  let release!: (previews: Record<string, string>) => void;
  const gate = new Promise<Record<string, string>>((resolve) => {
    release = resolve;
  });
  const { adapter, transport, events } = fixture(t, { loadPreviews: () => gate });
  transport.sessionId = previewId;
  await adapter.listThreads();
  transport.holdLoad = true;
  const loading = adapter.subscribe(previewId);
  await tick();
  transport.update(previewId, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: '第一条用户' },
  });
  transport.update(previewId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '助手' },
  });
  transport.update(previewId, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: '最后用户' },
  });
  assert.equal(events.filter((e) => e.type === 'thread.changed').length, 0);
  transport.reply(transport.methods('session/load')[0].id, { configOptions: configOptions() });
  assert.equal((await loading).thread.preview, '最后用户');
  release({ [previewId]: '迟到的旧缓存' });
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, '最后用户');
  const changes = events.filter((e) => e.type === 'thread.changed');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type === 'thread.changed' && changes[0].thread.preview, '最后用户');
});

test('agy external catalog updates invalidate previews and a failed read does not break listing', async (t) => {
  let stamp = '2026-12-08T10:00:00Z',
    text = '旧的最后提问',
    reads = 0;
  const { adapter, transport } = fixture(t, {
    catalogMaxAgeMs: 0,
    loadPreviews: async () => {
      reads++;
      if (reads === 3) throw new Error('private database detail');
      return { [previewId]: text };
    },
  });
  transport.handler = (message) => {
    if (message.method !== 'session/list') return false;
    queueMicrotask(() =>
      transport.reply(message.id, {
        sessions: [{ sessionId: previewId, cwd: '/project', title: 'title', updatedAt: stamp }],
      }),
    );
    return true;
  };
  await adapter.listThreads();
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, text);
  text = '外部客户端的新提问';
  stamp = '2026-12-09T10:00:00Z';
  await adapter.listThreads();
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, text);
  stamp = '2026-12-10T10:00:00Z';
  await adapter.listThreads();
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, text);
  assert.equal(adapter.connection.connected, true);
  assert.equal(reads, 3);
});

test('agy reconnect discards delayed preview data and permits a new independent read', async (t) => {
  const first = new FakeAcp(),
    second = new FakeAcp();
  first.sessionId = second.sessionId = previewId;
  let count = 0,
    reads = 0;
  let release!: (value: Record<string, string>) => void;
  const gate = new Promise<Record<string, string>>((resolve) => {
    release = resolve;
  });
  const { adapter, events } = fixture(t, {
    transportFactory: () => (++count === 1 ? first : second),
    loadPreviews: async () => (++reads === 1 ? gate : { [previewId]: '新连接的预览' }),
  });
  await adapter.listThreads();
  first.emit('close', new Error('connection replaced'));
  await adapter.listThreads();
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, '新连接的预览');
  release({ [previewId]: '旧连接迟到' });
  await tick();
  assert.equal((await adapter.listThreads()).data[0].preview, '新连接的预览');
  assert.equal(
    events.some((e) => e.type === 'thread.changed' && e.thread.preview === '旧连接迟到'),
    false,
  );
});

test('agy image-only confirmed messages use the same concise preview as stored history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-image-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'image.png');
  await writeFile(path, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  const { adapter, transport } = fixture(t);
  await adapter.subscribe('saved');
  const sending = adapter.send({ threadId: 'saved', text: '', imagePaths: [path] });
  await tick();
  await tick();
  while (!transport.methods('session/prompt').length) await tick();
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await sending;
  assert.equal((await adapter.listThreads()).data[0].preview, '[图片]');
});

const quota = (remainingPercent = 75): RateLimitsSnapshot => ({
  status: 'ready',
  updatedAt: Date.now(),
  buckets: [{ id: 'gemini-weekly', label: 'Gemini Models', weekly: { remainingPercent } }],
});

test('agy quotas warm without prompts, share reads, cache safely, and map newly loaded models', async (t) => {
  let reads = 0;
  const { adapter, transport, events } = fixture(t, {
    loadRateLimits: async () => {
      reads++;
      return quota();
    },
  });
  await adapter.connect();
  const [first, second] = await Promise.all([adapter.rateLimits(), adapter.rateLimits()]);
  assert.equal(reads, 1);
  assert.equal(first.status, 'ready');
  first.buckets[0].weekly!.remainingPercent = 1;
  assert.equal(second.buckets[0].weekly?.remainingPercent, 75);
  assert.equal((await adapter.rateLimits()).buckets[0].weekly?.remainingPercent, 75);
  assert.equal(transport.methods('session/new').length, 0);
  assert.equal(transport.methods('session/prompt').length, 0);
  await adapter.subscribe('saved');
  await tick();
  assert.equal(reads, 1);
  const latest = events.filter((e) => e.type === 'rateLimits.updated').at(-1);
  assert.equal(
    latest?.type === 'rateLimits.updated' &&
      latest.rateLimits.buckets.find((b) => b.model === 'gemini-test')?.weekly?.remainingPercent,
    75,
  );
});

test('agy never runs the usage subcommand for an old or unrecognized CLI version', async (t) => {
  for (const version of ['1.5.21', 'unknown', '']) {
    let reads = 0;
    const { adapter, transport } = fixture(t, {
      loadRateLimits: async () => {
        reads++;
        return quota();
      },
    });
    transport.handler = (message) => {
      if (message.method !== 'initialize') return false;
      queueMicrotask(() =>
        transport.reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { version },
        }),
      );
      return true;
    };
    await adapter.connect();
    const result = await adapter.rateLimits();
    assert.equal(result.status, 'unavailable');
    assert.match(result.message!, /v1.5.22/);
    assert.equal(reads, 0);
    assert.equal(transport.methods('session/prompt').length, 0);
  }
});

test('agy slow quota queries finish HTTP early and later push the result without another request', async (t) => {
  let resolve!: (value: RateLimitsSnapshot) => void;
  let reads = 0;
  const gate = new Promise<RateLimitsSnapshot>((r) => {
    resolve = r;
  });
  const { adapter, events } = fixture(t, {
    loadRateLimits: () => {
      reads++;
      return gate;
    },
    rateLimitWaitMs: 5,
  });
  await adapter.connect();
  const [early] = await Promise.all([adapter.rateLimits(), delay(15)]);
  assert.equal(early.status, 'unavailable');
  assert.match(early.message!, /正在读取/);
  assert.equal(reads, 1);
  resolve(quota(31));
  await tick();
  const updated = events.find(
    (e) => e.type === 'rateLimits.updated' && e.rateLimits.status === 'ready',
  );
  assert.equal(
    updated?.type === 'rateLimits.updated' &&
      updated.rateLimits.buckets[0].weekly?.remainingPercent,
    31,
  );
  assert.equal((await adapter.rateLimits()).status, 'ready');
  assert.equal(reads, 1);
});

test('agy quota failure never exposes diagnostics or breaks ACP, and can recover after the cache expires', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let reads = 0;
  const { adapter } = fixture(t, {
    loadRateLimits: async () => {
      if (++reads === 1) throw new Error('private-token remote account info');
      return quota(60);
    },
  });
  await adapter.connect();
  const failed = await adapter.rateLimits();
  assert.equal(failed.status, 'unavailable');
  assert.deepEqual(failed.buckets, []);
  assert.doesNotMatch(JSON.stringify(failed), /private-token|remote account info/);
  assert.equal(adapter.connection.connected, true);
  await adapter.rateLimits();
  assert.equal(reads, 1);
  t.mock.timers.tick(30_001);
  const recovered = await adapter.rateLimits();
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.buckets[0].weekly?.remainingPercent, 60);
  assert.equal(reads, 2);
});

test('agy quota windows refresh at reset even inside the normal cache lifetime', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let reads = 0;
  const { adapter } = fixture(t, {
    loadRateLimits: async () => {
      const result = quota(++reads === 1 ? 5 : 100);
      result.buckets[0].weekly!.resetsAt = Date.now() + 1000;
      return result;
    },
  });
  await adapter.connect();
  assert.equal((await adapter.rateLimits()).buckets[0].weekly?.remainingPercent, 5);
  t.mock.timers.tick(1001);
  assert.equal((await adapter.rateLimits()).buckets[0].weekly?.remainingPercent, 100);
  assert.equal(reads, 2);
});

test('agy late quota results cannot overwrite a replacement connection or send stale events', async (t) => {
  const transports = [new FakeAcp(), new FakeAcp()];
  let connections = 0,
    reads = 0;
  let release!: (value: RateLimitsSnapshot) => void;
  const first = new Promise<RateLimitsSnapshot>((r) => {
    release = r;
  });
  const { adapter, events } = fixture(t, {
    transportFactory: () => transports[connections++],
    loadRateLimits: () => (++reads === 1 ? first : Promise.resolve(quota(99))),
  });
  await adapter.connect();
  const stale = adapter.rateLimits();
  adapter.close();
  await adapter.connect();
  assert.equal((await adapter.rateLimits()).buckets[0].weekly?.remainingPercent, 99);
  const count = events.filter((e) => e.type === 'rateLimits.updated').length;
  release(quota(1));
  assert.equal((await stale).status, 'unavailable');
  assert.equal(events.filter((e) => e.type === 'rateLimits.updated').length, count);
  assert.equal((await adapter.rateLimits()).buckets[0].weekly?.remainingPercent, 99);
});

test('agy handshake and catalog preserve provider identity without inventing shared ownership or quota', async (t) => {
  const { adapter } = fixture(t);
  const list = await adapter.listThreads();
  assert.equal(adapter.connection.serverVersion, '1.5.26');
  assert.equal(adapter.connection.sharedBackend, false);
  assert.equal(adapter.capabilities.images, true);
  assert.equal(list.data[0].source, 'antigravity');
  assert.equal(list.data[0].cwd, '/project');
  assert.equal((await adapter.listWorkspaces())[0].visibilityThreads?.length, 1);
  assert.equal((await adapter.rateLimits()).status, 'unavailable');
  assert.equal((await adapter.permissionOptions('saved')).status, 'unavailable');
});

test('agy simultaneous snapshot and subscribe share load; replay never sends notifications', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.listThreads();
  const [snapshot, editable] = await Promise.all([
    adapter.snapshot('saved'),
    adapter.subscribe('saved'),
  ]);
  assert.equal(transport.methods('session/load').length, 1);
  assert.equal(snapshot.items.length, 2);
  assert.equal(editable.readOnly, false);
  assert.equal(events.filter((e) => e.type === 'item.updated').length, 0);
  assert.deepEqual(editable.settings, { model: 'gemini-test', effort: 'high', mode: 'default' });
});

test('agy explicit full recovery rereads external changes and invalidates old history cursors', async (t) => {
  const { adapter, transport } = fixture(t);
  transport.history = Array.from({ length: 100 }, (_, n) => ({
    sessionUpdate: n % 2 ? 'agent_message_chunk' : 'user_message_chunk',
    content: { type: 'text', text: `old ${n}` },
  }));
  const first = await adapter.subscribe('saved');
  assert.equal(first.items.length, 80);
  assert.ok(first.nextCursor);
  assert.equal((await adapter.snapshot('saved', first.nextCursor!)).items.length, 20);
  transport.history = [
    ...transport.history,
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'new external message' },
    },
  ];
  const refreshed = await adapter.refreshSnapshot('saved');
  assert.equal(refreshed.items.at(-1)?.text, 'new external message');
  await assert.rejects(adapter.snapshot('saved', first.nextCursor!), { code: 'INVALID_CURSOR' });
});

test('agy publishes submitted user text promptly without treating assistant output as confirmation', async (t) => {
  const { adapter, transport, events } = fixture(t, { requestTimeoutMs: 20 });
  await adapter.createThread({ cwd: '/project' });
  const result = (await adapter.send({ threadId: 'created', text: 'new prompt' })) as {
    turnId: string;
    itemId: string;
    status: string;
    delivery: string;
  };
  assert.equal(result.status, 'submitted');
  assert.equal(result.delivery, 'submitted');
  const initial = (await adapter.snapshot('created')).items[0];
  assert.equal(initial.role, 'user');
  assert.equal(initial.type, 'userMessage');
  assert.equal(initial.text, 'new prompt');
  assert.equal(initial.id, result.itemId);
  assert.equal(initial.delivery, 'submitted');
  assert.equal(initial.status, initial.delivery);
  assert.ok(events.some((e) => e.type === 'item.updated' && e.item.delivery === 'sending'));
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'answer' },
  });
  await delay(30);
  const running = await adapter.snapshot('created');
  assert.equal(running.thread.activeTurnId, result.turnId);
  assert.deepEqual(
    running.items.map((i) => i.role),
    ['user', 'assistant'],
  );
  assert.equal(running.items[0].delivery, 'submitted', 'a long task is not an unknown write');
  transport.reply(transport.methods('session/prompt')[0].id, {
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
  });
  await tick();
  const finished = await adapter.snapshot('created');
  assert.equal(finished.items[0].delivery, 'confirmed');
  assert.equal(finished.thread.status, 'idle');
  assert.equal(finished.thread.activeTurnId, undefined);
  assert.equal(finished.metadata?.tokenUsage?.last?.totalTokens, 12);
  assert.equal(events.filter((e) => e.type === 'turn.completed').length, 1);
});

test('agy preserves refused user text as failed instead of pretending it was confirmed', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  await adapter.send({ threadId: 'created', text: 'rejected' });
  transport.fail(transport.methods('session/prompt')[0].id, -32602, 'invalid input');
  await tick();
  const snapshot = await adapter.snapshot('created');
  const user = snapshot.items.find((i) => i.role === 'user')!;
  assert.equal(user.text, 'rejected');
  assert.equal(user.delivery, 'failed');
  assert.equal(user.status, 'failed');
  assert.equal(snapshot.thread.activeTurnId, undefined);
  assert.equal(snapshot.thread.status, 'systemError');
  assert.equal(
    events.some((e) => e.type === 'item.updated' && e.item.delivery === 'confirmed'),
    false,
  );
});

test('agy rejects an already known prompt refusal before reporting submission', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.handler = (message) => {
    if (message.method !== 'session/prompt') return false;
    transport.fail(message.id, -32602, 'invalid input');
    return true;
  };
  await assert.rejects(adapter.send({ threadId: 'created', text: 'refused immediately' }), {
    code: 'AGY_-32602',
  });
  assert.equal((await adapter.snapshot('created')).items[0].delivery, 'failed');
});

test('agy preserves a confirmed user message when its execution later fails', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const result = (await adapter.send({ threadId: 'created', text: 'accepted input' })) as {
    itemId: string;
  };
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'accepted input' },
  });
  transport.fail(transport.methods('session/prompt')[0].id, -32603, 'execution failed');
  await tick();
  const snapshot = await adapter.snapshot('created');
  assert.equal(snapshot.items.find((i) => i.id === result.itemId)?.delivery, 'confirmed');
  const failure = snapshot.items.find((i) => i.type === 'turnStatus' && i.status === 'failed');
  assert.ok(failure);
  assert.notEqual(failure.id, result.itemId);
  assert.match(failure.text, /本轮执行失败.*请核对结果/);
});

test('agy uncertain writes keep visible unknown user text and never accept stale replies', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.handler = (message) => {
    if (message.method === 'session/prompt')
      throw new CodexError('OUTCOME_UNKNOWN', 'partial write');
    return false;
  };
  await assert.rejects(adapter.send({ threadId: 'created', text: 'possibly delivered' }), {
    code: 'OUTCOME_UNKNOWN',
  });
  await tick();
  assert.equal(transport.closed, true);
  assert.equal(adapter.connection.connected, false);
  const last = events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').at(-1);
  assert.ok(last?.type === 'item.updated');
  assert.equal(last.item.text, 'possibly delivered');
  assert.equal(last.item.delivery, 'unknown');
  assert.equal(last.item.status, 'unknown');
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  assert.equal(
    events.some((e) => e.type === 'item.updated' && e.item.delivery === 'confirmed'),
    false,
  );
  assert.equal(transport.methods('session/prompt').length, 1);
});

test('agy never joins different or missing echo IDs into a submission confirmation', async (t) => {
  for (const ids of [
    ['one', 'two'],
    [undefined, undefined],
  ]) {
    const { adapter, transport } = fixture(t);
    await adapter.createThread({ cwd: '/project' });
    const result = (await adapter.send({ threadId: 'created', text: 'new message' })) as {
      itemId: string;
    };
    for (const [n, text] of ['new ', 'message'].entries())
      transport.update('created', {
        sessionUpdate: 'user_message_chunk',
        ...(ids[n] ? { messageId: ids[n] } : {}),
        content: { type: 'text', text },
      });
    assert.equal(
      (await adapter.snapshot('created')).items.find((i) => i.id === result.itemId)?.delivery,
      'submitted',
    );
    transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
    await tick();
    assert.equal(
      (await adapter.snapshot('created')).items.find((i) => i.id === result.itemId)?.delivery,
      'confirmed',
    );
  }
});

test('agy text echo cannot confirm the image part of a submitted message', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-echo-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = join(directory, 'test.png');
  await writeFile(image, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const result = (await adapter.send({
    threadId: 'created',
    text: 'describe image',
    imagePaths: [image],
  })) as { itemId: string };
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'image-message',
    content: { type: 'text', text: 'describe image' },
  });
  assert.equal(
    (await adapter.snapshot('created')).items.find((i) => i.id === result.itemId)?.delivery,
    'submitted',
  );
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  assert.equal(
    (await adapter.snapshot('created')).items.find((i) => i.id === result.itemId)?.delivery,
    'confirmed',
  );
});

test('agy a unique full echo confirms its own submission and duplicate echo IDs cannot confirm another', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  await adapter.send({ threadId: 'created', text: 'first' });
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'first-echo',
    content: { type: 'text', text: 'first' },
  });
  const second = (await adapter.send({ threadId: 'created', text: 'second' })) as {
    itemId: string;
  };
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'older output' },
  });
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'first-echo',
    content: { type: 'text', text: 'second' },
  });
  assert.equal(
    (await adapter.snapshot('created')).items.find((i) => i.id === second.itemId)?.delivery,
    'submitted',
  );
  for (const text of ['sec', 'ond'])
    transport.update('created', {
      sessionUpdate: 'user_message_chunk',
      messageId: 'second-echo',
      content: { type: 'text', text },
    });
  assert.equal(
    (await adapter.snapshot('created')).items.find((i) => i.id === second.itemId)?.delivery,
    'confirmed',
  );
});

test('agy permits explicit following messages while earlier submissions run and finishes only after all replies', async (t) => {
  const { adapter, transport, events } = fixture(t, { requestTimeoutMs: 10 });
  await adapter.createThread({ cwd: '/project' });
  const first = (await adapter.send({ threadId: 'created', text: 'first' })) as {
    turnId: string;
    itemId: string;
  };
  const second = (await adapter.send({
    threadId: 'created',
    text: 'second',
    expectedTurnId: first.turnId,
  })) as { turnId: string; itemId: string };
  assert.equal(second.turnId, first.turnId);
  await delay(20);
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'second' },
  });
  assert.deepEqual(
    (await adapter.snapshot('created')).items
      .filter((i) => i.role === 'user')
      .map((i) => i.delivery),
    ['submitted', 'submitted'],
  );
  transport.reply(transport.methods('session/prompt')[1].id, { stopReason: 'end_turn' });
  await tick();
  const middle = await adapter.snapshot('created');
  assert.equal(middle.thread.activeTurnId, first.turnId);
  assert.equal(middle.items.find((i) => i.id === first.itemId)?.delivery, 'submitted');
  assert.equal(middle.items.find((i) => i.id === second.itemId)?.delivery, 'confirmed');
  assert.equal(events.filter((e) => e.type === 'turn.completed').length, 0);
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  const finished = await adapter.snapshot('created');
  assert.equal(finished.thread.status, 'idle');
  assert.equal(finished.thread.activeTurnId, undefined);
  assert.equal(events.filter((e) => e.type === 'turn.completed').length, 1);
});

test('agy repeated text needs its own RPC response even after an earlier identical prompt finishes', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const first = (await adapter.send({ threadId: 'created', text: 'same text' })) as {
    itemId: string;
  };
  const second = (await adapter.send({ threadId: 'created', text: 'same text' })) as {
    itemId: string;
  };
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'ambiguous',
    content: { type: 'text', text: 'same text' },
  });
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'late-first-echo',
    content: { type: 'text', text: 'same text' },
  });
  const middle = await adapter.snapshot('created');
  assert.equal(middle.items.find((i) => i.id === first.itemId)?.delivery, 'confirmed');
  assert.equal(middle.items.find((i) => i.id === second.itemId)?.delivery, 'submitted');
  transport.reply(transport.methods('session/prompt')[1].id, { stopReason: 'end_turn' });
  await tick();
  assert.equal(
    (await adapter.snapshot('created')).items.find((i) => i.id === second.itemId)?.delivery,
    'confirmed',
  );
});

test('agy concurrent submissions preserve an unrelated incoming user message without confirming either', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  await adapter.send({ threadId: 'created', text: 'first local instruction' });
  await adapter.send({ threadId: 'created', text: 'second local instruction' });
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'external-input',
    content: { type: 'text', text: 'a clearly different third-party request' },
  });
  const snapshot = await adapter.snapshot('created');
  assert.deepEqual(
    snapshot.items.map((i) => i.text),
    [
      'first local instruction',
      'second local instruction',
      'a clearly different third-party request',
    ],
  );
  assert.deepEqual(
    snapshot.items.map((i) => i.delivery),
    ['submitted', 'submitted', undefined],
  );
  assert.equal(snapshot.thread.status, 'active');
});

test('agy disconnect marks only unconfirmed submissions unknown without replaying them', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const first = (await adapter.send({ threadId: 'created', text: 'confirmed' })) as {
    itemId: string;
  };
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'confirmed' },
  });
  const second = (await adapter.send({ threadId: 'created', text: 'pending' })) as {
    itemId: string;
  };
  transport.emit('close', new Error('network down'));
  await tick();
  const updates = events.filter((e) => e.type === 'item.updated');
  const last = (id: string) =>
    updates.filter((e) => e.type === 'item.updated' && e.item.id === id).at(-1);
  const a = last(first.itemId),
    b = last(second.itemId);
  assert.equal(a?.type === 'item.updated' && a.item.delivery, 'confirmed');
  assert.equal(b?.type === 'item.updated' && b.item.delivery, 'unknown');
  assert.equal(adapter.connection.connected, false);
  assert.equal(transport.methods('session/prompt').length, 2);
});

test('agy persists sending before writing ACP and serializes subsequent delivery states', async (t) => {
  const saved: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { adapter, transport } = fixture(t, {
    sentMessages: {
      load: async () => [],
      async save(_threadId, item, anchors) {
        if (item.delivery === 'sending') {
          assert.ok(Array.isArray(anchors));
          await gate;
        }
        saved.push(item.delivery!);
      },
    },
  });
  await adapter.createThread({ cwd: '/project' });
  const sending = adapter.send({ threadId: 'created', text: 'durable input' });
  await tick();
  assert.equal(transport.methods('session/prompt').length, 0);
  assert.equal((await adapter.snapshot('created')).items[0].delivery, 'sending');
  await assert.rejects(adapter.send({ threadId: 'created', text: 'concurrent' }), {
    code: 'SEND_PENDING',
  });
  release();
  await sending;
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  assert.deepEqual(saved, ['sending', 'submitted', 'confirmed']);
});

test('agy failed initial message persistence never sends ACP or claims an active task', async (t) => {
  const { adapter, transport } = fixture(t, {
    sentMessages: {
      load: async () => [],
      save: async () => {
        throw new Error('disk full');
      },
    },
  });
  await adapter.createThread({ cwd: '/project' });
  await assert.rejects(adapter.send({ threadId: 'created', text: 'unsaved' }), {
    code: 'SEND_RECORD_UNAVAILABLE',
  });
  const snapshot = await adapter.snapshot('created');
  assert.equal(transport.methods('session/prompt').length, 0);
  assert.equal(snapshot.items[0].delivery, 'failed');
  assert.equal(snapshot.thread.activeTurnId, undefined);
});

test('agy complete replay retains journal input and validates timestamps only against native messages', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-journal-'));
  const store = new AgySentMessageStore(directory, 'test-target');
  const nativeMessages = [
    { type: 'userMessage' as const, text: '历史问题' },
    { type: 'agentMessage' as const, text: '历史回复' },
    { type: 'agentMessage' as const, text: 'phone reply' },
  ];
  const { adapter, transport } = fixture(t, {
    sentMessages: store,
    loadMessageTimes: async () => recordedTimes(nativeMessages),
  });
  t.after(async () => {
    adapter.close();
    await adapter.flushSentMessages();
    await rm(directory, { recursive: true, force: true });
  });
  await adapter.subscribe('saved');
  const result = (await adapter.send({ threadId: 'saved', text: 'phone input' })) as {
    itemId: string;
  };
  transport.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    messageId: 'phone-reply',
    content: { type: 'text', text: 'phone reply' },
  });
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  const original = (await adapter.snapshot('saved')).items.find((i) => i.id === result.itemId)!;
  transport.history.push({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'phone-reply',
    content: { type: 'text', text: 'phone reply' },
  });
  await adapter.refreshSnapshot('saved');
  await tick();
  const refreshed = await adapter.snapshot('saved');
  assert.deepEqual(
    refreshed.items.map((i) => i.text),
    ['历史问题', '历史回复', 'phone input', 'phone reply'],
  );
  const user = refreshed.items.find((i) => i.id === result.itemId)!;
  assert.equal(user.delivery, 'confirmed');
  assert.equal(user.createdAt, original.createdAt);
  assert.equal(refreshed.items.find((i) => i.text === 'phone reply')?.createdAt, 1_770_000_002_000);
  assert.equal(refreshed.thread.status, 'idle');
  assert.equal(transport.methods('session/prompt').length, 1, 'history repair never resends input');
});

test('agy restored submissions are visible unknown facts, not active tasks or automatic retries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-journal-restore-'));
  const originalStore = new AgySentMessageStore(directory, 'test-target');
  await originalStore.save('saved', {
    id: 'old-input',
    turnId: 'old-turn',
    type: 'userMessage',
    role: 'user',
    text: 'manually checked input',
    delivery: 'submitted',
    status: 'submitted',
    createdAt: Date.now(),
  });
  const recoveredStore = new AgySentMessageStore(directory, 'test-target');
  const { adapter, transport } = fixture(t, { sentMessages: recoveredStore });
  t.after(async () => {
    adapter.close();
    await adapter.flushSentMessages();
    await rm(directory, { recursive: true, force: true });
  });
  await adapter.listThreads();
  const stale = (
    adapter as unknown as {
      sessions: Map<string, { thread: { activeTurnId?: string } }>;
    }
  ).sessions.get('saved')!;
  stale.thread.activeTurnId = 'obsolete-local-turn';
  const restored = await adapter.subscribe('saved');
  assert.equal(restored.items.find((i) => i.id === 'old-input')?.delivery, 'unknown');
  assert.equal(restored.thread.activeTurnId, undefined);
  assert.equal(restored.thread.status, 'idle');
  assert.equal(restored.thread.preview, '历史问题');
  assert.equal(transport.methods('session/prompt').length, 0);
  const submitted = (await adapter.send({ threadId: 'saved', text: 'manually checked input' })) as {
    itemId: string;
  };
  assert.equal(
    transport.methods('session/prompt').length,
    1,
    'an explicit manual send is not permanently blocked by an old generation',
  );
  adapter.close();
  await adapter.flushSentMessages();
  const saved = await recoveredStore.load('saved');
  assert.equal(
    saved.find((record) => record.item.id === submitted.itemId)?.item.delivery,
    'unknown',
  );
});

test('agy shutdown flush waits for the unknown transition of a submitted message', async (t) => {
  const states: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { adapter } = fixture(t, {
    sentMessages: {
      load: async () => [],
      save: async (_id, item) => {
        if (item.delivery === 'unknown') await gate;
        states.push(item.delivery!);
      },
    },
  });
  await adapter.createThread({ cwd: '/project' });
  await adapter.send({ threadId: 'created', text: 'still running when closed' });
  adapter.close();
  let flushed = false;
  const flushing = adapter.flushSentMessages().then(() => {
    flushed = true;
  });
  await tick();
  assert.equal(flushed, false);
  release();
  await flushing;
  assert.deepEqual(states, ['sending', 'submitted', 'unknown']);
});

test('agy journal read failure preserves native history with an explicit warning', async (t) => {
  const { adapter } = fixture(t, {
    sentMessages: {
      load: async () => {
        throw new Error('corrupt file');
      },
      save: async () => {},
    },
  });
  const snapshot = await adapter.subscribe('saved');
  assert.deepEqual(
    snapshot.items.map((i) => i.text),
    ['历史问题', '历史回复'],
  );
  assert.match(snapshot.warning!, /发送记录暂不可用/);
});

test('agy single-use approvals preserve original command details and never upgrade to always allow', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.update('created', {
    sessionUpdate: 'tool_call',
    toolCallId: 'tool',
    title: 'Run a command',
    kind: 'execute',
    rawInput: { CommandLine: 'printf OK' },
  });
  transport.request(42, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool' },
    options: [
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'once', kind: 'allow_once' },
      { optionId: 'no', kind: 'reject_once' },
    ],
  });
  // Keep the session active so snapshot does not intentionally reload history.
  const request = (await adapter.snapshot('created')).pendingRequests[0];
  assert.match(request.detail, /printf OK/);
  await adapter.respond(request.id, { decision: 'accept' });
  assert.deepEqual(transport.sent.find((m) => m.id === 42 && m.result)?.result, {
    outcome: { outcome: 'selected', optionId: 'once' },
  });
  await assert.rejects(adapter.respond(request.id, { decision: 'accept' }), {
    code: 'REQUEST_EXPIRED',
  });
  transport.request(43, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool', title: 'Permission' },
    options: [{ optionId: 'always', kind: 'allow_always' }],
  });
  const second = (await adapter.snapshot('created')).pendingRequests[0];
  assert.deepEqual(second.decisions, ['cancel']);
  await assert.rejects(adapter.respond(second.id, { decision: 'accept' }), {
    code: 'INVALID_ANSWER',
  });
});

test('agy forms validate typed answers, reject unsupported schemas, and support cancellation', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.request(44, 'elicitation/create', {
    sessionId: 'created',
    mode: 'form',
    message: 'Choose',
    requestedSchema: {
      type: 'object',
      properties: {
        color: { type: 'string', enum: ['purple', 'green'] },
        count: { type: 'integer', minimum: 1, maximum: 3 },
      },
      required: ['color', 'count'],
    },
  });
  const request = (await adapter.snapshot('created')).pendingRequests[0];
  assert.equal(request.kind, 'userInput');
  await assert.rejects(
    adapter.respond(request.id, { answers: { color: ['blue'], count: ['2'] } }),
    { code: 'INVALID_ANSWER' },
  );
  await adapter.respond(request.id, { answers: { color: ['purple'], count: ['2'] } });
  assert.deepEqual(transport.sent.find((m) => m.id === 44 && m.result)?.result, {
    action: 'accept',
    content: { color: 'purple', count: 2 },
  });
  transport.request(45, 'elicitation/create', {
    sessionId: 'created',
    mode: 'form',
    message: 'Unsupported',
    requestedSchema: { type: 'object', properties: { nested: { type: 'object' } } },
  });
  const unsupported = (await adapter.snapshot('created')).pendingRequests[0];
  assert.equal(unsupported.kind, 'unsupported');
  await assert.rejects(adapter.respond(unsupported.id, { decision: 'accept' }), {
    code: 'INVALID_ANSWER',
  });
  await adapter.respond(unsupported.id, { decision: 'cancel' });
  assert.deepEqual(transport.sent.find((m) => m.id === 45 && m.result)?.result, {
    action: 'cancel',
  });
});

test('agy tools keep command and diff details when later updates only change status', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.update('created', {
    sessionUpdate: 'tool_call',
    toolCallId: 'tool',
    title: 'Execute',
    kind: 'execute',
    rawInput: { CommandLine: 'printf OK' },
  });
  transport.update('created', {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool',
    status: 'completed',
    rawOutput: { output: 'OK', exit_code: 0 },
  });
  const event = events.filter((e) => e.type === 'item.updated').at(-1);
  assert.equal(event?.type === 'item.updated' && event.item.type, 'commandExecution');
  assert.match(event?.type === 'item.updated' ? event.item.text : '', /printf OK/);
  assert.match(event?.type === 'item.updated' ? event.item.text : '', /exit_code/);
});

test('agy honors real thought_level choices and returns created session on unsupported requested settings', async (t) => {
  const { adapter, transport } = fixture(t);
  const created = await adapter.createThread({ cwd: '/project', effort: 'low', mode: 'plan' });
  assert.equal(created.settings?.effort, 'low');
  assert.equal(created.settings?.mode, 'plan');
  assert.deepEqual(
    transport.methods('session/set_config_option').map((m) => m.params.configId),
    ['thought_level', 'mode'],
  );
  assert.deepEqual((await adapter.models())[0].efforts, ['low', 'high']);
  const invalid = await adapter.createThread({ cwd: '/project', model: 'unavailable' });
  assert.equal(invalid.thread.id, 'created');
  assert.match(invalid.warning ?? '', /会话已创建/);
  assert.equal(invalid.settings?.model, 'gemini-test');
});

test('agy model discovery coalesces cold reads and refreshes after a connection generation changes', async (t) => {
  let reads = 0;
  const { adapter } = fixture(t, {
    loadModels: async () => {
      reads++;
      await tick();
      return [{ id: 'gemini-test', label: 'Gemini test', efforts: ['high'] }];
    },
  });
  await adapter.connect();
  await Promise.all([adapter.models(), adapter.models()]);
  await adapter.models();
  assert.equal(reads, 1);
  adapter.close();
  await adapter.models();
  assert.equal(reads, 2);
});

test('agy timed out replay tears down the connection and ignores late historical chunks', async (t) => {
  const { adapter, transport, events } = fixture(t, { requestTimeoutMs: 20 });
  transport.holdLoad = true;
  const pending = adapter.subscribe('saved');
  const assertion = assert.rejects(pending, { code: 'TIMEOUT' });
  await delay(35);
  await assertion;
  assert.equal(transport.closed, true);
  transport.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'late replay' },
  });
  assert.equal(events.filter((e) => e.type === 'item.updated').length, 0);
});

test('agy approvals remain usable after a prompt is submitted without changing delivery to unknown', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  await adapter.send({ threadId: 'created', text: 'needs permission' });
  transport.request(61, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool', title: 'Run printf', rawInput: { CommandLine: 'printf OK' } },
    options: [{ optionId: 'once', kind: 'allow_once' }],
  });
  const snapshot = await adapter.snapshot('created');
  assert.equal(snapshot.items[0].delivery, 'submitted');
  assert.equal(snapshot.pendingRequests.length, 1);
  await adapter.respond(snapshot.pendingRequests[0].id, { decision: 'accept' });
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  assert.equal((await adapter.snapshot('created')).items[0].delivery, 'confirmed');
  assert.equal(transport.methods('session/prompt').length, 1);
});

test('agy cancellation leaves submission unconfirmed until its own final response', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  await adapter.send({ threadId: 'created', text: 'cancelled prompt' });
  transport.request(62, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool', title: 'Run' },
    options: [{ optionId: 'yes', kind: 'allow_once' }],
  });
  const snapshot = await adapter.snapshot('created');
  await adapter.interrupt('created', snapshot.thread.activeTurnId!);
  assert.deepEqual(transport.sent.find((m) => m.id === 62 && m.result)?.result, {
    outcome: { outcome: 'cancelled' },
  });
  assert.equal(transport.methods('session/cancel').length, 1);
  assert.equal((await adapter.snapshot('created')).items[0].delivery, 'submitted');
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'cancelled' });
  await tick();
  assert.equal((await adapter.snapshot('created')).items[0].delivery, 'confirmed');
  assert.ok(events.some((e) => e.type === 'turn.completed' && e.status === 'interrupted'));
});

test('agy a replaced connection cannot receive historical replay from its predecessor', async (t) => {
  const first = new FakeAcp(),
    second = new FakeAcp();
  first.holdLoad = true;
  let count = 0;
  const adapter = new AgyAdapter({
    command: 'agy',
    transportFactory: () => (++count === 1 ? first : second),
    reconnectDelayMs: 100_000,
  });
  t.after(() => adapter.close());
  const old = adapter.subscribe('saved');
  await tick();
  first.emit('close', new Error('lost'));
  const assertion = assert.rejects(old, { code: 'DISCONNECTED' });
  const fresh = await adapter.subscribe('saved');
  await assertion;
  assert.equal(fresh.items.length, 2);
  first.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'STALE' },
  });
  const again = await adapter.snapshot('saved');
  assert.equal(
    again.items.some((i) => i.text.includes('STALE')),
    false,
  );
});

test('agy completed histories do not expire, and unchanged step revisions never replay them', async (t) => {
  let now = 1_000,
    reads = 0;
  const { adapter, transport } = fixture(t, {
    now: () => now,
    loadHistoryRevision: async () => {
      reads++;
      return 'a'.repeat(64);
    },
  });
  const first = await adapter.subscribe('saved');
  assert.equal(reads, 2, 'source revision brackets the initial native replay');
  now += 365 * 24 * 60 * 60_000;
  assert.deepEqual((await adapter.subscribe('saved')).items, first.items);
  await tick();
  assert.equal(reads, 3, 'only a fingerprint is revalidated');
  assert.equal(transport.methods('session/load').length, 1);
  await adapter.snapshot('saved');
  assert.equal(transport.methods('session/load').length, 1);
  transport.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    messageId: 'new-live',
    content: { type: 'text', text: 'incremental response' },
  });
  assert.equal((await adapter.snapshot('saved')).items.at(-1)?.text, 'incremental response');
  assert.equal(transport.methods('session/load').length, 1);
});

test('agy source content changes refresh only the affected history in the background', async (t) => {
  let now = 1_000,
    revision = 'a'.repeat(64);
  const { adapter, transport, events } = fixture(t, {
    now: () => now,
    loadHistoryRevision: async () => revision,
  });
  await adapter.subscribe('saved');
  revision = 'b'.repeat(64);
  transport.history.push({
    sessionUpdate: 'tool_call',
    toolCallId: 'external-tool',
    kind: 'execute',
    title: 'external command',
    status: 'completed',
  });
  now += 30_001;
  const immediately = await adapter.subscribe('saved');
  assert.ok(
    immediately.items.length >= 2,
    'a fast revision check must not expose a partial replay map',
  );
  await tick();
  const refreshed = await adapter.snapshot('saved');
  assert.ok(refreshed.items.some((item) => item.id === 'external-tool'));
  assert.equal(transport.methods('session/load').length, 2);
  assert.ok(
    events.some(
      (event) =>
        event.type === 'resync' &&
        event.threadId === 'saved' &&
        event.notificationEligible === false,
    ),
  );
  now += 30_001;
  adapter.checkHistory('saved');
  await tick();
  assert.equal(transport.methods('session/load').length, 2);
});

test('agy never blesses a revision changed during replay, and an unavailable checker stays explicit', async (t) => {
  let now = 1_000,
    checks = 0;
  let unavailable = false;
  const { adapter, transport } = fixture(t, {
    now: () => now,
    loadHistoryRevision: async () =>
      unavailable ? undefined : (++checks === 1 ? 'a' : 'b').repeat(64),
  });
  const raced = await adapter.subscribe('saved');
  assert.match(raced.warning!, /加载期间/);
  await adapter.snapshot('saved');
  assert.equal(
    transport.methods('session/load').length,
    2,
    'changed bracketing versions require recovery',
  );
  unavailable = true;
  now += 30_001;
  adapter.checkHistory('saved');
  await tick();
  assert.match((await adapter.snapshot('saved')).warning!, /校验暂不可用/);
  assert.equal(
    transport.methods('session/load').length,
    2,
    'a failed metadata read does not repeatedly replay history',
  );
});

test('agy a verified own prompt advances the source baseline without replaying its live output', async (t) => {
  let now = 1_000,
    revision = 'a'.repeat(64);
  const { adapter, transport } = fixture(t, {
    now: () => now,
    loadHistoryRevision: async () => revision,
  });
  await adapter.subscribe('saved');
  const sending = adapter.send({ threadId: 'saved', text: 'new input' });
  await tick();
  revision = 'b'.repeat(64);
  transport.update('saved', {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'new input' },
  });
  transport.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'live output' },
  });
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await sending;
  await tick();
  now += 30_001;
  adapter.checkHistory('saved');
  await tick();
  assert.equal(transport.methods('session/load').length, 1);
  assert.equal((await adapter.snapshot('saved')).items.at(-1)?.text, 'live output');
});

test('agy idle transcript LRU keeps the connection and protects pending approvals', async (t) => {
  let now = 1_000;
  const { adapter, transport } = fixture(t, { now: () => now, maxTranscriptBytes: 3400 });
  transport.history = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'u'.repeat(600) } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a'.repeat(600) } },
  ];
  transport.handler = (message) => {
    if (message.method !== 'session/list') return false;
    queueMicrotask(() =>
      transport.reply(message.id, {
        sessions: ['a', 'b', 'c'].map((sessionId) => ({
          sessionId,
          title: sessionId,
          cwd: '/project',
        })),
      }),
    );
    return true;
  };
  await adapter.subscribe('a');
  transport.request(999, 'session/request_permission', {
    sessionId: 'a',
    toolCall: { toolCallId: 'approval-tool', title: 'command' },
    options: [{ optionId: 'yes', kind: 'allow_once' }],
  });
  now++;
  await adapter.subscribe('b');
  now++;
  await adapter.subscribe('c');
  assert.equal(adapter.connection.connected, true);
  assert.equal((await adapter.snapshot('a')).pendingRequests.length, 1);
  assert.equal(transport.methods('session/load').length, 3, 'approval owner was not evicted');
  await adapter.subscribe('b');
  assert.equal(adapter.connection.connected, true);
  assert.equal(
    transport.methods('session/load').length,
    4,
    'least recently used idle transcript is reloaded only after eviction',
  );
});

test('agy explicit catalog invalidation supersedes cached and in-flight metadata', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.listThreads();
  transport.handler = (message) => message.method === 'session/list';
  adapter.invalidateCatalog();
  const old = adapter.listThreads();
  await tick();
  assert.equal(transport.methods('session/list').length, 2);
  adapter.invalidateCatalog();
  const fresh = adapter.listThreads();
  await tick();
  assert.equal(transport.methods('session/list').length, 3);
  transport.reply(transport.methods('session/list')[2].id, {
    sessions: [{ sessionId: 'saved', cwd: '/project', title: 'Fresh title' }],
  });
  assert.equal((await fresh).data[0].title, 'Fresh title');
  transport.reply(transport.methods('session/list')[1].id, {
    sessions: [{ sessionId: 'saved', cwd: '/project', title: 'Stale title' }],
  });
  assert.equal((await old).data[0].title, 'Fresh title');
  assert.equal((await adapter.listThreads({ indexed: true })).data[0].title, 'Fresh title');
  assert.equal(transport.methods('session/list').length, 3);
});

test('agy heartbeat checks do not race the baseline write after a long owned turn', async (t) => {
  let now = 1_000,
    checks = 0;
  let release!: (revision: string) => void;
  const { adapter, transport } = fixture(t, {
    now: () => now,
    loadHistoryRevision: () => {
      checks++;
      if (checks === 3)
        return new Promise((resolve) => {
          release = resolve;
        });
      return Promise.resolve((checks < 3 ? 'a' : 'b').repeat(64));
    },
  });
  await adapter.subscribe('saved');
  const sending = adapter.send({ threadId: 'saved', text: 'owned input' });
  await tick();
  now += 60_000;
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await sending;
  adapter.checkHistory('saved');
  await tick();
  assert.equal(checks, 3, 'the finishing turn already owns the baseline read');
  release('b'.repeat(64));
  await tick();
  now += 30_001;
  adapter.checkHistory('saved');
  await tick();
  assert.equal(checks, 4);
  assert.equal(transport.methods('session/load').length, 1);
});

test('agy history prefetch waits for due source validation without taking write access or replaying unchanged history', async (t) => {
  let now = 1_000;
  let revision = 'a'.repeat(64);
  let release: (() => void) | undefined;
  let blocked = false;
  let checks = 0;
  const { adapter, transport } = fixture(t, {
    now: () => now,
    loadHistoryRevision: async () => {
      checks++;
      if (blocked)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return revision;
    },
  });
  const first = await adapter.snapshot('saved', undefined, { waitForHistoryCheck: true });
  assert.equal(first.readOnly, true);
  assert.equal(transport.methods('session/load').length, 1);
  assert.equal(checks, 2);
  now += 30_001;
  blocked = true;
  let completed = false;
  const unchanged = adapter
    .snapshot('saved', undefined, { waitForHistoryCheck: true })
    .then((value) => {
      completed = true;
      return value;
    });
  await tick();
  assert.equal(completed, false);
  assert.equal(checks, 3);
  blocked = false;
  release!();
  assert.deepEqual((await unchanged).items, first.items);
  assert.equal(transport.methods('session/load').length, 1);
  await adapter.snapshot('saved', undefined, { waitForHistoryCheck: true });
  assert.equal(checks, 3, 'warm prefetch shares the source-check throttle');
  now += 30_001;
  revision = 'b'.repeat(64);
  transport.history.push({
    sessionUpdate: 'tool_call',
    toolCallId: 'external-prefetch-tool',
    kind: 'execute',
    title: 'external command',
    status: 'completed',
  });
  const changed = await adapter.snapshot('saved', undefined, { waitForHistoryCheck: true });
  assert.ok(changed.items.some((item) => item.id === 'external-prefetch-tool'));
  assert.equal(changed.readOnly, true);
  assert.equal(transport.methods('session/load').length, 2);
  assert.equal(transport.methods('session/prompt').length, 0);
  assert.equal(transport.methods('session/cancel').length, 0);
});

test('agy history prefetch never replays or interrupts an active prompt', async (t) => {
  let now = 1_000;
  let reads = 0;
  const { adapter, transport } = fixture(t, {
    now: () => now,
    loadHistoryRevision: async () => {
      reads++;
      return 'a'.repeat(64);
    },
  });
  await adapter.subscribe('saved');
  await adapter.send({ threadId: 'saved', text: 'Run' });
  const before = reads;
  now += 30_001;
  const history = await adapter.snapshot('saved', undefined, { waitForHistoryCheck: true });
  assert.equal(history.thread.status, 'active');
  assert.equal(reads, before);
  assert.equal(transport.methods('session/load').length, 1);
  assert.equal(transport.methods('session/prompt').length, 1);
  assert.equal(transport.methods('session/cancel').length, 0);
});

test('agy history prefetch preserves a pending permission request without replay or response', async (t) => {
  let now = 1_000;
  let reads = 0;
  const { adapter, transport } = fixture(t, {
    now: () => now,
    loadHistoryRevision: async () => {
      reads++;
      return 'a'.repeat(64);
    },
  });
  await adapter.subscribe('saved');
  transport.request(999, 'session/request_permission', {
    sessionId: 'saved',
    toolCall: { toolCallId: 'approval-tool', title: 'command' },
    options: [{ optionId: 'yes', kind: 'allow_once' }],
  });
  const before = reads;
  now += 30_001;
  const history = await adapter.snapshot('saved', undefined, { waitForHistoryCheck: true });
  assert.equal(history.pendingRequests.length, 1);
  assert.equal(reads, before);
  assert.equal(transport.methods('session/load').length, 1);
  assert.equal(transport.methods('session/cancel').length, 0);
  assert.equal(
    transport.sent.some((message) => message.id === 999 && message.result),
    false,
  );
});

test('agy streams subsequent agent message and thought chunks via item.delta instead of repeating full item.updated', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const eventStart = events.length;
  transport.update('created', {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'step 1' },
  });
  transport.update('created', {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: ' -> step 2' },
  });
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Hello' },
  });
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: ' world' },
  });
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '!' },
  });
  const streamed = events.slice(eventStart);
  assert.equal(streamed.filter((e) => e.type === 'item.updated').length, 2);
  const deltas = streamed.filter((e) => e.type === 'item.delta');
  assert.equal(deltas.length, 3);
  assert.deepEqual(
    deltas.map((e) => (e.type === 'item.delta' ? e.delta : '')),
    [' -> step 2', ' world', '!'],
  );
  const snap = await adapter.snapshot('created');
  assert.equal(snap.items[0].type, 'reasoning');
  assert.equal(snap.items[0].text, 'step 1 -> step 2');
  assert.equal(snap.items[1].type, 'agentMessage');
  assert.equal(snap.items[1].text, 'Hello world!');
});
