import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexAdapter, type CodexSocket } from '../server/codex.js';
import type { GatewayEvent } from '../shared/protocol.js';

type Message = { id?: string | number; method?: string; params?: any; result?: any; error?: any };
class FakeSocket extends EventEmitter implements CodexSocket {
  sent: Message[] = [];
  dead = false;
  holdWrites = false;
  constructor(private readonly handle: (message: Message, socket: FakeSocket) => void) {
    super();
    queueMicrotask(() => this.emit('open'));
  }
  send(raw: string, callback?: (error?: Error) => void): void {
    const message = JSON.parse(raw) as Message;
    this.sent.push(message);
    if (!this.holdWrites) queueMicrotask(() => callback?.());
    queueMicrotask(() => {
      if (!this.dead) this.handle(message, this);
    });
  }
  reply(request: Message, result: unknown): void {
    this.push({ id: request.id, result });
  }
  push(message: Message): void {
    this.emit('message', JSON.stringify(message));
  }
  close(): void {
    this.terminate();
  }
  terminate(): void {
    if (!this.dead) {
      this.dead = true;
      this.emit('close');
    }
  }
}
const baseThread = (overrides: Record<string, unknown> = {}): Record<string, any> => ({
  id: 'thread-1',
  name: '测试会话',
  preview: 'hello',
  cwd: '/project',
  updatedAt: 1_800_000_000,
  model: 'gpt-test',
  reasoningEffort: 'medium',
  status: { type: 'idle' },
  source: 'cli',
  canAcceptDirectInput: true,
  turns: [],
  ...overrides,
});
function fixture(
  t: { after: (fn: () => void) => unknown },
  overrides: {
    handler?: (message: Message, socket: FakeSocket) => boolean;
    active?: boolean;
    replayRequest?: boolean;
    timeout?: number;
    reconnect?: number;
  } = {},
) {
  const events: GatewayEvent[] = [],
    sockets: FakeSocket[] = [];
  const state = {
    thread: baseThread(overrides.active ? { status: { type: 'active', activeFlags: [] } } : {}),
    settings: {
      model: 'gpt-test',
      reasoningEffort: 'medium',
      collaborationMode: { mode: 'default' },
    },
  };
  const adapter = new CodexAdapter({
    socketPath: '/tmp/existing-shared.sock',
    requestTimeoutMs: overrides.timeout ?? 500,
    reconnectDelayMs: overrides.reconnect ?? 10_000,
    socketFactory(url) {
      assert.equal(url, 'ws+unix:///tmp/existing-shared.sock:/');
      const socket = new FakeSocket((message, s) => {
        if (overrides.handler?.(message, s)) return;
        switch (message.method) {
          case 'initialize':
            s.reply(message, {
              userAgent: 'codex/0.162.1',
              codexHome: '/private/not-forwarded',
              platformOs: 'macos',
            });
            break;
          case 'collaborationMode/list':
            s.reply(message, { data: [{ mode: 'plan' }, { mode: 'default' }] });
            break;
          case 'thread/list':
            s.reply(message, { data: [state.thread], nextCursor: 'next-threads' });
            break;
          case 'thread/read':
            s.reply(message, { thread: state.thread });
            break;
          case 'thread/resume':
            s.reply(message, {
              thread: state.thread,
              ...state.settings,
              initialTurnsPage: {
                data: overrides.active ? [{ id: 'turn-1', status: 'inProgress' }] : [],
              },
            });
            if (overrides.replayRequest)
              s.push({
                id: 7,
                method: 'item/commandExecution/requestApproval',
                params: { threadId: 'thread-1', command: 'echo hello' },
              });
            break;
          case 'thread/items/list':
            s.reply(message, {
              data: [
                {
                  turnId: 'turn-0',
                  item: { id: 'assistant-0', type: 'agentMessage', text: 'answer' },
                },
                {
                  turnId: 'turn-0',
                  item: {
                    id: 'user-0',
                    type: 'userMessage',
                    content: [
                      { type: 'text', text: 'question' },
                      { type: 'localImage', path: '/private/upload.png' },
                    ],
                  },
                },
              ],
              nextCursor: 'older-items',
            });
            break;
          case 'thread/turns/list':
            s.reply(message, {
              data: overrides.active ? [{ id: 'turn-1', status: 'inProgress', items: [] }] : [],
              nextCursor: null,
            });
            break;
          case 'model/list':
            s.reply(message, {
              data: [
                {
                  id: 'catalog-id',
                  model: 'gpt-test',
                  displayName: 'GPT Test',
                  supportedReasoningEfforts: [
                    { reasoningEffort: 'medium' },
                    { reasoningEffort: 'high' },
                  ],
                  defaultReasoningEffort: 'medium',
                  isDefault: true,
                },
              ],
              nextCursor: null,
            });
            break;
          case 'turn/start':
          case 'turn/steer':
          case 'turn/interrupt':
            s.reply(message, { turn: { id: 'new-turn' } });
            break;
          case 'thread/start':
            s.reply(message, { thread: state.thread, ...state.settings });
            break;
          case 'thread/settings/update':
            s.reply(message, { threadSettings: { ...state.settings, ...message.params } });
            break;
          case 'thread/name/set':
            state.thread.name = message.params.name;
            s.reply(message, {});
            break;
        }
      });
      sockets.push(socket);
      return socket;
    },
  });
  adapter.on('event', (event) => events.push(event));
  t.after(() => adapter.close());
  return {
    adapter,
    events,
    sockets,
    state,
    get socket() {
      return sockets.at(-1)!;
    },
  };
}
const requests = (socket: FakeSocket, method: string) =>
  socket.sent.filter((m) => m.method === method);
const pending = (events: GatewayEvent[]) =>
  events.filter(
    (e): e is Extract<GatewayEvent, { type: 'request.pending' }> => e.type === 'request.pending',
  );

test('Codex list previews use the last accepted user, cache stable metadata, and refresh changed histories', async (t) => {
  let answer = ' 最后的\n用户消息 ',
    reads = 0;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      reads++;
      socket.reply(message, {
        data: [
          {
            turnId: 'turn',
            item: { id: 'assistant', type: 'agentMessage', text: 'not the preview' },
          },
          {
            turnId: 'turn',
            item: {
              id: 'pending',
              type: 'steeringUserMessage',
              status: 'pending',
              input: [{ type: 'text', text: 'not accepted' }],
            },
          },
          {
            turnId: 'turn',
            item: {
              id: 'latest',
              type: 'steeringUserMessage',
              status: 'accepted',
              input: [{ type: 'text', text: answer }],
            },
          },
          {
            turnId: 'turn',
            item: {
              id: 'first',
              type: 'userMessage',
              content: [{ type: 'text', text: 'first user' }],
            },
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  const first = (await f.adapter.listThreads()).data[0];
  assert.equal(first.preview, '最后的 用户消息');
  assert.equal(first.title, '测试会话');
  assert.equal(first.updatedAt, f.state.thread.updatedAt * 1000);
  assert.equal((await f.adapter.listThreads({ indexed: true })).data[0].preview, first.preview);
  assert.equal(reads, 1);
  answer = 'newest confirmed input';
  f.state.thread.updatedAt++;
  assert.equal((await f.adapter.listThreads()).data[0].preview, answer);
  assert.equal(reads, 2);
  assert.equal(requests(f.socket, 'thread/resume').length, 0);
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('Codex health-check lists skip history reads for normal and empty-workspace lists', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      socket.reply(message, { data: [baseThread({ cwd: '' })], nextCursor: null });
      return true;
    },
  });
  await f.adapter.connect();
  for (const indexed of [false, true])
    for (const cwd of [undefined, '']) {
      const result = await f.adapter.listThreads({ cwd, indexed, includePreviews: false });
      assert.equal(result.data.length, 1);
      assert.equal(result.data[0].preview, '');
    }
  assert.equal(requests(f.socket, 'thread/items/list').length, 0);
  assert.equal(requests(f.socket, 'thread/turns/list').length, 0);
  assert.equal(requests(f.socket, 'thread/read').length, 0);
  assert.ok(
    requests(f.socket, 'thread/list').every((request) => !('includePreviews' in request.params)),
  );
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'question [图片]');
  assert.equal(requests(f.socket, 'thread/items/list').length, 1);
});

test('Codex preview scans descending pages and normalizes async answers and image-only messages', async (t) => {
  let image = false;
  const reply =
    '<send_user_message_question_reply>' +
    JSON.stringify([
      {
        questionItemId: JSON.stringify(['request_user_input_async', 'q', 0]),
        question: '选择颜色？',
        answer: '紫色',
      },
    ]) +
    '</send_user_message_question_reply>';
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(
        message,
        message.params.cursor
          ? {
              data: [
                {
                  turnId: 't',
                  item: {
                    id: 'user',
                    type: 'userMessage',
                    content: image
                      ? [
                          { type: 'image', url: 'data:image/png;base64,AAAA' },
                          { type: 'text', text: '  ' },
                          { type: 'localImage', path: '/second.png' },
                        ]
                      : [{ type: 'text', text: reply }],
                  },
                },
              ],
              nextCursor: null,
            }
          : {
              data: [
                {
                  turnId: 't',
                  item: {
                    id: 'tool',
                    type: 'commandExecution',
                    command: 'sleep',
                    status: 'completed',
                  },
                },
              ],
              nextCursor: 'older',
            },
      );
      return true;
    },
  });
  await f.adapter.connect();
  assert.equal((await f.adapter.listThreads()).data[0].preview, '选择颜色？ 紫色');
  assert.equal(requests(f.socket, 'thread/items/list').length, 2);
  image = true;
  f.state.thread.updatedAt++;
  assert.equal((await f.adapter.listThreads()).data[0].preview, '[图片]');
});

test('Codex slow preview reads do not block lists and later publish a same-time preview event', async (t) => {
  let held!: Message;
  const f = fixture(t, {
    handler(message) {
      if (message.method !== 'thread/items/list') return false;
      held = message;
      return true;
    },
    timeout: 1000,
  });
  await f.adapter.connect();
  const started = Date.now();
  const page = await f.adapter.listThreads();
  assert.ok(Date.now() - started < 400);
  assert.equal(page.data[0].preview, '');
  f.socket.reply(held, {
    data: [
      {
        turnId: 't',
        item: {
          id: 'u',
          type: 'userMessage',
          content: [{ type: 'text', text: 'confirmed later' }],
        },
      },
    ],
    nextCursor: null,
  });
  await delay(0);
  const event = f.events.find(
    (e) => e.type === 'thread.changed' && e.thread.preview === 'confirmed later',
  );
  assert.ok(event && event.type === 'thread.changed');
  assert.equal(event.thread.updatedAt, page.data[0].updatedAt);
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'confirmed later');
});

test('Codex live previews ignore pending sends, assistants, and old user completion replays', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'question [图片]');
  const emit = (item: Record<string, unknown>) =>
    f.socket.push({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item },
    });
  emit({
    id: 'steer',
    type: 'steeringUserMessage',
    status: 'pending',
    input: [{ type: 'text', text: 'waiting' }],
  });
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'question [图片]');
  emit({
    id: 'steer',
    type: 'steeringUserMessage',
    status: 'accepted',
    input: [{ type: 'text', text: 'accepted newest' }],
  });
  emit({ id: 'assistant', type: 'agentMessage', text: 'assistant newest' });
  emit({ id: 'user-0', type: 'userMessage', content: [{ type: 'text', text: 'old completion' }] });
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'accepted newest');
  assert.ok(
    f.events.some((e) => e.type === 'thread.changed' && e.thread.preview === 'accepted newest'),
  );
});

test('Codex a delayed preview cannot replace a newer accepted message or resurrect an archived thread', async (t) => {
  const held: Message[] = [];
  const f = fixture(t, {
    handler(message) {
      if (message.method !== 'thread/items/list') return false;
      held.push(message);
      return true;
    },
    timeout: 1000,
  });
  await f.adapter.connect();
  await f.adapter.listThreads();
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'live',
      item: { id: 'new', type: 'userMessage', content: [{ type: 'text', text: 'new live' }] },
    },
  });
  f.socket.reply(held[0], {
    data: [
      {
        turnId: 'old',
        item: { id: 'old', type: 'userMessage', content: [{ type: 'text', text: 'late old' }] },
      },
    ],
    nextCursor: null,
  });
  await delay(0);
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'new live');
  f.state.thread.updatedAt++;
  await f.adapter.listThreads();
  f.socket.push({ method: 'thread/archived', params: { threadId: 'thread-1' } });
  const before = f.events.filter((e) => e.type === 'thread.changed').length;
  f.socket.reply(held.at(-1)!, {
    data: [
      {
        turnId: 't',
        item: {
          id: 'archived',
          type: 'userMessage',
          content: [{ type: 'text', text: 'must not return' }],
        },
      },
    ],
    nextCursor: null,
  });
  await delay(0);
  assert.equal(f.events.filter((e) => e.type === 'thread.changed').length, before);
});

test('Codex live preview protection expires when external continuation compacts its anchor away', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let external = false;
  const f = fixture(t, {
    handler(message, socket) {
      if (!external || message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: [
          {
            turnId: 'external',
            item: {
              id: 'after-compaction',
              type: 'userMessage',
              content: [{ type: 'text', text: 'external latest user' }],
            },
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  await f.adapter.listThreads();
  const accepted = {
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'live',
      item: {
        id: 'compacted-anchor',
        type: 'userMessage',
        content: [{ type: 'text', text: 'confirmed live user' }],
      },
    },
  };
  f.socket.push(accepted);
  external = true;
  f.state.thread.updatedAt++;
  t.mock.timers.tick(29_000);
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'confirmed live user');
  t.mock.timers.tick(20_000);
  f.socket.push(accepted);
  t.mock.timers.tick(11_001);
  const refreshed = (await f.adapter.listThreads()).data[0];
  assert.equal(refreshed.preview, 'external latest user');
  assert.equal(refreshed.updatedAt, f.state.thread.updatedAt * 1000);
  assert.ok(
    f.events.some(
      (event) =>
        event.type === 'thread.changed' &&
        event.thread.preview === 'external latest user' &&
        event.thread.updatedAt === refreshed.updatedAt,
    ),
  );
});

test('Codex expired live previews survive failed and budget-limited reads until history confirms a replacement', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let mode = 'initial';
  let limitedReads = 0;
  const f = fixture(t, {
    handler(message, socket) {
      if (mode === 'initial' || message.method !== 'thread/items/list') return false;
      if (mode === 'failure') {
        socket.push({ id: message.id, error: { code: -32000, message: 'history unavailable' } });
      } else if (mode === 'limited') {
        limitedReads++;
        socket.reply(message, {
          data: [{ turnId: 't', item: { id: `tool-${limitedReads}`, type: 'reasoning' } }],
          nextCursor: `page-${limitedReads}`,
        });
      } else {
        socket.reply(message, {
          data: [
            {
              turnId: 'new',
              item: {
                id: 'new-user',
                type: 'userMessage',
                content: [{ type: 'text', text: 'confirmed replacement' }],
              },
            },
          ],
          nextCursor: 'older-history-is-unnecessary',
        });
      }
      return true;
    },
  });
  await f.adapter.connect();
  await f.adapter.listThreads();
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'live',
      item: {
        id: 'anchor',
        type: 'userMessage',
        content: [{ type: 'text', text: 'known live user' }],
      },
    },
  });
  t.mock.timers.tick(60_001);
  f.state.thread.updatedAt++;
  mode = 'failure';
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'known live user');
  t.mock.timers.tick(30_001);
  mode = 'limited';
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'known live user');
  assert.equal(limitedReads, 16);
  t.mock.timers.tick(30_001);
  mode = 'confirmed';
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'confirmed replacement');
  f.state.thread.updatedAt++;
  mode = 'failure';
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'confirmed replacement');
});

test('Codex preview hydration caps readers and queued work during rapid page changes', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/list') {
        socket.reply(message, {
          data: Array.from({ length: 40 }, (_, i) =>
            baseThread({ id: `${message.params.cursor}-${i}` }),
          ),
          nextCursor: null,
        });
        return true;
      }
      return message.method === 'thread/items/list';
    },
    timeout: 1000,
  });
  await f.adapter.connect();
  await Promise.all(
    Array.from({ length: 6 }, (_, i) => f.adapter.listThreads({ cursor: String(i) })),
  );
  assert.equal(requests(f.socket, 'thread/items/list').length, 2);
  assert.ok((f.adapter as unknown as { previewQueue: string[] }).previewQueue.length <= 128);
  assert.ok(
    (f.adapter as unknown as { previewReads: Map<string, unknown> }).previewReads.size <= 130,
  );
  f.adapter.close();
});

test('Codex preview caches recheck equal-second metadata and never retain results across reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let text = 'first',
    reads = 0;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      reads++;
      socket.reply(message, {
        data: [
          {
            turnId: 't',
            item: { id: text, type: 'userMessage', content: [{ type: 'text', text }] },
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  assert.equal((await f.adapter.listThreads()).data[0].preview, 'first');
  text = 'updated without metadata resolution';
  t.mock.timers.tick(60_001);
  assert.equal((await f.adapter.listThreads()).data[0].preview, text);
  assert.equal(reads, 2);
  text = 'after reconnect';
  f.socket.terminate();
  await f.adapter.connect();
  assert.equal((await f.adapter.listThreads()).data[0].preview, text);
  assert.equal(reads, 3);
});

test('Codex list previews never trigger unbounded full history on unsupported old backends', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list' && message.method !== 'thread/turns/list')
        return false;
      socket.push({
        id: message.id,
        error: {
          code: -32601,
          message:
            message.method === 'thread/items/list'
              ? 'thread/items/list is not supported yet'
              : 'list_turns is not supported yet',
        },
      });
      return true;
    },
  });
  f.state.thread.turns = [
    {
      id: 't',
      itemsView: 'full',
      items: [
        { id: 'first', type: 'userMessage', content: [{ type: 'text', text: 'first' }] },
        {
          id: 'last',
          type: 'steeringUserMessage',
          status: 'accepted',
          input: [{ type: 'text', text: 'last' }],
        },
        { id: 'assistant', type: 'agentMessage', text: 'final assistant' },
      ],
    },
  ];
  await f.adapter.connect();
  assert.equal((await f.adapter.listThreads()).data[0].preview, '');
  assert.equal(requests(f.socket, 'thread/read').length, 0);
  assert.equal(requests(f.socket, 'thread/turns/list').at(-1)?.params.limit, 1);
  assert.equal(requests(f.socket, 'thread/resume').length, 0);
});

test('reasoning keeps streamed summaries when completion and persisted history omit text', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: [
          {
            turnId: 'turn-0',
            completedAtMs: 1800000001000,
            item: { id: 'reason', type: 'reasoning', summary: [], content: [] },
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  const params = { threadId: 'thread-1', turnId: 'turn-0' };
  f.socket.push({
    method: 'item/started',
    params: { ...params, item: { id: 'reason', type: 'reasoning', summary: [], content: [] } },
  });
  const started = f.events.at(-1);
  assert.equal(started?.type, 'item.updated');
  if (started?.type === 'item.updated') assert.equal(started.item.status, 'inProgress');
  f.socket.push({
    method: 'item/reasoning/summaryTextDelta',
    params: {
      ...params,
      itemId: 'reason',
      summaryIndex: 0,
      delta: 'Visible summary',
    },
  });
  f.socket.push({
    method: 'item/completed',
    params: { ...params, item: { id: 'reason', type: 'reasoning', summary: [], content: [] } },
  });
  const completed = f.events.at(-1);
  assert.equal(completed?.type, 'item.updated');
  if (completed?.type === 'item.updated') {
    assert.equal(completed.item.text, 'Visible summary');
    assert.equal(completed.item.status, 'completed');
  }
  f.socket.push({
    method: 'turn/completed',
    params: {
      threadId: 'thread-1',
      turn: {
        id: 'turn-0',
        status: 'completed',
        items: [{ id: 'reason', type: 'reasoning', summary: [], content: [] }],
      },
    },
  });
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.items[0]?.text, 'Visible summary');
  assert.equal(snapshot.items[0]?.status, 'completed');
  // A reconnect must not invent historical text that was never persisted.
  f.socket.terminate();
  await f.adapter.connect();
  const reconnected = await f.adapter.snapshot('thread-1');
  assert.equal(reconnected.items[0]?.text, '');
  assert.equal(reconnected.items[0]?.status, 'completed');
});

test('reasoning ends with its turn even when completion has no item payload', async (t) => {
  for (const status of ['completed', 'interrupted', 'failed']) {
    const f = fixture(t);
    await f.adapter.connect();
    f.socket.push({
      method: 'item/reasoning/summaryTextDelta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-0',
        itemId: 'reason',
        summaryIndex: 0,
        delta: 'Summary',
      },
    });
    f.socket.push({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-0', status, items: [] },
      },
    });
    const item = f.events
      .filter((event) => event.type === 'item.updated' && event.item.id === 'reason')
      .at(-1);
    assert.equal(item?.type, 'item.updated');
    if (item?.type === 'item.updated') {
      assert.equal(item.item.text, 'Summary');
      assert.equal(item.item.status, status);
    }
  }
});

