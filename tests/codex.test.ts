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
            baseThread({ id: 'thread-202', cwd: '/one/repo', updatedAt: 301 }),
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
  assert.deepEqual(await first, [
    { cwd: '/one/repo', threadCount: 201, activeCount: 2, updatedAt: 301_000 },
    { cwd: '', threadCount: 2, activeCount: 0, updatedAt: 300_000 },
    { cwd: '/else/repo', threadCount: 1, activeCount: 0, updatedAt: 300_000 },
    { cwd: '/two/repo', threadCount: 1, activeCount: 1, updatedAt: 300_000 },
  ]);
  assert.equal(requests(f.socket, 'thread/list').length, 2);
});

test('workspace scans reject cursor cycles without partial results and can be retried', async (t) => {
  let cyclic = true;
  const f = fixture(t, {
    handler(message, socket) {
      if (message.method !== 'thread/list') return false;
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
    { cwd: '/project', threadCount: 1, activeCount: 0, updatedAt: 1_800_000_000_000 },
  ]);
  assert.equal(requests(f.socket, 'thread/list').at(-1)?.params.cursor, undefined);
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

test('missing approval replay is shown as a limitation, not an empty successful approval state', async (t) => {
  const f = fixture(t, { active: true });
  f.state.thread.status = { type: 'active', activeFlags: ['waitingOnApproval'] };
  await f.adapter.connect();
  const snapshot = await f.adapter.subscribe('thread-1');
  assert.match(snapshot.warning!, /尚未.*转发请求/);
  assert.deepEqual(snapshot.pendingRequests, []);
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
  const first = f.adapter.snapshot('thread-1'),
    second = f.adapter.snapshot('thread-1');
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
  const first = f.adapter.snapshot('thread-1'),
    second = f.adapter.snapshot('thread-1');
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