test('reasoning text is preserved only within the same thread and turn, and nonempty completion wins', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const push = (threadId: string, turnId: string, summary: string[]) =>
    f.socket.push({
      method: 'item/completed',
      params: { threadId, turnId, item: { id: 'reason', type: 'reasoning', summary, content: [] } },
    });
  push('thread-1', 'turn-0', ['Original']);
  push('thread-1', 'turn-0', ['Corrected']);
  push('thread-1', 'turn-1', []);
  push('thread-2', 'turn-0', []);
  const updates = f.events.filter((event) => event.type === 'item.updated');
  assert.deepEqual(
    updates.map((event) => event.item.text),
    ['Original', 'Corrected', '', ''],
  );
  assert.ok(updates.every((event) => event.item.status === 'completed'));
  // Other item types still accept authoritative empty text, without inheriting
  // a reasoning summary even if an upstream ID is reused.
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      item: { id: 'reason', type: 'agentMessage', text: '' },
    },
  });
  const unrelated = f.events.at(-1);
  if (unrelated?.type === 'item.updated') assert.equal(unrelated.item.text, '');
});

test('reasoning history derives completion from recorded metadata without guessing running state', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: [
          {
            turnId: 'turn-0',
            item: {
              id: 'nested',
              type: 'reasoning',
              summary: ['Known'],
              completedAtMs: 1800000001000,
            },
          },
          {
            turnId: 'turn-0',
            completedAtMs: 1800000001000,
            item: { id: 'entry', type: 'reasoning' },
          },
          { turnId: 'turn-0', turnStatus: 'completed', item: { id: 'turn', type: 'reasoning' } },
          {
            turnId: 'turn-0',
            turnStatus: 'inProgress',
            item: { id: 'unknown', type: 'reasoning' },
          },
          {
            turnId: 'turn-0',
            completedAtMs: 'invalid',
            item: { id: 'invalid', type: 'reasoning' },
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  const items = new Map(snapshot.items.map((item) => [item.id, item]));
  for (const id of ['nested', 'entry', 'turn'])
    assert.equal(items.get(id)?.status, 'completed', id);
  for (const id of ['unknown', 'invalid']) assert.equal(items.get(id)?.status, undefined, id);
  assert.equal(items.get('nested')?.text, 'Known');
});

test('reasoning completed in older history releases its live overlay after auxiliary scanning', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(
        message,
        message.params.cursor
          ? {
              data: [
                {
                  turnId: 'turn-0',
                  completedAtMs: 1800000001000,
                  item: { id: 'reason', type: 'reasoning', summary: ['Known'], content: [] },
                },
              ],
              nextCursor: null,
            }
          : {
              data: [
                { turnId: 'turn-0', item: { id: 'newest', type: 'agentMessage', text: 'Answer' } },
              ],
              nextCursor: 'older',
            },
      );
      return true;
    },
  });
  await f.adapter.connect();
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      item: { id: 'reason', type: 'reasoning', summary: ['Known'], content: [] },
    },
  });
  const first = await f.adapter.snapshot('thread-1');
  assert.deepEqual(
    first.items.map((item) => item.id),
    ['newest'],
  );
  const olderReads = () =>
    requests(f.socket, 'thread/items/list').filter((request) => request.params.cursor === 'older')
      .length;
  const initialReads = olderReads();
  assert.ok(initialReads > 0);
  await f.adapter.snapshot('thread-1');
  assert.equal(
    olderReads(),
    initialReads,
    'confirmed reasoning must not keep triggering older-page scans',
  );
});

test('completion notifications come only from a real terminal turn event with known status', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.snapshot('thread-1');
  const completed = () => f.events.filter((event) => event.type === 'turn.completed');
  assert.equal(completed().length, 0);
  f.socket.push({
    method: 'thread/status/changed',
    params: { threadId: 'thread-1', status: { type: 'idle' } },
  });
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { id: 'a', type: 'agentMessage', text: 'answer' },
    },
  });
  f.socket.push({
    method: 'thread/name/updated',
    params: { threadId: 'thread-1', threadName: 'renamed' },
  });
  assert.equal(completed().length, 0);
  for (const status of ['completed', 'failed', 'interrupted']) {
    f.socket.push({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: `turn-${status}`, status } },
    });
  }
  assert.deepEqual(
    completed(),
    ['completed', 'failed', 'interrupted'].map((status) => ({
      type: 'turn.completed',
      threadId: 'thread-1',
      turnId: `turn-${status}`,
      status,
      notificationEligible: true,
    })),
  );
  for (const turn of [
    { id: 'unknown', status: 'unknown' },
    { id: '', status: 'completed' },
    { id: 'missing' },
  ]) {
    f.socket.push({ method: 'turn/completed', params: { threadId: 'thread-1', turn } });
  }
  assert.equal(completed().length, 3);
});

test('reminder eligibility follows structural subagent metadata, not titles or manual forks', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const cases = [
    { id: 'main', name: 'subagent task', canAcceptDirectInput: false },
    { id: 'fork', forkedFromId: 'main', sessionId: 'main' },
    { id: 'child-parent', parentThreadId: 'main', source: 'cli' },
    {
      id: 'child-spawn',
      source: { subAgent: { thread_spawn: { parent_thread_id: 'main', depth: 1 } } },
    },
    { id: 'child-review', source: { subAgent: 'review' } },
    { id: 'child-compact', source: { subAgent: 'compact' } },
    { id: 'child-legacy', source: 'subAgent' },
  ];
  for (const value of cases) {
    f.socket.push({ method: 'thread/started', params: { thread: baseThread(value) } });
    const summary = f.events.filter((e) => e.type === 'thread.changed').at(-1)!;
    assert.equal(summary.thread.isSubagent, value.id.startsWith('child-'), value.id);
  }
  // A sparse metadata refresh cannot erase already known lineage.
  f.socket.push({ method: 'thread/started', params: { thread: { id: 'child-parent' } } });
  for (const id of [...cases.map((value) => value.id), 'unknown-broadcast']) {
    f.socket.push({
      method: 'turn/completed',
      params: { threadId: id, turn: { id: 'done', status: 'completed' } },
    });
    const event = f.events.filter((e) => e.type === 'turn.completed').at(-1)!;
    assert.equal(event.threadId, id, 'all live events still reach the conversation UI');
    assert.equal(event.notificationEligible, id === 'main' || id === 'fork', id);
    f.socket.push({
      method: 'item/completed',
      params: {
        threadId: id,
        turnId: 'done',
        item: {
          id: 'question',
          type: 'agentMessage',
          text: '',
          delivery: 'async',
          questions: [{ title: 'Choose', options: ['A', 'B'] }],
        },
      },
    });
    const questionEvent = f.events
      .filter((e) => e.type === 'item.updated' && e.item.questions?.length)
      .at(-1)!;
    assert.ok(questionEvent, 'async questions still reach UI');
    assert.equal(questionEvent.notificationEligible, id === 'main' || id === 'fork', id);
    f.socket.push({
      id: `approval-${id}`,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: id,
        questions: [{ id: 'q', question: 'Choose', options: [{ label: 'A' }] }],
      },
    });
    assert.equal(
      pending(f.events).at(-1)?.notificationEligible,
      id === 'main' || id === 'fork',
      id,
    );
  }
});

test('rename persists a trimmed name without resuming or starting a turn and preserves recency', async (t) => {
  const f = fixture(t, { active: true });
  f.state.thread.recencyAt = 1_700_000_000;
  await f.adapter.connect();
  const result = await f.adapter.renameThread('thread-1', '  新的会话名称  ');
  assert.equal(result.thread.title, '新的会话名称');
  assert.equal(result.thread.updatedAt, 1_800_000_000_000);
  assert.equal(result.thread.lastActivityAt, 1_700_000_000_000);
  assert.equal(result.thread.status, 'active');
  assert.deepEqual(
    requests(f.socket, 'thread/name/set').map((r) => r.params),
    [{ threadId: 'thread-1', name: '新的会话名称' }],
  );
  assert.equal(requests(f.socket, 'thread/resume').length, 0);
  assert.equal(requests(f.socket, 'turn/start').length, 0);
  assert.equal(requests(f.socket, 'turn/steer').length, 0);
  assert.equal((await f.adapter.listThreads()).data[0].title, '新的会话名称');
  assert.ok(
    f.events.some(
      (event) => event.type === 'thread.changed' && event.thread.title === '新的会话名称',
    ),
  );
});

test('rename rejects invalid names before contacting the backend and does not change names on refusal', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/name/set') return false;
      socket.push({ id: message.id, error: { code: -32601, message: 'Method not found' } });
      return true;
    },
  });
  await f.adapter.connect();
  for (const name of ['', '   ', 'a'.repeat(201), 'a\nb', '\tname', 'name\x7f', null, 1])
    await assert.rejects(f.adapter.renameThread('thread-1', name), { code: 'INVALID_THREAD_NAME' });
  assert.equal(requests(f.socket, 'thread/read').length, 0);
  await assert.rejects(f.adapter.renameThread('thread-1', 'new'), { code: 'RENAME_UNAVAILABLE' });
  assert.equal((await f.adapter.listThreads()).data[0].title, '测试会话');
  assert.equal(
    f.events.filter((event) => event.type === 'thread.changed' && event.thread.title !== '测试会话')
      .length,
    0,
  );
});

test('revocation during rename metadata lookup prevents the name write', async (t) => {
  let authorized = true;
  let release!: () => void;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/read') return false;
      release = () => socket.reply(message, { thread: baseThread() });
      return true;
    },
  });
  await f.adapter.connect();
  const result = assert.rejects(
    f.adapter.renameThread('thread-1', 'new', () => {
      if (!authorized) throw new Error('authorization revoked');
    }),
    /authorization revoked/,
  );
  await delay(0);
  authorized = false;
  release();
  await result;
  assert.equal(requests(f.socket, 'thread/name/set').length, 0);
});

test('rename protects its title from an earlier list response and respects a later name notification', async (t) => {
  let releaseList!: () => void;
  let releaseRename!: () => void;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/list') {
        releaseList = () => socket.reply(message, { data: [baseThread()], nextCursor: null });
        return true;
      }
      if (message.method === 'thread/name/set') {
        releaseRename = () => {
          socket.push({
            method: 'thread/name/updated',
            params: { threadId: 'thread-1', threadName: '手机名称' },
          });
          socket.push({
            method: 'thread/name/updated',
            params: { threadId: 'thread-1', threadName: '另一端的新名称' },
          });
          socket.reply(message, {});
        };
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const list = f.adapter.listThreads();
  const rename = f.adapter.renameThread('thread-1', '手机名称');
  await delay(0);
  await assert.rejects(f.adapter.renameThread('thread-1', 'duplicate'), { code: 'RENAME_PENDING' });
  releaseRename();
  assert.equal((await rename).thread.title, '另一端的新名称');
  releaseList();
  assert.equal((await list).data[0].title, '另一端的新名称');
});

test('rename timeout is an uncertain mutation and never retries or optimistically changes the title', async (t) => {
  let holdRename = true;
  const f = fixture(t, {
    timeout: 30,
    handler: (message) => holdRename && message.method === 'thread/name/set',
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.renameThread('thread-1', 'new'), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(requests(f.socket, 'thread/name/set').length, 1);
  assert.equal((await f.adapter.listThreads()).data[0].title, '测试会话');
  assert.equal(
    f.events.filter((event) => event.type === 'thread.changed' && event.thread.title !== '测试会话')
      .length,
    0,
  );
  holdRename = false;
  assert.equal(
    (await f.adapter.renameThread('thread-1', 'after checking')).thread.title,
    'after checking',
  );
  assert.equal(requests(f.socket, 'thread/name/set').length, 2);
});

test('revocation while creating a thread waits on model discovery prevents thread/start', async (t) => {
  let authorized = true;
  let release!: () => void;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'model/list') return false;
      release = () =>
        socket.reply(message, {
          data: [{ model: 'gpt-test', supportedReasoningEfforts: [] }],
          nextCursor: null,
        });
      reached();
      return true;
    },
  });
  await f.adapter.connect();
  const result = assert.rejects(
    f.adapter.createThread({ cwd: '/project', model: 'gpt-test' }, () => {
      if (!authorized) throw new Error('authorization revoked');
    }),
    /authorization revoked/,
  );
  await waiting;
  authorized = false;
  release();
  await result;
  assert.equal(requests(f.socket, 'thread/start').length, 0);
});

test('revocation after thread/start does not apply a pending settings mutation', async (t) => {
  let authorized = true;
  let release!: () => void;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/start') return false;
      release = () =>
        socket.reply(message, {
          thread: baseThread(),
          model: 'gpt-test',
          reasoningEffort: 'medium',
        });
      reached();
      return true;
    },
  });
  await f.adapter.connect();
  const result = assert.rejects(
    f.adapter.createThread({ cwd: '/project', mode: 'plan' }, () => {
      if (!authorized) throw new Error('authorization revoked');
    }),
    /authorization revoked/,
  );
  await waiting;
  authorized = false;
  release();
  await result;
  assert.equal(requests(f.socket, 'thread/start').length, 1);
  assert.equal(requests(f.socket, 'thread/settings/update').length, 0);
});

test('revocation during metadata reads prevents both idle sends and active turn steering', async (t) => {
  for (const active of [false, true]) {
    let authorized = true;
    let holdRead = false;
    let release!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const f = fixture(t, {
      active,
      handler(message, socket) {
        if (!holdRead || message.method !== 'thread/read') return false;
        release = () =>
          socket.reply(message, {
            thread: baseThread(active ? { status: { type: 'active', activeFlags: [] } } : {}),
          });
        reached();
        return true;
      },
    });
    await f.adapter.connect();
    await f.adapter.subscribe('thread-1');
    holdRead = true;
    const result = assert.rejects(
      f.adapter.send({ threadId: 'thread-1', text: 'must not run' }, () => {
        if (!authorized) throw new Error('authorization revoked');
      }),
      /authorization revoked/,
    );
    await waiting;
    authorized = false;
    release();
    await result;
    assert.equal(requests(f.socket, 'turn/start').length, 0);
    assert.equal(requests(f.socket, 'turn/steer').length, 0);
  }
});

test('revocation while resolving send settings prevents the final turn/start', async (t) => {
  let authorized = true;
  let release!: () => void;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'model/list') return false;
      release = () =>
        socket.reply(message, {
          data: [{ model: 'gpt-test', supportedReasoningEfforts: [] }],
          nextCursor: null,
        });
      reached();
      return true;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  const result = assert.rejects(
    f.adapter.send({ threadId: 'thread-1', text: 'must not run', model: 'gpt-test' }, () => {
      if (!authorized) throw new Error('authorization revoked');
    }),
    /authorization revoked/,
  );
  await waiting;
  authorized = false;
  release();
  await result;
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('connects only to existing Unix socket, negotiates experimental protocol, lists all main session sources', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  assert.equal(f.adapter.connection.connected, true);
  assert.equal(f.adapter.capabilities.planMode, true);
  assert.deepEqual(requests(f.socket, 'initialize')[0].params.capabilities, {
    experimentalApi: true,
    requestAttestation: false,
  });
  const page = await f.adapter.listThreads({ search: 'hello', cursor: 'page-1' });
  assert.deepEqual(requests(f.socket, 'thread/list')[0].params.sourceKinds, [
    'cli',
    'vscode',
    'appServer',
    'exec',
    'unknown',
  ]);
  assert.equal(page.data[0].source, 'cli');
  assert.equal(page.data[0].updatedAt, 1_800_000_000_000);
  assert.equal(page.nextCursor, 'next-threads');
  assert.equal(JSON.stringify(f.adapter.connection).includes('/private/not-forwarded'), false);
});

test('thread activity uses backend recency independently of later metadata updates', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  f.state.thread.recencyAt = 1_700_000_000;
  const page = await f.adapter.listThreads();
  assert.equal(page.data[0].lastActivityAt, 1_700_000_000_000);
  assert.equal(page.data[0].updatedAt, 1_800_000_000_000);
  for (const recencyAt of [undefined, null, -1, '1700000000', 9_000_000_000_000]) {
    f.state.thread = baseThread({ id: `legacy-${String(recencyAt)}`, recencyAt });
    assert.equal('lastActivityAt' in (await f.adapter.listThreads()).data[0], false);
  }
});

test('passive reads without recency preserve known thread activity instead of using updatedAt', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  f.state.thread.recencyAt = 1_700_000_000;
  await f.adapter.listThreads();
  delete f.state.thread.recencyAt;
  f.state.thread.updatedAt = 1_900_000_000;
  assert.equal((await f.adapter.listThreads()).data[0].lastActivityAt, 1_700_000_000_000);
  f.state.thread.recencyAt = null;
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.equal(snapshot.thread.lastActivityAt, 1_700_000_000_000);
  assert.equal(snapshot.thread.updatedAt, 1_900_000_000_000);
});

test('observed turn start and completion update activity and metadata timestamps together', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  f.state.thread.recencyAt = 1_000;
  await f.adapter.listThreads();
  for (const method of ['turn/started', 'turn/completed']) {
    const before = Date.now();
    f.socket.push({
      method,
      params: { threadId: 'thread-1', turn: { id: 'turn-live', items: [] } },
    });
    const event = f.events
      .filter(
        (entry): entry is Extract<GatewayEvent, { type: 'thread.changed' }> =>
          entry.type === 'thread.changed',
      )
      .at(-1);
    assert.equal(event?.type, 'thread.changed');
    if (event?.type !== 'thread.changed') assert.fail('missing thread change');
    assert.equal(event.thread.lastActivityAt, event.thread.updatedAt);
    assert.ok(event.thread.lastActivityAt! >= before && event.thread.lastActivityAt! <= Date.now());
    delete f.state.thread.recencyAt;
    assert.equal(
      (await f.adapter.listThreads()).data[0].lastActivityAt,
      event.thread.lastActivityAt,
    );
  }
});

test('a later read with stale backend recency cannot undo observed turn activity', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  f.state.thread.recencyAt = 1_000;
  await f.adapter.listThreads();
  for (const method of ['turn/started', 'turn/completed']) {
    f.socket.push({
      method,
      params: { threadId: 'thread-1', turn: { id: 'turn-live', items: [] } },
    });
  }
  const event = f.events
    .filter(
      (entry): entry is Extract<GatewayEvent, { type: 'thread.changed' }> =>
        entry.type === 'thread.changed',
    )
    .at(-1)!;
  assert.equal(event.thread.status, 'idle');
  // Start this read after the notification, so the read-revision guard cannot
  // protect the new activity from backend metadata that has not caught up yet.
  const stale = (await f.adapter.listThreads()).data[0];
  assert.equal(stale.lastActivityAt, event.thread.lastActivityAt);
  assert.equal(stale.status, 'idle');
  f.state.thread.recencyAt = Math.ceil(event.thread.lastActivityAt! / 1000) + 60;
  assert.equal(
    (await f.adapter.listThreads()).data[0].lastActivityAt,
    f.state.thread.recencyAt * 1000,
  );
});

test('thread lists preserve exact native cwd filters alongside search and pagination', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.listThreads({
    cwd: '/one/同名 repo',
    search: 'task title',
    cursor: 'next/cursor+1',
  });
  const params = requests(f.socket, 'thread/list')[0].params;
  assert.equal(params.cwd, '/one/同名 repo');
  assert.equal(params.searchTerm, 'task title');
  assert.equal(params.cursor, 'next/cursor+1');
  assert.equal(params.limit, 40);
  assert.equal((await f.adapter.listThreads({ cwd: '/project' })).data.length, 1);
  // Protect exact grouping even if the native server normalizes the query path.
  assert.deepEqual((await f.adapter.listThreads({ cwd: '/project/..' })).data, []);
  await f.adapter.listThreads();
  assert.equal('cwd' in requests(f.socket, 'thread/list').at(-1)!.params, false);
});

test('thread index previews preserve filters and only explicitly enable state DB reads', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const options = { cwd: '/project', search: 'task title', cursor: 'next/cursor+1' };
  for (const indexed of [undefined, false, true]) {
    const result = await f.adapter.listThreads({ ...options, indexed });
    const params = requests(f.socket, 'thread/list').at(-1)!.params;
    assert.deepEqual(params, {
      limit: 40,
      sortKey: 'updated_at',
      sortDirection: 'desc',
      modelProviders: [],
      sourceKinds: ['cli', 'vscode', 'appServer', 'exec', 'unknown'],
      ...(indexed === true ? { useStateDbOnly: true } : {}),
      cwd: options.cwd,
      searchTerm: options.search,
      cursor: options.cursor,
    });
    assert.equal(result.data.length, 1);
    assert.equal(result.nextCursor, 'next-threads');
  }
  assert.deepEqual((await f.adapter.listThreads({ indexed: true, cwd: '/project/..' })).data, []);
});

test('empty cwd index previews paginate only their own scan and cannot reuse full-scan cursors', async (t) => {
  const rows = Array.from({ length: 41 }, (_, i) =>
    baseThread({ id: `empty-${i}`, name: 'Match', cwd: '', updatedAt: 100 - i }),
  );
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      assert.equal('cwd' in message.params, false);
      assert.equal('searchTerm' in message.params, false);
      assert.equal(message.params.limit, 200);
      const indexed = message.params.useStateDbOnly === true;
      socket.reply(message, {
        data: message.params.cursor
          ? [...rows.slice(20), ...(indexed ? [] : [baseThread({ id: 'repaired', cwd: '' })])]
          : rows.slice(0, 20),
        nextCursor: message.params.cursor ? null : 'next-page',
      });
      return true;
    },
  });
  await f.adapter.connect();
  const first = await f.adapter.listThreads({ cwd: '', search: 'match', indexed: true });
  assert.equal(first.data.length, 40);
  assert.ok(first.nextCursor);
  const second = await f.adapter.listThreads({
    cwd: '',
    search: 'match',
    indexed: true,
    cursor: first.nextCursor,
  });
  assert.deepEqual(
    [...first.data, ...second.data].map((thread) => thread.id),
    rows.map((r) => r.id),
  );
  assert.equal(second.nextCursor, null);
  assert.equal(requests(f.socket, 'thread/list').length, 4);
  assert.ok(requests(f.socket, 'thread/list').every((request) => request.params.useStateDbOnly));
  await assert.rejects(
    f.adapter.listThreads({ cwd: '', search: 'match', cursor: first.nextCursor }),
    { code: 'INVALID_CURSOR' },
  );
  const full = await f.adapter.listThreads({ cwd: '' });
  assert.ok(full.nextCursor);
  assert.equal(full.data[0].id, 'repaired');
  await assert.rejects(f.adapter.listThreads({ cwd: '', indexed: true, cursor: full.nextCursor }), {
    code: 'INVALID_CURSOR',
  });
  assert.ok(
    requests(f.socket, 'thread/list')
      .slice(4)
      .every((request) => !('useStateDbOnly' in request.params)),
  );
});

test('empty cwd browsing scans all pages instead of using native home normalization, with scoped search cursors', async (t) => {
  let addNewThread = false;
  const emptyThreads = Array.from({ length: 45 }, (_, i) =>
    baseThread({
      id: `empty-${String(i).padStart(3, '0')}`,
      name: `Match task ${i}`,
      cwd: i === 44 ? undefined : '',
      updatedAt: 100 + Math.floor(i / 2),
    }),
  );
  const home = baseThread({ id: 'home', name: 'Match task home', cwd: '/Users/test' });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      // Match the real backend's surprising behavior for a blank cwd filter.
      if (message.params.cwd === '') {
        socket.reply(message, { data: [home], nextCursor: null });
      } else if (!message.params.cursor) {
        assert.equal('searchTerm' in message.params, false);
        socket.reply(message, {
          data: Array.from({ length: 200 }, (_, i) => ({ ...home, id: `home-${i}` })),
          nextCursor: 'empty-page-2',
        });
      } else {
        assert.equal(message.params.cursor, 'empty-page-2');
        socket.reply(message, {
          data: [
            ...emptyThreads,
            baseThread({ id: 'different-title', name: 'Different', cwd: '', updatedAt: 500 }),
            ...(addNewThread
              ? [baseThread({ id: 'new-match', name: 'Match new', cwd: '', updatedAt: 1000 })]
              : []),
          ],
          nextCursor: null,
        });
      }
      return true;
    },
  });
  await f.adapter.connect();
  const first = await f.adapter.listThreads({ cwd: '', search: 'match' });
  assert.equal(first.data.length, 40);
  assert.equal(
    first.data.every((thread) => thread.cwd === ''),
    true,
  );
  const cursor = first.nextCursor;
  assert.ok(cursor);
  assert.ok(cursor.startsWith('phone-empty-cwd-v1:'));
  assert.equal(requests(f.socket, 'thread/list').length, 2);
  addNewThread = true;
  const last = await f.adapter.listThreads({ cwd: '', search: 'match', cursor });
  assert.equal(last.data.length, 5);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(
    [...first.data, ...last.data].map((thread) => thread.id).sort(),
    emptyThreads.map((thread) => thread.id).sort(),
  );
  const calls = requests(f.socket, 'thread/list').length;
  for (const options of [
    { cwd: '', search: 'different', cursor },
    { cwd: '/Users/test', search: 'match', cursor },
    { search: 'match', cursor },
    { cwd: '', search: 'match', cursor: 'native-cursor' },
  ])
    await assert.rejects(f.adapter.listThreads(options), { code: 'INVALID_CURSOR' });
  assert.equal(requests(f.socket, 'thread/list').length, calls);
  assert.equal(
    requests(f.socket, 'thread/list').some((request) => request.params.cwd === ''),
    false,
  );
});

test('workspace scans traverse every page, deduplicate sessions, keep exact paths and apply live status', async (t) => {
  const firstPage = Array.from({ length: 200 }, (_, i) =>
    baseThread({
      id: `thread-${i}`,
      cwd: '/one/repo',
      updatedAt: 100 + i,
      status: { type: i === 0 ? 'active' : 'idle' },
      ...(i === 0 ? { recencyAt: 95, turns: [{ id: 'active-0', status: 'inProgress' }] } : {}),
    }),
  );
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      assert.equal(message.params.limit, 200);
      assert.equal(message.params.archived === true, false);
      assert.equal('cwd' in message.params, false);
      assert.equal('searchTerm' in message.params, false);
      assert.equal('useStateDbOnly' in message.params, false);
      if (!message.params.cursor) {
        socket.reply(message, { data: firstPage, nextCursor: 'page-2' });
      } else {
        assert.equal(message.params.cursor, 'page-2');
        socket.push({
          method: 'thread/status/changed',
          params: { threadId: 'thread-1', status: { type: 'active' } },
        });
        socket.reply(message, {
          data: [
            firstPage[0],
            baseThread({ id: 'thread-199', cwd: '/old/path', updatedAt: 1 }),
            baseThread({
              id: 'thread-200',
              cwd: '/two/repo',
              updatedAt: 300,
              status: { type: 'active' },
            }),
            baseThread({ id: 'thread-201', cwd: '', updatedAt: 300 }),
            baseThread({ id: 'thread-202', cwd: '/one/repo', updatedAt: 301, recencyAt: 250 }),
            baseThread({ id: 'thread-203', cwd: '/else/repo', updatedAt: 300 }),
            baseThread({ id: 'thread-204', cwd: undefined, updatedAt: 200 }),
          ],
          nextCursor: null,
        });
      }
      return true;
    },
  });
  await f.adapter.connect();
  const first = f.adapter.listWorkspaces();
  assert.equal(f.adapter.listWorkspaces(), first);
  const workspaces = await first;
  assert.deepEqual(
    workspaces.map(({ visibilityThreads, ...workspace }) => workspace),
    [
      { cwd: '/one/repo', threadCount: 201, activeCount: 2, updatedAt: 301_000 },
      { cwd: '', threadCount: 2, activeCount: 0, updatedAt: 300_000 },
      { cwd: '/else/repo', threadCount: 1, activeCount: 0, updatedAt: 300_000 },
      { cwd: '/two/repo', threadCount: 1, activeCount: 1, updatedAt: 300_000 },
    ],
  );
  for (const workspace of workspaces)
    assert.equal(workspace.visibilityThreads?.length, workspace.threadCount);
  const visibility = workspaces.flatMap((workspace) => workspace.visibilityThreads!);
  assert.equal(visibility.length, 205);
  assert.equal(new Set(visibility.map((thread) => thread.id)).size, 205);
  assert.deepEqual(
    workspaces[0].visibilityThreads?.map((thread) => thread.id),
    [...firstPage.map((thread) => thread.id), 'thread-202'],
  );
  assert.deepEqual(
    visibility.find((thread) => thread.id === 'thread-0'),
    {
      id: 'thread-0',
      status: 'active',
      updatedAt: 100_000,
      lastActivityAt: 95_000,
      activeTurnId: 'active-0',
    },
  );
  assert.deepEqual(
    visibility.find((thread) => thread.id === 'thread-1'),
    {
      id: 'thread-1',
      status: 'active',
      updatedAt: 101_000,
    },
  );
  assert.deepEqual(
    visibility.find((thread) => thread.id === 'thread-202'),
    {
      id: 'thread-202',
      status: 'idle',
      updatedAt: 301_000,
      lastActivityAt: 250_000,
    },
  );
  for (const thread of visibility)
    assert.ok(
      Object.keys(thread).every((key) =>
        ['id', 'status', 'updatedAt', 'lastActivityAt', 'activeTurnId'].includes(key),
      ),
    );
  assert.equal(requests(f.socket, 'thread/list').length, 2);
});

test('workspace index previews and full scans paginate independently without caching either result', async (t) => {
  const tails = new Map<boolean, Message>();
  let releaseReady!: () => void;
  const ready = new Promise<void>((resolve) => (releaseReady = resolve));
  let holdTails = true;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      assert.equal(message.params.limit, 200);
      assert.deepEqual(message.params.modelProviders, []);
      assert.deepEqual(message.params.sourceKinds, [
        'cli',
        'vscode',
        'appServer',
        'exec',
        'unknown',
      ]);
      assert.equal(message.params.sortKey, 'updated_at');
      assert.equal(message.params.sortDirection, 'desc');
      assert.equal('cwd' in message.params, false);
      assert.equal('searchTerm' in message.params, false);
      const indexed = message.params.useStateDbOnly === true;
      if (!indexed) assert.equal('useStateDbOnly' in message.params, false);
      if (!message.params.cursor) {
        socket.reply(message, {
          data: [baseThread({ id: 'shared', cwd: '/shared' })],
          nextCursor: indexed ? 'index-tail' : 'full-tail',
        });
      } else {
        assert.equal(message.params.cursor, indexed ? 'index-tail' : 'full-tail');
        if (holdTails) {
          tails.set(indexed, message);
          if (tails.size === 2) releaseReady();
        } else socket.reply(message, { data: [], nextCursor: null });
      }
      return true;
    },
  });
  await f.adapter.connect();
  const full = f.adapter.listWorkspaces();
  const preview = f.adapter.listWorkspaces(true);
  assert.notEqual(preview, full);
  assert.equal(f.adapter.listWorkspaces(), full);
  assert.equal(f.adapter.listWorkspaces(false), full);
  assert.equal(f.adapter.listWorkspaces(true), preview);
  const emptyPreview = f.adapter.listThreads({ cwd: '', indexed: true });
  await ready;
  let fullFinished = false;
  void full.then(() => (fullFinished = true));
  f.socket.reply(tails.get(true)!, {
    data: [baseThread({ id: 'empty', cwd: '' })],
    nextCursor: null,
  });
  assert.deepEqual((await preview).map((workspace) => workspace.cwd).sort(), ['', '/shared']);
  assert.equal((await emptyPreview).data.length, 1);
  assert.equal(fullFinished, false);
  f.socket.reply(tails.get(false)!, {
    data: [baseThread({ id: 'repaired', cwd: '/repaired' })],
    nextCursor: null,
  });
  assert.deepEqual((await full).map((workspace) => workspace.cwd).sort(), ['/repaired', '/shared']);
  assert.equal(requests(f.socket, 'thread/list').length, 4);
  holdTails = false;
  await Promise.all([f.adapter.listWorkspaces(), f.adapter.listWorkspaces(true)]);
  assert.equal(requests(f.socket, 'thread/list').length, 8);
});

test('late index previews cannot overwrite complete metadata used by live events', async (t) => {
  let previewRequest!: Message;
  let previewReady!: () => void;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      if (message.params.useStateDbOnly === true) {
        previewRequest = message;
        previewReady();
      } else
        socket.reply(message, {
          data: [baseThread({ cwd: '/repaired', name: 'Repaired title' })],
          nextCursor: null,
        });
      return true;
    },
  });
  await f.adapter.connect();
  for (const workspaces of [false, true]) {
    const ready = new Promise<void>((resolve) => (previewReady = resolve));
    const preview = workspaces
      ? f.adapter.listWorkspaces(true)
      : f.adapter.listThreads({ indexed: true });
    await ready;
    if (workspaces) await f.adapter.listWorkspaces();
    else await f.adapter.listThreads();
    f.socket.reply(previewRequest, {
      data: [baseThread({ cwd: '/stale-index', name: 'Stale title' })],
      nextCursor: null,
    });
    await preview;
    f.socket.push({
      method: 'thread/status/changed',
      params: { threadId: 'thread-1', status: { type: 'active' } },
    });
    const event = f.events.at(-1)!;
    assert.equal(event.type, 'thread.changed');
    if (event.type === 'thread.changed') {
      assert.equal(event.thread.cwd, '/repaired');
      assert.equal(event.thread.title, 'Repaired title');
    }
  }
});

for (const firstIndexed of [false, true])
  test(`concurrent workspace scans isolate removals and restorations when ${firstIndexed ? 'indexed' : 'full'} finishes first`, async (t) => {
    const rows = ['archived', 'deleted', 'closed', 'restarted', 'later-archived'].map((id) =>
      baseThread({ id, cwd: `/${id}/old`, updatedAt: 100 }),
    );
    const tails = new Map<boolean, Message>();
    let releaseReady!: () => void;
    const ready = new Promise<void>((resolve) => (releaseReady = resolve));
    const f = fixture(t, {
      handler(message, socket) {
        if (message.method !== 'thread/list') return false;
        const indexed = message.params.useStateDbOnly === true;
        if (message.params.limit === 40) socket.reply(message, { data: rows, nextCursor: null });
        else if (!message.params.cursor)
          socket.reply(message, { data: rows, nextCursor: indexed ? 'index-tail' : 'full-tail' });
        else {
          tails.set(indexed, message);
          if (tails.size === 2) releaseReady();
        }
        return true;
      },
    });
    await f.adapter.connect();
    await f.adapter.listThreads();
    const full = f.adapter.listWorkspaces();
    const preview = f.adapter.listWorkspaces(true);
    await ready;
    for (const id of ['archived', 'restarted'])
      f.socket.push({ method: 'thread/archived', params: { threadId: id } });
    f.socket.push({ method: 'thread/deleted', params: { threadId: 'deleted' } });
    f.socket.push({ method: 'thread/closed', params: { threadId: 'closed' } });
    f.socket.push({
      method: 'thread/started',
      params: { thread: baseThread({ id: 'restarted', cwd: '/restarted/new', updatedAt: 200 }) },
    });
    f.socket.push({
      method: 'turn/started',
      params: { threadId: 'restarted', turn: { id: 'restarted-turn', items: [] } },
    });
    f.socket.reply(tails.get(firstIndexed)!, { data: rows, nextCursor: null });
    const first = await (firstIndexed ? preview : full);
    assert.deepEqual(first.map((workspace) => workspace.cwd).sort(), [
      '/closed/old',
      '/later-archived/old',
      '/restarted/new',
    ]);
    // The other scan still needs its own removal guard after the first settles.
    f.socket.push({ method: 'thread/archived', params: { threadId: 'later-archived' } });
    for (const id of ['archived', 'deleted'])
      f.socket.push({
        method: 'thread/status/changed',
        params: { threadId: id, status: { type: 'active' } },
      });
    f.socket.push({
      method: 'thread/started',
      params: { thread: baseThread({ id: 'archived', cwd: '/archived/restored', updatedAt: 300 }) },
    });
    f.socket.push({
      method: 'turn/started',
      params: { threadId: 'archived', turn: { id: 'restored-turn', items: [] } },
    });
    f.socket.reply(tails.get(!firstIndexed)!, { data: rows, nextCursor: null });
    const second = await (firstIndexed ? full : preview);
    assert.deepEqual(second.map((workspace) => workspace.cwd).sort(), [
      '/archived/restored',
      '/closed/old',
      '/restarted/new',
    ]);
    for (const [id, cwd, turnId] of [
      ['archived', '/archived/restored', 'restored-turn'],
      ['restarted', '/restarted/new', 'restarted-turn'],
    ]) {
      const before = f.events.length;
      f.socket.push({
        method: 'thread/name/updated',
        params: { threadId: id, threadName: 'Still restored' },
      });
      assert.equal(f.events.length, before + 1);
      const changed = f.events.at(-1)!;
      assert.equal(changed.type, 'thread.changed');
      if (changed.type === 'thread.changed') {
        assert.equal(changed.thread.cwd, cwd);
        assert.equal(changed.thread.activeTurnId, turnId);
      }
    }
  });

for (const firstIndexed of [false, true])
  test(`unarchive and a fresh full read survive the remaining ${firstIndexed ? 'full' : 'index'} scan cleanup`, async (t) => {
    const tails = new Map<boolean, Message>();
    let releaseReady!: () => void;
    const ready = new Promise<void>((resolve) => (releaseReady = resolve));
    let restored = false;
    const f = fixture(t, {
      handler(message, socket) {
        if (message.method !== 'thread/list') return false;
        if (message.params.limit === 40) {
          socket.reply(message, {
            data: [baseThread({ cwd: restored ? '/restored' : '/before-archive' })],
            nextCursor: null,
          });
        } else if (!message.params.cursor)
          socket.reply(message, {
            data: [baseThread({ cwd: '/before-archive' })],
            nextCursor: 'tail',
          });
        else {
          tails.set(message.params.useStateDbOnly === true, message);
          if (tails.size === 2) releaseReady();
        }
        return true;
      },
    });
    await f.adapter.connect();
    await f.adapter.listThreads();
    const full = f.adapter.listWorkspaces();
    const preview = f.adapter.listWorkspaces(true);
    await ready;
    f.socket.push({ method: 'thread/archived', params: { threadId: 'thread-1' } });
    f.socket.reply(tails.get(firstIndexed)!, { data: [], nextCursor: null });
    assert.deepEqual(await (firstIndexed ? preview : full), []);
    f.socket.push({ method: 'thread/unarchived', params: { threadId: 'thread-1' } });
    restored = true;
    assert.equal((await f.adapter.listThreads()).data[0].cwd, '/restored');
    f.socket.push({
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'restored-turn', items: [] } },
    });
    f.socket.reply(tails.get(!firstIndexed)!, {
      data: [baseThread({ cwd: '/before-archive' })],
      nextCursor: null,
    });
    const remaining = await (firstIndexed ? full : preview);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].cwd, '/restored');
    assert.equal(remaining[0].visibilityThreads![0].activeTurnId, 'restored-turn');
    const before = f.events.length;
    f.socket.push({
      method: 'thread/status/changed',
      params: { threadId: 'thread-1', status: { type: 'active' } },
    });
    assert.equal(f.events.length, before + 1);
    const changed = f.events.at(-1)!;
    assert.equal(changed.type, 'thread.changed');
    if (changed.type === 'thread.changed') {
      assert.equal(changed.thread.cwd, '/restored');
      assert.equal(changed.thread.activeTurnId, 'restored-turn');
    }
  });

test('unsupported index previews reject independently and remain retryable without falling back silently', async (t) => {
  let unsupported = true;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      if (message.params.useStateDbOnly === true && unsupported)
        socket.push({ id: message.id, error: { code: -32602, message: 'Unsupported parameter' } });
      else socket.reply(message, { data: [baseThread()], nextCursor: null });
      return true;
    },
  });
  await f.adapter.connect();
  const results = await Promise.allSettled([
    f.adapter.listWorkspaces(true),
    f.adapter.listWorkspaces(),
  ]);
  assert.equal(results[0].status, 'rejected');
  if (results[0].status === 'rejected') assert.equal(results[0].reason.code, 'CODEX_-32602');
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(requests(f.socket, 'thread/list').length, 2);
  unsupported = false;
  assert.equal((await f.adapter.listWorkspaces(true)).length, 1);
  assert.equal(requests(f.socket, 'thread/list').length, 3);
});

test('workspace scans merge live new and revived threads missing from later pages without restoring unrelated cached paths', async (t) => {
  const cached = [
    baseThread({ id: 'revived', cwd: '/revived/path', updatedAt: 100, recencyAt: 90 }),
    baseThread({ id: 'old-cache', cwd: '/unrelated/cached/path', updatedAt: 99 }),
  ];
  const overlap = baseThread({ id: 'overlap', cwd: '/old/path', updatedAt: 200 });
  const steady = baseThread({ id: 'steady', cwd: '/steady/path', updatedAt: 150 });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      if (message.params.limit === 40) {
        socket.reply(message, { data: cached, nextCursor: null });
      } else if (!message.params.cursor) {
        socket.reply(message, { data: [overlap, steady], nextCursor: 'page-2' });
      } else {
        socket.push({
          method: 'thread/started',
          params: {
            thread: baseThread({
              id: 'new-live',
              cwd: '/new/path',
              updatedAt: 400,
              recencyAt: 400,
            }),
          },
        });
        socket.push({
          method: 'thread/started',
          params: { thread: baseThread({ id: 'overlap', cwd: '/moved/path', updatedAt: 500 }) },
        });
        socket.push({
          method: 'turn/started',
          params: { threadId: 'revived', turn: { id: 'revived-turn', items: [] } },
        });
        socket.reply(message, {
          data: [overlap, baseThread({ id: 'steady', cwd: '/stale/path', updatedAt: 1 })],
          nextCursor: null,
        });
      }
      return true;
    },
  });
  await f.adapter.connect();
  await f.adapter.listThreads();
  const scanStartedAt = Date.now();
  const workspaces = await f.adapter.listWorkspaces();
  assert.deepEqual(workspaces.map((workspace) => workspace.cwd).sort(), [
    '/moved/path',
    '/new/path',
    '/revived/path',
    '/steady/path',
  ]);
  assert.equal(
    workspaces.reduce((count, workspace) => count + workspace.threadCount, 0),
    4,
  );
  assert.equal(
    new Set(
      workspaces.flatMap((workspace) => workspace.visibilityThreads!.map((thread) => thread.id)),
    ).size,
    4,
  );
  const revived = workspaces.find((workspace) => workspace.cwd === '/revived/path')!;
  assert.equal(revived.activeCount, 1);
  assert.equal(revived.visibilityThreads![0].activeTurnId, 'revived-turn');
  assert.ok(revived.visibilityThreads![0].lastActivityAt! >= scanStartedAt);
  assert.equal(workspaces.find((workspace) => workspace.cwd === '/moved/path')!.updatedAt, 500_000);
  assert.equal(
    workspaces.find((workspace) => workspace.cwd === '/new/path')!.visibilityThreads![0]
      .lastActivityAt,
    400_000,
  );
  assert.equal(requests(f.socket, 'thread/list').length, 3);
});

test('workspace scan removals exclude deleted and archived threads, retain closed threads and expire before later restoration', async (t) => {
  const rows = ['deleted', 'archived', 'closed'].map((id) =>
    baseThread({ id, cwd: `/${id}/path` }),
  );
  let restoring = false;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      if (message.params.limit === 40 || restoring) {
        socket.reply(message, { data: restoring ? [rows[1]] : rows, nextCursor: null });
      } else if (!message.params.cursor) {
        socket.reply(message, { data: rows, nextCursor: 'page-2' });
      } else {
        for (const name of ['deleted', 'archived', 'closed']) {
          socket.push({ method: `thread/${name}`, params: { threadId: name } });
          // Late status notifications must not recreate a removed cache entry.
          socket.push({
            method: 'thread/status/changed',
            params: { threadId: name, status: { type: 'active' } },
          });
        }
        for (const id of ['transient', 'restarted']) {
          socket.push({
            method: 'thread/started',
            params: { thread: baseThread({ id, cwd: `/${id}/old` }) },
          });
          socket.push({ method: 'thread/archived', params: { threadId: id } });
        }
        socket.push({
          method: 'thread/started',
          params: { thread: baseThread({ id: 'restarted', cwd: '/restarted/new' }) },
        });
        socket.reply(message, { data: rows, nextCursor: null });
      }
      return true;
    },
  });
  await f.adapter.connect();
  await f.adapter.listThreads();
  const workspaces = await f.adapter.listWorkspaces();
  assert.deepEqual(workspaces.map((workspace) => workspace.cwd).sort(), [
    '/closed/path',
    '/restarted/new',
  ]);
  assert.equal(workspaces.find((workspace) => workspace.cwd === '/closed/path')!.activeCount, 1);
  restoring = true;
  f.socket.push({ method: 'thread/unarchived', params: { threadId: 'archived' } });
  const restored = await f.adapter.listWorkspaces();
  assert.deepEqual(
    restored.map((workspace) => workspace.cwd),
    ['/archived/path'],
  );
  assert.equal(restored[0].activeCount, 0);
});

test('workspace scans reject cursor cycles without partial results and can be retried', async (t) => {
  let cyclic = true;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
      if (cyclic && !message.params.cursor)
        socket.push({ method: 'thread/archived', params: { threadId: 'thread-1' } });
      socket.reply(message, {
        data: [baseThread()],
        nextCursor: cyclic ? 'repeated-cursor' : null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.listWorkspaces(), { code: 'INVALID_PAGINATION' });
  assert.equal(requests(f.socket, 'thread/list').length, 2);
  cyclic = false;
  assert.deepEqual(await f.adapter.listWorkspaces(), [
    {
      cwd: '/project',
      threadCount: 1,
      activeCount: 0,
      updatedAt: 1_800_000_000_000,
      visibilityThreads: [{ id: 'thread-1', status: 'idle', updatedAt: 1_800_000_000_000 }],
    },
  ]);
  assert.equal(requests(f.socket, 'thread/list').at(-1)?.params.cursor, undefined);
});

test('workspace directory metadata uses the target RPC with literal paths and validates its response', async (t) => {
  let metadata: unknown = { isDirectory: true, isFile: false, isSymlink: false };
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'fs/getMetadata') return false;
      socket.reply(message, metadata);
      return true;
    },
  });
  await f.adapter.connect();
  const path = '/remote/path $(literal);`literal`/link/../repo';
  assert.equal(await f.adapter.workspaceDirectory(path), true);
  assert.deepEqual(requests(f.socket, 'fs/getMetadata')[0].params, { path });
  metadata = { isDirectory: false, isFile: true };
  assert.equal(await f.adapter.workspaceDirectory(path), false);
  for (const invalid of [null, {}, { isDirectory: 'true' }]) {
    metadata = invalid;
    await assert.rejects(f.adapter.workspaceDirectory(path), {
      code: 'INVALID_WORKSPACE_METADATA',
    });
  }
  assert.equal(requests(f.socket, 'thread/start').length, 0);
});

test('unsupported or failed workspace metadata RPCs fail without probing through shell commands', async (t) => {
  let code = -32601;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'fs/getMetadata') return false;
      socket.push({ id: message.id, error: { code, message: 'metadata unavailable' } });
      return true;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.workspaceDirectory('/remote/repo'), { code: 'CODEX_-32601' });
  code = -32603;
  await assert.rejects(f.adapter.workspaceDirectory('/remote/missing'), { code: 'CODEX_-32603' });
  assert.equal(requests(f.socket, 'fs/getMetadata').length, 2);
  assert.equal(requests(f.socket, 'command/exec').length, 0);
  assert.equal(requests(f.socket, 'thread/start').length, 0);
});

test('passive subscription preserves backend settings and pages chronological items with original image paths', async (t) => {
  const f = fixture(t, { active: true });
  await f.adapter.connect();
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.deepEqual(requests(f.socket, 'thread/resume')[0].params, {
    threadId: 'thread-1',
    excludeTurns: true,
    initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'summary' },
  });
  assert.equal(snapshot.thread.activeTurnId, 'turn-1');
  assert.deepEqual(
    snapshot.items.map((i) => i.id),
    ['user-0', 'assistant-0'],
  );
  assert.deepEqual(snapshot.items[0].images, ['/private/upload.png']);
  assert.equal(snapshot.settings?.mode, 'default');
  await f.adapter.snapshot('thread-1', 'older-items');
  assert.equal(requests(f.socket, 'thread/items/list').at(-1)?.params.cursor, 'older-items');
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('an active writer falls back to read-only history with pagination and no join retries', async (t) => {
  const items = Array.from({ length: 65 }, (_, i) => ({
    id: `item-${i}`,
    type: 'agentMessage',
    text: `persisted ${i}`,
  }));
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.reply(message, {
          data: (message.params.cursor ? items.slice(0, 5) : items.slice(5))
            .map((item) => ({ turnId: 'persisted-turn', item }))
            .reverse(),
          nextCursor: message.params.cursor ? null : 'older-persisted-items',
        });
        return true;
      }
      if (message.method !== 'thread/resume') return false;
      socket.push({
        id: message.id,
        error: { code: -32600, message: 'thread thread-1 already has an active writer' },
      });
      return true;
    },
  });
  f.state.thread.turns = [{ id: 'persisted-turn', status: 'completed', itemsView: 'full', items }];
  await f.adapter.connect();
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.equal(snapshot.readOnly, true);
  assert.deepEqual(snapshot.pendingRequests, []);
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    items.slice(5).map((item) => item.id),
  );
  assert.equal(snapshot.nextCursor, 'older-persisted-items');
  items.push({ id: 'item-65', type: 'agentMessage', text: 'appended while reading older history' });
  const older = await f.adapter.snapshot('thread-1', snapshot.nextCursor!);
  assert.equal(older.readOnly, true);
  assert.equal(older.nextCursor, null);
  assert.deepEqual(
    older.items.map((item) => item.id),
    items.slice(0, 5).map((item) => item.id),
  );
  const refreshed = await f.adapter.subscribe('thread-1');
  assert.equal(refreshed.readOnly, true);
  assert.equal(refreshed.items.at(-1)?.id, 'item-65');
  assert.equal(requests(f.socket, 'thread/resume').length, 1);
  assert.equal(
    requests(f.socket, 'thread/items/list').filter((m) => m.params.limit === 60).length,
    3,
  );
  assert.equal(
    requests(f.socket, 'thread/items/list').filter((m) => m.params.limit === 100).length,
    1,
  );
  assert.equal(requests(f.socket, 'thread/items/list')[1].params.cursor, 'older-persisted-items');
  assert.ok(requests(f.socket, 'thread/read').every((message) => !message.params.includeTurns));
});

test('read-only threads reject sends, interrupts and approval responses until explicit retry succeeds', async (t) => {
  let occupied = true;
  const f = fixture(t, {
    replayRequest: true,
    handler(message, socket) {
      if (message.method !== 'thread/resume' || !occupied) return false;
      socket.push({
        id: message.id,
        error: { code: -32600, message: 'thread thread-1 already has an active writer' },
      });
      return true;
    },
  });
  await f.adapter.connect();
  f.socket.push({
    id: 77,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-1', command: 'echo approval' },
  });
  const requestId = pending(f.events).at(-1)!.request.id;
  await f.adapter.subscribe('thread-1');
  await assert.rejects(f.adapter.send({ threadId: 'thread-1', text: 'must not send' }), {
    code: 'THREAD_READ_ONLY',
  });
  await assert.rejects(f.adapter.interrupt('thread-1', 'turn-1'), { code: 'THREAD_READ_ONLY' });
  await assert.rejects(f.adapter.respond(requestId, { decision: 'accept' }), {
    code: 'THREAD_READ_ONLY',
  });
  f.socket.push({
    id: 78,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-1', command: 'echo later approval' },
  });
  assert.equal(pending(f.events).length, 1);
  assert.equal(f.socket.sent.filter((message) => message.id === 77 || message.id === 78).length, 0);
  assert.equal(requests(f.socket, 'thread/resume').length, 1);
  for (const method of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/settings/update'])
    assert.equal(requests(f.socket, method).length, 0);
  const stillOccupied = await f.adapter.subscribe('thread-1', true);
  assert.equal(stillOccupied.readOnly, true);
  occupied = false;
  assert.equal((await f.adapter.subscribe('thread-1')).readOnly, true);
  assert.equal(requests(f.socket, 'thread/resume').length, 2);
  const recovered = await f.adapter.subscribe('thread-1', true);
  assert.equal(recovered.readOnly, undefined);
  assert.equal(recovered.pendingRequests.length, 3);
  assert.equal(requests(f.socket, 'thread/resume').length, 3);
  await f.adapter.send({ threadId: 'thread-1', text: 'now writable' });
  assert.equal(requests(f.socket, 'turn/start').length, 1);
});

test('an active writer reported by the compatibility resume retry still becomes read-only', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/resume') return false;
      socket.push({
        id: message.id,
        error: message.params.initialTurnsPage
          ? { code: -32601, message: 'list_turns is not supported yet' }
          : { code: -32600, message: 'thread thread-1 already has an active writer' },
      });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.equal(snapshot.readOnly, true);
  assert.equal(snapshot.items.length, 2);
  assert.equal(requests(f.socket, 'thread/resume').length, 2);
  assert.equal((await f.adapter.subscribe('thread-1')).readOnly, true);
  assert.equal(requests(f.socket, 'thread/resume').length, 2);
});

test('a send discovering an active writer never becomes a mutation', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/resume') return false;
      socket.push({
        id: message.id,
        error: { code: -32600, message: 'thread thread-1 already has an active writer' },
      });
      return true;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.send({ threadId: 'thread-1', text: 'must not send' }), {
    code: 'THREAD_READ_ONLY',
  });
  assert.equal(requests(f.socket, 'thread/resume').length, 1);
  assert.equal(requests(f.socket, 'turn/start').length, 0);
  assert.equal(requests(f.socket, 'turn/steer').length, 0);
});

test('only the exact thread-specific active-writer error enables read-only fallback', async (t) => {
  for (const [code, message] of [
    [-32600, 'thread thread-other already has an active writer'],
    [-32600, 'permission denied: thread thread-1 already has an active writer'],
    [-32600, 'thread thread-1 already has an active writer; unable to read'],
    [-32600, 'no rollout found for thread id thread-1'],
    [-32603, 'thread thread-1 already has an active writer'],
  ]) {
    const f = fixture(t, {
      handler(request, socket) {
        if (request.method !== 'thread/resume') return false;
        socket.push({ id: request.id, error: { code, message } });
        return true;
      },
    });
    await f.adapter.connect();
    await assert.rejects(f.adapter.subscribe('thread-1'), { message });
    assert.equal(requests(f.socket, 'thread/resume').length, 1);
    assert.equal(requests(f.socket, 'thread/read').length, 0);
  }
});

test('read-only fallback propagates unreadable and incomplete history instead of inventing an empty thread', async (t) => {
  let unreadable = true;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list' || message.method === 'thread/turns/list') {
        socket.push({
          id: message.id,
          error: {
            code: -32601,
            message:
              message.method === 'thread/items/list'
                ? 'thread/items/list is not supported yet'
                : 'list_turns is not supported yet',
          },
        });
        return true;
      }
      if (message.method === 'thread/resume') {
        socket.push({
          id: message.id,
          error: { code: -32600, message: 'thread thread-1 already has an active writer' },
        });
        return true;
      }
      if (message.method === 'thread/read' && unreadable) {
        socket.push({ id: message.id, error: { code: -32600, message: 'permission denied' } });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.subscribe('thread-1'), /permission denied/);
  unreadable = false;
  f.state.thread.turns = [{ id: 'turn-1', status: 'completed', itemsView: 'summary' }];
  await assert.rejects(f.adapter.subscribe('thread-1'), { code: 'INCOMPLETE_HISTORY' });
  f.state.thread.turns = [];
  assert.equal((await f.adapter.subscribe('thread-1')).readOnly, true);
  assert.equal(requests(f.socket, 'thread/resume').length, 1);
});

test('read-only state survives reconnect without attempting to acquire another writer', async (t) => {
  const f = fixture(t, {
    reconnect: 5,
    handler(message, socket) {
      if (message.method !== 'thread/resume') return false;
      socket.push({
        id: message.id,
        error: { code: -32600, message: 'thread thread-1 already has an active writer' },
      });
      return true;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.terminate();
  for (let i = 0; i < 50 && (f.sockets.length < 2 || !f.adapter.connection.connected); i++)
    await delay(5);
  assert.equal(f.sockets.length, 2);
  assert.equal(f.adapter.connection.connected, true);
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.equal(snapshot.readOnly, true);
  assert.equal(f.sockets.flatMap((socket) => requests(socket, 'thread/resume')).length, 1);
  assert.ok(requests(f.socket, 'thread/read').length > 0);
});

test('explicit unsupported item pagination falls back to full turn pages with independent cursors', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'thread/items/list is not supported yet' },
        });
        return true;
      }
      if (message.method === 'thread/turns/list' && message.params.itemsView === 'full') {
        socket.reply(message, {
          data: message.params.cursor
            ? [
                {
                  id: 'turn-old',
                  itemsView: 'full',
                  items: [
                    {
                      id: 'older',
                      type: 'userMessage',
                      content: [{ type: 'text', text: 'older' }],
                    },
                  ],
                },
              ]
            : [
                {
                  id: 'turn-new',
                  itemsView: 'full',
                  items: [
                    {
                      id: 'new-user',
                      type: 'userMessage',
                      content: [{ type: 'text', text: 'new' }],
                    },
                    { id: 'new-agent', type: 'agentMessage', text: 'reply' },
                  ],
                },
                {
                  id: 'turn-before',
                  itemsView: 'full',
                  items: [
                    {
                      id: 'before-user',
                      type: 'userMessage',
                      content: [{ type: 'text', text: 'before' }],
                    },
                    { id: 'before-agent', type: 'agentMessage', text: 'previous' },
                  ],
                },
              ],
          nextCursor: message.params.cursor ? null : 'opaque-server-turn-cursor',
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const first = await f.adapter.subscribe('thread-1');
  assert.deepEqual(
    first.items.map((i) => i.id),
    ['before-user', 'before-agent', 'new-user', 'new-agent'],
  );
  assert.match(first.nextCursor!, /^phone-turns-v1:/);
  const second = await f.adapter.snapshot('thread-1', first.nextCursor!);
  assert.deepEqual(
    second.items.map((i) => i.id),
    ['older'],
  );
  assert.equal(second.nextCursor, null);
  assert.equal(requests(f.socket, 'thread/items/list').length, 1);
  assert.equal(
    requests(f.socket, 'thread/turns/list')
      .filter((m) => m.params.itemsView === 'full')
      .at(-1)?.params.cursor,
    'opaque-server-turn-cursor',
  );
  await assert.rejects(f.adapter.snapshot('thread-1', 'old-native-item-cursor'), {
    code: 'HISTORY_CURSOR_CHANGED',
  });
});

test('history fallback never masks unloaded-thread or permission errors', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({ id: message.id, error: { code: -32600, message: 'thread not loaded' } });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.snapshot('thread-1'), { code: 'CODEX_-32600' });
  assert.equal(
    requests(f.socket, 'thread/turns/list').filter((m) => m.params.itemsView === 'full').length,
    0,
  );
});

test('fresh idle threads have empty history and peers can join before the first user message', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'thread/items/list is not supported yet' },
        });
        return true;
      }
      if (
        message.method === 'thread/turns/list' ||
        (message.method === 'thread/resume' && message.params.initialTurnsPage)
      ) {
        socket.push({
          id: message.id,
          error: {
            code: -32600,
            message:
              'thread thread-1 is not materialized yet; thread/turns/list is unavailable before first user message',
          },
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const joined = await f.adapter.subscribe('thread-1');
  assert.deepEqual(joined.items, []);
  assert.equal(joined.nextCursor, null);
  assert.equal(joined.thread.status, 'idle');
  assert.deepEqual(requests(f.socket, 'thread/resume')[1].params, {
    threadId: 'thread-1',
    excludeTurns: true,
  });
  const created = await f.adapter.createThread({ cwd: '/project' });
  assert.deepEqual(created.items, []);
  assert.equal(requests(f.socket, 'thread/start').length, 1);
});

test('unmaterialized history error is not hidden when runtime metadata is active', async (t) => {
  const f = fixture(t, {
    active: true,
    handler(message, socket) {
      if (message.method === 'thread/turns/list') {
        socket.push({
          id: message.id,
          error: {
            code: -32600,
            message:
              'thread thread-1 is not materialized yet; thread/turns/list is unavailable before first user message',
          },
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.snapshot('thread-1'), { code: 'CODEX_-32600' });
});

test('transient list_turns rejection reads real full history with stable item anchors, then retries native pages', async (t) => {
  let unavailable = true;
  const items = Array.from({ length: 65 }, (_, i) => ({
    id: `item-${i}`,
    type: 'agentMessage',
    text: `message ${i}`,
  }));
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'thread/items/list is not supported yet' },
        });
        return true;
      }
      if (message.method === 'thread/turns/list' && unavailable) {
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'list_turns is not supported yet' },
        });
        return true;
      }
      if (message.method === 'thread/turns/list' && message.params.itemsView === 'full') {
        socket.reply(message, {
          data: [{ id: 'turn-full', status: 'completed', itemsView: 'full', items }],
          nextCursor: null,
        });
        return true;
      }
      if (message.method === 'thread/read' && message.params.includeTurns) {
        socket.reply(message, {
          thread: baseThread({
            turns: [{ id: 'turn-full', status: 'completed', itemsView: 'full', items }],
          }),
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const first = await f.adapter.snapshot('thread-1');
  assert.deepEqual(
    first.items.map((i) => i.id),
    items.slice(5).map((i) => i.id),
  );
  assert.match(first.nextCursor!, /^phone-read-v1:/);
  assert.equal(requests(f.socket, 'thread/read').filter((m) => m.params.includeTurns).length, 1);
  items.push({ id: 'item-65', type: 'agentMessage', text: 'appended while paging' });
  unavailable = false;
  const older = await f.adapter.snapshot('thread-1', first.nextCursor!);
  assert.deepEqual(
    older.items.map((i) => i.id),
    items.slice(0, 5).map((i) => i.id),
  );
  assert.equal(older.nextCursor, null);
  const fullListCalls = requests(f.socket, 'thread/turns/list').filter(
    (m) => m.params.itemsView === 'full',
  ).length;
  const recovered = await f.adapter.snapshot('thread-1');
  assert.equal(
    requests(f.socket, 'thread/turns/list').filter((m) => m.params.itemsView === 'full').length,
    fullListCalls + 1,
  );
  assert.deepEqual(
    recovered.items.map((i) => i.id),
    items.map((i) => i.id),
  );
});

test('active steering and passive resume recover only the precise transient turn-list error', async (t) => {
  const f = fixture(t, {
    active: true,
    handler(message, socket) {
      if (
        message.method === 'thread/turns/list' ||
        (message.method === 'thread/resume' && message.params.initialTurnsPage)
      ) {
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'list_turns is not supported yet' },
        });
        return true;
      }
      if (message.method === 'thread/read' && message.params.includeTurns) {
        socket.reply(message, {
          thread: baseThread({
            status: { type: 'active' },
            turns: [{ id: 'actual-active', status: 'inProgress', itemsView: 'full', items: [] }],
          }),
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.send({ threadId: 'thread-1', text: 'continue' });
  assert.deepEqual(requests(f.socket, 'thread/resume')[1].params, {
    threadId: 'thread-1',
    excludeTurns: true,
  });
  assert.equal(requests(f.socket, 'turn/steer')[0].params.expectedTurnId, 'actual-active');
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('unrelated turn-list errors and incomplete full reads never become empty successful history', async (t) => {
  let exact = false;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/turns/list') {
        socket.push({
          id: message.id,
          error: {
            code: -32601,
            message: exact ? 'list_turns is not supported yet' : 'another method is unavailable',
          },
        });
        return true;
      }
      if (message.method === 'thread/read' && message.params.includeTurns) {
        socket.reply(message, { thread: { id: 'thread-1', status: { type: 'idle' } } });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.snapshot('thread-1'), /another method is unavailable/);
  assert.equal(requests(f.socket, 'thread/read').filter((m) => m.params.includeTurns).length, 0);
  exact = true;
  await assert.rejects(f.adapter.snapshot('thread-1'), { code: 'INCOMPLETE_HISTORY' });
});

test('simultaneous snapshots share backend reads only while the same generation and revision is pending', async (t) => {
  const held: { message: Message; socket: FakeSocket }[] = [];
  let hold = true;
  const f = fixture(t, {
    handler(message, socket) {
      if (hold && message.method === 'thread/items/list') {
        held.push({ message, socket });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const first = f.adapter.snapshot('thread-1');
  const second = f.adapter.snapshot('thread-1');
  const third = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.equal(held.length, 1);
  assert.equal(requests(f.socket, 'thread/read').length, 1);
  assert.equal(requests(f.socket, 'thread/turns/list').length, 1);
  held[0].socket.reply(held[0].message, { data: [], nextCursor: null });
  const results = await Promise.all([first, second, third]);
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], results[2]);
  hold = false;
  await f.adapter.snapshot('thread-1');
  assert.equal(requests(f.socket, 'thread/items/list').length, 2, 'completed reads are not cached');
});

test('unrelated conversation and account events preserve an in-flight snapshot but own changes do not', async (t) => {
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      held.push({ message, socket });
      return true;
    },
  });
  await f.adapter.connect();
  const first = f.adapter.snapshot('thread-1');
  await delay(0);
  f.socket.push({
    method: 'item/started',
    params: {
      threadId: 'other',
      turnId: 'turn-other',
      item: { id: 'other-item', type: 'agentMessage', text: '' },
    },
  });
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: { threadId: 'other', turnId: 'turn-other', itemId: 'other-item', delta: 'new' },
  });
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 'other', tokenUsage: { total: { totalTokens: 10 } } },
  });
  f.socket.push({ method: 'account/updated', params: {} });
  const same = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.equal(held.length, 1);
  f.socket.push({
    method: 'thread/settings/updated',
    params: {
      threadId: 'thread-1',
      threadSettings: { model: 'gpt-test', reasoningEffort: 'high' },
    },
  });
  const changed = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.equal(held.length, 2, 'same-conversation settings still invalidate earlier reads');
  (f.adapter as unknown as { event(event: GatewayEvent): void }).event({ type: 'resync' });
  const global = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.equal(held.length, 3, 'global resync must still invalidate the same conversation');
  for (const entry of held) entry.socket.reply(entry.message, { data: [], nextCursor: null });
  const [a, b] = await Promise.all([first, same, changed, global]);
  assert.deepEqual(a, b);
  assert.equal(requests(f.socket, 'thread/read').length, 3);
});

// Exercise deadlines at the private shared-read boundary: public snapshots use
// it for both independent optional scans, which intentionally have separate budgets.
function historyReader(adapter: CodexAdapter) {
  return adapter as unknown as {
    historyPage(
      threadId: string,
      cursor?: string,
      deadline?: number,
    ): Promise<Record<string, unknown>>;
  };
}

test('shared history pages isolate caller deadlines and do not retain completed pages', async (t) => {
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    timeout: 500,
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      held.push({ message, socket });
      return true;
    },
  });
  await f.adapter.connect();
  const reader = historyReader(f.adapter);
  const short = assert.rejects(reader.historyPage('thread-1', 'older', Date.now() + 20), {
    code: 'TIMEOUT',
  });
  const long = reader.historyPage('thread-1', 'older', Date.now() + 400);
  await short;
  assert.equal(held.length, 1, 'short and longer budgets share the same live request');
  held[0].socket.reply(held[0].message, { data: [{ item: { id: 'shared' } }], nextCursor: null });
  assert.equal(((await long).data as any[])[0].item.id, 'shared');
  const fresh = reader.historyPage('thread-1', 'older', Date.now() + 400);
  await delay(0);
  assert.equal(held.length, 2, 'only in-flight work is reused');
  held[1].socket.reply(held[1].message, { data: [], nextCursor: null });
  await fresh;
});

test('history fallback remains shared after one caller deadline and preserves cursor compatibility', async (t) => {
  let full: { message: Message; socket: FakeSocket } | undefined;
  const f = fixture(t, {
    timeout: 500,
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({ id: message.id, error: { code: -32601, message: 'unsupported' } });
        return true;
      }
      if (message.method === 'thread/turns/list') {
        full = { message, socket };
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const reader = historyReader(f.adapter);
  const short = assert.rejects(reader.historyPage('thread-1', undefined, Date.now() + 20), {
    code: 'TIMEOUT',
  });
  const longer = reader.historyPage('thread-1', undefined, Date.now() + 400);
  await short;
  assert.equal(requests(f.socket, 'thread/items/list').length, 1);
  assert.equal(requests(f.socket, 'thread/turns/list').length, 1);
  assert.ok(full);
  full.socket.reply(full.message, {
    data: [{ id: 'turn', items: [{ id: 'body', type: 'agentMessage', text: 'body' }] }],
    nextCursor: 'turn-next',
  });
  const page = await longer;
  assert.ok(String(page.nextCursor).startsWith('phone-turns-v1:'));
  await assert.rejects(reader.historyPage('thread-1', 'raw-items-cursor'), {
    code: 'HISTORY_CURSOR_CHANGED',
  });
});

test('expired history consumers stop local waiting and late replies cannot start fallback reads', async (t) => {
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    timeout: 500,
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      held.push({ message, socket });
      return true;
    },
  });
  await f.adapter.connect();
  const reader = historyReader(f.adapter);
  await assert.rejects(reader.historyPage('thread-1', 'older', Date.now() + 15), {
    code: 'TIMEOUT',
  });
  held[0].socket.push({ id: held[0].message.id, error: { code: -32601, message: 'unsupported' } });
  await delay(0);
  assert.equal(requests(f.socket, 'thread/turns/list').length, 0);
  const fresh = reader.historyPage('thread-1', 'older', Date.now() + 400);
  await delay(0);
  assert.equal(held.length, 2, 'a new consumer must not join the expired read');
  held[1].socket.reply(held[1].message, { data: [], nextCursor: null });
  await fresh;
});

test('history sharing separates threads, cursor sizes, semantic changes and connection generations', async (t) => {
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      held.push({ message, socket });
      return true;
    },
  });
  await f.adapter.connect();
  const reader = historyReader(f.adapter);
  const reads = [
    reader.historyPage('thread-1', 'older'),
    reader.historyPage('thread-1', 'older', Date.now() + 400),
    reader.historyPage('thread-2', 'older'),
    reader.historyPage('thread-1', 'another'),
  ];
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 'thread-1', tokenUsage: { total: { totalTokens: 10 } } },
  });
  reads.push(reader.historyPage('thread-1', 'older'));
  await delay(0);
  assert.equal(held.length, 5);
  assert.equal(held[0].message.params.limit, 60);
  assert.equal(held[1].message.params.limit, 100);
  const failures = reads.map((read) => assert.rejects(read, { code: 'DISCONNECTED' }));
  f.socket.terminate();
  await Promise.all(failures);
  await f.adapter.connect();
  const fresh = reader.historyPage('thread-1', 'older');
  await delay(0);
  assert.equal(held.length, 6);
  held[5].socket.reply(held[5].message, { data: [], nextCursor: null });
  await fresh;
});

test('snapshot coalescing separates threads, cursors and metadata or approval events', async (t) => {
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/read') {
        socket.reply(message, { thread: baseThread({ id: message.params.threadId }) });
        return true;
      }
      if (message.method === 'thread/items/list') {
        held.push({ message, socket });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const reads = [
    f.adapter.snapshot('thread-1'),
    f.adapter.snapshot('thread-2'),
    f.adapter.snapshot('thread-1', 'older'),
  ];
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 'thread-1', tokenUsage: { total: { totalTokens: 25 } } },
  });
  reads.push(f.adapter.snapshot('thread-1'));
  f.socket.push({
    id: 'approval',
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-1', command: 'echo hello' },
  });
  reads.push(f.adapter.snapshot('thread-1'));
  await delay(0);
  assert.equal(held.length, 5, 'new events must not reuse the earlier in-flight result');
  for (const entry of held) entry.socket.reply(entry.message, { data: [], nextCursor: null });
  const results = await Promise.all(reads);
  assert.equal(results[1].thread.id, 'thread-2');
  assert.ok(results[4].pendingRequests.some((request) => request.kind === 'command'));
});

test('a disconnected shared snapshot rejects all waiters and a fresh generation reads again', async (t) => {
  let held = false;
  const f = fixture(t, {
    handler(message) {
      if (held && message.method === 'thread/items/list') return true;
      return false;
    },
  });
  await f.adapter.connect();
  held = true;
  const first = assert.rejects(f.adapter.snapshot('thread-1'), { code: 'DISCONNECTED' });
  const second = assert.rejects(f.adapter.snapshot('thread-1'), { code: 'DISCONNECTED' });
  await delay(0);
  assert.equal(requests(f.socket, 'thread/items/list').length, 1);
  f.socket.terminate();
  held = false;
  await f.adapter.connect();
  const fresh = await f.adapter.snapshot('thread-1');
  await Promise.all([first, second]);
  assert.equal(fresh.items[1].text, 'answer');
  assert.equal(requests(f.socket, 'thread/items/list').length, 1);
});

test('context and old-live lookups share the same older page while preserving both results', async (t) => {
  const old = { id: 'old-tool', type: 'commandExecution', command: 'pwd', status: 'completed' };
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      if (!message.params.cursor) {
        socket.reply(message, {
          data: [
            {
              turnId: 'long-turn',
              item: { id: 'final', type: 'agentMessage', text: 'final answer' },
            },
          ],
          nextCursor: 'older',
        });
      } else held.push({ message, socket });
      return true;
    },
  });
  await f.adapter.connect();
  f.socket.push({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'long-turn', item: old },
  });
  const reading = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.equal(held.length, 1, 'the two dependent lookups must issue just one backend page read');
  held[0].socket.reply(held[0].message, {
    data: [
      { turnId: 'long-turn', item: old },
      {
        turnId: 'long-turn',
        item: { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
      },
    ],
    nextCursor: null,
  });
  const snapshot = await reading;
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    ['final'],
  );
  assert.equal(snapshot.contextUser?.id, 'prompt');
});

test('paginated context finds the nearest steering message and caches only exact item anchors', async (t) => {
  const assistant = (id: string) => ({
    turnId: 'same-turn',
    item: { id, type: 'agentMessage', text: id },
  });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      const cursor = message.params.cursor;
      if (cursor === 'older')
        socket.reply(message, {
          data: [
            assistant('scanned-answer'),
            {
              turnId: 'same-turn',
              startedAtMs: 1_800_000_003_000,
              item: {
                id: 'steering-user',
                type: 'userMessage',
                content: [{ type: 'text', text: 'Follow this later instruction' }],
              },
            },
            assistant('original-answer'),
            {
              turnId: 'same-turn',
              item: { id: 'original-user', type: 'userMessage', content: [] },
            },
          ],
          nextCursor: null,
        });
      else
        socket.reply(message, {
          data: [assistant(cursor === 'scanned' ? 'scanned-answer' : cursor || 'latest-answer')],
          nextCursor: cursor === 'unrelated' ? null : 'older',
        });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.contextUser?.id, 'steering-user');
  assert.equal(snapshot.contextUser?.createdAt, 1_800_000_003_000);
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    ['latest-answer'],
  );
  assert.equal(snapshot.nextCursor, 'older');
  assert.equal((await f.adapter.snapshot('thread-1')).contextUser?.id, 'steering-user');
  assert.equal((await f.adapter.snapshot('thread-1', 'scanned')).contextUser?.id, 'steering-user');
  assert.equal((await f.adapter.snapshot('thread-1', 'unrelated')).contextUser, undefined);
  assert.equal(
    requests(f.socket, 'thread/items/list').filter((m) => m.params.limit === 100).length,
    1,
  );
});

test('context lookup is bounded, omits unproven context and retries after reconnect', async (t) => {
  let scanned = 0;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      const id = message.params.cursor ? `older-${++scanned}` : 'latest';
      socket.reply(message, {
        data: [{ turnId: 'turn-0', item: { id, type: 'agentMessage', text: id } }],
        nextCursor: `cursor-${scanned}`,
      });
      return true;
    },
  });
  await f.adapter.connect();
  const first = await f.adapter.snapshot('thread-1');
  assert.equal(first.contextUser, undefined);
  assert.equal(first.items.length, 1);
  assert.equal(scanned, 16);
  await f.adapter.snapshot('thread-1');
  assert.equal(scanned, 16);
  f.socket.terminate();
  await f.adapter.connect();
  await f.adapter.snapshot('thread-1');
  assert.equal(scanned, 32);
});

test('context timeout preserves usable history and does not immediately repeat a failed scan', async (t) => {
  const f = fixture(t, {
    timeout: 25,
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      if (!message.params.cursor)
        socket.reply(message, {
          data: [
            {
              turnId: 'turn-0',
              item: { id: 'latest', type: 'agentMessage', text: 'visible answer' },
            },
          ],
          nextCursor: 'unresponsive-older-page',
        });
      return true;
    },
  });
  await f.adapter.connect();
  const started = Date.now();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.ok(Date.now() - started < 1000);
  assert.equal(snapshot.items[0]?.text, 'visible answer');
  assert.equal(snapshot.contextUser, undefined);
  await f.adapter.snapshot('thread-1');
  assert.equal(requests(f.socket, 'thread/items/list').filter((m) => m.params.cursor).length, 1);
});

test('disconnect during optional context lookup cannot publish a stale-generation snapshot', async (t) => {
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      if (message.params.cursor) reached();
      else
        socket.reply(message, {
          data: [
            { turnId: 'turn-0', item: { id: 'latest', type: 'agentMessage', text: 'old data' } },
          ],
          nextCursor: 'older',
        });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = assert.rejects(f.adapter.snapshot('thread-1'), { code: 'DISCONNECTED' });
  await waiting;
  f.socket.terminate();
  await snapshot;
});

test('advancing history anchors stop context scans at an overlapping proven predecessor', async (t) => {
  let advanced = false,
    steered = false,
    scans = 0;
  const entry = (id: string) => ({
    turnId: 'turn-0',
    item: { id, type: 'agentMessage', text: 'answer' },
  });
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      if (!message.params.cursor) {
        socket.reply(message, {
          data: [
            entry(steered ? 'steered-anchor' : advanced ? 'advanced-anchor' : 'initial-anchor'),
          ],
          nextCursor: advanced ? 'overlap' : 'cold-1',
        });
        return true;
      }
      scans++;
      const cursor = message.params.cursor;
      socket.reply(message, {
        data:
          cursor === 'cold-2'
            ? [{ turnId: 'turn-0', item: { id: 'prior-user', type: 'userMessage', content: [] } }]
            : [
                ...(steered
                  ? [
                      {
                        turnId: 'turn-0',
                        item: { id: 'new-user', type: 'userMessage', content: [] },
                      },
                    ]
                  : []),
                entry('cached-answer'),
              ],
        nextCursor: cursor === 'cold-2' ? null : 'cold-2',
      });
      return true;
    },
  });
  await f.adapter.connect();
  assert.equal((await f.adapter.snapshot('thread-1')).contextUser?.id, 'prior-user');
  assert.equal(scans, 2);
  advanced = true;
  assert.equal((await f.adapter.snapshot('thread-1')).contextUser?.id, 'prior-user');
  assert.equal(scans, 3);
  await f.adapter.snapshot('thread-1');
  assert.equal(scans, 3);
  steered = true;
  assert.equal((await f.adapter.snapshot('thread-1')).contextUser?.id, 'new-user');
  assert.equal(scans, 4);
});

test('oversized context pages are discarded without losing the main history page', async (t) => {
  let scans = 0;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      if (message.params.cursor) scans++;
      socket.reply(message, {
        data: [
          {
            turnId: 'turn-0',
            item: {
              id: message.params.cursor ? 'large-output' : 'latest',
              type: 'agentMessage',
              text: message.params.cursor ? 'x'.repeat(8 * 1024 * 1024) : 'visible',
            },
          },
        ],
        nextCursor: 'older',
      });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.contextUser, undefined);
  assert.equal(snapshot.items[0]?.text, 'visible');
  assert.equal(scans, 1);
});

test('context lookup also stops at its total elapsed-time budget between successful pages', async (t) => {
  let now = 1_800_000_000_000,
    scanned = 0;
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      if (message.params.cursor) {
        scanned++;
        now += 1100;
      }
      socket.reply(message, {
        data: [
          {
            turnId: 'turn-0',
            item: { id: `item-${scanned}`, type: 'agentMessage', text: 'answer' },
          },
        ],
        nextCursor: `cursor-${scanned}`,
      });
      return true;
    },
  });
  await f.adapter.connect();
  assert.equal((await f.adapter.snapshot('thread-1')).contextUser, undefined);
  assert.equal(scanned, 3);
});

test('full-read compatibility derives preceding context locally without replacing paginated items', async (t) => {
  const items = Array.from({ length: 70 }, (_, i) =>
    i === 0 || i === 5
      ? { id: `user-${i}`, type: 'userMessage', content: [{ type: 'text', text: `question ${i}` }] }
      : { id: `answer-${i}`, type: 'agentMessage', text: `answer ${i}` },
  );
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({ id: message.id, error: { code: -32601, message: 'not supported' } });
        return true;
      }
      if (message.method === 'thread/turns/list') {
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'list_turns is not supported yet' },
        });
        return true;
      }
      return false;
    },
  });
  f.state.thread.turns = [{ id: 'turn-0', status: 'completed', itemsView: 'full', items }];
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.items.length, 60);
  assert.equal(snapshot.items[0]?.id, 'answer-10');
  assert.equal(snapshot.contextUser?.id, 'user-5');
  assert.equal(snapshot.contextUser?.createdAt, undefined);
  assert.equal(requests(f.socket, 'thread/items/list').length, 1);
  const older = await f.adapter.snapshot('thread-1', snapshot.nextCursor!);
  assert.equal(older.items[0]?.id, 'user-0');
  assert.equal(older.contextUser, undefined);
});

test('item pages expose recorded start times in milliseconds and omit unknown or malformed times', async (t) => {
  const invalid = [undefined, null, '1800000000000', -1, 1.5, 8_640_000_000_000_001, {}, []];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      const data = message.params.cursor
        ? [
            {
              turnId: 'older-turn',
              startedAtMs: 1_799_999_000_000,
              item: { id: 'older-user', type: 'userMessage', content: [] },
            },
          ]
        : [
            ...invalid.map((startedAtMs, index) => ({
              turnId: 'turn-0',
              startedAtMs,
              completedAtMs: 1_800_000_050_000,
              item: {
                id: `unknown-${index}`,
                type: 'agentMessage',
                text: 'unknown start time',
                createdAt: 1_800_000_000,
              },
            })),
            {
              turnId: 'turn-0',
              startedAtMs: 1_800_000_002_123,
              completedAtMs: 1_800_000_050_000,
              item: { id: 'assistant', type: 'agentMessage', text: 'answer' },
            },
            {
              turnId: 'turn-0',
              startedAtMs: 1_800_000_000_123,
              item: { id: 'user', type: 'userMessage', content: [] },
            },
          ];
      socket.reply(message, { data, nextCursor: message.params.cursor ? null : 'older' });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.items.find((item) => item.id === 'user')?.createdAt, 1_800_000_000_123);
  assert.equal(
    snapshot.items.find((item) => item.id === 'assistant')?.createdAt,
    1_800_000_002_123,
  );
  for (const item of snapshot.items.filter((item) => item.id.startsWith('unknown-')))
    assert.equal('createdAt' in item, false, item.id);
  const older = await f.adapter.snapshot('thread-1', snapshot.nextCursor!);
  assert.equal(older.items[0]?.createdAt, 1_799_999_000_000);
});

test('legacy turn history does not use thread or turn timestamps as message times', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({ id: message.id, error: { code: -32601, message: 'not supported' } });
        return true;
      }
      if (message.method === 'thread/turns/list') {
        socket.reply(message, {
          data: [
            {
              id: 'legacy-turn',
              status: 'completed',
              itemsView: 'full',
              startedAt: 1_800_000_000,
              completedAt: 1_800_000_060,
              items: [
                { id: 'legacy-user', type: 'userMessage', content: [] },
                { id: 'legacy-answer', type: 'agentMessage', text: 'legacy answer' },
              ],
            },
          ],
          nextCursor: null,
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.items.length, 2);
  assert.ok(snapshot.items.every((item) => !('createdAt' in item)));
});

test('live start timestamps survive deltas, completion, untimed history and reconnect', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'item/started',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      startedAtMs: 1_800_000_001_234,
      item: { id: 'assistant-0', type: 'agentMessage', text: '' },
    },
  });
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-0', itemId: 'assistant-0', delta: 'answer' },
  });
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      completedAtMs: 1_800_000_099_999,
      item: { id: 'assistant-0', type: 'agentMessage', text: 'answer' },
    },
  });
  const updates = f.events.filter(
    (event) => event.type === 'item.updated' && event.item.id === 'assistant-0',
  );
  assert.equal(updates.length, 2);
  assert.ok(
    updates.every(
      (event) => event.type === 'item.updated' && event.item.createdAt === 1_800_000_001_234,
    ),
  );
  for (let read = 0; read < 2; read++) {
    const snapshot = await f.adapter.snapshot('thread-1');
    assert.equal(
      snapshot.items.find((item) => item.id === 'assistant-0')?.createdAt,
      1_800_000_001_234,
    );
  }
  f.socket.terminate();
  await f.adapter.connect();
  const reconnected = await f.adapter.snapshot('thread-1');
  assert.equal(
    reconnected.items.find((item) => item.id === 'assistant-0')?.createdAt,
    1_800_000_001_234,
  );
  // The timestamp cache is scoped to the thread, turn and item, not the item ID alone.
  const other = await f.adapter.snapshot('thread-2');
  assert.ok(other.items.every((item) => !('createdAt' in item)));
});

test('persisted timestamps enrich a newer live overlay without replacing its text', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: [
          {
            turnId: 'turn-0',
            startedAtMs: 1_800_000_000_789,
            item: { id: 'assistant-0', type: 'agentMessage', text: 'answer' },
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  f.socket.push({
    method: 'item/started',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      startedAtMs: 'invalid',
      item: { id: 'assistant-0', type: 'agentMessage', text: 'answer newer live content' },
    },
  });
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.items[0]?.text, 'answer newer live content');
  assert.equal(snapshot.items[0]?.createdAt, 1_800_000_000_789);
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      completedAtMs: 1_800_000_001_000,
      item: { id: 'completion-only', type: 'agentMessage', text: 'start was not observed' },
    },
  });
  const completion = f.events.at(-1);
  assert.equal(completion?.type, 'item.updated');
  if (completion?.type === 'item.updated') assert.equal('createdAt' in completion.item, false);
});

test('live notifications normalize stream deltas, tool completion and authoritative turn state', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'turn/started',
    params: { threadId: 'thread-1', turn: { id: 'turn-live', items: [] } },
  });
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-live', itemId: 'a-live', delta: '你好' },
  });
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-live',
      item: {
        id: 'cmd',
        type: 'commandExecution',
        command: 'pwd',
        aggregatedOutput: '/project',
        exitCode: 0,
        status: 'completed',
      },
    },
  });
  f.socket.push({
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'turn-live', items: [] } },
  });
  assert.ok(f.events.some((e) => e.type === 'item.delta' && e.delta === '你好'));
  assert.ok(
    f.events.some(
      (e) => e.type === 'item.updated' && e.item.id === 'cmd' && e.item.text.includes('退出码：0'),
    ),
  );
  assert.ok(
    f.events.some((e) => e.type === 'thread.changed' && e.thread.activeTurnId === 'turn-live'),
  );
  assert.equal(
    f.events
      .filter(
        (e): e is Extract<GatewayEvent, { type: 'thread.changed' }> => e.type === 'thread.changed',
      )
      .at(-1)?.thread.status,
    'idle',
  );
});

test('idle send uses turn/start with proper text, image and collaboration mode wire shapes', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.send({
    threadId: 'thread-1',
    text: 'Plan this',
    imagePaths: ['/upload/one.png'],
    mode: 'plan',
    model: 'gpt-test',
    effort: 'high',
  });
  const params = requests(f.socket, 'turn/start')[0].params;
  assert.deepEqual(params.input, [
    { type: 'text', text: 'Plan this', text_elements: [] },
    { type: 'localImage', path: '/upload/one.png' },
  ]);
  assert.deepEqual(params.collaborationMode, {
    mode: 'plan',
    settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: null },
  });
  assert.equal(params.permissions, undefined);
  assert.equal(params.approvalPolicy, undefined);
  assert.equal((await f.adapter.models())[0].id, 'gpt-test');
});

test('active send steers exact turn and rejects settings changes; stale steer never falls back to start', async (t) => {
  const f = fixture(t, {
    active: true,
    handler(message, socket) {
      if (message.method === 'turn/steer' && message.params.expectedTurnId === 'stale-turn') {
        socket.push({ id: message.id, error: { code: -32000, message: 'expected turn mismatch' } });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.send({ threadId: 'thread-1', text: '继续' });
  assert.equal(requests(f.socket, 'turn/steer')[0].params.expectedTurnId, 'turn-1');
  await assert.rejects(f.adapter.send({ threadId: 'thread-1', text: 'change', mode: 'plan' }), {
    code: 'TURN_ACTIVE',
  });
  await assert.rejects(
    f.adapter.send({ threadId: 'thread-1', text: 'late', expectedTurnId: 'stale-turn' }),
    /expected turn mismatch/,
  );
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('thread creation inherits permissions and applies explicit mode without starting a turn', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const snapshot = await f.adapter.createThread({ cwd: '/project', mode: 'plan', effort: 'high' });
  assert.deepEqual(requests(f.socket, 'thread/start')[0].params, { cwd: '/project' });
  assert.equal(
    requests(f.socket, 'thread/settings/update')[0].params.collaborationMode.mode,
    'plan',
  );
  assert.equal(snapshot.settings?.mode, 'plan');
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('unsupported model/effort and executors reject before sending any turn', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await assert.rejects(
    f.adapter.send({ threadId: 'thread-1', text: 'x', model: 'not-available' }),
    { code: 'INVALID_MODEL' },
  );
  await assert.rejects(f.adapter.send({ threadId: 'thread-1', text: 'x', effort: 'ultra' }), {
    code: 'INVALID_EFFORT',
  });
  f.state.thread.canAcceptDirectInput = false;
  await assert.rejects(f.adapter.send({ threadId: 'thread-1', text: 'x' }), {
    code: 'INPUT_UNAVAILABLE',
  });
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('approval races allow one response; server resolution invalidates requests from other clients', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  f.socket.push({
    id: 10,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread-1',
      command: 'echo safe',
      availableDecisions: ['accept', 'decline', 'acceptForSession'],
    },
  });
  const request = pending(f.events).at(-1)!.request;
  assert.deepEqual(request.decisions, ['accept', 'decline']);
  const first = f.adapter.respond(request.id, { decision: 'accept' });
  await assert.rejects(f.adapter.respond(request.id, { decision: 'decline' }), {
    code: 'REQUEST_EXPIRED',
  });
  assert.deepEqual(await first, { sent: true });
  assert.deepEqual(
    f.socket.sent.filter((m) => m.id === 10),
    [{ id: 10, result: { decision: 'accept' } }],
  );
  f.socket.push({
    id: 'other',
    method: 'item/fileChange/requestApproval',
    params: { threadId: 'thread-1', reason: 'edit file' },
  });
  const other = pending(f.events).at(-1)!.request;
  f.socket.push({
    method: 'serverRequest/resolved',
    params: { threadId: 'thread-1', requestId: 'other' },
  });
  await assert.rejects(f.adapter.respond(other.id, { decision: 'accept' }), {
    code: 'REQUEST_EXPIRED',
  });
});

test('permission grants are exact and turn scoped; user answers use nested protocol objects', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const permissions = { network: { enabled: true }, fileSystem: null };
  f.socket.push({
    id: 'p',
    method: 'item/permissions/requestApproval',
    params: { threadId: 'thread-1', cwd: '/project', permissions },
  });
  await f.adapter.respond(pending(f.events).at(-1)!.request.id, { decision: 'accept' });
  assert.deepEqual(f.socket.sent.find((m) => m.id === 'p')?.result, {
    permissions: { network: { enabled: true } },
    scope: 'turn',
  });
  f.socket.push({
    id: 'd',
    method: 'item/permissions/requestApproval',
    params: { threadId: 'thread-1', permissions },
  });
  await f.adapter.respond(pending(f.events).at(-1)!.request.id, { decision: 'decline' });
  assert.deepEqual(f.socket.sent.find((m) => m.id === 'd')?.result, {
    permissions: {},
    scope: 'turn',
  });
  f.socket.push({
    id: 'q',
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'thread-1',
      questions: [
        { id: 'choice', question: '选什么？', options: [{ label: 'A', description: 'option' }] },
      ],
    },
  });
  const id = pending(f.events).at(-1)!.request.id;
  await assert.rejects(f.adapter.respond(id, { answers: {} }), { code: 'INVALID_ANSWER' });
  await f.adapter.respond(id, { answers: { choice: ['A'] } });
  assert.deepEqual(f.socket.sent.find((m) => m.id === 'q')?.result, {
    answers: { choice: { answers: ['A'] } },
  });
});

test('MCP tool-access confirmations reply with action and content without persisting authorization', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  for (const decision of ['accept', 'decline', 'cancel'] as const) {
    const wireId = `mcp-${decision}`;
    f.socket.push({
      id: wireId,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        serverName: 'cua_repl',
        mode: 'form',
        message: 'Allow access to Notes?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: {
          codex_approval_kind: 'mcp_tool_call',
          connector_id: 'computer-use',
          connector_name: 'Example Tools',
          tool_name: 'read_notes',
          tool_params_display: [{ display_name: 'App', value: 'Notes' }],
          persist: ['session', 'always'],
          callId: 'private-call',
          'x-codex-turn-metadata': { workspace: '/private-workspace' },
        },
      },
    });
    const request = pending(f.events).at(-1)!.request;
    assert.equal(request.kind, 'elicitation');
    assert.deepEqual(request.decisions, ['accept', 'decline', 'cancel']);
    assert.match(request.detail, /Allow access to Notes/);
    assert.match(request.detail, /App：Notes/);
    assert.doesNotMatch(JSON.stringify(request), /private-|always|session/);
    assert.equal(
      f.socket.sent.some((m) => m.id === wireId),
      false,
    );
    const first = f.adapter.respond(request.id, { decision });
    await assert.rejects(f.adapter.respond(request.id, { decision }), { code: 'REQUEST_EXPIRED' });
    assert.deepEqual(await first, { sent: true });
    assert.deepEqual(
      f.socket.sent.filter((m) => m.id === wireId),
      [
        {
          id: wireId,
          result: { action: decision, content: decision === 'accept' ? {} : null, _meta: null },
        },
      ],
    );
  }
});

test('MCP confirmations reject unknown decisions and injected form answers without sending', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  f.socket.push({
    id: 'mcp-invalid-answer',
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thread-1',
      serverName: 'cua_repl',
      mode: 'form',
      message: 'Allow once?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use' },
    },
  });
  const id = pending(f.events).at(-1)!.request.id;
  await assert.rejects(f.adapter.respond(id, { decision: 'acceptForSession' as any }), {
    code: 'INVALID_DECISION',
  });
  await assert.rejects(f.adapter.respond(id, {}), { code: 'INVALID_DECISION' });
  for (const decision of ['accept', 'decline', 'cancel'] as const)
    await assert.rejects(f.adapter.respond(id, { decision, answers: {} }), {
      code: 'INVALID_ANSWER',
    });
  assert.equal(
    f.socket.sent.some((m) => m.id === 'mcp-invalid-answer'),
    false,
  );
  assert.equal(pending(f.events).at(-1)!.request.responding, undefined);
  await f.adapter.respond(id, { decision: 'decline' });
});

test('unsupported MCP schemas and external authorization requests stay on desktop without responses', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const variants = [
    { mode: 'form', requestedSchema: { type: 'object', properties: { code: { type: 'string' } } } },
    { mode: 'form', requestedSchema: { type: 'object', properties: {}, minProperties: 1 } },
    { mode: 'url', url: 'https://private-auth.example/login?token=private-token' },
    { mode: 'openai/form', requestedSchema: { type: 'object', properties: {} } },
    { serverName: 'codex_apps' },
    { _meta: { connector_id: 'computer-use' } },
    {
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        connector_id: 'computer-use',
        approveDisabled: true,
      },
    },
    {
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        connector_id: 'computer-use',
        executionBound: true,
      },
    },
  ];
  for (const [index, variant] of variants.entries()) {
    const wireId = `mcp-unsupported-${index}`;
    f.socket.push({
      id: wireId,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread-1',
        serverName: 'cua_repl',
        mode: 'form',
        message: 'Confirm',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use' },
        ...variant,
      },
    });
    const request = pending(f.events).at(-1)!.request;
    assert.equal(request.kind, 'unsupported');
    assert.deepEqual(request.decisions, []);
    assert.match(request.detail, /手机尚不支持/);
    assert.doesNotMatch(JSON.stringify(request), /private-/);
    await assert.rejects(f.adapter.respond(request.id, { decision: 'accept' }), {
      code: 'UNSUPPORTED_REQUEST',
    });
    assert.equal(
      f.socket.sent.some((m) => m.id === wireId),
      false,
    );
  }
});

test('MCP responses with unknown transport outcome are not replayed after disconnect', async (t) => {
  const f = fixture(t, { timeout: 25, reconnect: 5 });
  await f.adapter.connect();
  f.socket.push({
    id: 'mcp-unconfirmed',
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thread-1',
      serverName: 'cua_repl',
      mode: 'form',
      message: 'Allow once?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use' },
    },
  });
  const id = pending(f.events).at(-1)!.request.id;
  f.socket.holdWrites = true;
  await assert.rejects(f.adapter.respond(id, { decision: 'accept' }), { code: 'OUTCOME_UNKNOWN' });
  await assert.rejects(f.adapter.respond(id, { decision: 'accept' }), { code: 'REQUEST_EXPIRED' });
  f.socket.terminate();
  for (let i = 0; i < 30 && f.sockets.length < 2; i++) await delay(5);
  await assert.rejects(f.adapter.respond(id, { decision: 'accept' }), { code: 'REQUEST_EXPIRED' });
  assert.equal(
    f.sockets.flatMap((socket) => socket.sent).filter((m) => m.id === 'mcp-unconfirmed').length,
    1,
  );
});

test('disconnect invalidates old approval IDs; reconnect resumes subscriptions and accepts replayed requests', async (t) => {
  const f = fixture(t, { replayRequest: true, reconnect: 5 });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  const old = pending(f.events).at(-1)!.request.id;
  f.socket.terminate();
  await assert.rejects(f.adapter.respond(old, { decision: 'accept' }), { code: 'REQUEST_EXPIRED' });
  for (let i = 0; i < 30 && f.sockets.length < 2; i++) await delay(5);
  for (let i = 0; i < 30 && pending(f.events).at(-1)!.request.id === old; i++) await delay(5);
  assert.equal(f.sockets.length, 2);
  assert.equal(requests(f.socket, 'thread/resume').length, 1);
  const replayed = pending(f.events).at(-1)!.request.id;
  assert.notEqual(replayed, old);
  await f.adapter.respond(replayed, { decision: 'decline' });
  assert.equal(
    f.events.some((e) => e.type === 'resync'),
    true,
  );
});

test('reconnection rejoins watched threads with bounded concurrency and skips discarded snapshots', async (t) => {
  let restoring = false;
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/read') {
        socket.reply(message, { thread: baseThread({ id: message.params.threadId }) });
        return true;
      }
      if (message.method !== 'thread/resume') return false;
      if (restoring) held.push({ message, socket });
      else
        socket.reply(message, {
          thread: baseThread({ id: message.params.threadId }),
          initialTurnsPage: { data: [] },
        });
      return true;
    },
  });
  await f.adapter.connect();
  for (let n = 1; n <= 7; n++) await f.adapter.subscribe(`thread-${n}`);
  restoring = true;
  f.socket.terminate();
  const reconnected = f.adapter.connect();
  await delay(0);
  assert.equal(held.length, 3, 'only three passive joins may be pending together');
  const foreground = f.adapter.subscribe('thread-1');
  await delay(0);
  assert.equal(held.length, 3, 'the foreground shares an already pending join');
  const release = (entry: { message: Message; socket: FakeSocket }) => {
    entry.socket.reply(entry.message, {
      thread: baseThread({ id: entry.message.params.threadId }),
      initialTurnsPage: { data: [] },
    });
    entry.socket.push({
      id: `approval-${entry.message.params.threadId}`,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: entry.message.params.threadId, command: 'echo approval' },
    });
  };
  held.slice(0, 3).forEach(release);
  await delay(0);
  assert.equal(held.length, 6);
  held.slice(3, 6).forEach(release);
  await delay(0);
  assert.equal(held.length, 7);
  release(held[6]);
  await reconnected;
  const snapshot = await foreground;
  assert.equal(snapshot.pendingRequests.length, 1);
  assert.equal(pending(f.events).length, 7, 'background approval replay remains enabled');
  assert.equal(requests(f.socket, 'thread/resume').length, 7);
  assert.equal(requests(f.socket, 'thread/read').length, 1, 'only the foreground reads a snapshot');
  assert.equal(requests(f.socket, 'thread/items/list').length, 1);
  assert.equal(requests(f.socket, 'thread/turns/list').length, 1);
  assert.equal(requests(f.socket, 'turn/start').length, 0);
});

test('missing approval replay is shown as a limitation, not an empty successful approval state', async (t) => {
  const f = fixture(t, { active: true });
  f.state.thread.status = { type: 'active', activeFlags: ['waitingOnApproval'] };
  await f.adapter.connect();
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.match(snapshot.warning!, /尚未.*转发请求/);
  assert.deepEqual(snapshot.pendingRequests, []);
});

const deniedReview = (reviewId = 'review-1') => ({
  threadId: 'thread-1',
  turnId: 'turn-1',
  reviewId,
  targetItemId: 'command-1',
  startedAtMs: 1000,
  completedAtMs: 1100,
  decisionSource: 'agent',
  review: {
    status: 'denied',
    riskLevel: 'medium',
    userAuthorization: 'low',
    rationale: 'Needs user approval',
  },
  action: {
    type: 'command',
    source: 'unifiedExec',
    command: 'echo requested-action',
    cwd: '/project',
  },
});

const permissionSettings = (id = ':read-only') => ({
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
  sandboxPolicy:
    id === ':read-only'
      ? { type: 'readOnly', networkAccess: false }
      : { type: 'workspaceWrite', networkAccess: false, writableRoots: ['/project'] },
  activePermissionProfile: { id, extends: null },
});
function permissionCatalog(message: Message, socket: FakeSocket): boolean {
  if (message.method === 'configRequirements/read') {
    socket.reply(message, { requirements: null });
    return true;
  }
  if (message.method === 'permissionProfile/list') {
    assert.equal(message.params.cwd, '/project');
    socket.reply(message, {
      data: [
        { id: ':read-only', allowed: true },
        { id: ':workspace', allowed: true },
        { id: ':danger-full-access', allowed: false },
      ],
      nextCursor: null,
    });
    return true;
  }
  return false;
}

test('thread metadata uses backend counters and effective permissions, survives snapshot races, and clears on reconnect', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  assert.deepEqual((await f.adapter.subscribe('thread-1')).metadata, {});
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: {
        total: { totalTokens: 500000 },
        last: { totalTokens: 30000, inputTokens: 29000 },
        modelContextWindow: 100000,
      },
    },
  });
  f.socket.push({
    method: 'thread/settings/updated',
    params: { threadId: 'thread-1', threadSettings: permissionSettings() },
  });
  const metadata = (await f.adapter.snapshot('thread-1')).metadata!;
  assert.equal(metadata.tokenUsage!.contextUsedTokens, 30000);
  assert.equal(metadata.tokenUsage!.contextRemainingTokens, 70000);
  assert.equal(metadata.tokenUsage!.total!.totalTokens, 500000);
  assert.equal(metadata.permissions!.approvalPolicy, 'on-request');
  assert.equal(metadata.permissions!.sandboxMode, 'read-only');
  assert.equal(metadata.permissions!.permissionProfile!.id, ':read-only');
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: 'thread-2',
      turnId: 'turn-other',
      tokenUsage: { last: { totalTokens: 1 }, modelContextWindow: 50 },
    },
  });
  assert.deepEqual((await f.adapter.snapshot('thread-1')).metadata, metadata);
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 'thread-1', tokenUsage: { last: { totalTokens: -1 } } },
  });
  assert.equal((await f.adapter.snapshot('thread-1')).metadata!.tokenUsage, undefined);
  assert.equal(
    (await f.adapter.snapshot('thread-1')).metadata!.permissions!.sandboxMode,
    'read-only',
  );
  f.socket.terminate();
  assert.ok(
    f.events.some(
      (e) =>
        e.type === 'thread.metadata.updated' &&
        e.threadId === 'thread-1' &&
        Object.keys(e.metadata).length === 0,
    ),
  );
  await f.adapter.connect();
  assert.deepEqual((await f.adapter.snapshot('thread-1')).metadata, {});
});

test('a late passive resume cannot overwrite a newer effective permission notification', async (t) => {
  let held: Message | undefined;
  const f = fixture(t, {
    handler(message) {
      if (message.method === 'thread/resume') {
        held = message;
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const subscribed = f.adapter.subscribe('thread-1');
  await delay(0);
  f.socket.push({
    method: 'thread/settings/updated',
    params: { threadId: 'thread-1', threadSettings: permissionSettings(':workspace') },
  });
  f.socket.reply(held!, { thread: f.state.thread, ...permissionSettings(':read-only') });
  assert.equal((await subscribed).metadata!.permissions!.permissionProfile!.id, ':workspace');
});

test('permission switching uses only an allowed profile and waits for authoritative confirmation', async (t) => {
  let held: Message | undefined;
  const f = fixture(t, {
    handler(message, socket) {
      if (permissionCatalog(message, socket)) return true;
      if (message.method === 'thread/settings/update') {
        held = message;
        socket.reply(message, {});
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const options = await f.adapter.permissionOptions('thread-1');
  assert.equal(options.status, 'ready');
  assert.deepEqual(
    options.profiles.map((p) => p.id),
    [':read-only', ':workspace'],
  );
  let resolved = false;
  const changed = f.adapter.updatePermissions('thread-1', ':workspace').then((value) => {
    resolved = true;
    return value;
  });
  await delay(0);
  assert.deepEqual(held!.params, { threadId: 'thread-1', permissions: ':workspace' });
  assert.equal(resolved, false);
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'PERMISSIONS_PENDING',
  });
  await assert.rejects(f.adapter.send({ threadId: 'thread-1', text: 'must wait' }), {
    code: 'PERMISSIONS_PENDING',
  });
  f.socket.push({
    method: 'thread/settings/updated',
    params: { threadId: 'other-thread', threadSettings: permissionSettings(':workspace') },
  });
  await delay(0);
  assert.equal(resolved, false);
  f.socket.push({
    method: 'thread/settings/updated',
    params: { threadId: 'thread-1', threadSettings: permissionSettings(':workspace') },
  });
  assert.equal((await changed).metadata.permissions!.permissionProfile!.id, ':workspace');
  assert.equal(requests(f.socket, 'thread/settings/update').length, 1);
  assert.equal(requests(f.socket, 'turn/start').length, 0);
  assert.equal(
    requests(f.socket, 'thread/resume').every(
      (m) => m.params.approvalPolicy === undefined && m.params.permissions === undefined,
    ),
    true,
  );
});

test('permission changes reject active sessions, disallowed profiles, revoked authorization and unavailable requirements before mutation', async (t) => {
  const f = fixture(t, { active: true, handler: permissionCatalog });
  await f.adapter.connect();
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'TURN_ACTIVE',
  });
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':danger-full-access'), {
    code: 'PERMISSION_PROFILE_NOT_ALLOWED',
  });
  assert.equal(requests(f.socket, 'thread/settings/update').length, 0);
  const idle = fixture(t, { handler: permissionCatalog });
  await idle.adapter.connect();
  await assert.rejects(
    idle.adapter.updatePermissions('thread-1', ':workspace', () => {
      throw Object.assign(new Error('revoked'), { code: 'UNAUTHORIZED' });
    }),
    { code: 'UNAUTHORIZED' },
  );
  assert.equal(requests(idle.socket, 'thread/settings/update').length, 0);
  const unavailable = fixture(t, {
    handler(message, socket) {
      if (message.method === 'configRequirements/read') {
        socket.reply(message, {});
        return true;
      }
      return permissionCatalog(message, socket);
    },
  });
  await unavailable.adapter.connect();
  await assert.rejects(unavailable.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'PERMISSIONS_UNAVAILABLE',
  });
  assert.equal(requests(unavailable.socket, 'thread/settings/update').length, 0);
});

test('unknown permission outcomes are not replayed and a late matching notification releases the lock', async (t) => {
  const f = fixture(t, {
    timeout: 20,
    handler(message, socket) {
      if (message.method === 'thread/settings/update') {
        socket.reply(message, {});
        return true;
      }
      return permissionCatalog(message, socket);
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'OUTCOME_UNKNOWN',
  });
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'PERMISSIONS_PENDING',
  });
  assert.equal(requests(f.socket, 'thread/settings/update').length, 1);
  f.socket.push({
    method: 'thread/settings/updated',
    params: { threadId: 'thread-1', threadSettings: permissionSettings(':workspace') },
  });
  await assert.rejects(f.adapter.updatePermissions('thread-1', 'not-allowed'), {
    code: 'PERMISSION_PROFILE_NOT_ALLOWED',
  });
  assert.equal(requests(f.socket, 'thread/settings/update').length, 1);
});

test('fresh in-progress turn evidence blocks permission changes even if an older idle overlay remains', async (t) => {
  let freshActive = false;
  const f = fixture(t, {
    handler(message, socket) {
      if (permissionCatalog(message, socket)) return true;
      if (message.method === 'thread/turns/list' && freshActive) {
        socket.reply(message, {
          data: [{ id: 'new-turn', status: 'inProgress', items: [] }],
          nextCursor: null,
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'previous-turn', status: 'completed', items: [] } },
  });
  freshActive = true;
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'TURN_ACTIVE',
  });
  assert.equal(requests(f.socket, 'thread/settings/update').length, 0);
});

test('read-only threads and unsupported permission update methods never fall back to policy overrides', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (permissionCatalog(message, socket)) return true;
      if (message.method === 'thread/resume') {
        socket.push({
          id: message.id,
          error: { code: -32600, message: 'thread thread-1 already has an active writer' },
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'THREAD_READ_ONLY',
  });
  assert.equal(requests(f.socket, 'thread/settings/update').length, 0);
  const unsupported = fixture(t, {
    handler(message, socket) {
      if (permissionCatalog(message, socket)) return true;
      if (message.method === 'thread/settings/update') {
        socket.push({ id: message.id, error: { code: -32601, message: 'not supported' } });
        return true;
      }
      return false;
    },
  });
  await unsupported.adapter.connect();
  await assert.rejects(unsupported.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'PERMISSIONS_UNAVAILABLE',
  });
  assert.equal((await unsupported.adapter.permissionOptions('thread-1')).status, 'unavailable');
  assert.equal(
    requests(unsupported.socket, 'thread/resume').every((m) =>
      Object.keys(m.params).every((k) =>
        ['threadId', 'excludeTurns', 'initialTurnsPage'].includes(k),
      ),
    ),
    true,
  );
  assert.equal(requests(unsupported.socket, 'turn/start').length, 0);
});

test('a matching settings notification before an RPC timeout does not leave a permanent permission lock', async (t) => {
  const f = fixture(t, {
    timeout: 20,
    handler(message, socket) {
      if (message.method === 'thread/settings/update') {
        socket.push({
          method: 'thread/settings/updated',
          params: { threadId: 'thread-1', threadSettings: permissionSettings(':workspace') },
        });
        return true;
      }
      return permissionCatalog(message, socket);
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.updatePermissions('thread-1', ':workspace'), {
    code: 'OUTCOME_UNKNOWN',
  });
  assert.equal(
    (await f.adapter.snapshot('thread-1')).metadata!.permissions!.permissionProfile!.id,
    ':workspace',
  );
  await assert.rejects(f.adapter.updatePermissions('thread-1', 'not-allowed'), {
    code: 'PERMISSION_PROFILE_NOT_ALLOWED',
  });
  assert.equal(requests(f.socket, 'thread/settings/update').length, 1);
});

test('guardian denials become explicit retry approvals, lock across clients and send only the recorded event once', async (t) => {
  let held: Message | undefined;
  const f = fixture(t, {
    active: true,
    handler(message) {
      if (message.method === 'thread/approveGuardianDeniedAction') {
        held = message;
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview() });
  const request = pending(f.events).at(-1)!.request;
  assert.equal(request.kind, 'guardian');
  assert.deepEqual(request.decisions, ['accept', 'decline']);
  assert.match(request.detail, /echo requested-action/);
  assert.match(request.detail, /Needs user approval/);
  assert.equal(requests(f.socket, 'thread/approveGuardianDeniedAction').length, 0);
  assert.equal((await f.adapter.snapshot('thread-1')).pendingRequests[0]!.id, request.id);
  const first = f.adapter.respond(request.id, { decision: 'accept' });
  await assert.rejects(f.adapter.respond(request.id, { decision: 'accept' }), {
    code: 'REQUEST_EXPIRED',
  });
  assert.equal((await f.adapter.snapshot('thread-1')).pendingRequests[0]!.responding, true);
  assert.ok(held);
  assert.deepEqual(held.params, {
    threadId: 'thread-1',
    event: {
      id: 'review-1',
      target_item_id: 'command-1',
      turn_id: 'turn-1',
      status: 'denied',
      risk_level: 'medium',
      user_authorization: 'low',
      rationale: 'Needs user approval',
      decision_source: 'agent',
      action: {
        type: 'command',
        source: 'unified_exec',
        command: 'echo requested-action',
        cwd: '/project',
      },
    },
  });
  f.socket.reply(held, {});
  assert.deepEqual(await first, { approved: true });
  assert.deepEqual((await f.adapter.snapshot('thread-1')).pendingRequests, []);
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview() });
  assert.deepEqual((await f.adapter.snapshot('thread-1')).pendingRequests, []);
  assert.equal(requests(f.socket, 'thread/approveGuardianDeniedAction').length, 1);
  assert.equal(requests(f.socket, 'turn/start').length, 0);
  assert.equal(requests(f.socket, 'turn/steer').length, 0);
});

test('guardian dismissal, invalid IDs, resolved reviews and socket generations never become retry mutations', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview() });
  const id = pending(f.events).at(-1)!.request.id;
  assert.deepEqual(await f.adapter.respond(id, { decision: 'decline' }), { dismissed: true });
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview() });
  assert.deepEqual((await f.adapter.snapshot('thread-1')).pendingRequests, []);
  await assert.rejects(f.adapter.respond('client-invented-review', { decision: 'accept' }), {
    code: 'REQUEST_EXPIRED',
  });
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview('second') });
  const second = pending(f.events).at(-1)!.request.id;
  f.socket.push({
    method: 'item/autoApprovalReview/completed',
    params: { ...deniedReview('second'), review: { ...deniedReview().review, status: 'approved' } },
  });
  await assert.rejects(f.adapter.respond(second, { decision: 'accept' }), {
    code: 'REQUEST_EXPIRED',
  });
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview('third') });
  const third = pending(f.events).at(-1)!.request.id;
  f.socket.terminate();
  await assert.rejects(f.adapter.respond(third, { decision: 'accept' }), {
    code: 'REQUEST_EXPIRED',
  });
  await f.adapter.connect();
  assert.deepEqual((await f.adapter.snapshot('thread-1')).pendingRequests, []);
  assert.equal(
    f.sockets.flatMap((s) => requests(s, 'thread/approveGuardianDeniedAction')).length,
    0,
  );
});

test('guardian unknown outcomes remain locked and unsupported backends remove the approval choice', async (t) => {
  const f = fixture(t, { timeout: 20 });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview() });
  const id = pending(f.events).at(-1)!.request.id;
  await assert.rejects(f.adapter.respond(id, { decision: 'accept' }), { code: 'OUTCOME_UNKNOWN' });
  assert.equal((await f.adapter.snapshot('thread-1')).pendingRequests[0]!.responding, true);
  await assert.rejects(f.adapter.respond(id, { decision: 'accept' }), { code: 'REQUEST_EXPIRED' });
  assert.equal(requests(f.socket, 'thread/approveGuardianDeniedAction').length, 1);

  const unsupported = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/approveGuardianDeniedAction') return false;
      socket.push({ id: message.id, error: { code: -32601, message: 'method not found' } });
      return true;
    },
  });
  await unsupported.adapter.connect();
  unsupported.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview() });
  const request = pending(unsupported.events).at(-1)!.request;
  await assert.rejects(unsupported.adapter.respond(request.id, { decision: 'accept' }), {
    code: 'UNSUPPORTED_REQUEST',
  });
  assert.deepEqual(pending(unsupported.events).at(-1)!.request.decisions, ['decline']);
  assert.equal(pending(unsupported.events).at(-1)!.request.responding, undefined);
  unsupported.socket.push({
    method: 'item/autoApprovalReview/completed',
    params: deniedReview('next'),
  });
  assert.deepEqual(pending(unsupported.events).at(-1)!.request.decisions, ['decline']);
});

test('guardian approval obeys read-only ownership and denies unknown action shapes', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/resume') return false;
      socket.push({
        id: message.id,
        error: { code: -32600, message: 'thread thread-1 already has an active writer' },
      });
      return true;
    },
  });
  await f.adapter.connect();
  f.socket.push({ method: 'item/autoApprovalReview/completed', params: deniedReview() });
  const id = pending(f.events).at(-1)!.request.id;
  assert.equal((await f.adapter.subscribe('thread-1')).readOnly, true);
  await assert.rejects(f.adapter.respond(id, { decision: 'accept' }), { code: 'THREAD_READ_ONLY' });
  assert.deepEqual((await f.adapter.snapshot('thread-1')).pendingRequests, []);
  assert.equal(requests(f.socket, 'thread/approveGuardianDeniedAction').length, 0);

  const other = fixture(t);
  await other.adapter.connect();
  other.socket.push({
    method: 'item/autoApprovalReview/completed',
    params: { ...deniedReview(), action: { type: 'futureAction' } },
  });
  const malformed = pending(other.events).at(-1)!.request;
  assert.deepEqual(malformed.decisions, ['decline']);
  await assert.rejects(other.adapter.respond(malformed.id, { decision: 'accept' }), {
    code: 'INVALID_DECISION',
  });
});

test('rate-limit reads deduplicate, cache, refresh complete snapshots on sparse updates and omit account identity', async (t) => {
  let used = 75;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'account/rateLimits/read') return false;
      assert.deepEqual(message.params, { excludeResetCreditDetails: false });
      socket.reply(message, {
        accountId: 'private-account',
        rateLimitResetCredits: {
          availableCount: used === 75 ? 2 : 1,
          credits: [
            {
              id: 'private-reset-id',
              status: 'available',
              resetType: 'codexRateLimits',
              expiresAt: 1793300272,
            },
          ],
        },
        rateLimits: {},
        rateLimitsByLimitId: {
          codex: {
            primary: { usedPercent: used, windowDurationMins: 10080, resetsAt: 1793082993 },
            credits: { balance: 'secret' },
          },
          model: {
            normalModelSlug: 'gpt-model',
            secondary: { usedPercent: 10, windowDurationMins: 10080 },
          },
        },
      });
      return true;
    },
  });
  await f.adapter.connect();
  const [first, second] = await Promise.all([f.adapter.rateLimits(), f.adapter.rateLimits()]);
  assert.deepEqual(first, second);
  assert.equal(first.buckets[0]!.weekly!.remainingPercent, 25);
  assert.equal(first.buckets[1]!.model, 'gpt-model');
  assert.deepEqual(first.resetCredits, {
    availableCount: 2,
    expirations: [{ count: 1, expiresAt: 1793300272000 }],
  });
  assert.equal(requests(f.socket, 'account/rateLimits/read').length, 1);
  assert.deepEqual(await f.adapter.rateLimits(), first);
  assert.equal(JSON.stringify(first).includes('private-account'), false);
  assert.equal(JSON.stringify(first).includes('secret'), false);
  assert.equal(JSON.stringify(first).includes('private-reset-id'), false);
  used = 80;
  f.socket.push({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { limitId: 'codex', primary: null, secondary: null } },
  });
  const updated = await f.adapter.rateLimits();
  assert.equal(updated.buckets[0]!.weekly!.remainingPercent, 20);
  assert.equal(updated.buckets[1]!.weekly!.remainingPercent, 90);
  assert.equal(updated.resetCredits?.availableCount, 1);
  assert.equal(requests(f.socket, 'account/rateLimits/read').length, 2);
  f.socket.terminate();
  assert.deepEqual((await f.adapter.rateLimits()).buckets, []);
  assert.equal((await f.adapter.rateLimits()).resetCredits, undefined);
  assert.equal((f.events.at(-3) as any).rateLimits?.status, 'unavailable');
});

test('account changes during usage reads discard stale snapshots and failures do not retain a previous quota', async (t) => {
  let held: Message | undefined;
  let fail = false;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'account/rateLimits/read') return false;
      if (fail)
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'includes-private-account' },
        });
      else held = message;
      return true;
    },
  });
  await f.adapter.connect();
  const read = f.adapter.rateLimits();
  await delay(0);
  const stale = held!;
  f.socket.push({ method: 'account/updated', params: { accountId: 'new-private-account' } });
  f.socket.reply(stale, { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 10080 } } });
  await delay(0);
  assert.notEqual(held, stale);
  f.socket.reply(held!, {
    rateLimits: { primary: { usedPercent: 60, windowDurationMins: 10080 } },
  });
  const current = await read;
  assert.equal(current.buckets[0]!.weekly!.remainingPercent, 40);
  assert.equal(
    f.events.some(
      (e) =>
        e.type === 'rateLimits.updated' && e.rateLimits.buckets[0]?.weekly?.remainingPercent === 99,
    ),
    false,
  );
  fail = true;
  f.socket.push({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
  const unavailable = await f.adapter.rateLimits();
  assert.equal(unavailable.status, 'unavailable');
  assert.deepEqual(unavailable.buckets, []);
  assert.equal(unavailable.updatedAt, undefined);
  assert.equal(JSON.stringify(unavailable).includes('private-account'), false);
});

test('unknown plugins and auth requests are never automatically approved or leaked', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  f.socket.push({
    id: 'auth',
    method: 'account/chatgptAuthTokens/refresh',
    params: { secret: 'never-forward' },
  });
  f.socket.push({
    id: 'plugin',
    method: 'item/tool/call',
    params: { threadId: 'thread-1', arguments: { secret: 'never-forward' } },
  });
  assert.equal(pending(f.events).length, 1);
  assert.equal(pending(f.events)[0].request.kind, 'unsupported');
  assert.equal(JSON.stringify(f.events).includes('never-forward'), false);
  await assert.rejects(f.adapter.respond(pending(f.events)[0].request.id, { decision: 'accept' }), {
    code: 'UNSUPPORTED_REQUEST',
  });
  assert.equal(
    f.socket.sent.some((m) => m.id === 'auth' || m.id === 'plugin'),
    false,
  );
});

test('mutation timeout is outcome unknown and never retries the turn', async (t) => {
  const f = fixture(t, {
    timeout: 25,
    handler(message) {
      return message.method === 'turn/start';
    },
  });
  await f.adapter.connect();
  await assert.rejects(f.adapter.send({ threadId: 'thread-1', text: 'once' }), {
    code: 'OUTCOME_UNKNOWN',
  });
  assert.equal(requests(f.socket, 'turn/start').length, 1);
});

test('snapshot issued before live updates preserves newer text, new items and active turn state', async (t) => {
  let hold = false;
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (hold && ['thread/read', 'thread/items/list'].includes(message.method ?? '')) {
        held.push({ message, socket });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  hold = true;
  const snapshot = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.equal(held.length, 2);
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-0', itemId: 'assistant-0', delta: ' newer' },
  });
  f.socket.push({
    method: 'item/started',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-live',
      item: { id: 'new-item', type: 'agentMessage', text: 'fresh' },
    },
  });
  f.socket.push({
    method: 'turn/started',
    params: { threadId: 'thread-1', turn: { id: 'turn-live', items: [] } },
  });
  for (const { message, socket } of held)
    socket.reply(
      message,
      message.method === 'thread/read'
        ? { thread: baseThread() }
        : {
            data: [
              {
                turnId: 'turn-0',
                item: { id: 'assistant-0', type: 'agentMessage', text: 'answer' },
              },
            ],
            nextCursor: null,
          },
    );
  const result = await snapshot;
  assert.equal(result.items.find((i) => i.id === 'assistant-0')?.text, 'answer newer');
  assert.equal(result.items.filter((i) => i.id === 'new-item').length, 1);
  assert.equal(result.thread.activeTurnId, 'turn-live');
  assert.equal(result.thread.status, 'active');
});

test('live items and runtime received before a snapshot survive delayed history persistence', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'turn/started',
    params: { threadId: 'thread-1', turn: { id: 'turn-0', status: 'inProgress', items: [] } },
  });
  f.socket.push({
    method: 'item/started',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      item: {
        id: 'live-command',
        type: 'commandExecution',
        command: '/bin/sleep 20',
        status: 'inProgress',
      },
    },
  });
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      itemId: 'assistant-0',
      delta: ' NEW LIVE TEXT',
    },
  });
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.items.find((i) => i.id === 'assistant-0')?.text, 'answer NEW LIVE TEXT');
  assert.equal(
    snapshot.items.some((i) => i.id === 'live-command'),
    true,
  );
  assert.equal(snapshot.thread.status, 'active');
  assert.equal(snapshot.thread.activeTurnId, 'turn-0');
  await f.adapter.send({ threadId: 'thread-1', text: 'steer while history lags' });
  assert.equal(requests(f.socket, 'turn/steer').at(-1)?.params.expectedTurnId, 'turn-0');
  assert.equal(requests(f.socket, 'turn/start').length, 0);
  f.socket.push({
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'turn-0', status: 'completed', items: [] } },
  });
  f.state.thread.status = { type: 'active', activeFlags: [] };
  const completed = await f.adapter.snapshot('thread-1');
  assert.equal(completed.thread.status, 'idle');
  assert.equal(completed.thread.activeTurnId, undefined);
});

test('history confirmation releases live overlays, and cached older pages do not pollute the latest page', async (t) => {
  let data: unknown[] = [],
    nextCursor: string | null = null;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.reply(message, {
          data: message.params.cursor
            ? [
                {
                  turnId: 'older-turn',
                  item: { id: 'old-page-item', type: 'agentMessage', text: 'old page' },
                },
              ]
            : data,
          nextCursor,
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  const command = {
    id: 'confirmed-command',
    type: 'commandExecution',
    command: 'pwd',
    status: 'completed',
    aggregatedOutput: '/project',
    exitCode: 0,
  };
  f.socket.push({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'turn-live', item: command },
  });
  assert.equal(
    (await f.adapter.snapshot('thread-1')).items.some((i) => i.id === command.id),
    true,
  );
  data = [{ turnId: 'turn-live', item: command }];
  await f.adapter.snapshot('thread-1');
  data = [{ turnId: 'newer-turn', item: { id: 'latest', type: 'agentMessage', text: 'latest' } }];
  nextCursor = 'older';
  await f.adapter.snapshot('thread-1', 'older');
  const latest = await f.adapter.snapshot('thread-1');
  assert.deepEqual(
    latest.items.map((i) => i.id),
    ['latest'],
  );
  nextCursor = null;
  assert.deepEqual(
    (await f.adapter.snapshot('thread-1')).items.map((i) => i.id),
    ['latest'],
  );
});

test('an older overlapping read retains a live overlay after a newer read confirms persistence', async (t) => {
  let holdNext = false,
    caughtUp = false;
  let held: { message: Message; socket: FakeSocket } | undefined;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list' && holdNext) {
        holdNext = false;
        held = { message, socket };
        return true;
      }
      if (message.method === 'thread/items/list' && caughtUp) {
        socket.reply(message, {
          data: [
            {
              turnId: 'turn-0',
              item: { id: 'assistant-0', type: 'agentMessage', text: 'answer NEW LIVE TEXT' },
            },
          ],
          nextCursor: null,
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      itemId: 'assistant-0',
      delta: ' NEW LIVE TEXT',
    },
  });
  holdNext = true;
  const olderRead = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.ok(held);
  caughtUp = true;
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 'thread-1', tokenUsage: {} },
  });
  assert.equal((await f.adapter.snapshot('thread-1')).items[0].text, 'answer NEW LIVE TEXT');
  held.socket.reply(held.message, {
    data: [{ turnId: 'turn-0', item: { id: 'assistant-0', type: 'agentMessage', text: 'answer' } }],
    nextCursor: null,
  });
  assert.equal((await olderRead).items[0].text, 'answer NEW LIVE TEXT');
});

test('reconnecting discards old-generation item and runtime overlays before rebuilding from history', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'turn/started',
    params: {
      threadId: 'thread-1',
      turn: { id: 'old-live-turn', status: 'inProgress', items: [] },
    },
  });
  f.socket.push({
    method: 'item/started',
    params: {
      threadId: 'thread-1',
      turnId: 'old-live-turn',
      item: { id: 'old-generation-item', type: 'agentMessage', text: 'old live content' },
    },
  });
  f.socket.terminate();
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.thread.status, 'idle');
  assert.equal(snapshot.thread.activeTurnId, undefined);
  assert.equal(
    snapshot.items.some((i) => i.id === 'old-generation-item'),
    false,
  );
});

test('a later-started overlapping read cannot revert an earlier request that confirms persistence first', async (t) => {
  let hold = false;
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (hold && message.method === 'thread/items/list') {
        held.push({ message, socket });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      itemId: 'assistant-0',
      delta: ' NEW LIVE TEXT',
    },
  });
  hold = true;
  const first = f.adapter.snapshot('thread-1');
  // A fresh observation must get its own read rather than share the pending snapshot.
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 'thread-1', tokenUsage: {} },
  });
  const second = f.adapter.snapshot('thread-1');
  await delay(0);
  assert.equal(held.length, 2);
  held[0].socket.reply(held[0].message, {
    data: [
      {
        turnId: 'turn-0',
        item: { id: 'assistant-0', type: 'agentMessage', text: 'answer NEW LIVE TEXT' },
      },
    ],
    nextCursor: null,
  });
  assert.equal((await first).items[0].text, 'answer NEW LIVE TEXT');
  held[1].socket.reply(held[1].message, {
    data: [{ turnId: 'turn-0', item: { id: 'assistant-0', type: 'agentMessage', text: 'answer' } }],
    nextCursor: null,
  });
  assert.equal((await second).items[0].text, 'answer NEW LIVE TEXT');
});

test('runtime overlay waits for both metadata and turn history to confirm active and terminal state', async (t) => {
  let turnStatus = 'inProgress';
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/turns/list') {
        socket.reply(message, {
          data: [{ id: 'live-turn', status: turnStatus, items: [] }],
          nextCursor: null,
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'turn/started',
    params: { threadId: 'thread-1', turn: { id: 'live-turn', status: 'inProgress', items: [] } },
  });
  for (let n = 0; n < 2; n++) {
    const snapshot = await f.adapter.snapshot('thread-1');
    assert.equal(snapshot.thread.status, 'active');
    assert.equal(snapshot.thread.activeTurnId, 'live-turn');
  }
  f.state.thread.status = { type: 'active', activeFlags: [] };
  await f.adapter.snapshot('thread-1');
  f.socket.push({
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'live-turn', status: 'completed', items: [] } },
  });
  turnStatus = 'completed';
  for (let n = 0; n < 2; n++) {
    const snapshot = await f.adapter.snapshot('thread-1');
    assert.equal(snapshot.thread.status, 'idle');
    assert.equal(snapshot.thread.activeTurnId, undefined);
  }
  f.state.thread.status = { type: 'idle' };
  await f.adapter.snapshot('thread-1');
});

test('confirmation raises the protected item to fuller persisted content until overlapping reads finish', async (t) => {
  let hold = false;
  const held: { message: Message; socket: FakeSocket }[] = [];
  const f = fixture(t, {
    handler(message, socket) {
      if (hold && message.method === 'thread/items/list') {
        held.push({ message, socket });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-0', itemId: 'assistant-0', delta: ' live' },
  });
  hold = true;
  const first = f.adapter.snapshot('thread-1');
  f.socket.push({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 'thread-1', tokenUsage: {} },
  });
  const second = f.adapter.snapshot('thread-1');
  await delay(0);
  held[0].socket.reply(held[0].message, {
    data: [
      {
        turnId: 'turn-0',
        item: {
          id: 'assistant-0',
          type: 'agentMessage',
          text: 'answer live persisted continuation',
        },
      },
    ],
    nextCursor: null,
  });
  assert.equal((await first).items[0].text, 'answer live persisted continuation');
  held[1].socket.reply(held[1].message, {
    data: [
      { turnId: 'turn-0', item: { id: 'assistant-0', type: 'agentMessage', text: 'answer live' } },
    ],
    nextCursor: null,
  });
  assert.equal((await second).items[0].text, 'answer live persisted continuation');
});

test('failed and interrupted turn completion remains visible with explicit outcome', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  f.socket.push({
    method: 'turn/completed',
    params: {
      threadId: 'thread-1',
      turn: { id: 'turn-0', status: 'failed', items: [], error: { message: 'model unavailable' } },
    },
  });
  assert.ok(
    f.events.some(
      (e) =>
        e.type === 'item.updated' &&
        e.item.type === 'error' &&
        e.item.text.includes('model unavailable'),
    ),
  );
  assert.equal(
    (await f.adapter.snapshot('thread-1')).items.find((i) => i.id === 'outcome:turn-0')?.status,
    'failed',
  );
  f.socket.push({
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'turn-0', status: 'interrupted', items: [] } },
  });
  assert.ok(
    f.events.some(
      (e) =>
        e.type === 'item.updated' &&
        e.item.status === 'interrupted' &&
        e.item.text === '任务已停止',
    ),
  );
});

test('terminated turns settle only their still-running child items in live events and stale snapshots', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.reply(message, { data: [], nextCursor: null });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  await f.adapter.subscribe('thread-1');
  for (const terminal of ['interrupted', 'failed'] as const) {
    const turnId = `turn-${terminal}`,
      itemId = `command-${terminal}`;
    f.socket.push({
      method: 'item/started',
      params: {
        threadId: 'thread-1',
        turnId,
        item: {
          id: itemId,
          type: 'commandExecution',
          command: '/bin/sleep 20',
          aggregatedOutput: 'partial output',
          status: 'inProgress',
        },
      },
    });
    f.socket.push({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId,
        item: {
          id: `done-${terminal}`,
          type: 'commandExecution',
          command: 'pwd',
          status: 'completed',
          exitCode: 0,
        },
      },
    });
    f.socket.push({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: turnId, status: terminal, items: [] } },
    });
    const updated = f.events
      .filter(
        (e): e is Extract<GatewayEvent, { type: 'item.updated' }> =>
          e.type === 'item.updated' && e.item.id === itemId,
      )
      .at(-1)!.item;
    assert.equal(updated.status, terminal);
    assert.match(updated.text, /partial output/);
    // Late item notifications may still carry the backend's stale child status.
    f.socket.push({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId,
        item: {
          id: itemId,
          type: 'commandExecution',
          command: '/bin/sleep 20',
          status: 'inProgress',
        },
      },
    });
    const snapshot = await f.adapter.snapshot('thread-1');
    assert.equal(snapshot.items.find((i) => i.id === itemId)?.status, terminal);
    assert.equal(snapshot.items.find((i) => i.id === `done-${terminal}`)?.status, 'completed');
  }
});

test('fresh historical turn pages settle residual running children for both latest and older terminated turns', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method === 'thread/items/list') {
        socket.push({
          id: message.id,
          error: { code: -32601, message: 'thread/items/list is not supported yet' },
        });
        return true;
      }
      if (message.method === 'thread/turns/list') {
        const turns = [
          {
            id: 'failed-turn',
            status: 'failed',
            itemsView: 'full',
            items: [
              {
                id: 'failed-child',
                type: 'commandExecution',
                command: 'pwd',
                status: 'inProgress',
              },
            ],
          },
          {
            id: 'stopped-turn',
            status: 'interrupted',
            itemsView: 'full',
            items: [
              {
                id: 'stopped-child',
                type: 'commandExecution',
                command: '/bin/sleep 20',
                status: 'inProgress',
              },
              { id: 'already-done', type: 'commandExecution', command: 'pwd', status: 'completed' },
            ],
          },
        ];
        socket.reply(message, {
          data: message.params.itemsView === 'full' ? turns : turns.slice(0, 1),
          nextCursor: null,
        });
        return true;
      }
      return false;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.equal(snapshot.items.find((i) => i.id === 'failed-child')?.status, 'failed');
  assert.equal(snapshot.items.find((i) => i.id === 'stopped-child')?.status, 'interrupted');
  assert.equal(snapshot.items.find((i) => i.id === 'already-done')?.status, 'completed');
});

test('a socket connection failure rejects promptly and remains honestly disconnected', async (t) => {
  let socket: FakeSocket;
  const adapter = new CodexAdapter({
    socketPath: '/tmp/existing.sock',
    reconnectDelayMs: 50_000,
    requestTimeoutMs: 50,
    socketFactory() {
      socket = new FakeSocket(() => {});
      queueMicrotask(() => socket.emit('error', new Error('connect EPERM')));
      return socket;
    },
  });
  t.after(() => adapter.close());
  await assert.rejects(adapter.connect(), /EPERM/);
  assert.equal(adapter.connection.connected, false);
  assert.equal(adapter.connection.sharedBackend, true);
  assert.equal(adapter.capabilities.liveControl, false);
});

test('older live notifications from a long turn cannot appear after its persisted final answer', async (t) => {
  const old = {
    id: 'old-tool',
    type: 'commandExecution',
    command: 'pwd',
    status: 'completed',
    exitCode: 0,
  };
  const final = { id: 'final', type: 'agentMessage', text: 'complete final answer' };
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: [{ turnId: 'long-turn', item: message.params.cursor ? old : final }],
        nextCursor: message.params.cursor ? null : 'older',
      });
      return true;
    },
  });
  await f.adapter.connect();
  f.socket.push({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'long-turn', item: old },
  });
  const latest = await f.adapter.snapshot('thread-1');
  assert.deepEqual(
    latest.items.map((i) => i.id),
    ['final'],
  );
  assert.equal(latest.nextCursor, 'older');
  const older = await f.adapter.snapshot('thread-1', latest.nextCursor!);
  assert.deepEqual(
    older.items.map((i) => i.id),
    ['old-tool'],
  );
  assert.deepEqual(
    (await f.adapter.snapshot('thread-1')).items.map((i) => i.id),
    ['final'],
  );
});

test('finding persisted old overlays still preserves an unpersisted live tail and newer text on older pages', async (t) => {
  const old = { id: 'old-message', type: 'agentMessage', text: 'persisted' };
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: [
          {
            turnId: 'long-turn',
            item: message.params.cursor
              ? old
              : { id: 'latest', type: 'agentMessage', text: 'latest persisted' },
          },
        ],
        nextCursor: message.params.cursor ? null : 'older',
      });
      return true;
    },
  });
  await f.adapter.connect();
  for (const item of [
    { ...old, text: 'persisted plus live update' },
    { id: 'live-tail', type: 'agentMessage', text: 'unpersisted' },
  ])
    f.socket.push({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'long-turn', item },
    });
  const latest = await f.adapter.snapshot('thread-1');
  assert.deepEqual(
    latest.items.map((i) => i.id),
    ['latest', 'live-tail'],
  );
  const older = await f.adapter.snapshot('thread-1', 'older');
  assert.equal(older.items[0].text, 'persisted plus live update');
});

test('async question history preserves original IDs, options and question-only messages', async (t) => {
  const raw = [
    {
      id: 'async-question',
      type: 'agentMessage',
      text: '',
      delivery: 'async',
      questions: [
        { title: '选择颜色？', options: ['绿色', '蓝色'] },
        { title: 123, options: ['invalid'] },
        { title: '补充说明', options: null },
        { title: 'bad options', options: [1] },
        { title: '最后一题', options: [] },
      ],
    },
    {
      id: 'ordinary-message',
      type: 'agentMessage',
      text: 'ordinary',
      delivery: null,
      questions: [{ title: 'not async', options: ['A'] }],
    },
  ];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: raw.map((item) => ({ turnId: 'turn-questions', item })),
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  const item = snapshot.items.find((entry) => entry.id === 'async-question')!;
  assert.equal(item.role, 'assistant');
  assert.equal(item.text, '');
  assert.deepEqual(item.questions, [
    {
      id: JSON.stringify(['request_user_input_async', 'async-question', 0]),
      question: '选择颜色？',
      options: [{ label: '绿色' }, { label: '蓝色' }],
    },
    {
      id: JSON.stringify(['request_user_input_async', 'async-question', 2]),
      question: '补充说明',
    },
    {
      id: JSON.stringify(['request_user_input_async', 'async-question', 4]),
      question: '最后一题',
    },
  ]);
  assert.equal(
    snapshot.items.find((entry) => entry.id === 'ordinary-message')?.questions,
    undefined,
  );
});

const questionReply = (answer = '绿色', id = 'async-question', index = 0): string =>
  `<send_user_message_question_reply>\n${JSON.stringify([
    {
      questionItemId: JSON.stringify(['request_user_input_async', id, index]),
      question: '选择颜色？',
      answer,
    },
  ])}\n</send_user_message_question_reply>`;

test('accepted async replies normalize readable Unicode answers from history', async (t) => {
  const text = questionReply('其他：绿色 🌲\n带有 "引号" 与 <标签>');
  const raw = [
    { id: 'user-reply', type: 'userMessage', content: [{ type: 'text', text }] },
    {
      id: 'steer-reply',
      type: 'steeringUserMessage',
      status: 'accepted',
      input: [{ type: 'text', text }],
    },
    ...['pending', 'rejected'].map((status) => ({
      id: `steer-${status}`,
      type: 'steeringUserMessage',
      status,
      input: [{ type: 'text', text }],
    })),
  ];
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: raw.map((item) => ({ turnId: 'turn-answers', item })),
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  for (const id of ['user-reply', 'steer-reply']) {
    const item = snapshot.items.find((entry) => entry.id === id)!;
    assert.equal(item.role, 'user');
    assert.equal(item.text, '选择颜色？\n其他：绿色 🌲\n带有 "引号" 与 <标签>');
    assert.deepEqual(item.answeredQuestionIds, [
      JSON.stringify(['request_user_input_async', 'async-question', 0]),
    ]);
  }
  for (const id of ['steer-pending', 'steer-rejected']) {
    const item = snapshot.items.find((entry) => entry.id === id)!;
    assert.equal(item.role, 'user');
    assert.equal(item.text, text);
    assert.equal(item.answeredQuestionIds, undefined);
  }
});

test('malformed or embedded question reply wrappers remain ordinary user text', async (t) => {
  const valid = questionReply();
  const wrap = (value: unknown): string =>
    `<send_user_message_question_reply>\n${JSON.stringify(value)}\n</send_user_message_question_reply>`;
  const answer = {
    questionItemId: JSON.stringify(['request_user_input_async', 'async-question', 0]),
    question: '选择颜色？',
    answer: '绿色',
  };
  const invalid = [
    `ordinary text\n${valid}`,
    `${valid}\nordinary text`,
    '<send_user_message_question_reply>bad JSON</send_user_message_question_reply>',
    wrap([]),
    wrap(answer),
    wrap([answer, answer]),
    wrap([{ ...answer, answer: '' }]),
    wrap([{ ...answer, answer: null }]),
    wrap([{ ...answer, unexpected: true }]),
    wrap([{ ...answer, questionItemId: 'raw-id' }]),
    ...[
      ['other_method', 'id', 0],
      ['request_user_input_async', '', 0],
      ['request_user_input_async', 'id', -1],
      ['request_user_input_async', 'id', 0.5],
      ['request_user_input_async', 'id', 0, 'extra'],
    ].map((id) => wrap([{ ...answer, questionItemId: JSON.stringify(id) }])),
  ];
  const f = fixture(t);
  await f.adapter.connect();
  for (const [index, text] of invalid.entries()) {
    f.socket.push({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-replies',
        item: { id: `invalid-${index}`, type: 'userMessage', content: [{ type: 'text', text }] },
      },
    });
    const event = f.events.at(-1)!;
    assert.equal(event.type, 'item.updated');
    if (event.type === 'item.updated') {
      assert.equal(event.item.text, text);
      assert.equal(event.item.answeredQuestionIds, undefined);
    }
  }
  f.socket.push({
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-replies',
      item: {
        id: 'mixed-content',
        type: 'userMessage',
        content: [
          { type: 'text', text: valid },
          { type: 'image', url: 'https://example.test/image' },
        ],
      },
    },
  });
  const event = f.events.at(-1)!;
  assert.equal(event.type, 'item.updated');
  if (event.type === 'item.updated') {
    assert.equal(event.item.text, `${valid}\n[图片]`);
    assert.equal(event.item.answeredQuestionIds, undefined);
  }
});

test('async question metadata survives live deltas, omitted fields, stale history and reconnect', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const params = { threadId: 'thread-1', turnId: 'turn-0' };
  const question = { title: '继续？', options: ['继续', '暂停'] };
  f.socket.push({
    method: 'item/started',
    params: {
      ...params,
      startedAtMs: 1_800_000_001_234,
      item: {
        id: 'assistant-0',
        type: 'agentMessage',
        text: '',
        delivery: 'async',
        questions: [question],
      },
    },
  });
  f.socket.push({
    method: 'item/agentMessage/delta',
    params: { ...params, itemId: 'assistant-0', delta: 'answer' },
  });
  f.socket.push({
    method: 'item/completed',
    params: { ...params, item: { id: 'assistant-0', type: 'agentMessage', text: 'answer' } },
  });
  const completion = f.events.at(-1)!;
  assert.equal(completion.type, 'item.updated');
  if (completion.type === 'item.updated') {
    assert.equal(completion.item.questions?.[0]?.question, '继续？');
    assert.equal(completion.item.createdAt, 1_800_000_001_234);
  }
  for (let read = 0; read < 2; read++) {
    const snapshot = await f.adapter.snapshot('thread-1');
    const item = snapshot.items.find((entry) => entry.id === 'assistant-0')!;
    assert.equal(item.questions?.[0]?.question, '继续？');
    assert.equal(item.createdAt, 1_800_000_001_234);
  }
  f.socket.terminate();
  await f.adapter.connect();
  const restored = await f.adapter.snapshot('thread-1');
  assert.equal(
    restored.items.find((entry) => entry.id === 'assistant-0')?.questions?.[0]?.question,
    '继续？',
  );
  const otherThread = await f.adapter.snapshot('thread-2');
  assert.equal(otherThread.items.find((entry) => entry.id === 'assistant-0')?.questions, undefined);
  f.socket.push({
    method: 'item/completed',
    params: {
      ...params,
      turnId: 'different-turn',
      item: { id: 'assistant-0', type: 'agentMessage', text: 'new turn' },
    },
  });
  const otherTurn = f.events.at(-1)!;
  assert.equal(otherTurn.type, 'item.updated');
  if (otherTurn.type === 'item.updated') assert.equal(otherTurn.item.questions, undefined);
});

test('accepted live async answer metadata is retained without marking pending steering accepted', async (t) => {
  const f = fixture(t);
  await f.adapter.connect();
  const params = { threadId: 'thread-1', turnId: 'turn-answer' };
  const id = JSON.stringify(['request_user_input_async', 'async-question', 0]);
  const item = {
    id: 'steer-answer',
    type: 'steeringUserMessage',
    status: 'accepted',
    input: [{ type: 'text', text: questionReply() }],
  };
  for (const input of [item.input, []]) {
    f.socket.push({ method: 'item/completed', params: { ...params, item: { ...item, input } } });
    const event = f.events.at(-1)!;
    assert.equal(event.type, 'item.updated');
    if (event.type === 'item.updated') assert.deepEqual(event.item.answeredQuestionIds, [id]);
  }
  for (const status of ['pending', 'rejected']) {
    f.socket.push({ method: 'item/completed', params: { ...params, item: { ...item, status } } });
    const event = f.events.at(-1)!;
    assert.equal(event.type, 'item.updated');
    if (event.type === 'item.updated') assert.equal(event.item.answeredQuestionIds, undefined);
  }
});

test('persisted async question metadata enriches newer live text without shortening it', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      socket.reply(message, {
        data: [
          {
            turnId: 'turn-0',
            item: {
              id: 'assistant-0',
              type: 'agentMessage',
              text: 'answer',
              delivery: 'async',
              questions: [{ title: '选一个', options: ['甲', '乙'] }],
            },
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  });
  await f.adapter.connect();
  f.socket.push({
    method: 'item/started',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-0',
      item: { id: 'assistant-0', type: 'agentMessage', text: 'answer plus newer live text' },
    },
  });
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.items[0]?.text, 'answer plus newer live text');
  assert.equal(snapshot.items[0]?.questions?.[0]?.question, '选一个');
});

test('paginated context uses the nearest accepted async answer and skips pending steering', async (t) => {
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/items/list') return false;
      const items = message.params.cursor
        ? ['pending', 'rejected', 'accepted'].map((status) => ({
            id: `steer-${status}`,
            type: 'steeringUserMessage',
            status,
            input: [{ type: 'text', text: questionReply() }],
          }))
        : [{ id: 'latest', type: 'agentMessage', text: '收到绿色' }];
      socket.reply(message, {
        data: items.map((item) => ({ turnId: 'turn-0', item })),
        nextCursor: message.params.cursor ? null : 'older',
      });
      return true;
    },
  });
  await f.adapter.connect();
  const snapshot = await f.adapter.snapshot('thread-1');
  assert.equal(snapshot.contextUser?.id, 'steer-accepted');
  assert.equal(snapshot.contextUser?.text, '选择颜色？\n绿色');
  assert.deepEqual(snapshot.contextUser?.answeredQuestionIds, [
    JSON.stringify(['request_user_input_async', 'async-question', 0]),
  ]);
});
