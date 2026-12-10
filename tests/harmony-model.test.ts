import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import type {
  Bootstrap,
  ConversationItem,
  Device,
  EventEnvelope,
  PendingRequest,
  PermissionOptions,
  QuestionAnswer,
  RateLimitsSnapshot,
  SessionSettings,
  ThreadMetadata,
  ThreadSnapshot,
  HistorySyncCursor,
  ThreadSummary,
  WorkspaceSummary,
} from '../shared/protocol';
import type { ActivityRow } from '../shared/activity-groups';
import { historyCursor, sha256 } from '../shared/history-sync';

// Execute the actual pure ArkTS source and the transport against native API
// doubles. This exercises wire behavior while device/SDK checks cover ArkTS.
function nativeModule<T>(entry: string, kits = new Map<string, object>()): T {
  const base = resolve('harmony/entry/src/main/ets');
  const cache = new Map<string, object>();
  function load(filename: string): object {
    const hit = cache.get(filename);
    if (hit) return hit;
    const exports: Record<string, unknown> = {};
    cache.set(filename, exports);
    const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const requireNative = (name: string): object => {
      const kit = kits.get(name);
      if (kit) return kit;
      if (name.startsWith('.')) return load(resolve(dirname(filename), `${name}.ets`));
      if (!kit) throw new Error(`Unexpected native kit: ${name}`);
      return kit;
    };
    new Function('exports', 'require', 'Observed', '$r', compiled)(
      exports,
      requireNative,
      (value: object) => value,
      (name: string) => ({ id: name, type: 10001, params: [] }),
    );
    return exports;
  }
  return load(resolve(base, `${entry}.ets`)) as T;
}

interface EndpointModule {
  normalizeOrigin(value: string): string;
  parseConnectionInput(value: string): { origin: string; token: string };
  extractSessionCookie(value: string): string;
  safeImagePath(value: string): boolean;
}

const endpoint = nativeModule<EndpointModule>('transport/Endpoint');
const token = 'a'.repeat(43);
const installationKey = 'b'.repeat(43);

test('Harmony origins normalize ports and restrict plaintext to local/private hosts', () => {
  assert.equal(endpoint.normalizeOrigin(' HTTPS://Example.COM:443/ '), 'https://example.com');
  assert.equal(endpoint.normalizeOrigin('http://192.168.2.3:8787/'), 'http://192.168.2.3:8787');
  assert.equal(
    endpoint.normalizeOrigin('http://100.94.205.104:8787'),
    'http://100.94.205.104:8787',
  );
  assert.equal(endpoint.normalizeOrigin('http://mac.local:8787'), 'http://mac.local:8787');
  assert.equal(endpoint.normalizeOrigin('http://[fd00::1]:8787'), 'http://[fd00::1]:8787');
  for (const value of [
    'http://example.com',
    'http://100.128.0.1',
    'http://010.0.0.1',
    'http://192.168.1.300',
    'https://user:pass@example.com',
    'https://example.com/path',
    'https://example.com/?token=secret',
    'https://example.com:0',
    'https://example.com:65536',
    'file:///tmp/secrets',
  ])
    assert.throws(() => endpoint.normalizeOrigin(value), value);
});

test('Harmony pairing fragments and image paths cannot become credential-bearing external URLs', () => {
  assert.deepEqual(endpoint.parseConnectionInput(`https://example.com/#pair=${token}`), {
    origin: 'https://example.com',
    token,
  });
  assert.throws(() => endpoint.parseConnectionInput(`https://example.com/?pair=${token}`));
  assert.throws(() => endpoint.parseConnectionInput('https://example.com/#other=1'));
  assert.equal(
    endpoint.extractSessionCookie(`codex_phone=${token}; Path=/; HttpOnly`),
    `codex_phone=${token}`,
  );
  assert.equal(
    endpoint.extractSessionCookie(
      JSON.stringify({ 'set-cookie': [`codex_phone=${token}; Secure`] }),
    ),
    `codex_phone=${token}`,
  );
  assert.equal(endpoint.extractSessionCookie(`not_codex_phone=${token}`), '');
  assert.equal(endpoint.safeImagePath('/api/v1/uploads/a_1-b.png'), true);
  for (const value of [
    'https://evil.test/image.png',
    '//evil.test/x',
    '/api/v1/uploads/../secret',
    '/api/v1/uploads/a?redirect=1',
  ]) {
    assert.equal(endpoint.safeImagePath(value), false);
  }
});

interface NativeTracker {
  record(event: EventEnvelope): void;
  reconcile(
    current: ThreadSnapshot | undefined,
    incoming: ThreadSnapshot,
    prepend?: boolean,
  ): ThreadSnapshot;
}
interface StateModule {
  SnapshotTracker: new () => NativeTracker;
  EventCursor: new () => { accept(event: EventEnvelope): string };
  mergeItems: typeof import('../web/state').mergeItems;
  applyEvent: typeof import('../web/state').applyEvent;
}
const state = nativeModule<StateModule>('model/State');

interface TimelineModule {
  activityAnchorTop(
    row: ActivityRow,
    previousRowId: string,
    top: number,
    expanded: boolean,
  ): number;
  activityRowRenderKey(row: ActivityRow, imageVersion: number): string;
  activityRowForItem(rows: ActivityRow[], itemId: string): number;
  messageIndexForActivityRow(rows: ActivityRow[], rowIndex: number, itemCount: number): number;
  pendingRequestRow(
    rows: ActivityRow[],
    hasHistory: boolean,
    hasWarning: boolean,
    requestIndex: number,
  ): number;
  restoredActivityRow(rows: ActivityRow[], rowId: string, itemId: string): number;
  messageTime(value?: number, now?: number): string;
  readingUser(
    items: ConversationItem[],
    firstVisible: number,
    top: number,
    context?: ConversationItem,
  ): ConversationItem | undefined;
  userSummary(item: ConversationItem): string;
}
const timeline = nativeModule<TimelineModule>('model/Timeline');
const nativeActivity = nativeModule<{
  activityRows(items: ConversationItem[], previousRows?: ActivityRow[]): ActivityRow[];
}>('model/ActivityGroups');

test('Harmony reading context follows both scroll directions and handles steering within one turn', () => {
  const user = (id: string): ConversationItem => ({
    id,
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: id,
  });
  const tool: ConversationItem = {
    id: 'tool',
    turnId: 'turn',
    type: 'commandExecution',
    text: 'running',
  };
  const items = [user('first'), tool, user('steering'), { ...tool, id: 'last' }];
  assert.equal(timeline.readingUser(items, -1, 0), undefined);
  assert.equal(timeline.readingUser(items, 0, 0), undefined);
  assert.equal(timeline.readingUser(items, 0, -2)?.id, 'first');
  assert.equal(timeline.readingUser(items, 1, -30)?.id, 'first');
  assert.equal(timeline.readingUser(items, 2, 0), undefined);
  assert.equal(timeline.readingUser(items, 2, -10)?.id, 'steering');
  assert.equal(timeline.readingUser(items, 4, 0)?.id, 'steering');
  assert.equal(timeline.readingUser(items, 1, -10)?.id, 'first');
  assert.equal(timeline.readingUser([tool], 0, 0, user('outside-page'))?.id, 'outside-page');
  assert.equal(timeline.readingUser([], 0, 0, user('outside-page')), undefined);
  assert.equal(timeline.readingUser([tool], 0, 0, tool), undefined);
  assert.equal(
    timeline.userSummary({ ...user('image'), text: '', images: ['/api/v1/uploads/image.png'] }),
    '图片消息',
  );
  assert.equal(timeline.userSummary({ ...user('long'), text: 'a\n\n b\t c' }), 'a b c');
});

test('Harmony grouped display rows preserve pinned user context and direct message/question navigation', () => {
  const item = (id: string, type: string, role?: 'user' | 'assistant'): ConversationItem => ({
    id,
    type,
    role,
    turnId: 'turn',
    text: id,
  });
  const user = item('user', 'userMessage', 'user');
  const nextUser = item('next-user', 'userMessage', 'user');
  const question = {
    ...item('question', 'requestUserInput'),
    questions: [{ id: 'q', question: '选择哪一个？' }],
  };
  const items = [
    user,
    item('reason', 'reasoning'),
    item('command', 'commandExecution'),
    item('answer', 'agentMessage', 'assistant'),
    nextUser,
    item('files', 'fileChange'),
    question,
    item('tail', 'commandExecution'),
  ];
  const rows = nativeActivity.activityRows(items);
  assert.deepEqual(
    rows.map((row) => row.id),
    [
      'item:user',
      'activity:answer',
      'item:answer',
      'item:next-user',
      'activity:question',
      'item:question',
      'activity:tail:tail',
    ],
  );
  assert.equal(timeline.activityRowForItem(rows, 'command'), 1);
  assert.equal(timeline.activityRowForItem(rows, 'answer'), 2);
  assert.equal(timeline.activityRowForItem(rows, nextUser.id), 3);
  assert.equal(timeline.activityRowForItem(rows, question.id), 5);
  assert.equal(rows[timeline.activityRowForItem(rows, question.id)].kind, 'item');
  assert.equal(timeline.activityRowForItem(rows, 'missing'), -1);
  const pinned = (row: number, top: number) =>
    timeline.readingUser(items, timeline.messageIndexForActivityRow(rows, row, items.length), top)
      ?.id;
  assert.equal(pinned(-1, 0), undefined, 'history button is before all messages');
  assert.equal(pinned(0, 0), undefined, 'visible user heading needs no duplicate context');
  assert.equal(pinned(1, -20), user.id);
  assert.equal(pinned(2, 0), user.id);
  assert.equal(pinned(3, 0), undefined);
  assert.equal(pinned(3, -2), nextUser.id);
  assert.equal(pinned(4, -100), nextUser.id);
  assert.equal(
    pinned(rows.length + 2, 0),
    nextUser.id,
    'approval and status rows retain the last user context',
  );
});

test('Harmony approval navigation counts grouped rows and preserves the empty-list/history/warning offsets', () => {
  const items: ConversationItem[] = [
    { id: 'command', turnId: 'turn', type: 'commandExecution', text: 'pwd' },
    { id: 'reason', turnId: 'turn', type: 'reasoning', text: 'checking' },
    { id: 'reply', turnId: 'turn', type: 'agentMessage', role: 'assistant', text: 'done' },
  ];
  const rows = nativeActivity.activityRows(items);
  assert.equal(rows.length, 2);
  assert.equal(timeline.pendingRequestRow(rows, false, false, 0), 2);
  assert.equal(timeline.pendingRequestRow(rows, true, false, 0), 3);
  assert.equal(timeline.pendingRequestRow(rows, true, true, 2), 6);
  assert.equal(
    timeline.pendingRequestRow([], false, false, 0),
    1,
    'the empty-state placeholder occupies a List row',
  );
  assert.equal(timeline.pendingRequestRow([], true, true, 1), 4);
});

test('Harmony history and live regrouping anchors resolve stable groups before falling back to their raw item', () => {
  const tool: ConversationItem = {
    id: 'tool',
    turnId: 'turn',
    type: 'commandExecution',
    text: 'pwd',
  };
  const answer: ConversationItem = {
    id: 'answer',
    turnId: 'turn',
    type: 'agentMessage',
    role: 'assistant',
    text: 'done',
  };
  const tail = nativeActivity.activityRows([tool]);
  assert.equal(tail[0].kind, 'activity');
  const completed = nativeActivity.activityRows([tool, answer], tail);
  assert.equal(completed[0].id, tail[0].id);
  assert.equal(
    timeline.restoredActivityRow(completed, tail[0].id, tool.id),
    0,
    'a tail summary remains a stable scroll anchor after the reply arrives',
  );
  assert.equal(
    timeline.activityAnchorTop(completed[0], 'item:tool', -800, false),
    0,
    'a newly folded tall card must not scroll past its short summary',
  );
  assert.equal(timeline.activityAnchorTop(completed[0], 'item:tool', -800, true), -800);
  assert.equal(timeline.activityAnchorTop(completed[0], completed[0].id, -12, false), -12);
  assert.equal(timeline.activityAnchorTop(completed[0], tail[0].id, 80, false), 80);
  const history: ConversationItem[] = [
    { id: 'earlier-user', turnId: 'earlier', type: 'userMessage', role: 'user', text: 'inspect' },
    { ...tool, id: 'older-tool' },
    tool,
    answer,
  ];
  const prepended = nativeActivity.activityRows(history, completed);
  assert.equal(
    timeline.restoredActivityRow(prepended, completed[0].id, tool.id),
    1,
    'history can extend an existing group without changing its anchor ID',
  );
  assert.equal(
    prepended[1].items[1].id,
    tool.id,
    'expanded groups can retain an inner card anchor',
  );
  assert.equal(timeline.restoredActivityRow(prepended, 'missing-row', tool.id), 1);
  assert.equal(timeline.restoredActivityRow(prepended, 'missing-row', 'missing-item'), -1);
});

test('Harmony history and unrelated image downloads preserve standalone question component identity', () => {
  const question: ConversationItem = {
    id: 'question',
    turnId: 'turn',
    type: 'requestUserInput',
    text: '',
    questions: [{ id: 'color', question: '选择颜色', options: [{ label: '紫色' }] }],
  };
  const before = nativeActivity.activityRows([question]);
  const after = nativeActivity.activityRows([
    { id: 'tool', turnId: 'earlier', type: 'commandExecution', text: 'pwd' },
    question,
  ]);
  assert.notEqual(before[0].startIndex, after[1].startIndex);
  assert.equal(
    timeline.activityRowRenderKey(before[0], 0),
    timeline.activityRowRenderKey(after[1], 5),
    'history index changes and unrelated images must not remount an unanswered question',
  );
  const image: ConversationItem = {
    id: 'image',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: '',
    images: ['/api/v1/uploads/image.png'],
  };
  const imageRow = nativeActivity.activityRows([image])[0];
  assert.notEqual(
    timeline.activityRowRenderKey(imageRow, 0),
    timeline.activityRowRenderKey(imageRow, 5),
  );
});

test('Harmony message times use actual local dates and do not invent unknown times', () => {
  const now = new Date(2026, 9, 19, 15, 30).getTime();
  assert.equal(timeline.messageTime(new Date(2026, 9, 19, 9, 5).getTime(), now), '09:05');
  assert.equal(timeline.messageTime(new Date(2026, 9, 18, 0, 2).getTime(), now), '10月18日 00:02');
  assert.equal(
    timeline.messageTime(new Date(2025, 11, 31, 23, 59).getTime(), now),
    '2025年12月31日 23:59',
  );
  for (const value of [undefined, 0, -1, NaN, Infinity, 1e20]) {
    assert.equal(timeline.messageTime(value, now), '时间未知');
  }
});

test('Harmony retains message time through deltas and timestamp-less updates', () => {
  const createdAt = new Date(2026, 9, 19, 9, 5).getTime();
  const original = snapshot('start', 1);
  original.items[0].createdAt = createdAt;
  const updated = state.applyEvent(original, delta(2, ' more').event)!;
  assert.equal(updated.items[0].createdAt, createdAt);
  const missing = { ...updated.items[0], createdAt: undefined };
  assert.equal(state.mergeItems(updated.items, [missing])[0].createdAt, createdAt);
  assert.equal(
    state.mergeItems(updated.items, [{ ...missing, createdAt: NaN }])[0].createdAt,
    createdAt,
  );
  const tracker = new state.SnapshotTracker();
  assert.equal(tracker.reconcile(updated, snapshot('refreshed', 3)).items[0].createdAt, createdAt);
});

test('Harmony context belongs to the oldest merged page across refresh, paging and thread switches', () => {
  const tracker = new state.SnapshotTracker();
  const page = (id: string, contextId?: string): ThreadSnapshot => ({
    ...snapshot(id, 1),
    items: [{ id, turnId: 'turn', type: 'agentMessage', role: 'assistant', text: id }],
    contextUser: contextId
      ? { id: contextId, turnId: 'turn', type: 'userMessage', role: 'user', text: contextId }
      : undefined,
  });
  let current = tracker.reconcile(undefined, page('latest', 'latest-user'));
  current = tracker.reconcile(current, page('latest'));
  assert.equal(current.contextUser?.id, 'latest-user');
  current = tracker.reconcile(current, page('older', 'older-user'), true);
  assert.equal(current.contextUser?.id, 'older-user');
  current = tracker.reconcile(current, page('latest', 'latest-user'));
  assert.equal(current.contextUser?.id, 'older-user');
  assert.equal(state.applyEvent(current, delta(2, ' more').event)?.contextUser?.id, 'older-user');
  current = tracker.reconcile(current, page('oldest'), true);
  assert.equal(current.contextUser, undefined);
  current = tracker.reconcile(current, {
    ...page('other', 'other-user'),
    thread: { ...current.thread, id: 'other-thread' },
  });
  assert.equal(current.contextUser?.id, 'other-user');
  assert.deepEqual(
    current.items.map((item) => item.id),
    ['other'],
  );
});

function snapshot(text: string, seq: number): ThreadSnapshot {
  return {
    thread: {
      id: 'thread',
      title: 'Test',
      preview: '',
      cwd: '/repo',
      status: 'active',
      updatedAt: 1,
    },
    items: [{ id: 'message', turnId: 'turn', type: 'agentMessage', role: 'assistant', text }],
    nextCursor: null,
    pendingRequests: [],
    eventCursor: { epoch: 'epoch', seq },
  };
}

function delta(seq: number, text: string): EventEnvelope {
  return {
    type: 'event',
    epoch: 'epoch',
    seq,
    event: {
      type: 'item.delta',
      threadId: 'thread',
      itemId: 'message',
      turnId: 'turn',
      delta: text,
    },
  };
}

test('Harmony snapshot reconciliation preserves live deltas once across snapshot and history races', () => {
  const tracker = new state.SnapshotTracker();
  tracker.record(delta(2, ' B'));
  const current = snapshot('A B', 2);
  const next = tracker.reconcile(current, snapshot('A', 1));
  assert.equal(next.items[0].text, 'A B');
  const oldPage = snapshot('', 1);
  oldPage.items = [{ id: 'older', turnId: 'old-turn', type: 'userMessage', text: 'Old' }];
  const withHistory = tracker.reconcile(current, oldPage, true);
  assert.deepEqual(
    withHistory.items.map((item) => item.text),
    ['Old', 'A B'],
  );
});

test('Harmony live events preserve read-only access and older pages cannot replace the current writer state', () => {
  const tracker = new state.SnapshotTracker();
  const current = { ...snapshot('current', 2), readOnly: true };
  assert.equal(state.applyEvent(current, delta(3, ' updated').event)?.readOnly, true);
  const oldPage = { ...snapshot('older', 1), readOnly: false };
  assert.equal(tracker.reconcile(current, oldPage, true).readOnly, true);
  const editable = { ...current, readOnly: false };
  assert.equal(tracker.reconcile(editable, { ...oldPage, readOnly: true }, true).readOnly, false);
  assert.equal(tracker.reconcile(editable, { ...oldPage, readOnly: true }).readOnly, true);
});

test('Harmony cursors detect epoch/gap changes and settle cached running items after interruption', () => {
  const cursor = new state.EventCursor();
  assert.equal(cursor.accept(delta(1, 'A')), 'apply');
  assert.equal(cursor.accept(delta(1, 'A')), 'duplicate');
  assert.equal(cursor.accept(delta(3, 'B')), 'resync');
  assert.equal(cursor.accept({ ...delta(1, 'C'), epoch: 'new' }), 'resync');
  const tracker = new state.SnapshotTracker();
  tracker.record(delta(3, 'B'));
  assert.throws(() =>
    tracker.reconcile(undefined, { ...snapshot('A', 1), eventCursor: { epoch: 'old', seq: 1 } }),
  );
  const items = state.mergeItems(
    [
      {
        id: 'command',
        turnId: 'turn',
        type: 'commandExecution',
        text: 'sleep',
        status: 'inProgress',
      },
    ],
    [{ id: 'outcome:turn', turnId: 'turn', type: 'notice', text: '', status: 'interrupted' }],
  );
  assert.equal(items[0].status, 'interrupted');
});

interface NativeResponse {
  responseCode: number;
  result: string | ArrayBuffer;
  cookies: string;
  header: object;
}
interface NativeOptions {
  method: string;
  header: Record<string, string>;
  extraData?: string | ArrayBuffer;
  expectDataType: string;
  usingCache: boolean;
  readTimeout?: number;
  maxRedirects?: number;
}
interface NativeApi {
  origin: string;
  cookie: string;
  targetPrefix: string;
  targets(): Promise<object>;
  pair(token: string, name: string, clientKey: string): Promise<{ id: string }>;
  identify(clientKey: string): Promise<Device>;
  bootstrap(timeoutMs?: number, includeProjects?: boolean): Promise<object>;
  rateLimits(): Promise<RateLimitsSnapshot>;
  permissionOptions(threadId: string): Promise<PermissionOptions>;
  threads(search?: string, cwd?: string, cursor?: string, indexed?: boolean): Promise<object>;
  workspaces(indexed?: boolean): Promise<object>;
  snapshot(id: string, cursor?: string, preview?: boolean): Promise<ThreadSnapshot>;
  historyPrefetch(id: string, history?: HistorySyncCursor): Promise<ThreadSnapshot>;
  upload(bytes: ArrayBuffer, mime: string): Promise<object>;
  image(path: string): Promise<ArrayBuffer>;
}
interface GatewayModule {
  GatewayApi: new (
    origin: string,
    cookie?: string,
    targetId?: string,
    legacy?: boolean,
  ) => NativeApi;
  GatewayError: new (message: string, status: number) => Error & { status: number };
}

function mockedGateway() {
  const requests: { url: string; options: NativeOptions }[] = [];
  let response: NativeResponse = { responseCode: 200, result: '{}', cookies: '', header: {} };
  let destroyed = 0;
  const kits = new Map<string, object>([
    ['@kit.BasicServicesKit', { deviceInfo: { sdkApiVersion: 26 } }],
    [
      '@kit.ArkTS',
      {
        util: {
          TextDecoder: {
            create: () => ({
              decodeToString: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
            }),
          },
        },
      },
    ],
    [
      '@kit.NetworkKit',
      {
        http: {
          RequestMethod: { GET: 'GET', POST: 'POST', DELETE: 'DELETE' },
          HttpDataType: { STRING: 'string', ARRAY_BUFFER: 'arraybuffer' },
          createHttp: () => {
            let headersCallback: ((headers: object) => void) | undefined;
            return {
              on: (_name: string, callback: (headers: object) => void) => {
                headersCallback = callback;
              },
              destroy: () => {
                destroyed++;
              },
              request: async (url: string, options: NativeOptions) => {
                requests.push({ url, options });
                headersCallback?.(response.header);
                return response;
              },
            };
          },
        },
      },
    ],
  ]);
  const module = nativeModule<GatewayModule>('transport/GatewayApi', kits);
  return {
    ...module,
    requests,
    setResponse(value: Partial<NativeResponse>) {
      response = { ...response, ...value };
    },
    destroyed: () => destroyed,
  };
}

test('Harmony native HTTP exchanges cookie and sends origin-bound authenticated JSON/pagination requests', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi('https://example.com/');
  mocked.setResponse({
    result: '{"device":{"id":"device"}}',
    cookies: `codex_phone=${token}; HttpOnly; Secure`,
  });
  assert.equal((await api.pair(token, '手机', installationKey)).id, 'device');
  assert.equal(api.cookie, `codex_phone=${token}`);
  assert.equal(mocked.requests[0].options.header.Origin, 'https://example.com');
  assert.equal(mocked.requests[0].options.header['X-Codex-Phone'], '1');
  assert.equal(mocked.requests[0].url.includes(token), false);
  assert.deepEqual(JSON.parse(mocked.requests[0].options.extraData as string), {
    token,
    name: '手机',
    clientKey: installationKey,
    clientType: 'harmony',
  });
  mocked.setResponse({ result: '{"data":[],"nextCursor":null}', cookies: '' });
  await api.threads('标题', '', 'next/cursor');
  const request = mocked.requests[1];
  assert.equal(request.options.header.Cookie, `codex_phone=${token}`);
  assert.equal(request.options.usingCache, false);
  assert.equal(request.options.maxRedirects, 0);
  assert.equal(
    request.url,
    'https://example.com/api/v1/threads?search=%E6%A0%87%E9%A2%98&cwd=&cursor=next%2Fcursor',
  );
  assert.equal(mocked.destroyed(), 2);
});

test('Harmony client identification requires an existing origin-bound cookie and never leaks its key in URLs or other requests', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi('https://example.com');
  await assert.rejects(api.identify(installationKey), /先登录/);
  await assert.rejects(api.pair('', '手机', installationKey), /配对凭据/);
  assert.equal(mocked.requests.length, 0);
  api.cookie = `codex_phone=${token}`;
  mocked.setResponse({ result: '{"device":{"id":"merged-client","name":"手机"}}' });
  const device = await api.identify(installationKey);
  assert.equal(device.id, 'merged-client');
  const request = mocked.requests[0];
  assert.equal(request.url, 'https://example.com/api/v1/devices/current/identify');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.header.Cookie, `codex_phone=${token}`);
  assert.equal(request.options.header['X-Codex-Phone'], '1');
  assert.deepEqual(JSON.parse(request.options.extraData as string), {
    clientKey: installationKey,
    clientType: 'harmony',
  });
  assert.equal(api.cookie, `codex_phone=${token}`);
  await api.bootstrap();
  await api.threads();
  for (const ordinary of mocked.requests.slice(1)) {
    assert.equal(JSON.stringify(ordinary).includes(installationKey), false);
  }
  const otherOrigin = new mocked.GatewayApi('https://another.example');
  await assert.rejects(otherOrigin.identify(installationKey), /先登录/);
  assert.equal(mocked.requests.length, 3);
});

test('Harmony native HTTP guards image ownership, MIME, size, redirects and expired sessions', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi('http://192.168.0.2:8787', `codex_phone=${token}`);
  await assert.rejects(api.image('https://evil.test/a'), /不属于当前网关/);
  await assert.rejects(api.upload(new ArrayBuffer(1), 'text/plain'), /PNG/);
  await assert.rejects(api.upload(new ArrayBuffer(10 * 1024 * 1024 + 1), 'image/png'), /10 MiB/);
  assert.equal(mocked.requests.length, 0);
  mocked.setResponse({ result: new Uint8Array([1, 2, 3]).buffer });
  assert.deepEqual(
    new Uint8Array(await api.image('/api/v1/uploads/test.png')),
    new Uint8Array([1, 2, 3]),
  );
  assert.equal(mocked.requests[0].options.header.Cookie, `codex_phone=${token}`);
  mocked.setResponse({
    responseCode: 401,
    result: '{"error":{"code":"UNAUTHORIZED","message":"请重新配对"}}',
  });
  await assert.rejects(
    api.bootstrap(),
    (error: Error & { status?: number }) =>
      error instanceof mocked.GatewayError && error.status === 401,
  );
  mocked.setResponse({ responseCode: 302, result: '', header: { Location: 'https://evil.test' } });
  await assert.rejects(api.bootstrap(), /跳转/);
  mocked.setResponse({ responseCode: 200, result: '<html>proxy</html>', header: {} });
  await assert.rejects(api.bootstrap(), /格式无效/);
});

interface NativeSession {
  origin: string;
  cookie: string;
  deviceName: string;
}
interface NativeProfile extends NativeSession {
  id: string;
  name: string;
  lastTargetId: string;
  updatedAt: number;
}
interface VaultModule {
  AuthSession: new (origin?: string, cookie?: string, name?: string) => NativeSession;
  ServerProfile: new (
    id: string,
    origin: string,
    cookie?: string,
    deviceName?: string,
    name?: string,
    target?: string,
    updatedAt?: number,
  ) => NativeProfile;
  SessionVault: new () => {
    list(): Promise<NativeProfile[]>;
    saveProfile(profile: NativeProfile): Promise<void>;
    remove(id: string): Promise<void>;
    save(session: NativeSession): Promise<void>;
    load(): Promise<NativeSession | undefined>;
    loadOrigin(origin: string): Promise<NativeSession | undefined>;
    clientKey(): Promise<string>;
    clear(origin: string, expectedCookie?: string): Promise<void>;
  };
}

function mockedVault() {
  const entries = new Map<string, Map<string, Uint8Array | number>>();
  let readFailure = false;
  let writeFailure = false;
  const queries: { hasAlias: boolean; returnType: number }[] = [];
  let randomCalls = 0;
  let profileIds = 0;
  const alias = (value: Map<string, Uint8Array | number>) =>
    new TextDecoder().decode(value.get('alias') as Uint8Array);
  const kits = new Map<string, object>([
    ['@kit.BasicServicesKit', { deviceInfo: { sdkApiVersion: 26 } }],
    [
      '@kit.ArkTS',
      {
        util: {
          TextEncoder: class {
            encodeInto(text: string) {
              return new TextEncoder().encode(text);
            }
          },
          TextDecoder: {
            create: () => ({
              decodeToString: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
            }),
          },
          Base64Helper: class {
            encodeToStringSync(bytes: Uint8Array) {
              return Buffer.from(bytes).toString('base64url');
            }
          },
          Type: { BASIC_URL_SAFE: 2 },
          generateRandomUUID: () => `profile-${++profileIds}`,
        },
      },
    ],
    [
      '@kit.AssetStoreKit',
      {
        asset: {
          Tag: {
            ALIAS: 'alias',
            DATA_LABEL_NORMAL_1: 'label',
            SECRET: 'secret',
            RETURN_TYPE: 'return',
            RETURN_LIMIT: 'limit',
            RETURN_OFFSET: 'offset',
            ACCESSIBILITY: 'access',
            AUTH_TYPE: 'auth',
            SYNC_TYPE: 'sync',
            CONFLICT_RESOLUTION: 'conflict',
          },
          ReturnType: { ALL: 0, ATTRIBUTES: 1 },
          Accessibility: { DEVICE_UNLOCKED: 2 },
          AuthType: { NONE: 0 },
          SyncType: { NEVER: 0 },
          ConflictResolution: { OVERWRITE: 0, THROW_ERROR: 1 },
          query: async (query: Map<string, Uint8Array | number>) => {
            if (readFailure) throw { code: 24000005 };
            queries.push({ hasAlias: query.has('alias'), returnType: Number(query.get('return')) });
            if (query.get('return') === 0 && !query.has('alias')) {
              throw { code: 24000017, message: 'Batch secret query is not supported.' };
            }
            if (query.has('label')) {
              const label = new TextDecoder().decode(query.get('label') as Uint8Array);
              const matches = [...entries.values()].filter(
                (value) => new TextDecoder().decode(value.get('label') as Uint8Array) === label,
              );
              const offset = Number(query.get('offset') || 0);
              return matches
                .slice(offset, offset + Number(query.get('limit') || matches.length))
                .map((stored) => {
                  const attributes = new Map(stored);
                  attributes.delete('secret');
                  return attributes;
                });
            }
            const stored = entries.get(alias(query));
            if (!stored) throw { code: 24000002 };
            return [stored];
          },
          add: async (value: Map<string, Uint8Array | number>) => {
            if (writeFailure) throw { code: 24000005 };
            if (value.get('conflict') === 1 && entries.has(alias(value))) {
              throw { code: 24000003 };
            }
            entries.set(alias(value), value);
          },
          remove: async (query: Map<string, Uint8Array | number>) => {
            entries.delete(alias(query));
          },
        },
      },
    ],
    [
      '@kit.CryptoArchitectureKit',
      {
        cryptoFramework: {
          createRandom: () => ({
            generateRandomSync: (length: number) => {
              randomCalls++;
              assert.equal(length, 32);
              return { data: new Uint8Array(length).fill(randomCalls) };
            },
          }),
        },
      },
    ],
  ]);
  const module = nativeModule<VaultModule>('transport/SessionVault', kits);
  return {
    ...module,
    entries,
    queries,
    randomCalls: () => randomCalls,
    setReadFailure: (value: boolean) => {
      readFailure = value;
    },
    setWriteFailure: (value: boolean) => {
      writeFailure = value;
    },
  };
}

test('Harmony session vault stores all connection details only in Asset Store SECRET and never falls back on failure', async () => {
  const module = mockedVault();
  const vault = new module.SessionVault();
  assert.equal(await vault.load(), undefined);
  await vault.save(new module.AuthSession('https://example.com', `codex_phone=${token}`, '手机'));
  assert.equal((await vault.load())?.cookie, `codex_phone=${token}`);
  const stored = module.entries.get('codex-phone.server.profile-1');
  assert.ok(stored);
  assert.equal(
    new TextDecoder().decode(stored.get('alias') as Uint8Array).includes('example.com'),
    false,
  );
  assert.equal(stored.get('sync'), 0);
  assert.equal(stored.get('access'), 2);
  module.setReadFailure(true);
  await assert.rejects(vault.load(), /安全存储/);
  await assert.rejects(
    vault.save(new module.AuthSession('https://example.com', `codex_phone=${token}`, '手机')),
    /安全存储/,
  );
  module.setReadFailure(false);
  await vault.clear('https://example.com');
  assert.equal(await vault.load(), undefined);
});

test('Harmony installation identity survives vault recreation, both gateway origins and logout without entering session metadata', async () => {
  const module = mockedVault();
  const vault = new module.SessionVault();
  const [first, concurrent] = await Promise.all([vault.clientKey(), vault.clientKey()]);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(concurrent, first);
  assert.equal(module.randomCalls(), 1);
  const identity = module.entries.get('codex-phone.installation.v1');
  assert.ok(identity);
  assert.equal(identity.get('sync'), 0);
  assert.equal(identity.get('access'), 2);
  assert.equal(identity.get('conflict'), 1);
  assert.equal(new TextDecoder().decode(identity.get('secret') as Uint8Array), first);
  for (const [tag, value] of identity) {
    if (tag !== 'secret' && value instanceof Uint8Array) {
      assert.equal(new TextDecoder().decode(value).includes(first), false);
    }
  }
  await vault.save(
    new module.AuthSession('http://192.168.0.2:8787', `codex_phone=${token}`, '手机'),
  );
  await vault.save(new module.AuthSession('https://example.com', `codex_phone=${token}`, '手机'));
  assert.equal((await vault.loadOrigin('https://example.com'))?.cookie, `codex_phone=${token}`);
  assert.equal(await vault.loadOrigin('https://other.example'), undefined);
  assert.equal(
    new TextDecoder()
      .decode(module.entries.get('codex-phone.server.profile-1')!.get('secret') as Uint8Array)
      .includes(first),
    false,
  );
  await vault.clear('https://example.com');
  await vault.clear('http://192.168.0.2:8787');
  const restarted = new module.SessionVault();
  assert.equal(await restarted.load(), undefined);
  assert.equal(await restarted.clientKey(), first);
  assert.equal(module.randomCalls(), 1);
});

test('Harmony concurrent vaults converge on one persisted identity and never fabricate identity when secure storage fails', async () => {
  const module = mockedVault();
  const a = new module.SessionVault();
  const b = new module.SessionVault();
  const keys = await Promise.all([a.clientKey(), b.clientKey()]);
  assert.equal(keys[0], keys[1]);
  assert.equal(module.entries.size, 1);
  module.setReadFailure(true);
  await assert.rejects(a.clientKey(), /客户端身份/);
  module.setReadFailure(false);
  module.entries.clear();
  module.setWriteFailure(true);
  await assert.rejects(a.clientKey(), /保存客户端身份/);
  assert.equal(module.entries.size, 0);
  module.setWriteFailure(false);
  const saved = await a.clientKey();
  assert.equal(await b.clientKey(), saved);
});

interface NativeLive {
  connect(): void;
  command(method: string, params: string): Promise<string>;
  close(): void;
}
interface NativeLiveHandlers {
  status(connected: boolean): void;
  event(envelope: EventEnvelope): void;
  resync(): void;
  unauthorized(): void;
}
interface NativeLiveModule {
  LiveCommandError: new (message: string) => Error;
  LiveReadError: new (message: string) => Error;
  NativeLiveClient: new (
    api: Pick<NativeApi, 'origin' | 'cookie' | 'bootstrap' | 'targetPrefix'>,
    handlers: NativeLiveHandlers,
  ) => NativeLive;
}

test('Harmony native live client authenticates WSS, filters duplicate events and never replays uncertain commands', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const sent: string[] = [];
  const endpoints: {
    endpoint: string;
    headers: Record<string, string>;
    supportOriginPort?: boolean;
  }[] = [];
  let nextId = 1;
  const socket = {
    on(name: string, callback: (...args: unknown[]) => void) {
      listeners.set(name, callback);
    },
    off(name: string) {
      listeners.delete(name);
    },
    async connect(
      endpoint: string,
      options: { header: Record<string, string>; supportOriginPort?: boolean },
    ) {
      endpoints.push({
        endpoint,
        headers: options.header,
        supportOriginPort: options.supportOriginPort,
      });
      return true;
    },
    async send(payload: string) {
      sent.push(payload);
      return true;
    },
    async close() {
      return true;
    },
  };
  const kits = new Map<string, object>([
    ['@kit.BasicServicesKit', { deviceInfo: { sdkApiVersion: 26 } }],
    ['@kit.ArkTS', { util: { generateRandomUUID: () => `request-${nextId++}` } }],
    ['@kit.NetworkKit', { webSocket: { createWebSocket: () => socket }, http: {} }],
  ]);
  const module = nativeModule<NativeLiveModule>('transport/NativeLiveClient', kits);
  let resyncs = 0;
  let unauthorized = 0;
  const statuses: boolean[] = [];
  const events: EventEnvelope[] = [];
  const client = new module.NativeLiveClient(
    {
      origin: 'https://example.com',
      cookie: `codex_phone=${token}`,
      targetPrefix: '/api/v1',
      bootstrap: async () => ({}),
    },
    {
      status: (value) => statuses.push(value),
      event: (event) => events.push(event),
      resync: () => {
        resyncs++;
      },
      unauthorized: () => {
        unauthorized++;
      },
    },
  );
  try {
    client.connect();
    listeners.get('open')?.(undefined, {});
    assert.equal(endpoints[0].endpoint, 'wss://example.com/api/v1/ws');
    assert.equal(endpoints[0].headers.Cookie, `codex_phone=${token}`);
    assert.equal(endpoints[0].headers.Origin, undefined);
    assert.equal(endpoints[0].supportOriginPort, true);
    assert.equal(resyncs, 1);
    listeners.get('message')?.(undefined, JSON.stringify(delta(1, 'A')));
    listeners.get('message')?.(undefined, JSON.stringify(delta(1, 'A')));
    listeners.get('message')?.(undefined, JSON.stringify(delta(3, 'B')));
    assert.equal(events.length, 2);
    assert.equal(resyncs, 2);
    const successful = client.command('thread.subscribe', '{"threadId":"thread"}');
    const request = JSON.parse(sent[0]) as { id: string };
    listeners.get('message')?.(
      undefined,
      JSON.stringify({ id: request.id, result: { subscribed: true } }),
    );
    assert.equal(await successful, '{"subscribed":true}');
    const uncertain = client.command('turn.send', '{"threadId":"thread","text":"hello"}');
    const rejection = assert.rejects(uncertain, /结果尚未确认/);
    listeners.get('close')?.(undefined, { code: 4401, reason: 'revoked' });
    await rejection;
    assert.equal(unauthorized, 1);
    client.connect();
    assert.equal(endpoints.length, 1);
    assert.equal(sent.length, 2);
    assert.deepEqual(statuses, [true, false]);
    await assert.rejects(client.command('turn.send', '{}'), /尚未恢复/);
  } finally {
    client.close();
  }
});

test('Harmony reconnects once after a native send failure without replaying uncertain commands', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets: {
    listeners: Map<string, (...args: unknown[]) => void>;
    sent: string[];
    closed: number;
  }[] = [];
  let nextId = 0;
  const kits = new Map<string, object>([
    ['@kit.BasicServicesKit', { deviceInfo: { sdkApiVersion: 26 } }],
    ['@kit.ArkTS', { util: { generateRandomUUID: () => `request-${++nextId}` } }],
    [
      '@kit.NetworkKit',
      {
        http: {},
        webSocket: {
          createWebSocket() {
            const state = {
              listeners: new Map<string, (...args: unknown[]) => void>(),
              sent: [] as string[],
              closed: 0,
            };
            sockets.push(state);
            return {
              on: (name: string, callback: (...args: unknown[]) => void) =>
                state.listeners.set(name, callback),
              off: (name: string) => state.listeners.delete(name),
              connect: async () => true,
              async send(payload: string) {
                state.sent.push(payload);
                if (state === sockets[0] && state.sent.length === 1)
                  throw new Error('native transport write failed');
                return true;
              },
              async close() {
                state.closed++;
                return true;
              },
            };
          },
        },
      },
    ],
  ]);
  const { NativeLiveClient } = nativeModule<NativeLiveModule>('transport/NativeLiveClient', kits);
  const statuses: boolean[] = [];
  let resyncs = 0;
  const client = new NativeLiveClient(
    {
      origin: 'https://example.com',
      cookie: `codex_phone=${token}`,
      targetPrefix: '/api/v1',
      bootstrap: async () => ({}),
    },
    {
      status: (connected) => statuses.push(connected),
      event() {},
      resync: () => resyncs++,
      unauthorized() {
        assert.fail('A transport failure must not revoke the saved login');
      },
    },
  );
  try {
    client.connect();
    const first = sockets[0];
    first.listeners.get('open')?.(undefined, {});
    const lateClose = first.listeners.get('close');
    const lateError = first.listeners.get('error');
    const uncertain = client.command('turn.send', '{"threadId":"thread","text":"hello"}');
    const pendingRead = client.command('thread.subscribe', '{"threadId":"thread"}');
    await Promise.all([
      assert.rejects(uncertain, /结果/),
      assert.rejects(pendingRead, /会话同步未完成/),
    ]);
    assert.deepEqual(statuses, [true, false]);
    assert.equal(first.closed, 1);
    assert.equal(sockets.length, 1);
    // Native callbacks may arrive late after the rejected send already detached the socket.
    lateClose?.(undefined, { code: 1006 });
    lateError?.(new Error('late native callback'));
    context.mock.timers.tick(1000);
    assert.equal(sockets.length, 2);
    sockets[1].listeners.get('open')?.(undefined, {});
    context.mock.timers.tick(15000);
    assert.equal(sockets.length, 2, 'Only one reconnect may be scheduled');
    assert.equal(resyncs, 2, 'Opening the replacement socket requests a fresh snapshot');
    assert.deepEqual(statuses, [true, false, true]);
    assert.equal(sockets[1].sent.length, 0, 'Neither writes nor reads are replayed automatically');
    const freshRead = client.command('thread.subscribe', '{"threadId":"thread"}');
    const request = JSON.parse(sockets[1].sent[0]) as { id: string };
    sockets[1].listeners.get('message')?.(
      undefined,
      JSON.stringify({ id: request.id, result: { synchronized: true } }),
    );
    assert.equal(await freshRead, '{"synchronized":true}');
  } finally {
    client.close();
  }
});

function nativeProbeFixture() {
  const sockets: Map<string, (...args: unknown[]) => void>[] = [];
  const probes: {
    timeoutMs?: number;
    includeProjects?: boolean;
    reject: (error: Error) => void;
  }[] = [];
  class ProbeGatewayError extends Error {
    constructor(public status: number) {
      super('probe failed');
    }
  }
  const kits = new Map<string, object>([
    ['./GatewayApi', { GatewayError: ProbeGatewayError }],
    ['@kit.ArkTS', { util: { generateRandomUUID: () => 'probe-command' } }],
    [
      '@kit.NetworkKit',
      {
        webSocket: {
          createWebSocket() {
            const listeners = new Map<string, (...args: unknown[]) => void>();
            sockets.push(listeners);
            return {
              on: (name: string, callback: (...args: unknown[]) => void) =>
                listeners.set(name, callback),
              off: (name: string) => listeners.delete(name),
              connect: async () => true,
              close: async () => true,
            };
          },
        },
      },
    ],
  ]);
  let unauthorized = 0;
  const { NativeLiveClient } = nativeModule<NativeLiveModule>('transport/NativeLiveClient', kits);
  const client = new NativeLiveClient(
    {
      origin: 'https://example.com',
      cookie: `codex_phone=${token}`,
      targetPrefix: '/api/v1/targets/local',
      bootstrap: (timeoutMs, includeProjects) =>
        new Promise((_resolve, reject) => {
          probes.push({ timeoutMs, includeProjects, reject });
        }),
    },
    { status() {}, event() {}, resync() {}, unauthorized: () => unauthorized++ },
  );
  return { client, sockets, probes, ProbeGatewayError, unauthorized: () => unauthorized };
}

test('Harmony reconnect failures share one lightweight auth probe and a current 401 stops retries', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = nativeProbeFixture();
  try {
    fixture.client.connect();
    fixture.sockets[0].get('close')?.(undefined, { code: 1006 });
    context.mock.timers.tick(1000);
    fixture.sockets[1].get('close')?.(undefined, { code: 1006 });
    assert.equal(
      fixture.probes.length,
      1,
      'An in-flight authentication check is shared across retries',
    );
    assert.equal(fixture.probes[0].timeoutMs, 5000);
    assert.equal(fixture.probes[0].includeProjects, false);
    fixture.probes[0].reject(new fixture.ProbeGatewayError(401));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fixture.unauthorized(), 1);
    context.mock.timers.tick(15000);
    assert.equal(fixture.sockets.length, 2, 'Confirmed revocation must stop reconnecting');
  } finally {
    fixture.client.close();
  }
});

for (const superseding of ['reopened', 'closed'] as const) {
  test(`Harmony ignores a late probe 401 after the client is ${superseding}`, async () => {
    const fixture = nativeProbeFixture();
    try {
      fixture.client.connect();
      fixture.sockets[0].get('close')?.(undefined, { code: 1006 });
      if (superseding === 'reopened') {
        fixture.client.connect();
        fixture.sockets[1].get('open')?.(undefined, {});
      } else fixture.client.close();
      fixture.probes[0].reject(new fixture.ProbeGatewayError(401));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(fixture.unauthorized(), 0);
    } finally {
      fixture.client.close();
    }
  });
}

test('Harmony an authenticated reopen supersedes an old probe even if the socket subsequently fails again', async () => {
  const fixture = nativeProbeFixture();
  try {
    fixture.client.connect();
    fixture.sockets[0].get('close')?.(undefined, { code: 1006 });
    fixture.client.connect();
    fixture.sockets[1].get('open')?.(undefined, {});
    fixture.sockets[1].get('close')?.(undefined, { code: 1006 });
    assert.equal(fixture.probes.length, 2);
    fixture.probes[0].reject(new fixture.ProbeGatewayError(401));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      fixture.unauthorized(),
      0,
      'The old probe cannot supersede a successful socket authentication',
    );
    fixture.probes[1].reject(new fixture.ProbeGatewayError(401));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fixture.unauthorized(), 1);
  } finally {
    fixture.client.close();
  }
});

test('Harmony a failed lightweight probe preserves login and allows a later retry to check authorization', async () => {
  const fixture = nativeProbeFixture();
  try {
    fixture.client.connect();
    fixture.sockets[0].get('close')?.(undefined, { code: 1006 });
    fixture.probes[0].reject(new Error('offline'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fixture.unauthorized(), 0);
    fixture.client.connect();
    fixture.sockets[1].get('close')?.(undefined, { code: 1006 });
    assert.equal(fixture.probes.length, 2);
    fixture.probes[1].reject(new fixture.ProbeGatewayError(401));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fixture.unauthorized(), 1);
  } finally {
    fixture.client.close();
  }
});

for (const mutationMethod of ['thread.permissions.update', 'thread.rename']) {
  test(`Harmony native transport sends ${mutationMethod} as an effectful command and preserves every uncertain outcome without replay`, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const sockets: { listeners: Map<string, (...args: unknown[]) => void>; sent: string[] }[] = [];
    let nextId = 0;
    const kits = new Map<string, object>([
      ['@kit.BasicServicesKit', { deviceInfo: { sdkApiVersion: 26 } }],
      ['@kit.ArkTS', { util: { generateRandomUUID: () => `permission-${++nextId}` } }],
      [
        '@kit.NetworkKit',
        {
          http: {},
          webSocket: {
            createWebSocket() {
              const socket = {
                listeners: new Map<string, (...args: unknown[]) => void>(),
                sent: [] as string[],
              };
              sockets.push(socket);
              return {
                on: (name: string, callback: (...args: unknown[]) => void) =>
                  socket.listeners.set(name, callback),
                off: (name: string) => socket.listeners.delete(name),
                connect: async () => true,
                send: async (payload: string) => {
                  socket.sent.push(payload);
                  return true;
                },
                close: async () => true,
              };
            },
          },
        },
      ],
    ]);
    const module = nativeModule<NativeLiveModule>('transport/NativeLiveClient', kits);
    const client = new module.NativeLiveClient(
      {
        origin: 'https://example.com',
        cookie: `codex_phone=${token}`,
        targetPrefix: '/api/v1/targets/local',
        bootstrap: async () => ({}),
      },
      { status() {}, event() {}, resync() {}, unauthorized() {} },
    );
    const commandParams =
      mutationMethod === 'thread.rename'
        ? { threadId: 'thread', name: 'Renamed' }
        : { threadId: 'thread', profileId: ':read-only' };
    const params = JSON.stringify(commandParams);
    try {
      client.connect();
      sockets[0].listeners.get('open')?.(undefined, {});
      const successful = client.command(mutationMethod, params);
      const frame = JSON.parse(sockets[0].sent[0]);
      assert.deepEqual(frame, {
        id: 'permission-1',
        method: mutationMethod,
        params: commandParams,
      });
      sockets[0].listeners.get('message')?.(
        undefined,
        JSON.stringify({
          id: frame.id,
          result: {
            metadata: { permissions: { updatedAt: 1000, permissionProfile: { id: ':read-only' } } },
          },
        }),
      );
      assert.equal(
        JSON.parse(await successful).metadata.permissions.permissionProfile.id,
        ':read-only',
      );

      const uncertain = client.command(mutationMethod, params);
      const rejected = assert.rejects(
        uncertain,
        (error) => error instanceof module.LiveCommandError,
      );
      sockets[0].listeners.get('message')?.(
        undefined,
        JSON.stringify({
          id: 'permission-2',
          error: { code: 'OUTCOME_UNKNOWN', message: '结果待确认' },
        }),
      );
      await rejected;

      const timedOut = client.command(mutationMethod, params);
      const timeoutRejected = assert.rejects(
        timedOut,
        (error) => error instanceof module.LiveCommandError,
      );
      context.mock.timers.tick(45000);
      await timeoutRejected;

      const interrupted = client.command(mutationMethod, params);
      const interruptionRejected = assert.rejects(
        interrupted,
        (error) => error instanceof module.LiveCommandError,
      );
      sockets[0].listeners.get('close')?.(undefined, { code: 1006 });
      await interruptionRejected;
      context.mock.timers.tick(1000);
      assert.equal(sockets.length, 2);
      sockets[1].listeners.get('open')?.(undefined, {});
      assert.equal(
        sockets[1].sent.length,
        0,
        'Uncertain permission changes are never replayed on reconnect',
      );

      const closing = client.command(mutationMethod, params);
      const closeRejected = assert.rejects(
        closing,
        (error) => error instanceof module.LiveCommandError,
      );
      client.close();
      await closeRejected;
      assert.equal(sockets[0].sent.length, 4);
      assert.equal(sockets[1].sent.length, 1);
    } finally {
      client.close();
    }
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function connectedBootstrap(): Bootstrap {
  return {
    device: { id: 'phone', name: '手机', createdAt: 0, expiresAt: 100 },
    projects: [{ id: 'project', name: 'Project', path: '/repo' }],
    connection: { connected: true, message: '已连接', sharedBackend: true },
    capabilities: { images: true, planMode: true, liveControl: true },
  };
}

interface ThreadPageResult {
  data: ThreadSummary[];
  nextCursor: string | null;
}
interface StorePreferences {
  get(key: string, fallback: string): Promise<string>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  flush(): Promise<void>;
}
interface StoreApi {
  origin: string;
  cookie: string;
  bootstrap(timeoutMs?: number, includeProjects?: boolean): Promise<Bootstrap>;
  identify(clientKey: string): Promise<Device>;
  pair(token: string, name: string, clientKey: string): Promise<Device>;
  threads(
    search: string,
    cwd?: string,
    cursor?: string,
    indexed?: boolean,
  ): Promise<ThreadPageResult>;
  workspaces(indexed?: boolean): Promise<{ data: WorkspaceSummary[] }>;
  models(): Promise<{ data: object[] }>;
  rateLimits(): Promise<RateLimitsSnapshot>;
  permissionOptions(threadId: string): Promise<PermissionOptions>;
  devices(): Promise<{ data: Device[] }>;
  snapshot(id: string, cursor?: string): Promise<ThreadSnapshot>;
  historyPrefetch(id: string, history?: HistorySyncCursor): Promise<ThreadSnapshot>;
  revoke(id: string): Promise<void>;
}
interface StoreContext {
  cacheDir: string;
  eventHub: {
    on(name: string, callback: () => void): void;
    off(name: string, callback: () => void): void;
  };
}
interface NativeTarget {
  id: string;
  name: string;
  kind: 'local' | 'ssh';
  connection: Bootstrap['connection'];
  capabilities: Bootstrap['capabilities'];
}

interface NativeThreadReadState {
  baselineAt: number;
  read: { id: string; activityAt: number }[];
}

interface ThreadReadModule {
  threadReadKey(serverId: string, targetId: string): string;
  threadUnread(state: NativeThreadReadState | undefined, thread: ThreadSummary): boolean;
  markThreadRead(state: NativeThreadReadState, thread: ThreadSummary): NativeThreadReadState;
}

test('Harmony unread history begins quietly while later activity and running state remain independent', () => {
  const readState = nativeModule<ThreadReadModule>('model/ThreadReadState');
  const state: NativeThreadReadState = { baselineAt: 1000, read: [] };
  const historical: ThreadSummary = {
    ...snapshot('old history', 1).thread,
    updatedAt: 100,
    status: 'idle',
  };
  const running: ThreadSummary = { ...historical, status: 'active', lastActivityAt: 1100 };
  assert.equal(readState.threadUnread(state, historical), false);
  assert.equal(readState.threadUnread(state, { ...historical, status: 'active' }), false);
  assert.equal(readState.threadUnread(state, running), true);
  assert.equal(readState.threadUnread(state, { ...running, status: 'idle' }), true);
  assert.equal(
    readState.threadUnread(undefined, running),
    false,
    'Unknown local read state must not mark all history unread',
  );
  const read = readState.markThreadRead(state, running);
  assert.equal(readState.threadUnread(read, running), false);
  assert.equal(readState.threadUnread(read, { ...running, lastActivityAt: 1200 }), true);
  assert.equal(
    running.status,
    'active',
    'Reading a conversation must not change whether it is running',
  );
});

test('Harmony unread checkpoints use the actual observed history even when it predates the first-visit baseline', () => {
  const readState = nativeModule<ThreadReadModule>('model/ThreadReadState');
  const old = { ...snapshot('old history', 1).thread, updatedAt: 100 };
  const state = readState.markThreadRead({ baselineAt: 1000, read: [] }, old);
  assert.equal(readState.threadUnread(state, old), false);
  assert.equal(readState.threadUnread(state, { ...old, updatedAt: 200 }), true);
  const newer = readState.markThreadRead(state, { ...old, updatedAt: 200 });
  assert.equal(readState.threadUnread(newer, { ...old, updatedAt: 200 }), false);
  assert.equal(
    readState.markThreadRead(newer, old),
    newer,
    'An older snapshot cannot roll a read checkpoint backwards',
  );
});

interface MachineOverviewModule {
  connectionOverviewLabel(
    paired: boolean,
    failed: boolean,
    loading: boolean,
    count: number,
  ): string;
  machineOverviewStatus(
    target: NativeTarget,
    available: boolean,
  ): { label: string; connected: boolean };
}

const machineOverview = nativeModule<MachineOverviewModule>('model/MachineOverview');

test('Harmony machine overview keeps offline, pairing and first-load states distinct', () => {
  assert.equal(machineOverview.connectionOverviewLabel(true, true, false, 2), '暂未连接');
  assert.equal(machineOverview.connectionOverviewLabel(true, true, true, 0), '暂未连接');
  assert.equal(machineOverview.connectionOverviewLabel(false, true, false, 2), '需要重新配对');
  assert.equal(machineOverview.connectionOverviewLabel(false, false, true, 0), '需要重新配对');
  assert.equal(machineOverview.connectionOverviewLabel(true, false, true, 0), '正在获取机器…');
  assert.equal(machineOverview.connectionOverviewLabel(true, false, false, 0), '尚未配置机器');
  assert.equal(machineOverview.connectionOverviewLabel(true, false, true, 2), '');
});

test('Harmony machine overview replaces raw offline diagnostics and does not trust cached connections', () => {
  const target: NativeTarget = {
    id: 'remote',
    name: '远程电脑',
    kind: 'ssh',
    connection: {
      ...connectedBootstrap().connection,
      connected: false,
      stage: 'ssh_error',
      errorCode: 'SSH_UNAVAILABLE',
      message: 'ssh: connect to host private-machine port 22: Operation timed out',
    },
    capabilities: connectedBootstrap().capabilities,
  };
  assert.deepEqual(machineOverview.machineOverviewStatus(target, true), {
    label: '未连接',
    connected: false,
  });
  target.connection = {
    ...target.connection,
    stage: 'codex_connecting',
    errorCode: 'CODEX_UNAVAILABLE',
    message: '后端连接失败，请检查远程 socket 和权限',
  };
  assert.deepEqual(machineOverview.machineOverviewStatus(target, true), {
    label: 'Codex 未连接',
    connected: false,
  });
  target.connection = { ...target.connection, errorCode: undefined };
  assert.deepEqual(machineOverview.machineOverviewStatus(target, true), {
    label: '正在连接',
    connected: false,
  });
  target.connection = connectedBootstrap().connection;
  for (const unavailable of [
    { paired: true, failed: true },
    { paired: false, failed: false },
  ]) {
    assert.deepEqual(
      machineOverview.machineOverviewStatus(target, unavailable.paired && !unavailable.failed),
      { label: '状态未更新', connected: false },
      'A previously connected machine must not remain green without a reachable paired gateway',
    );
  }
  assert.deepEqual(machineOverview.machineOverviewStatus(target, true), {
    label: '已连接',
    connected: true,
  });
});

interface NativeServerEntry {
  profile: NativeProfile;
  targets: NativeTarget[];
  legacy: boolean;
  loading: boolean;
  error: string;
}
interface NativeAppStore {
  notifications: {
    initialize(context: object): Promise<void>;
    enable(): Promise<void>;
    publications: Promise<void>;
    writes: Promise<void>;
    test(destination: { serverId: string; targetId: string; threadId: string }): Promise<void>;
  };
  servers: NativeServerEntry[];
  activeServerId: string;
  activeTargetId: string;
  screen: string;
  serverName: string;
  editingServerId: string;
  refreshOverview(): Promise<void>;
  chooseTarget(serverId: string, targetId: string): Promise<void>;
  openNotification(): Promise<void>;
  showServers(): Promise<void>;
  editServer(id?: string): void;
  saveServer(): Promise<void>;
  removeServer(id: string): Promise<void>;
  boot?: Bootstrap;
  api?: StoreApi;
  client?: NativeLive;
  drafts?: StorePreferences;
  selected: string;
  live: boolean;
  checked: boolean;
  error: string;
  notice: string;
  mode: string;
  workspace: string | null;
  workspacePins: string[];
  workspaces: WorkspaceSummary[];
  displayedWorkspaces: WorkspaceSummary[];
  threadVisibility: { id: string; mode: 'hidden' | 'visible' }[];
  showHidden: boolean;
  includeHiddenThreads: boolean;
  visibilityNow: number;
  displayedThreads: ThreadSummary[];
  isThreadUnread(thread: ThreadSummary): boolean;
  markCurrentThreadRead(scope: string): void;
  displayedWorkspaceThreads(cwd: string): ThreadSummary[];
  hiddenReason(thread: ThreadSummary): string;
  hideThread(id: string): void;
  restoreThread(id: string): void;
  onForeground(): void;
  background(): void;
  expandedWorkspaces: string[];
  toggleWorkspaceExpanded(cwd: string): void;
  loadWorkspaceThreads(cwd: string, more?: boolean): Promise<void>;
  workspacePage(cwd: string): {
    threads: ThreadSummary[];
    cursor: string;
    busy: boolean;
    error: string;
    loadedAt: number;
    loadedPages: number;
    catalogKey: string;
  };
  workspacePages: (ReturnType<NativeAppStore['workspacePage']> & { cwd: string })[];
  toggleWorkspacePin(cwd: string): void;
  pinWriteTask: Promise<void>;
  browserPreferences?: StorePreferences;
  search: string;
  searchTimer: number;
  setMode(mode: string): void;
  setSearch(value: string): void;
  draft: string;
  attachments: { id: string; url: string; name: string; localUri: string }[];
  settings: SessionSettings;
  models: object[];
  rateLimits?: RateLimitsSnapshot;
  rateLimitsLoading: boolean;
  weeklyQuotaView: { label: string; detail: string };
  resetCreditsView: { remainingLabel: string; expiryLabel: string; note: string };
  usageDetails: {
    id: string;
    title: string;
    rows: { label: string; value: string }[];
    note: string;
  }[];
  pendingApprovals: PendingRequest[];
  currentPermissionOptions?: PermissionOptions;
  currentPermissionProfile: string;
  permissionOptionsLoading: boolean;
  permissionChangeState: string;
  permissionDisabledReason: string;
  loadPermissionOptions(): Promise<void>;
  setPermissionProfile(profileId: string): Promise<void>;
  confirmPermissionOutcome(): void;
  renameScope: string;
  renameName: string;
  renameError: string;
  renameState: string;
  renameNameError: string;
  canSaveRename: boolean;
  beginRename(): void;
  renameThread(): Promise<boolean>;
  refreshRenameOutcome(): Promise<boolean>;
  refreshRateLimits(): Promise<void>;
  receive(event: EventEnvelope): void;
  onTimelineChanged: () => void;
  ready: boolean;
  previewOnly: boolean;
  draftLoading: boolean;
  loading: boolean;
  syncGeneration: number;
  syncSnapshot(cursor?: string, retryWrite?: boolean, forceRefresh?: boolean): Promise<void>;
  refreshPage(): Promise<void>;
  canEditDraft: boolean;
  catalogCache: { put(scope: string, query: string, encoded: string): void };
  restoreListCache(): void;
  snapshotCache: {
    put(scope: string, snapshot: ThreadSnapshot): void;
    get(scope: string, threadId: string): ThreadSnapshot | undefined;
  };
  scheduleHistoryPrefetch(delayMs?: number): void;
  stopHistoryPrefetch(): void;
  historyPrefetchTask?: Promise<void>;
  historyPrefetchLedger: { clear(): void };
  localCache?: { schedule(): void; flush(): Promise<void> };
  rememberSnapshot(): void;
  readOnly: boolean;
  writerReadOnly: boolean;
  historyOnly: boolean;
  syncFailed: boolean;
  syncing: boolean;
  lastSyncedAt: number;
  outcomeUnknown: boolean;
  deliveryOutcomePending: boolean;
  creationOutcomeUnknown: boolean;
  syncView: { phase: string; label: string; detail: string; canWrite: boolean };
  confirmOutcome(): void;
  confirmCreationOutcome(): void;
  exportDiagnostics(): Promise<string>;
  retryingWrite: boolean;
  snapshot?: ThreadSnapshot;
  threads: ThreadSummary[];
  nextThreads: string;
  loadMore(): Promise<void>;
  sending: boolean;
  busy: boolean;
  listBusy: boolean;
  olderBusy: boolean;
  uploading: boolean;
  devices: Device[];
  endpoint: string;
  pairToken: string;
  deviceName: string;
  pair(): Promise<void>;
  loadList(cursor?: string, refreshExpanded?: boolean): Promise<void>;
  selectWorkspace(cwd: string | null): void;
  chooseThread(id: string): Promise<void>;
  backToThreads(): void;
  setDraft(text: string): void;
  setModel(value: string): void;
  setEffort(value: string): void;
  setSessionMode(value: string): void;
  pickImages(): Promise<void>;
  removeAttachment(id: string): void;
  tryResumeEditing(): Promise<void>;
  initialize(context: StoreContext): Promise<void>;
  refresh(): Promise<void>;
  refreshTask?: Promise<void>;
  send(): Promise<void>;
  createThread(projectId: string): Promise<void>;
  openNewThread(): Promise<void>;
  refreshNewProjects(preferWorkspace?: boolean): Promise<void>;
  newProject: string;
  newWorkspaceMode: string;
  newCwd: string;
  newCwdError: string;
  newWorkspaceValid: boolean;
  setNewWorkspaceMode(mode: string): void;
  newSettings: SessionSettings;
  newProjectsLoading: boolean;
  newProjectsError: string;
  loadOlder(): Promise<void>;
  loadDevices(): Promise<void>;
  revokeDevice(id: string): Promise<void>;
  interrupt(): Promise<void>;
  answerRequest(id: string, decision: string, answers: object[]): Promise<void>;
  answerAsyncQuestions(itemId: string, answers: QuestionAnswer[]): Promise<void>;
  asyncQuestionRequests(item: ConversationItem): PendingRequest[];
  asyncAnswerState(item: ConversationItem): string;
  questionDismissals: { threadId: string; questionId: string }[];
  ignoredQuestionIds: string[];
  canIgnoreAsyncQuestion(itemId: string, questionId: string): boolean;
  setAsyncQuestionIgnored(itemId: string, questionId: string, ignored: boolean): void;
  ignoredAsyncQuestions(item: ConversationItem): ConversationItem['questions'];
  chatScope: string;
  pendingAsyncQuestions: { itemId: string; questionId: string; question: string; state: string }[];
  pendingRequests: PendingRequest[];
  pendingActionCount: number;
  pendingActionLabel: string;
  requestState(id: string): string;
  requestStateLabel(id: string): string;
  forget(): Promise<void>;
  dispose(): void;
}

function mockedStore() {
  const preferences = new Map<string, string>();
  const savedSessions = new Map<string, NativeSession>([
    [
      'https://example.com',
      { origin: 'https://example.com', cookie: `codex_phone=${token}`, deviceName: '手机' },
    ],
  ]);
  const calls = {
    bootstrap: [] as { timeoutMs: number; includeProjects: boolean }[],
    workspaceReads: [] as boolean[],
    threadReads: [] as { search: string; cwd?: string; cursor?: string; indexed: boolean }[],
    identify: [] as { origin: string; cookie: string; key: string }[],
    pair: [] as { origin: string; cookie: string; key: string; token: string; name: string }[],
    cleared: [] as string[],
    imageSelections: 0,
    notifications: [] as Record<string, unknown>[],
    canceledNotifications: [] as number[],
    historyPrefetches: [] as { id: string; history?: HistorySyncCursor }[],
  };
  const prefs: StorePreferences = {
    get: async (key, fallback) => preferences.get(key) ?? fallback,
    put: async (key, value) => {
      preferences.set(key, value);
    },
    delete: async (key) => {
      preferences.delete(key);
    },
    flush: async () => {},
  };
  const responses = {
    targets: async (_origin: string): Promise<{ data: NativeTarget[] }> => ({
      data: [
        {
          id: 'local',
          name: '本机',
          kind: 'local',
          connection: connectedBootstrap().connection,
          capabilities: connectedBootstrap().capabilities,
        },
      ],
    }),
    bootstrap: async (
      _timeoutMs: number = 60000,
      _includeProjects: boolean = true,
    ): Promise<Bootstrap> => connectedBootstrap(),
    workspaces: async (): Promise<{ data: WorkspaceSummary[] }> => ({ data: [] }),
    indexedWorkspaces: async (): Promise<{ data: WorkspaceSummary[] }> => ({ data: [] }),
    rateLimits: async (): Promise<RateLimitsSnapshot> => ({ status: 'unavailable', buckets: [] }),
    permissionOptions: async (_threadId: string): Promise<PermissionOptions> => ({
      status: 'unavailable',
      profiles: [],
    }),
    identify: async (): Promise<Device> => connectedBootstrap().device,
    models: async (): Promise<{ data: object[] }> => ({ data: [] }),
    pair: async (): Promise<Device> => connectedBootstrap().device,
    save: async (_session: NativeSession): Promise<void> => {},
    clientKey: async (): Promise<string> => installationKey,
    threads: async (
      _search: string,
      _cwd?: string,
      _cursor?: string,
    ): Promise<ThreadPageResult> => ({ data: [], nextCursor: null }),
    indexedThreads: async (_search: string, _cwd?: string): Promise<ThreadPageResult> => ({
      data: [],
      nextCursor: null,
    }),
    command: async (_method: string, params: string): Promise<string> => {
      const value = snapshot('confirmed', 4);
      const request = JSON.parse(params) as { threadId?: string };
      if (request.threadId) value.thread.id = request.threadId;
      return JSON.stringify(value);
    },
    devices: async (): Promise<{ data: Device[] }> => ({ data: [] }),
    snapshot: async (id: string, _cursor?: string): Promise<ThreadSnapshot> => {
      const value = snapshot('confirmed', 4);
      value.thread.id = id;
      return value;
    },
    historyPrefetch: async (id: string, _history?: HistorySyncCursor): Promise<ThreadSnapshot> => {
      const value = snapshot('prefetched', 4);
      value.thread.id = id;
      value.history = historyCursor(value.items);
      value.readOnly = true;
      value.cache = { savedAt: Date.now() };
      value.pendingRequests = [];
      return value;
    },
    revoke: async (_id: string): Promise<void> => {},
    photoSelection: async (): Promise<{ photoUris: string[] }> => ({ photoUris: [] }),
  };
  class FakeGatewayError extends Error {
    constructor(
      message: string,
      public status: number,
    ) {
      super(message);
    }
  }
  let generatedIds = 0;
  let notificationsAuthorized = false;
  class FakeProfile implements NativeProfile {
    constructor(
      public id: string,
      public origin: string,
      public cookie: string = '',
      public deviceName: string = '',
      public name: string = '',
      public lastTargetId: string = 'local',
      public updatedAt: number = 0,
    ) {}
  }
  class FakeGateway implements StoreApi {
    constructor(
      public origin: string,
      public cookie: string = '',
      public targetId: string = 'local',
      public legacy: boolean = true,
    ) {}
    async targets() {
      return responses.targets(this.origin);
    }
    bootstrap(timeoutMs: number = 60000, includeProjects: boolean = true) {
      calls.bootstrap.push({ timeoutMs, includeProjects });
      return responses.bootstrap(timeoutMs, includeProjects);
    }
    identify(key: string) {
      calls.identify.push({ origin: this.origin, cookie: this.cookie, key });
      return responses.identify();
    }
    async pair(pairingToken: string, name: string, key: string) {
      calls.pair.push({ origin: this.origin, cookie: this.cookie, key, token: pairingToken, name });
      const device = await responses.pair();
      this.cookie = `codex_phone=${'c'.repeat(43)}`;
      return device;
    }
    threads(search: string, cwd?: string, cursor?: string, indexed: boolean = false) {
      calls.threadReads.push({ search, cwd, cursor, indexed });
      return indexed
        ? responses.indexedThreads(search, cwd)
        : responses.threads(search, cwd, cursor);
    }
    async workspaces(indexed: boolean = false) {
      calls.workspaceReads.push(indexed);
      return indexed ? responses.indexedWorkspaces() : responses.workspaces();
    }
    async models() {
      return responses.models();
    }
    rateLimits() {
      return responses.rateLimits();
    }
    permissionOptions(threadId: string) {
      return responses.permissionOptions(threadId);
    }
    devices() {
      return responses.devices();
    }
    snapshot(id: string, cursor?: string) {
      return responses.snapshot(id, cursor);
    }
    historyPrefetch(id: string, history?: HistorySyncCursor) {
      calls.historyPrefetches.push({ id, history });
      return responses.historyPrefetch(id, history);
    }
    revoke(id: string) {
      return responses.revoke(id);
    }
  }
  class FakeLiveReadError extends Error {}
  class FakeLiveCommandError extends Error {}
  class FakeLive implements NativeLive {
    closed = false;
    connected = false;
    constructor(
      _api: StoreApi,
      private handlers: NativeLiveHandlers,
    ) {}
    connect() {
      if (this.closed || this.connected) return;
      this.connected = true;
      queueMicrotask(() => {
        if (this.closed) return;
        this.handlers.status(true);
        this.handlers.resync();
      });
    }
    command(method: string, params: string) {
      return responses.command(method, params);
    }
    close() {
      this.closed = true;
    }
  }
  const kits = new Map<string, object>([
    ['@kit.ArkTS', { util: { generateRandomUUID: () => `generated-${++generatedIds}` } }],
    ['@kit.ArkData', { preferences: { getPreferences: async () => prefs } }],
    [
      '@kit.AbilityKit',
      {
        wantAgent: {
          getWantAgent: async (value: object) => value,
          OperationType: { START_ABILITY: 1 },
          WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 },
        },
      },
    ],
    [
      '@kit.NotificationKit',
      {
        notificationManager: {
          isNotificationEnabled: async () => notificationsAuthorized,
          requestEnableNotification: async () => {
            notificationsAuthorized = true;
          },
          addSlot: async () => {},
          cancel: async (id: number) => {
            calls.canceledNotifications.push(id);
          },
          publish: async (value: Record<string, unknown>) => {
            calls.notifications.push(value);
          },
          SlotType: { SERVICE_INFORMATION: 2 },
          ContentType: { NOTIFICATION_CONTENT_BASIC_TEXT: 0 },
        },
      },
    ],
    ['@kit.CoreFileKit', { fileIo: {} }],
    [
      '@kit.MediaLibraryKit',
      {
        photoAccessHelper: {
          PhotoViewMIMETypes: { IMAGE_TYPE: 'image/*' },
          PhotoViewPicker: class {
            select() {
              calls.imageSelections++;
              return responses.photoSelection();
            }
          },
        },
      },
    ],
    ['@kit.ImageKit', { image: {} }],
    ['../transport/GatewayApi', { GatewayApi: FakeGateway, GatewayError: FakeGatewayError }],
    [
      '../transport/NativeLiveClient',
      {
        NativeLiveClient: FakeLive,
        LiveReadError: FakeLiveReadError,
        LiveCommandError: FakeLiveCommandError,
      },
    ],
    [
      '../transport/SessionVault',
      {
        AuthSession: class {
          constructor(
            public origin: string,
            public cookie: string,
            public deviceName: string,
          ) {}
        },
        ServerProfile: FakeProfile,
        SessionVault: class {
          async list() {
            return [...savedSessions.values()].map((session, index) => ({
              ...session,
              id: (session as NativeProfile).id || (index === 0 ? 'server-a' : `server-${index}`),
              name: (session as NativeProfile).name || session.origin,
              lastTargetId: 'local',
              updatedAt: 0,
            }));
          }
          async saveProfile(profile: NativeProfile) {
            await responses.save(profile);
            savedSessions.set(profile.origin, profile);
          }
          async remove(id: string) {
            for (const [origin, session] of savedSessions) {
              if (
                (session as NativeProfile).id === id ||
                (id === 'server-a' && origin === 'https://example.com')
              )
                savedSessions.delete(origin);
            }
          }
          async load() {
            return savedSessions.get('https://example.com');
          }
          async loadOrigin(origin: string) {
            return savedSessions.get(origin);
          }
          clientKey() {
            return responses.clientKey();
          }
          async save(session: NativeSession) {
            await responses.save(session);
            savedSessions.set(session.origin, session);
          }
          async clear(origin: string) {
            calls.cleared.push(origin);
            savedSessions.delete(origin);
          }
        },
      },
    ],
  ]);
  const notificationModule = nativeModule<{
    captureNotificationWant(want: object): void;
  }>('transport/SessionNotifications', kits);
  kits.set('../transport/SessionNotifications', notificationModule);
  const module = nativeModule<{ AppStore: new () => NativeAppStore }>('state/AppStore', kits);
  const store = new module.AppStore();
  const api = new FakeGateway('https://example.com', `codex_phone=${token}`);
  const context: StoreContext = { cacheDir: '/unused-test-cache', eventHub: { on() {}, off() {} } };
  function activate() {
    store.api = api;
    store.screen = 'threads';
    store.drafts = prefs;
    store.boot = connectedBootstrap();
    store.live = true;
    store.client = new FakeLive(api, { status() {}, event() {}, resync() {}, unauthorized() {} });
  }
  return {
    store,
    responses,
    preferences,
    savedSessions,
    calls,
    context,
    activate,
    captureNotification: (serverId: string, targetId: string, threadId: string) => {
      notificationModule.captureNotificationWant({
        parameters: {
          codexNotificationServer: serverId,
          codexNotificationTarget: targetId,
          codexNotificationThread: threadId,
        },
      });
    },
    unauthorized: () => new FakeGatewayError('旧登录已失效', 401),
    gatewayError: (status: number) => new FakeGatewayError('identity unavailable', status),
    liveReadError: () => new FakeLiveReadError('连接中断，会话同步未完成。'),
    liveCommandError: () => new FakeLiveCommandError('操作结果尚未确认'),
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('Harmony lightweight bootstrap preserves target scoping and keeps full project discovery as the default', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi('https://example.com', `codex_phone=${token}`, 'remote', false);
  await api.bootstrap(5000, false);
  await api.bootstrap();
  assert.equal(
    mocked.requests[0].url,
    'https://example.com/api/v1/targets/remote/bootstrap?projects=0',
  );
  assert.equal(mocked.requests[0].options.readTimeout, 5000);
  assert.equal(mocked.requests[1].url, 'https://example.com/api/v1/targets/remote/bootstrap');
});

test('Harmony indexed list URLs preserve target and filters while default and pagination reads remain complete', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi('https://example.com', `codex_phone=${token}`, 'remote', false);
  await api.workspaces(true);
  await api.workspaces();
  await api.threads('query', '', undefined, true);
  await api.threads('query', '', 'full-page');
  assert.deepEqual(
    mocked.requests.map((request) => request.url),
    [
      'https://example.com/api/v1/targets/remote/workspaces?indexed=1',
      'https://example.com/api/v1/targets/remote/workspaces',
      'https://example.com/api/v1/targets/remote/threads?search=query&cwd=&indexed=1',
      'https://example.com/api/v1/targets/remote/threads?search=query&cwd=&cursor=full-page',
    ],
  );
});

test('Harmony indexed directories display before the full scan and cannot confirm away live changes', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  const indexed = deferred<{ data: WorkspaceSummary[] }>();
  const full = deferred<{ data: WorkspaceSummary[] }>();
  responses.indexedWorkspaces = () => indexed.promise;
  responses.workspaces = () => full.promise;
  const active = {
    ...snapshot('', 1).thread,
    id: 'live',
    status: 'active' as const,
    activeTurnId: 'running',
    updatedAt: Date.now(),
  };
  const workspace = {
    cwd: '/repo',
    threadCount: 1,
    activeCount: 1,
    updatedAt: active.updatedAt,
    visibilityThreads: [active],
  };
  const loading = store.loadList();
  let completed = false;
  void loading.then(() => {
    completed = true;
  });
  try {
    store.receive({
      type: 'event',
      epoch: 'index',
      seq: 1,
      event: { type: 'thread.changed', thread: active },
    });
    indexed.resolve({
      data: [workspace, { cwd: '/indexed', threadCount: 1, activeCount: 0, updatedAt: 1 }],
    });
    await tick();
    assert.equal(completed, false);
    assert.equal(store.listBusy, true);
    assert.deepEqual(
      store.workspaces.map((item) => item.cwd),
      ['/repo', '/indexed'],
    );
    assert.deepEqual(calls.workspaceReads, [false, true]);
    full.resolve({
      data: [
        {
          ...workspace,
          activeCount: 0,
          visibilityThreads: [{ ...active, status: 'idle', activeTurnId: undefined }],
        },
        { cwd: '/indexed', threadCount: 1, activeCount: 0, updatedAt: 1 },
        { cwd: '/older-unindexed', threadCount: 1, activeCount: 0, updatedAt: 1 },
      ],
    });
    await loading;
    assert.equal(store.listBusy, false);
    assert.ok(store.workspaces.some((item) => item.cwd === '/older-unindexed'));
    assert.equal(store.workspaces.find((item) => item.cwd === '/repo')!.activeCount, 1);
    assert.deepEqual(calls.workspaceReads, [false, true]);
  } finally {
    indexed.resolve({ data: [] });
    full.resolve({ data: [] });
    await loading;
    store.dispose();
  }
});

test('Harmony indexed thread previews never expose index cursors and only complete pages enable loading more', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.mode = 'all';
  store.nextThreads = 'previous-query-cursor';
  const indexed = deferred<ThreadPageResult>();
  const full = deferred<ThreadPageResult>();
  const first = { ...snapshot('', 1).thread, id: 'indexed' };
  const older = { ...first, id: 'older-unindexed' };
  const last = { ...first, id: 'last-page' };
  responses.indexedThreads = () => indexed.promise;
  responses.threads = (_search, _cwd, cursor) =>
    cursor ? Promise.resolve({ data: [last], nextCursor: null }) : full.promise;
  const loading = store.loadList();
  try {
    store.receive({
      type: 'event',
      epoch: 'index',
      seq: 1,
      event: {
        type: 'thread.changed',
        thread: { ...first, status: 'active', activeTurnId: 'running' },
      },
    });
    indexed.resolve({ data: [first], nextCursor: 'index-cursor' });
    await tick();
    assert.deepEqual(
      store.threads.map((item) => item.id),
      ['indexed'],
    );
    assert.equal(
      store.threads[0].status,
      'active',
      'Index data cannot overwrite a current live row',
    );
    assert.equal(store.nextThreads, '');
    assert.equal(store.listBusy, true);
    await store.loadMore();
    assert.equal(calls.threadReads.length, 2);
    full.resolve({ data: [first, older], nextCursor: 'complete-cursor' });
    await loading;
    assert.deepEqual(
      store.threads.map((item) => item.id),
      ['indexed', 'older-unindexed'],
    );
    assert.equal(store.nextThreads, 'complete-cursor');
    assert.equal(store.listBusy, false);
    await store.loadMore();
    assert.deepEqual(
      store.threads.map((item) => item.id),
      ['indexed', 'older-unindexed', 'last-page'],
    );
    assert.deepEqual(
      calls.threadReads.map((call) => [call.cursor, call.indexed]),
      [
        [undefined, false],
        [undefined, true],
        ['complete-cursor', false],
      ],
    );
  } finally {
    indexed.resolve({ data: [], nextCursor: null });
    full.resolve({ data: [], nextCursor: null });
    await loading;
    store.dispose();
  }
});

test('Harmony settled complete list reads ignore later index data after either success or failure', async () => {
  for (const directory of [true, false])
    for (const failure of [false, true]) {
      const { store, responses, activate } = mockedStore();
      activate();
      store.mode = directory ? 'workspaces' : 'all';
      const indexedDirectories = deferred<{ data: WorkspaceSummary[] }>();
      const fullDirectories = deferred<{ data: WorkspaceSummary[] }>();
      const indexedThreads = deferred<ThreadPageResult>();
      const fullThreads = deferred<ThreadPageResult>();
      responses.indexedWorkspaces = () => indexedDirectories.promise;
      responses.workspaces = () => fullDirectories.promise;
      responses.indexedThreads = () => indexedThreads.promise;
      responses.threads = () => fullThreads.promise;
      const loading = store.loadList();
      try {
        if (directory) {
          if (failure) fullDirectories.reject(new Error('complete scan failed'));
          else
            fullDirectories.resolve({
              data: [{ cwd: '/complete', threadCount: 1, activeCount: 0, updatedAt: 1 }],
            });
        } else {
          if (failure) fullThreads.reject(new Error('complete scan failed'));
          else
            fullThreads.resolve({
              data: [{ ...snapshot('', 1).thread, id: 'complete' }],
              nextCursor: 'complete-cursor',
            });
        }
        await loading;
        indexedDirectories.resolve({
          data: [{ cwd: '/late-index', threadCount: 1, activeCount: 0, updatedAt: 1 }],
        });
        indexedThreads.resolve({
          data: [{ ...snapshot('', 1).thread, id: 'late-index' }],
          nextCursor: 'index-cursor',
        });
        await tick();
        assert.equal(store.listBusy, false);
        assert.deepEqual(
          directory
            ? store.workspaces.map((item) => item.cwd)
            : store.threads.map((item) => item.id),
          failure ? [] : [directory ? '/complete' : 'complete'],
        );
        assert.equal(store.error, failure ? 'complete scan failed' : '');
        if (!directory) assert.equal(store.nextThreads, failure ? '' : 'complete-cursor');
      } finally {
        indexedDirectories.resolve({ data: [] });
        fullDirectories.resolve({ data: [] });
        indexedThreads.resolve({ data: [], nextCursor: null });
        fullThreads.resolve({ data: [], nextCursor: null });
        await loading;
        store.dispose();
      }
    }
});

test('Harmony empty or unsupported indexes wait silently for the full directory and thread list', async () => {
  for (const directory of [true, false])
    for (const outcome of ['empty', 'unsupported', 'failed']) {
      const { store, responses, gatewayError, activate } = mockedStore();
      activate();
      store.mode = directory ? 'workspaces' : 'all';
      const fullDirectories = deferred<{ data: WorkspaceSummary[] }>();
      const fullThreads = deferred<ThreadPageResult>();
      responses.workspaces = () => fullDirectories.promise;
      responses.threads = () => fullThreads.promise;
      responses.indexedWorkspaces = async () => {
        if (outcome !== 'empty') throw gatewayError(outcome === 'unsupported' ? 404 : 500);
        return { data: [] };
      };
      responses.indexedThreads = async () => {
        if (outcome !== 'empty') throw gatewayError(outcome === 'unsupported' ? 404 : 500);
        return { data: [], nextCursor: null };
      };
      const loading = store.loadList();
      try {
        await tick();
        assert.equal(store.listBusy, true);
        assert.equal(store.error, '');
        fullDirectories.resolve({
          data: [{ cwd: '/complete', threadCount: 1, activeCount: 0, updatedAt: 1 }],
        });
        fullThreads.resolve({
          data: [{ ...snapshot('', 1).thread, id: 'complete' }],
          nextCursor: null,
        });
        await loading;
        assert.equal(store.listBusy, false);
        assert.equal(
          directory ? store.workspaces[0].cwd : store.threads[0].id,
          directory ? '/complete' : 'complete',
        );
      } finally {
        fullDirectories.resolve({ data: [] });
        fullThreads.resolve({ data: [], nextCursor: null });
        await loading;
        store.dispose();
      }
    }
});

test('Harmony a failed complete scan retains an already displayed index and never restores an old cursor', async () => {
  for (const directory of [true, false]) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.mode = directory ? 'workspaces' : 'all';
    store.nextThreads = 'old-cursor';
    const failure = deferred<never>();
    responses.workspaces = () => failure.promise;
    responses.threads = () => failure.promise;
    responses.indexedWorkspaces = async () => ({
      data: [{ cwd: '/index', threadCount: 1, activeCount: 0, updatedAt: 1 }],
    });
    responses.indexedThreads = async () => ({
      data: [{ ...snapshot('', 1).thread, id: 'index' }],
      nextCursor: 'index-cursor',
    });
    const loading = store.loadList();
    try {
      await tick();
      assert.equal(directory ? store.workspaces.length : store.threads.length, 1);
      failure.reject(new Error('complete scan failed'));
      await loading;
      assert.equal(
        directory ? store.workspaces[0].cwd : store.threads[0].id,
        directory ? '/index' : 'index',
      );
      assert.equal(store.listBusy, false);
      assert.equal(store.nextThreads, '');
      assert.equal(store.error, 'complete scan failed');
    } finally {
      failure.reject(new Error('complete scan failed'));
      await loading;
      store.dispose();
    }
  }
});

test('Harmony unauthorized index or complete directory responses expire the current login', async () => {
  for (const unauthorizedIndex of [true, false]) {
    const { store, responses, unauthorized, activate } = mockedStore();
    activate();
    const indexed = deferred<{ data: WorkspaceSummary[] }>();
    const full = deferred<{ data: WorkspaceSummary[] }>();
    responses.indexedWorkspaces = () => indexed.promise;
    responses.workspaces = () => full.promise;
    const loading = store.loadList();
    try {
      if (unauthorizedIndex) indexed.reject(unauthorized());
      else {
        indexed.resolve({
          data: [{ cwd: '/index', threadCount: 1, activeCount: 0, updatedAt: 1 }],
        });
        await tick();
        full.reject(unauthorized());
      }
      await tick();
      full.resolve({ data: [{ cwd: '/late-full', threadCount: 1, activeCount: 0, updatedAt: 1 }] });
      await loading;
      assert.equal(store.api, undefined);
      assert.equal(store.boot, undefined);
      assert.equal(store.screen, 'servers');
      assert.deepEqual(store.workspaces, []);
      assert.match(store.error, /登录已失效/);
    } finally {
      indexed.resolve({ data: [] });
      full.resolve({ data: [] });
      await loading;
      store.dispose();
    }
  }
});

test('Harmony late indexed searches cannot repopulate a query during debounce or overwrite its complete result', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  store.mode = 'all';
  store.search = 'old';
  const oldIndex = deferred<ThreadPageResult>();
  const oldFull = deferred<ThreadPageResult>();
  const newIndex = deferred<ThreadPageResult>();
  const newFull = deferred<ThreadPageResult>();
  responses.indexedThreads = (search) => (search === 'old' ? oldIndex.promise : newIndex.promise);
  responses.threads = (search) => (search === 'old' ? oldFull.promise : newFull.promise);
  const older = store.loadList();
  try {
    store.setSearch('new');
    oldIndex.resolve({
      data: [{ ...snapshot('', 1).thread, id: 'old', title: 'old query' }],
      nextCursor: 'old-index',
    });
    await tick();
    assert.equal(store.threads.length, 0);
    context.mock.timers.tick(250);
    newIndex.resolve({
      data: [{ ...snapshot('', 1).thread, id: 'new-index', title: 'new query' }],
      nextCursor: 'new-index',
    });
    await tick();
    assert.equal(store.threads[0].id, 'new-index');
    newFull.resolve({
      data: [{ ...snapshot('', 1).thread, id: 'new-complete', title: 'new query' }],
      nextCursor: 'new-full',
    });
    await tick();
    oldFull.resolve({
      data: [{ ...snapshot('', 1).thread, id: 'old', title: 'old query' }],
      nextCursor: 'old-full',
    });
    await older;
    assert.equal(store.threads[0].id, 'new-complete');
    assert.equal(store.nextThreads, 'new-full');
  } finally {
    oldIndex.resolve({ data: [], nextCursor: null });
    oldFull.resolve({ data: [], nextCursor: null });
    newIndex.resolve({ data: [], nextCursor: null });
    newFull.resolve({ data: [], nextCursor: null });
    await older;
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony target entry shares authenticated bootstrap and a pending list with initial socket resync and connection frames', async () => {
  const { store, responses, calls, context } = mockedStore();
  const catalog = deferred<{ data: WorkspaceSummary[] }>();
  let lists = 0;
  responses.workspaces = () => {
    lists++;
    return catalog.promise;
  };
  let entering: Promise<void> | undefined;
  try {
    await store.initialize(context);
    entering = store.chooseTarget('server-a', 'local');
    await tick();
    assert.equal(store.live, true);
    assert.deepEqual(calls.bootstrap, [{ timeoutMs: 60000, includeProjects: false }]);
    assert.equal(calls.identify.length, 1);
    assert.equal(lists, 1);
    store.receive({
      type: 'event',
      epoch: 'startup',
      seq: 1,
      event: { type: 'connection', connection: connectedBootstrap().connection },
    });
    await tick();
    catalog.resolve({ data: [{ cwd: '/repo', threadCount: 1, activeCount: 0, updatedAt: 1 }] });
    await entering;
    await tick();
    assert.equal(lists, 1, 'Initial socket open must not queue a duplicate directory scan');
    assert.equal(calls.bootstrap.length, 1);
    assert.equal(store.workspaces[0].cwd, '/repo');
  } finally {
    catalog.resolve({ data: [] });
    await entering;
    store.dispose();
  }
});

test('Harmony legacy server probes use lightweight bootstrap with the short probe timeout', async () => {
  const { store, responses, calls, context, gatewayError } = mockedStore();
  responses.targets = async () => {
    throw gatewayError(404);
  };
  try {
    await store.initialize(context);
    assert.deepEqual(calls.bootstrap, [{ timeoutMs: 5000, includeProjects: false }]);
    assert.equal(store.servers[0].targets[0].id, 'local');
  } finally {
    store.dispose();
  }
});

test('Harmony returning to a live list reads lightweight metadata without waiting for project discovery or the chat body', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  const projects = [{ id: 'discovered', name: 'Discovered', path: '/discovered' }];
  store.boot!.projects = projects;
  const bootstrap = deferred<Bootstrap>();
  responses.bootstrap = (_timeoutMs, includeProjects) =>
    includeProjects ? bootstrap.promise : Promise.resolve(connectedBootstrap());
  let lists = 0;
  let snapshots = 0;
  responses.workspaces = async () => {
    lists++;
    return { data: [{ cwd: '/fresh', threadCount: 1, activeCount: 0, updatedAt: 2 }] };
  };
  responses.command = async () => {
    snapshots++;
    return JSON.stringify(snapshot('', 1));
  };
  try {
    store.backToThreads();
    await tick();
    assert.equal(lists, 1);
    assert.deepEqual(calls.bootstrap, [{ timeoutMs: 60000, includeProjects: false }]);
    assert.equal(snapshots, 0);
    assert.equal(store.workspaces[0].cwd, '/fresh');
    assert.deepEqual(store.boot!.projects, projects);
  } finally {
    bootstrap.resolve(connectedBootstrap());
    store.dispose();
  }
});

test('Harmony list resync refreshes newly negotiated capabilities instead of retaining the first connection metadata', async () => {
  const { store, calls, activate } = mockedStore();
  activate();
  store.boot!.capabilities = { ...store.boot!.capabilities, planMode: false };
  try {
    store.receive({ type: 'event', epoch: 'capabilities', seq: 1, event: { type: 'resync' } });
    await tick();
    assert.deepEqual(calls.bootstrap, [{ timeoutMs: 60000, includeProjects: false }]);
    assert.equal(store.boot!.capabilities.planMode, true);
  } finally {
    store.dispose();
  }
});

test('Harmony genuine backend resync and reconnection still queue fresh metadata while a directory read is pending', async () => {
  for (const reconnect of [false, true]) {
    const { store, responses, calls, activate } = mockedStore();
    activate();
    const first = deferred<{ data: WorkspaceSummary[] }>();
    let lists = 0;
    let bootstraps = 0;
    responses.bootstrap = async () => ({
      ...connectedBootstrap(),
      capabilities: { ...connectedBootstrap().capabilities, planMode: ++bootstraps > 1 },
    });
    responses.workspaces = () => (++lists === 1 ? first.promise : Promise.resolve({ data: [] }));
    const refreshing = store.refresh();
    try {
      await tick();
      assert.equal(store.boot!.capabilities.planMode, false);
      if (reconnect) {
        store.receive({
          type: 'event',
          epoch: 'backend',
          seq: 1,
          event: {
            type: 'connection',
            connection: { ...connectedBootstrap().connection, connected: false },
          },
        });
        store.receive({
          type: 'event',
          epoch: 'backend',
          seq: 2,
          event: { type: 'connection', connection: connectedBootstrap().connection },
        });
      } else {
        store.receive({ type: 'event', epoch: 'backend', seq: 1, event: { type: 'resync' } });
      }
      assert.equal(calls.bootstrap.length, 1);
      first.resolve({ data: [] });
      await refreshing;
      await tick();
      assert.equal(calls.bootstrap.length, 2);
      assert.equal(lists, 2);
      assert.equal(store.boot!.capabilities.planMode, true);
      assert.ok(calls.bootstrap.every((call) => !call.includeProjects));
    } finally {
      first.resolve({ data: [] });
      await refreshing;
      store.dispose();
    }
  }
});

test('Harmony a late lightweight refresh preserves the newer full creation catalog and its warning', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.live = false;
  store.workspace = '/discovered';
  const lightweight = deferred<Bootstrap>();
  const full = {
    ...connectedBootstrap(),
    projects: [{ id: 'discovered', name: 'Discovered', path: '/discovered' }],
    projectsWarning: '部分工作区暂不可用',
  };
  responses.bootstrap = (_timeoutMs, includeProjects) =>
    includeProjects ? Promise.resolve(full) : lightweight.promise;
  const refreshing = store.refresh();
  try {
    await tick();
    await store.openNewThread();
    assert.deepEqual(
      calls.bootstrap.map((call) => call.includeProjects),
      [false, true],
    );
    lightweight.resolve(connectedBootstrap());
    await refreshing;
    assert.deepEqual(store.boot!.projects, full.projects);
    assert.equal(store.boot!.projectsWarning, full.projectsWarning);
    assert.equal(store.newProject, 'discovered');
  } finally {
    lightweight.resolve(connectedBootstrap());
    await refreshing;
    store.dispose();
  }
});

test('Harmony lightweight bootstrap cannot restore a target after the user leaves it', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.live = false;
  const lightweight = deferred<Bootstrap>();
  responses.bootstrap = () => lightweight.promise;
  const refreshing = store.refresh();
  try {
    await store.showServers();
    lightweight.resolve(connectedBootstrap());
    await refreshing;
    assert.equal(store.screen, 'servers');
    assert.equal(store.boot, undefined);
    assert.deepEqual(store.workspaces, []);
    assert.deepEqual(store.models, []);
  } finally {
    lightweight.resolve(connectedBootstrap());
    await refreshing;
    store.dispose();
  }
});

test('Harmony chat events and a directory timer queued before entering chat do not scan invisible lists', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  let lists = 0;
  responses.workspaces = async () => {
    lists++;
    return { data: [] };
  };
  const changed = {
    type: 'event' as const,
    epoch: 'catalog',
    seq: 1,
    event: { type: 'thread.changed' as const, thread: snapshot('', 1).thread },
  };
  try {
    store.receive(changed);
    store.screen = 'chat';
    context.mock.timers.tick(1500);
    await tick();
    store.receive({ ...changed, seq: 2 });
    context.mock.timers.tick(1500);
    await tick();
    assert.equal(lists, 0);
    store.backToThreads();
    await tick();
    assert.equal(lists, 1);
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony continuous directory events cannot starve the first complete catalog or trigger replacement scans', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  const reads: ReturnType<typeof deferred<{ data: WorkspaceSummary[] }>>[] = [];
  responses.workspaces = () => {
    const pending = deferred<{ data: WorkspaceSummary[] }>();
    reads.push(pending);
    return pending.promise;
  };
  const active = {
    ...snapshot('', 1).thread,
    id: 'live',
    status: 'active' as const,
    activeTurnId: 'running',
    updatedAt: Date.now(),
  };
  const catalog: WorkspaceSummary[] = [
    {
      cwd: '/repo',
      threadCount: 1,
      activeCount: 0,
      updatedAt: active.updatedAt,
      visibilityThreads: [{ ...active, status: 'idle', activeTurnId: undefined }],
    },
    { cwd: '/other', threadCount: 1, activeCount: 0, updatedAt: active.updatedAt },
  ];
  try {
    for (let read = 0; read < 3; read++) {
      const loading = store.loadList();
      for (let event = 0; event < 5; event++) {
        store.receive({
          type: 'event',
          epoch: 'catalog',
          seq: read * 5 + event + 1,
          event: { type: 'thread.changed', thread: active },
        });
      }
      context.mock.timers.tick(1500);
      await tick();
      assert.equal(
        reads.length,
        read + 1,
        'In-flight directory timers must not compete with the current read',
      );
      reads[read].resolve({ data: catalog });
      await loading;
      await tick();
      assert.equal(
        reads.length,
        read + 1,
        'Live activity must not discard the catalog and force another scan',
      );
      assert.deepEqual(
        store.workspaces.map((workspace) => workspace.cwd),
        ['/repo', '/other'],
      );
      assert.equal(store.workspaces[0].activeCount, 1);
      assert.equal(store.workspaces[0].threadCount, 1);
      assert.equal(store.workspaces[0].visibilityThreads![0].activeTurnId, 'running');
    }
  } finally {
    for (const read of reads) read.resolve({ data: [] });
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony older directory replies cannot replace the latest list or confirm its pending live overlay', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const older = deferred<{ data: WorkspaceSummary[] }>();
  const active = {
    ...snapshot('', 1).thread,
    id: 'live',
    status: 'active' as const,
    activeTurnId: 'running',
    updatedAt: Date.now(),
  };
  const stale: WorkspaceSummary = {
    cwd: '/repo',
    threadCount: 1,
    activeCount: 0,
    updatedAt: active.updatedAt,
    visibilityThreads: [{ ...active, status: 'idle', activeTurnId: undefined }],
  };
  let reads = 0;
  responses.workspaces = () =>
    ++reads === 1
      ? older.promise
      : Promise.resolve({
          data: [stale, { cwd: '/latest-list', threadCount: 1, activeCount: 0, updatedAt: 1 }],
        });
  const first = store.loadList();
  try {
    store.receive({
      type: 'event',
      epoch: 'catalog',
      seq: 1,
      event: { type: 'thread.changed', thread: active },
    });
    await store.loadList();
    older.resolve({ data: [{ ...stale, activeCount: 1, visibilityThreads: [active] }] });
    await first;
    assert.ok(store.workspaces.some((workspace) => workspace.cwd === '/latest-list'));
    await store.loadList();
    assert.equal(
      store.workspaces.find((workspace) => workspace.cwd === '/repo')!.activeCount,
      1,
      'An obsolete response must not clear the overlay used by later catalogs',
    );
  } finally {
    older.resolve({ data: [] });
    await first;
    store.dispose();
  }
});

test('Harmony switching machines clears live directory overlays and rejects the previous catalog response', async () => {
  const { store, responses, context } = mockedStore();
  responses.targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? ('local' as const) : ('ssh' as const),
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  const previous = deferred<{ data: WorkspaceSummary[] }>();
  const previousIndex = deferred<{ data: WorkspaceSummary[] }>();
  let loading: Promise<void> | undefined;
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    const thread = {
      ...snapshot('', 1).thread,
      id: 'same-id',
      cwd: '/local-only',
      updatedAt: Date.now(),
    };
    store.receive({
      type: 'event',
      epoch: 'local',
      seq: 1,
      event: { type: 'thread.changed', thread },
    });
    store.api!.workspaces = (indexed) => (indexed ? previousIndex.promise : previous.promise);
    loading = store.loadList();
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.workspaces, []);
    previousIndex.resolve({
      data: [{ cwd: '/late-index', threadCount: 1, activeCount: 0, updatedAt: 1 }],
    });
    await tick();
    assert.deepEqual(store.workspaces, []);
    previous.resolve({
      data: [{ cwd: '/late-local', threadCount: 1, activeCount: 0, updatedAt: 1 }],
    });
    await loading;
    assert.deepEqual(store.workspaces, []);
    store.receive({
      type: 'event',
      epoch: 'remote',
      seq: 1,
      event: { type: 'thread.changed', thread: { ...thread, cwd: '/remote-only' } },
    });
    await store.loadList();
    assert.deepEqual(
      store.workspaces.map((workspace: WorkspaceSummary) => workspace.cwd),
      ['/remote-only'],
    );
  } finally {
    previousIndex.resolve({ data: [] });
    previous.resolve({ data: [] });
    await loading;
    store.dispose();
  }
});

test('Harmony an unconfirmed deleted path expires only when a later successful directory read completes', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { store, responses, activate } = mockedStore();
  activate();
  try {
    store.receive({
      type: 'event',
      epoch: 'catalog',
      seq: 1,
      event: {
        type: 'thread.changed',
        thread: { ...snapshot('', 1).thread, cwd: '/deleted', updatedAt: 1000 },
      },
    });
    await store.loadList();
    assert.equal(store.workspaces[0].cwd, '/deleted');
    context.mock.timers.tick(30000);
    responses.workspaces = async () => {
      throw new Error('offline');
    };
    await store.loadList();
    assert.equal(
      store.workspaces[0].cwd,
      '/deleted',
      'A failed read must retain the displayed directory',
    );
    responses.workspaces = async () => ({ data: [] });
    await store.loadList();
    assert.deepEqual(store.workspaces, []);
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony list navigation loads immediately while search debounces and late search results stay isolated', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  const searches: Array<[string, string | undefined]> = [];
  const oldSearch = deferred<ThreadPageResult>();
  responses.threads = (search, cwd) => {
    searches.push([search, cwd]);
    return search
      ? oldSearch.promise
      : Promise.resolve({
          data: [{ ...snapshot('', 1).thread, id: cwd || 'all', cwd: cwd || '/repo' }],
          nextCursor: null,
        });
  };
  try {
    store.setMode('all');
    assert.deepEqual(searches, [['', undefined]]);
    await tick();
    store.setMode('all');
    assert.equal(searches.length, 1);
    store.setSearch('discarded');
    context.mock.timers.tick(249);
    assert.equal(searches.length, 1);
    store.setSearch('latest');
    store.setMode('all');
    assert.equal(store.search, 'latest', 'Clicking the selected mode must preserve the search');
    context.mock.timers.tick(250);
    assert.deepEqual(searches[1], ['latest', undefined]);
    store.selectWorkspace('/next');
    assert.deepEqual(searches[2], ['', '/next']);
    await tick();
    oldSearch.resolve({
      data: [{ ...snapshot('', 1).thread, id: 'old-result', title: 'latest' }],
      nextCursor: 'old-page',
    });
    await tick();
    assert.equal(store.threads[0].id, '/next');
    assert.equal(store.nextThreads, '');
    assert.equal(store.workspace, '/next');
  } finally {
    oldSearch.resolve({ data: [], nextCursor: null });
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony weekly quota selects only matching or account-wide buckets and marks stale/offline/reset values unknown', () => {
  const quota = nativeModule<{
    weeklyQuota(
      limits: RateLimitsSnapshot | undefined,
      model: string,
      connected: boolean,
      now: number,
    ): { label: string; detail: string };
  }>('model/WeeklyQuota');
  const now = Date.now();
  const limits: RateLimitsSnapshot = {
    status: 'ready',
    updatedAt: now,
    buckets: [
      { id: 'other', label: 'Other', model: 'other-model', weekly: { remainingPercent: 98 } },
      { id: 'codex', label: 'Codex', weekly: { remainingPercent: 25, resetsAt: now + 100000 } },
      { id: 'my-model', label: 'My model', model: 'my-model', weekly: { remainingPercent: 72 } },
    ],
  };
  assert.equal(quota.weeklyQuota(limits, 'my-model', true, now).label, '72% left');
  assert.equal(quota.weeklyQuota(limits, 'unlisted', true, now).label, '25% left');
  assert.match(quota.weeklyQuota(limits, 'unlisted', true, now).detail, /重置时间/);
  assert.equal(quota.weeklyQuota(limits, 'my-model', false, now).label, '— left');
  assert.equal(quota.weeklyQuota(limits, 'my-model', true, now + 300001).label, '— left');
  assert.equal(quota.weeklyQuota(limits, 'unlisted', true, now + 100000).label, '— left');
  assert.equal(
    quota.weeklyQuota({ ...limits, buckets: [limits.buckets[0]] }, 'unlisted', true, now).label,
    '— left',
  );
  assert.equal(
    quota.weeklyQuota(
      { ...limits, buckets: [{ ...limits.buckets[2], weekly: undefined }, limits.buckets[1]] },
      'my-model',
      true,
      now,
    ).label,
    '— left',
  );
  assert.equal(
    quota.weeklyQuota(
      { status: 'unavailable', buckets: [], message: 'Not supported' },
      'my-model',
      true,
      now,
    ).detail,
    'Not supported',
  );
});

test('Harmony weekly quota HTTP calls are target-scoped and use the diagnostic timeout', async () => {
  const mocked = mockedGateway();
  const limits: RateLimitsSnapshot = {
    status: 'ready',
    updatedAt: Date.now(),
    buckets: [{ id: 'codex', label: 'Codex', weekly: { remainingPercent: 25 } }],
  };
  mocked.setResponse({ result: JSON.stringify(limits) });
  const api = new mocked.GatewayApi('https://example.com/', `codex_phone=${token}`, 'dsw', false);
  assert.deepEqual(await api.rateLimits(), limits);
  assert.equal(mocked.requests[0].url, 'https://example.com/api/v1/targets/dsw/rate-limits');
  assert.equal(mocked.requests[0].options.readTimeout, 5000);
});

test('Harmony usage details keep measured context, recent and accumulated tokens distinct without inventing missing values', () => {
  const usage = nativeModule<{
    sessionUsage(
      metadata: ThreadMetadata | undefined,
      connected: boolean,
      now: number,
    ): { id: string; rows: { label: string; value: string }[]; note: string }[];
    approvalOptions(request: PendingRequest): string;
  }>('model/SessionUsage');
  const now = Date.now();
  const metadata: ThreadMetadata = {
    tokenUsage: {
      updatedAt: now - 300001,
      contextUsedTokens: 8000,
      contextWindow: 12000,
      contextRemainingTokens: 4000,
      last: { totalTokens: 10000, inputTokens: 9000, outputTokens: 1000, cachedInputTokens: 0 },
      total: { totalTokens: 900000, inputTokens: 800000, outputTokens: 100000 },
    },
    permissions: {
      updatedAt: now,
      approvalPolicy: 'never',
      approvalsReviewer: 'auto_review',
      sandboxMode: 'workspace-write',
      networkAccess: false,
      writableRoots: [],
      granular: { sandboxApproval: false, requestPermissions: true },
      permissionProfile: { id: 'workspace', extends: 'base' },
    },
  };
  const details = usage.sessionUsage(metadata, true, now);
  assert.deepEqual(
    details[0].rows.map((row) => row.value),
    ['8,000', '12,000', '4,000（33.3%）'],
  );
  assert.match(details[0].note, /非实时/);
  assert.equal(details[1].rows[0].value, '10,000 / 900,000');
  assert.equal(details[1].rows.find((row) => row.label === '缓存读取')!.value, '0 / 未提供');
  assert.equal(details[1].rows.find((row) => row.label === '缓存写入')!.value, '未提供 / 未提供');
  assert.equal(details[2].rows.find((row) => row.label === '批准策略')!.value, '不申请批准');
  assert.equal(details[2].rows.find((row) => row.label === '执行权限')!.value, '工作区可写');
  assert.equal(details[2].rows.find((row) => row.label === '网络访问')!.value, '不允许');
  assert.equal(details[2].rows.find((row) => row.label === '可写路径')!.value, '无额外可写路径');
  assert.match(usage.sessionUsage(metadata, false, now)[0].note, /离线，显示最近记录/);
  assert.ok(
    usage.sessionUsage(undefined, true, now)[0].rows.every((row) => row.value === '未提供'),
  );
  assert.equal(
    usage.approvalOptions({
      id: 'g',
      threadId: 'thread',
      kind: 'guardian',
      title: '',
      detail: '',
      decisions: ['accept', 'decline'],
    }),
    '批准一次重试 · 忽略',
  );
});

test('Harmony metadata snapshots and realtime events respect thread scope, clears, and history pagination', () => {
  const fresh: ThreadMetadata = {
    tokenUsage: {
      updatedAt: 2000,
      last: { totalTokens: 20 },
      contextWindow: 100,
      contextUsedTokens: 20,
      contextRemainingTokens: 80,
    },
  };
  const old: ThreadMetadata = { tokenUsage: { updatedAt: 1000, last: { totalTokens: 10 } } };
  const initial = { ...snapshot('initial', 1), metadata: old };
  const tracker = new state.SnapshotTracker();
  const event: EventEnvelope = {
    type: 'event',
    epoch: 'epoch',
    seq: 2,
    event: { type: 'thread.metadata.updated', threadId: 'thread', metadata: fresh },
  };
  tracker.record(event);
  const current = state.applyEvent(initial, event.event)!;
  assert.deepEqual(current.metadata, fresh);
  assert.deepEqual(
    state.applyEvent(current, { type: 'thread.metadata.updated', threadId: 'other', metadata: {} })!
      .metadata,
    fresh,
  );
  assert.deepEqual(
    state.applyEvent(current, {
      type: 'item.delta',
      threadId: 'thread',
      itemId: 'message',
      turnId: 'turn',
      delta: 'x',
    })!.metadata,
    fresh,
  );
  assert.deepEqual(
    tracker.reconcile(current, initial).metadata,
    fresh,
    'Newer events survive a late snapshot',
  );
  assert.deepEqual(
    tracker.reconcile(current, { ...snapshot('older', 3), metadata: old }, true).metadata,
    fresh,
    'Older history cannot replace current usage or permissions',
  );
  assert.deepEqual(
    state.applyEvent(current, {
      type: 'thread.metadata.updated',
      threadId: 'thread',
      metadata: {},
    })!.metadata,
    {},
  );
  assert.deepEqual(
    tracker.reconcile(current, { ...snapshot('clear', 3), metadata: {} }).metadata,
    {},
  );
});

test('Harmony usage panel excludes a stale thread snapshot and resets after leaving its target', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  responses.command = async () =>
    JSON.stringify({
      ...snapshot('usage', 1),
      metadata: { tokenUsage: { updatedAt: Date.now(), contextUsedTokens: 1234 } },
    });
  try {
    await store.chooseThread('thread');
    assert.equal(store.usageDetails[0].rows[0].value, '1,234');
    store.selected = 'other';
    assert.equal(store.usageDetails[0].rows[0].value, '未提供');
    await store.showServers();
    assert.equal(store.usageDetails[0].rows[0].value, '未提供');
  } finally {
    store.dispose();
  }
});

function permissionSnapshot(id = 'thread', profileId = ':workspace'): ThreadSnapshot {
  const current = snapshot('permissions', 1);
  current.thread = { ...current.thread, id, status: 'idle' };
  current.metadata = {
    permissions: {
      updatedAt: 1000,
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
      permissionProfile: { id: profileId },
    },
  };
  return current;
}

const offeredPermissionProfiles: PermissionOptions = {
  status: 'ready',
  updatedAt: 1000,
  profiles: [
    { id: ':read-only', label: '只读', description: '只读访问' },
    { id: ':workspace', label: '工作区读写' },
  ],
};

test('Harmony permission mode choices are scoped to the selected thread and old reads cannot repopulate a different thread', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<PermissionOptions>();
  responses.command = async (_method, params) =>
    JSON.stringify(permissionSnapshot(JSON.parse(params).threadId));
  responses.permissionOptions = () => pending.promise;
  try {
    await store.chooseThread('thread');
    const read = store.loadPermissionOptions();
    await store.chooseThread('other');
    pending.resolve(offeredPermissionProfiles);
    await read;
    assert.equal(store.currentPermissionOptions, undefined);
    assert.equal(store.permissionOptionsLoading, false);
    responses.permissionOptions = async (id) => {
      assert.equal(id, 'other');
      return offeredPermissionProfiles;
    };
    await store.loadPermissionOptions();
    assert.deepEqual(store.currentPermissionOptions, offeredPermissionProfiles);
    const mocked = mockedGateway();
    mocked.setResponse({ result: JSON.stringify(offeredPermissionProfiles) });
    const api = new mocked.GatewayApi('https://example.com', `codex_phone=${token}`, 'dsw', false);
    assert.deepEqual(await api.permissionOptions('thread/id'), offeredPermissionProfiles);
    assert.equal(
      mocked.requests[0].url,
      'https://example.com/api/v1/targets/dsw/threads/thread%2Fid/permission-options',
    );
  } finally {
    pending.resolve(offeredPermissionProfiles);
    store.dispose();
  }
});

test('Harmony applies only server-offered permission modes and displays the server-confirmed profile without sending a turn', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  const commands: { method: string; params: object }[] = [];
  responses.permissionOptions = async () => offeredPermissionProfiles;
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) });
    return method === 'thread.permissions.update'
      ? pending.promise
      : JSON.stringify(permissionSnapshot());
  };
  try {
    await store.chooseThread('thread');
    await store.loadPermissionOptions();
    assert.equal(store.permissionDisabledReason, '');
    await store.setPermissionProfile(':workspace');
    await store.setPermissionProfile(':danger-full-access');
    assert.equal(commands.length, 1, 'Unchanged and unoffered modes never dispatch');
    const applying = store.setPermissionProfile(':read-only');
    assert.equal(
      store.currentPermissionProfile,
      ':workspace',
      'No optimistic permission widening or narrowing',
    );
    assert.equal(store.permissionChangeState, 'sending');
    store.draft = 'must wait for confirmed permissions';
    await store.send();
    await store.setPermissionProfile(':read-only');
    pending.resolve(
      JSON.stringify({
        metadata: {
          permissions: {
            updatedAt: 2000,
            approvalPolicy: 'never',
            sandboxMode: 'read-only',
            permissionProfile: { id: ':read-only' },
          },
        },
      }),
    );
    await applying;
    assert.equal(store.currentPermissionProfile, ':read-only');
    assert.equal(store.permissionChangeState, '');
    assert.equal(store.busy, false);
    assert.deepEqual(
      commands.filter((entry) => entry.method !== 'thread.subscribe'),
      [
        {
          method: 'thread.permissions.update',
          params: { threadId: 'thread', profileId: ':read-only' },
        },
      ],
    );
    assert.equal(store.usageDetails[2].rows.find((row) => row.label === '权限配置')?.value, '只读');
  } finally {
    pending.resolve('{}');
    store.dispose();
  }
});

test('Harmony permission changes block active, read-only and disconnected sessions before dispatch', async () => {
  const states: ((store: NativeAppStore) => void)[] = [
    (store) => {
      store.snapshot!.thread.status = 'active';
    },
    (store) => {
      store.snapshot!.readOnly = true;
    },
    (store) => {
      store.live = false;
    },
    (store) => {
      store.syncing = true;
    },
    (store) => {
      store.busy = true;
    },
  ];
  for (const block of states) {
    const { store, responses, activate } = mockedStore();
    activate();
    let changes = 0;
    responses.permissionOptions = async () => offeredPermissionProfiles;
    responses.command = async (method) => {
      if (method === 'thread.permissions.update') changes++;
      return JSON.stringify(permissionSnapshot());
    };
    try {
      await store.chooseThread('thread');
      await store.loadPermissionOptions();
      block(store);
      assert.ok(store.permissionDisabledReason);
      await store.setPermissionProfile(':read-only');
      assert.equal(changes, 0);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony uncertain permission changes survive refresh without replay until current-thread acknowledgement', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  let changes = 0;
  responses.permissionOptions = async () => offeredPermissionProfiles;
  responses.command = async (method) => {
    if (method === 'thread.permissions.update') {
      changes++;
      throw liveCommandError();
    }
    return JSON.stringify(permissionSnapshot());
  };
  try {
    await store.chooseThread('thread');
    await store.loadPermissionOptions();
    await store.setPermissionProfile(':read-only');
    assert.equal(store.permissionChangeState, 'unknown');
    assert.equal(store.currentPermissionProfile, ':workspace');
    assert.equal(store.outcomeUnknown, true);
    store.draft = 'must wait for permission verification';
    await store.send();
    assert.equal(store.draft, 'must wait for permission verification');
    assert.equal(store.outcomeUnknown, true);
    await store.refresh();
    await store.setPermissionProfile(':read-only');
    assert.equal(changes, 1);
    assert.equal(store.permissionChangeState, 'unknown');
    store.confirmPermissionOutcome();
    assert.equal(store.permissionChangeState, '');
    assert.equal(store.outcomeUnknown, false);
    assert.equal(changes, 1, 'Confirmation never replays the change');
  } finally {
    store.dispose();
  }
});

test('Harmony permission replies arriving after selection changes cannot overwrite the new thread', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  responses.permissionOptions = async () => offeredPermissionProfiles;
  responses.command = async (method, params) =>
    method === 'thread.permissions.update'
      ? pending.promise
      : JSON.stringify(permissionSnapshot(JSON.parse(params).threadId));
  try {
    await store.chooseThread('thread');
    await store.loadPermissionOptions();
    const changing = store.setPermissionProfile(':read-only');
    await store.chooseThread('other');
    pending.resolve(
      JSON.stringify({
        metadata: { permissions: { updatedAt: 2000, permissionProfile: { id: ':read-only' } } },
      }),
    );
    await changing;
    assert.equal(store.snapshot?.thread.id, 'other');
    assert.equal(store.currentPermissionProfile, ':workspace');
    assert.equal(store.notice, '');
  } finally {
    pending.resolve('{}');
    store.dispose();
  }
});

test('Harmony a null permission reply remains uncertain and cannot unlock replay', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  let changes = 0;
  responses.permissionOptions = async () => offeredPermissionProfiles;
  responses.command = async (method) => {
    if (method === 'thread.permissions.update') {
      changes++;
      return 'null';
    }
    return JSON.stringify(permissionSnapshot());
  };
  try {
    await store.chooseThread('thread');
    await store.loadPermissionOptions();
    await store.setPermissionProfile(':read-only');
    assert.equal(store.permissionChangeState, 'unknown');
    assert.equal(store.outcomeUnknown, true);
    assert.equal(store.currentPermissionProfile, ':workspace');
    await store.setPermissionProfile(':read-only');
    assert.equal(changes, 1);
    assert.equal(store.busy, false);
  } finally {
    store.dispose();
  }
});

test('Harmony quota events override older reads and late responses cannot cross targets', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const current: RateLimitsSnapshot = {
    status: 'ready',
    updatedAt: Date.now(),
    buckets: [{ id: 'codex', label: 'Codex', weekly: { remainingPercent: 25 } }],
  };
  const pending = deferred<RateLimitsSnapshot>();
  responses.rateLimits = () => pending.promise;
  try {
    const loading = store.refreshRateLimits();
    store.receive({
      type: 'event',
      epoch: 'quota',
      seq: 1,
      event: { type: 'rateLimits.updated', rateLimits: current },
    });
    pending.resolve({
      ...current,
      buckets: [{ id: 'codex', label: 'Codex', weekly: { remainingPercent: 90 } }],
    });
    await loading;
    assert.equal(store.weeklyQuotaView.label, '25% left');
    const oldTarget = deferred<RateLimitsSnapshot>();
    responses.rateLimits = () => oldTarget.promise;
    const switching = store.refreshRateLimits();
    await store.showServers();
    oldTarget.resolve(current);
    await switching;
    assert.equal(store.rateLimits, undefined);
    assert.equal(store.weeklyQuotaView.label, '— left');
  } finally {
    store.dispose();
  }
});

test('Harmony reset-credit details follow the current target connection and clear on account invalidation', async () => {
  const { store, activate } = mockedStore();
  activate();
  const now = Date.now();
  const current: RateLimitsSnapshot = {
    status: 'ready',
    updatedAt: now,
    buckets: [],
    resetCredits: {
      availableCount: 4,
      expirations: [{ count: 4, expiresAt: now + 86400000 }],
    },
  };
  try {
    store.receive({
      type: 'event',
      epoch: 'reset-credits',
      seq: 1,
      event: { type: 'rateLimits.updated', rateLimits: current },
    });
    assert.equal(store.resetCreditsView.remainingLabel, '4 次');
    assert.ok(
      store.resetCreditsView.expiryLabel.includes(String(new Date(now + 86400000).getFullYear())),
    );
    store.live = false;
    assert.notEqual(store.resetCreditsView.remainingLabel, '4 次');
    store.live = true;
    store.boot!.connection.connected = false;
    assert.notEqual(store.resetCreditsView.remainingLabel, '4 次');
    store.boot!.connection.connected = true;
    assert.equal(store.resetCreditsView.remainingLabel, '4 次');
    store.receive({
      type: 'event',
      epoch: 'reset-credits',
      seq: 2,
      event: {
        type: 'rateLimits.updated',
        rateLimits: { status: 'unavailable', buckets: [], message: '账户已变化，额度待刷新' },
      },
    });
    assert.notEqual(store.resetCreditsView.remainingLabel, '4 次');
    store.rateLimits = current;
    await store.showServers();
    assert.equal(store.rateLimits, undefined);
    assert.notEqual(store.resetCreditsView.remainingLabel, '4 次');
  } finally {
    store.dispose();
  }
});

test('Harmony keeps approvals in the fixed inbox and submits guardian approval only once without starting a turn', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const waiting = asyncQuestionSnapshot();
  waiting.pendingRequests = [
    {
      id: 'guardian',
      threadId: 'thread',
      kind: 'guardian',
      title: '批准一次重试',
      detail: 'Review the rejected operation',
      decisions: ['accept', 'decline'],
    },
  ];
  const acknowledgement = deferred<string>();
  const commands: { method: string; params: object }[] = [];
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) });
    return method === 'request.respond' ? acknowledgement.promise : JSON.stringify(waiting);
  };
  try {
    await store.chooseThread('thread');
    assert.equal(store.pendingActionCount, 3);
    assert.equal(store.pendingActionLabel, '1 个批准请求 · 2 个问题待处理');
    const submitting = store.answerRequest('guardian', 'accept', []);
    assert.equal(store.requestState('guardian'), 'sending');
    await store.answerRequest('guardian', 'accept', []);
    acknowledgement.resolve('{"approved":true}');
    await submitting;
    assert.equal(store.requestState('guardian'), 'sent');
    await store.answerRequest('guardian', 'accept', []);
    assert.deepEqual(
      commands.filter((entry) => entry.method !== 'thread.subscribe'),
      [{ method: 'request.respond', params: { requestId: 'guardian', decision: 'accept' } }],
    );
    assert.equal(store.notice, '');
    store.receive({
      type: 'event',
      epoch: 'approval',
      seq: 9,
      event: { type: 'request.resolved', requestId: 'guardian', threadId: 'thread' },
    });
    assert.equal(store.pendingActionCount, 2);
    assert.equal(store.requestState('guardian'), '');
    store.screen = 'threads';
    assert.equal(store.pendingActionCount, 0);
  } finally {
    acknowledgement.resolve('{}');
    store.dispose();
  }
});

test('Harmony accepts a new MCP approval kind from the gateway and submits only the chosen one-time decision', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const waiting = snapshot('mcp-approval', 1);
  waiting.pendingRequests = [
    {
      id: 'mcp-access',
      threadId: 'thread',
      kind: 'elicitation',
      title: '工具访问审批',
      detail: 'Allow access to the notes app?',
      decisions: ['accept', 'decline', 'cancel'],
    },
  ];
  const commands: { method: string; params: object }[] = [];
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) });
    return method === 'request.respond' ? '{"sent":true}' : JSON.stringify(waiting);
  };
  try {
    await store.chooseThread('thread');
    assert.equal(store.pendingApprovals.length, 1);
    assert.equal(store.pendingActionLabel, '1 个批准请求待处理');
    await store.answerRequest('mcp-access', 'accept', []);
    await store.answerRequest('mcp-access', 'accept', []);
    assert.deepEqual(
      commands.filter((entry) => entry.method !== 'thread.subscribe'),
      [{ method: 'request.respond', params: { requestId: 'mcp-access', decision: 'accept' } }],
    );
    assert.equal(store.requestState('mcp-access'), 'sent');
  } finally {
    store.dispose();
  }
});

test('Harmony blocks approval replay after uncertain submission and while the server is confirming', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  const waiting = snapshot('approval', 1);
  waiting.pendingRequests = [
    {
      id: 'guardian',
      threadId: 'thread',
      kind: 'guardian',
      title: '批准一次重试',
      detail: '',
      decisions: ['accept', 'decline'],
    },
  ];
  let approvals = 0;
  responses.command = async (method) => {
    if (method === 'request.respond') {
      approvals++;
      throw liveCommandError();
    }
    return JSON.stringify(waiting);
  };
  try {
    await store.chooseThread('thread');
    await store.answerRequest('guardian', 'accept', []);
    assert.equal(store.requestState('guardian'), 'unknown');
    await store.refresh();
    await store.answerRequest('guardian', 'accept', []);
    assert.equal(approvals, 1);
    store.snapshot!.pendingRequests[0].responding = true;
    store.confirmOutcome();
    assert.equal(store.requestState('guardian'), 'confirming');
    await store.answerRequest('guardian', 'accept', []);
    assert.equal(approvals, 1);
    store.snapshot!.pendingRequests[0].responding = false;
    store.live = false;
    await store.answerRequest('guardian', 'accept', []);
    store.live = true;
    store.snapshot!.readOnly = true;
    await store.answerRequest('guardian', 'accept', []);
    assert.equal(approvals, 1);
  } finally {
    store.dispose();
  }
});

test('Harmony workspace pins survive context switches and rapid writes stay scoped to their machine', async () => {
  const { store, responses, context, preferences } = mockedStore();
  responses.targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? ('local' as const) : ('ssh' as const),
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    store.toggleWorkspacePin('/work/a');
    store.toggleWorkspacePin('/work/b');
    store.toggleWorkspacePin('/work/a');
    store.expandedWorkspaces = ['/work/b'];
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.workspacePins, []);
    assert.deepEqual(store.expandedWorkspaces, []);
    store.toggleWorkspacePin('/remote/project');
    await store.chooseTarget('server-a', 'local');
    assert.deepEqual(store.workspacePins, ['/work/b']);
    store.toggleWorkspacePin('/work/a');
    store.toggleWorkspacePin('/work/a');
    assert.deepEqual(store.workspacePins, ['/work/b']);
    assert.equal([...preferences.values()].includes('["/remote/project"]'), true);
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.workspacePins, ['/remote/project']);
  } finally {
    store.dispose();
  }
});

test('Harmony unread activity clears only after a foreground authoritative snapshot is acknowledged in its current scope', async () => {
  const { store, responses, context } = mockedStore();
  const initialAt = Date.now() - 60000;
  const visibleAt = Date.now() + 1000;
  const latestAt = visibleAt + 1000;
  const historical = {
    ...snapshot('old', 1).thread,
    updatedAt: initialAt,
    lastActivityAt: initialAt,
  };
  const visible = { ...historical, updatedAt: visibleAt, lastActivityAt: visibleAt };
  const latest = { ...historical, updatedAt: latestAt, lastActivityAt: latestAt };
  responses.threads = async () => ({ data: [historical], nextCursor: null });
  const pending = deferred<string>();
  let opening: Promise<void> | undefined;
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    store.mode = 'all';
    await store.loadList();
    assert.equal(store.isThreadUnread(historical), false);
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 5,
      event: { type: 'thread.changed', thread: latest },
    });
    assert.equal(store.threads[0].status, 'active');
    assert.equal(store.isThreadUnread(store.threads[0]), true, 'Running and unread can coexist');
    const cached = { ...snapshot('cached', 1), thread: historical };
    store.snapshotCache.put(
      JSON.stringify(['server-a', 'local', 'https://example.com', sha256(`codex_phone=${token}`)]),
      cached,
    );
    responses.command = () => pending.promise;
    opening = store.chooseThread('thread');
    assert.equal(store.previewOnly, true);
    store.markCurrentThreadRead(store.chatScope);
    assert.equal(
      store.isThreadUnread(visible),
      true,
      'A cached preview does not acknowledge new content',
    );

    const authoritative = { ...snapshot('visible content', 6), thread: visible };
    pending.resolve(JSON.stringify(authoritative));
    await opening;
    assert.equal(store.previewOnly, false);
    assert.equal(
      store.isThreadUnread(visible),
      true,
      'Loading a snapshot alone is not reading its end',
    );
    store.markCurrentThreadRead('previous-chat-scope');
    assert.equal(store.isThreadUnread(visible), true);
    store.background();
    store.markCurrentThreadRead(store.chatScope);
    assert.equal(
      store.isThreadUnread(visible),
      true,
      'Background snapshots cannot acknowledge reading',
    );
    store.onForeground();
    await tick();
    await store.refresh();
    store.markCurrentThreadRead(store.chatScope);
    assert.equal(store.isThreadUnread(visible), false);
    assert.equal(
      store.isThreadUnread(latest),
      true,
      'A newer list summary must not be acknowledged by an older snapshot',
    );

    const previousScope = store.chatScope;
    responses.command = async () =>
      JSON.stringify({ ...snapshot('latest content', 7), thread: latest });
    await store.chooseThread('thread');
    assert.notEqual(store.chatScope, previousScope);
    store.markCurrentThreadRead(previousScope);
    assert.equal(
      store.isThreadUnread(latest),
      true,
      'A delayed viewport callback from an old visit must not clear unread',
    );
    store.markCurrentThreadRead(store.chatScope);
    assert.equal(store.isThreadUnread(latest), false);
    assert.equal(store.snapshot?.thread.status, 'active');
  } finally {
    pending.resolve(JSON.stringify({ ...snapshot('cleanup', 7), thread: latest }));
    await opening;
    store.dispose();
  }
});

test('Harmony unread checkpoints persist across cold starts and isolate matching thread IDs by machine and gateway', async () => {
  const fixture = mockedStore();
  const restarted = mockedStore();
  const { store, responses, context, preferences, savedSessions } = fixture;
  const otherSession = {
    origin: 'https://other.example.com',
    cookie: `codex_phone=${token}`,
    deviceName: '手机',
  };
  savedSessions.set(otherSession.origin, otherSession);
  restarted.savedSessions.set(otherSession.origin, otherSession);
  const targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? ('local' as const) : ('ssh' as const),
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  responses.targets = targets;
  restarted.responses.targets = targets;
  const newer = {
    ...snapshot('new activity', 9).thread,
    updatedAt: Date.now() + 2000,
    lastActivityAt: Date.now() + 2000,
  };
  responses.command = async () => JSON.stringify({ ...snapshot('new activity', 9), thread: newer });
  try {
    await store.initialize(context);
    for (const [server, target] of [
      ['server-a', 'local'],
      ['server-a', 'remote'],
      ['server-1', 'local'],
    ]) {
      await store.chooseTarget(server, target);
      assert.equal(store.isThreadUnread(newer), true);
    }
    await store.chooseTarget('server-a', 'local');
    await store.chooseThread('thread');
    const readScope = store.chatScope;
    store.markCurrentThreadRead(readScope);
    await store.pinWriteTask;
    assert.equal(store.isThreadUnread(newer), false);

    for (const [server, target] of [
      ['server-a', 'remote'],
      ['server-1', 'local'],
    ]) {
      await store.chooseTarget(server, target);
      await store.chooseThread('thread');
      store.markCurrentThreadRead(readScope);
      assert.equal(
        store.isThreadUnread(newer),
        true,
        'An old scope cannot mark an identically named thread on another machine',
      );
    }
    await store.showServers();
    await store.pinWriteTask;
    for (const [key, value] of preferences) restarted.preferences.set(key, value);
    await restarted.store.initialize(restarted.context);
    await restarted.store.chooseTarget('server-a', 'local');
    assert.equal(restarted.store.isThreadUnread(newer), false);
    await restarted.store.chooseTarget('server-a', 'remote');
    assert.equal(restarted.store.isThreadUnread(newer), true);
    await restarted.store.chooseTarget('server-1', 'local');
    assert.equal(restarted.store.isThreadUnread(newer), true);
  } finally {
    store.dispose();
    restarted.store.dispose();
  }
});

test('Harmony unread preference failures preserve saved checkpoints instead of replacing them with a new baseline', async () => {
  const readState = nativeModule<ThreadReadModule>('model/ThreadReadState');
  for (const knownMemory of [false, true]) {
    const { store, responses, context, preferences } = mockedStore();
    const key = readState.threadReadKey('server-a', 'local');
    const saved = JSON.stringify({ baselineAt: 1000, read: [{ id: 'thread', activityAt: 100 }] });
    preferences.set(key, saved);
    const newer = { ...snapshot('newer', 5).thread, updatedAt: 200, lastActivityAt: 200 };
    responses.command = async () => JSON.stringify({ ...snapshot('newer', 5), thread: newer });
    try {
      await store.initialize(context);
      if (knownMemory) {
        await store.chooseTarget('server-a', 'local');
        assert.equal(store.isThreadUnread(newer), true);
        await store.showServers();
        await store.pinWriteTask;
      }
      store.browserPreferences = {
        async get(name, fallback) {
          if (name === key) throw new Error('local preferences temporarily unavailable');
          return preferences.get(name) ?? fallback;
        },
        async put(name, value) {
          preferences.set(name, value);
        },
        async delete(name) {
          preferences.delete(name);
        },
        async flush() {},
      };
      await store.chooseTarget('server-a', 'local');
      assert.equal(
        store.isThreadUnread(newer),
        knownMemory,
        'A failed read may reuse known memory but must not invent unread history',
      );
      await store.chooseThread('thread');
      store.markCurrentThreadRead(store.chatScope);
      await store.pinWriteTask;
      assert.equal(
        preferences.get(key),
        saved,
        'Failed storage reads must not overwrite existing checkpoints',
      );
    } finally {
      store.dispose();
    }
  }
});

test('Harmony browser mode restores across visits and restarts without mixing machines or gateways', async () => {
  const { store, responses, context, preferences, savedSessions } = mockedStore();
  const restarted = mockedStore();
  savedSessions.set('https://other.example.com', {
    origin: 'https://other.example.com',
    cookie: `codex_phone=${token}`,
    deviceName: '另一台手机',
  });
  responses.targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? ('local' as const) : ('ssh' as const),
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    assert.equal(store.mode, 'workspaces');
    store.setMode('all');
    store.setMode('workspaces');
    store.setMode('all');
    await store.chooseThread('thread-1');
    store.backToThreads();
    assert.equal(store.mode, 'all');
    await store.chooseTarget('server-a', 'remote');
    assert.equal(store.mode, 'workspaces');
    await store.chooseTarget('server-1', 'local');
    assert.equal(store.mode, 'workspaces');
    await store.showServers();
    await store.chooseTarget('server-a', 'local');
    assert.equal(store.mode, 'all');
    await store.pinWriteTask;
    for (const [key, value] of preferences) restarted.preferences.set(key, value);
    await restarted.store.initialize(restarted.context);
    await restarted.store.chooseTarget('server-a', 'local');
    assert.equal(restarted.store.mode, 'all');
    assert.equal(restarted.calls.workspaceReads.length, 0, 'The first load uses the saved mode');
    assert.ok(restarted.calls.threadReads.length > 0);
    store.setMode('workspaces');
    await store.showServers();
    await store.chooseTarget('server-a', 'local');
    assert.equal(store.mode, 'workspaces');
  } finally {
    store.dispose();
    restarted.store.dispose();
  }
});

test('Harmony delayed browser preference reads do not overwrite a new explicit selection', async () => {
  const { store, context, preferences } = mockedStore();
  const oldMode = deferred<string>();
  let reading = false;
  try {
    await store.initialize(context);
    store.browserPreferences = {
      async get(key, fallback) {
        if (key.includes(':browser-mode:')) {
          reading = true;
          return oldMode.promise;
        }
        return preferences.get(key) ?? fallback;
      },
      async put(key, value) {
        preferences.set(key, value);
      },
      async flush() {},
      async delete() {},
    };
    const entering = store.chooseTarget('server-a', 'local');
    await tick();
    assert.equal(reading, true);
    store.setMode('workspaces');
    oldMode.resolve('all');
    await entering;
    await store.pinWriteTask;
    assert.equal(store.mode, 'workspaces', 'Selecting the current default still counts as intent');
    assert.equal(
      [...preferences.entries()].find(([key]) => key.includes(':browser-mode:'))?.[1],
      'workspaces',
    );
  } finally {
    oldMode.resolve('all');
    store.dispose();
  }
});

test('Harmony late browser mode restoration stays scoped and invalid preferences use the default', async () => {
  const { store, responses, context, preferences } = mockedStore();
  const oldMode = deferred<string>();
  responses.targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? ('local' as const) : ('ssh' as const),
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  try {
    await store.initialize(context);
    store.browserPreferences = {
      async get(key, fallback) {
        if (key.includes(':browser-mode:'))
          return key.includes('"local"') ? oldMode.promise : 'invalid';
        return preferences.get(key) ?? fallback;
      },
      async put(key, value) {
        preferences.set(key, value);
      },
      async flush() {},
      async delete() {},
    };
    const oldEntering = store.chooseTarget('server-a', 'local');
    await tick();
    await store.chooseTarget('server-a', 'remote');
    assert.equal(store.mode, 'workspaces');
    oldMode.resolve('all');
    await oldEntering;
    assert.equal(store.activeTargetId, 'remote');
    assert.equal(store.mode, 'workspaces');
  } finally {
    oldMode.resolve('all');
    store.dispose();
  }
});

test('Harmony browser mode storage failures preserve working preferences and the selected mode', async () => {
  const { store, context, preferences } = mockedStore();
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    store.toggleWorkspacePin('/repo');
    store.hideThread('hidden-thread');
    await store.pinWriteTask;
    store.browserPreferences = {
      async get(key, fallback) {
        if (key.includes(':browser-mode:')) throw new Error('mode unavailable');
        return preferences.get(key) ?? fallback;
      },
      async put() {
        throw new Error('mode unavailable');
      },
      async flush() {},
      async delete() {},
    };
    await store.chooseTarget('server-a', 'local');
    assert.equal(store.mode, 'workspaces');
    assert.deepEqual(store.workspacePins, ['/repo']);
    assert.deepEqual(store.threadVisibility, [{ id: 'hidden-thread', mode: 'hidden' }]);
    store.setMode('all');
    await store.pinWriteTask;
    assert.equal(store.mode, 'all');
    assert.match(store.notice, /未能保存/);
  } finally {
    store.dispose();
  }
});

test('Harmony expanded workspaces show indexed rows immediately and share their complete read', async () => {
  const { store, activate, responses, calls } = mockedStore();
  activate();
  store.expandedWorkspaces = ['/repo'];
  const complete = deferred<ThreadPageResult>();
  const indexed = deferred<ThreadPageResult>();
  responses.threads = () => complete.promise;
  responses.indexedThreads = () => indexed.promise;
  const initial = { ...snapshot('', 1).thread, id: 'first', cwd: '/repo' };
  const older = { ...initial, id: 'older' };
  const read = store.loadWorkspaceThreads('/repo');
  try {
    assert.equal(store.loadWorkspaceThreads('/repo'), read);
    await store.loadList();
    indexed.resolve({ data: [initial], nextCursor: 'index-only' });
    await tick();
    assert.deepEqual(store.workspacePage('/repo').threads, [initial]);
    assert.equal(store.workspacePage('/repo').cursor, '');
    assert.equal(store.workspacePage('/repo').busy, true);
    store.receive({
      type: 'event',
      epoch: 'workspace',
      seq: 1,
      event: { type: 'thread.changed', thread: { ...initial, title: 'live name' } },
    });
    complete.resolve({ data: [initial, older], nextCursor: 'complete-next' });
    await read;
    assert.deepEqual(
      store.workspacePage('/repo').threads.map((thread) => thread.id),
      ['first', 'older'],
    );
    assert.equal(store.workspacePage('/repo').threads[0].title, 'live name');
    assert.equal(store.workspacePage('/repo').cursor, 'complete-next');
    assert.equal(store.workspacePage('/repo').busy, false);
    assert.deepEqual(
      calls.threadReads.map((call) => call.indexed),
      [false, true],
    );
  } finally {
    complete.resolve({ data: [], nextCursor: null });
    indexed.resolve({ data: [], nextCursor: null });
    await read;
    store.dispose();
  }
});

test('Harmony live last-user previews survive late lists and update expanded pages without changing activity', async () => {
  const { store, activate, responses } = mockedStore();
  activate();
  store.mode = 'all';
  store.expandedWorkspaces = ['/repo'];
  const old = { ...snapshot('', 1).thread, cwd: '/repo', preview: '', isSubagent: true };
  store.threads = [old];
  const full = deferred<ThreadPageResult>();
  const grouped = deferred<ThreadPageResult>();
  responses.threads = (_search, cwd) => (cwd ? grouped.promise : full.promise);
  responses.indexedThreads = async () => ({ data: [old], nextCursor: null });
  const listing = store.loadList();
  const expanding = store.loadWorkspaceThreads('/repo');
  try {
    await tick();
    store.receive({
      type: 'event',
      epoch: 'preview',
      seq: 1,
      event: { type: 'thread.changed', thread: { ...old, preview: 'latest user request' } },
    });
    assert.equal(store.threads[0].preview, 'latest user request');
    assert.equal(store.workspacePage('/repo').threads[0].preview, 'latest user request');
    full.resolve({ data: [old], nextCursor: 'all-next' });
    grouped.resolve({ data: [old], nextCursor: 'group-next' });
    await Promise.all([listing, expanding]);
    for (const row of [store.threads[0], store.workspacePage('/repo').threads[0]]) {
      assert.equal(row.preview, 'latest user request');
      assert.equal(row.updatedAt, old.updatedAt);
      assert.equal(row.lastActivityAt, old.lastActivityAt);
      assert.equal(row.isSubagent, true);
    }
    assert.equal(store.nextThreads, 'all-next');
    assert.equal(store.workspacePage('/repo').cursor, 'group-next');
    responses.threads = async () => ({ data: [old], nextCursor: null });
    await store.loadList();
    assert.equal(store.threads[0].preview, 'latest user request');
    responses.threads = async () => ({
      data: [{ ...old, updatedAt: old.updatedAt + 1 }],
      nextCursor: null,
    });
    await store.loadList();
    assert.equal(store.threads[0].preview, '');
  } finally {
    full.resolve({ data: [], nextCursor: null });
    grouped.resolve({ data: [], nextCursor: null });
    await Promise.all([listing, expanding]);
    store.dispose();
  }
});

test('Harmony explicit live preview clearing and target reset do not retain stale summary overlays', async () => {
  const { store, activate, responses } = mockedStore();
  activate();
  store.mode = 'all';
  const old = { ...snapshot('', 1).thread, preview: 'known user request' };
  responses.threads = async () => ({ data: [{ ...old, preview: '' }], nextCursor: null });
  try {
    store.receive({
      type: 'event',
      epoch: 'preview',
      seq: 1,
      event: { type: 'thread.changed', thread: old },
    });
    store.receive({
      type: 'event',
      epoch: 'preview',
      seq: 2,
      event: { type: 'thread.changed', thread: { ...old, preview: '' } },
    });
    await store.loadList();
    assert.equal(store.threads[0].preview, '');
    store.receive({
      type: 'event',
      epoch: 'preview',
      seq: 3,
      event: { type: 'thread.changed', thread: old },
    });
    assert.equal(store.threads[0].preview, 'known user request');
    await store.showServers();
    activate();
    store.mode = 'all';
    await store.loadList();
    assert.equal(store.threads[0].preview, '');
  } finally {
    store.dispose();
  }
});

test('Harmony expanded previews preserve rows on complete failure and discard late or collapsed reads', async () => {
  const { store, activate, responses } = mockedStore();
  activate();
  store.expandedWorkspaces = ['/repo'];
  const complete = deferred<ThreadPageResult>();
  const indexed = deferred<ThreadPageResult>();
  responses.threads = () => complete.promise;
  responses.indexedThreads = () => indexed.promise;
  const row = { ...snapshot('', 1).thread, cwd: '/repo' };
  const read = store.loadWorkspaceThreads('/repo');
  try {
    indexed.resolve({ data: [row], nextCursor: 'ignored' });
    await tick();
    complete.reject(new Error('complete unavailable'));
    await read;
    assert.deepEqual(store.workspacePage('/repo').threads, [row]);
    assert.equal(store.workspacePage('/repo').cursor, '');
    assert.equal(store.workspacePage('/repo').error, 'complete unavailable');

    const staleFull = deferred<ThreadPageResult>();
    const staleIndex = deferred<ThreadPageResult>();
    responses.threads = () => staleFull.promise;
    responses.indexedThreads = () => staleIndex.promise;
    const stale = store.loadWorkspaceThreads('/repo');
    store.toggleWorkspaceExpanded('/repo');
    responses.threads = async () => ({ data: [{ ...row, id: 'replacement' }], nextCursor: null });
    responses.indexedThreads = async () => ({ data: [], nextCursor: null });
    store.toggleWorkspaceExpanded('/repo');
    await store.loadWorkspaceThreads('/repo');
    staleIndex.resolve({ data: [row], nextCursor: 'stale' });
    staleFull.resolve({ data: [row], nextCursor: 'stale' });
    await stale;
    await tick();
    assert.equal(store.workspacePage('/repo').threads[0].id, 'replacement');
    assert.equal(store.workspacePage('/repo').cursor, '');
  } finally {
    complete.resolve({ data: [], nextCursor: null });
    indexed.resolve({ data: [], nextCursor: null });
    await read;
    store.dispose();
  }
});

test('Harmony refreshing an expanded path atomically retains its loaded depth and pagination', async () => {
  const { store, activate, responses, calls } = mockedStore();
  activate();
  store.expandedWorkspaces = ['/repo'];
  const first = { ...snapshot('', 1).thread, id: 'archived', cwd: '/repo' };
  const second = { ...first, id: 'second' };
  responses.threads = async (_search, _cwd, cursor) =>
    cursor
      ? { data: [second], nextCursor: 'old-third' }
      : { data: [first], nextCursor: 'old-second' };
  try {
    await store.loadWorkspaceThreads('/repo');
    await store.loadWorkspaceThreads('/repo', true);
    const newFirst = deferred<ThreadPageResult>();
    const newSecond = deferred<ThreadPageResult>();
    responses.threads = (_search, _cwd, cursor) => (cursor ? newSecond.promise : newFirst.promise);
    const refresh = store.loadWorkspaceThreads('/repo');
    assert.equal(store.loadWorkspaceThreads('/repo'), refresh);
    newFirst.resolve({ data: [{ ...first, id: 'new' }], nextCursor: 'new-second' });
    await tick();
    assert.deepEqual(store.workspacePage('/repo').threads, [first, second]);
    assert.equal(store.workspacePage('/repo').cursor, 'old-third');
    newSecond.resolve({ data: [second], nextCursor: 'new-third' });
    await refresh;
    assert.deepEqual(
      store.workspacePage('/repo').threads.map((thread) => thread.id),
      ['new', 'second'],
    );
    assert.equal(store.workspacePage('/repo').cursor, 'new-third');
    assert.equal(store.workspacePage('/repo').loadedPages, 2);
    assert.equal(calls.threadReads.filter((call) => call.indexed).length, 1);
  } finally {
    store.dispose();
  }
});

test('Harmony complete catalogs refresh only changed or expired expanded paths and explicit refresh bypasses freshness', async () => {
  const { store, activate, responses, calls } = mockedStore();
  activate();
  const catalog: WorkspaceSummary = { cwd: '/repo', updatedAt: 1, threadCount: 1, activeCount: 0 };
  store.workspaces = [catalog];
  store.expandedWorkspaces = ['/repo'];
  responses.workspaces = async () => ({ data: [catalog] });
  responses.threads = async () => ({
    data: [{ ...snapshot('', 1).thread, cwd: '/repo' }],
    nextCursor: null,
  });
  const completeReads = () => calls.threadReads.filter((call) => !call.indexed).length;
  try {
    await store.loadWorkspaceThreads('/repo');
    await store.loadList();
    await tick();
    assert.equal(completeReads(), 1);
    store.workspacePage('/repo').loadedAt = Date.now() - 30001;
    await store.loadList();
    await tick();
    assert.equal(completeReads(), 2);
    await store.loadList(undefined, true);
    await tick();
    assert.equal(completeReads(), 3);

    const changing = deferred<ThreadPageResult>();
    responses.threads = () => changing.promise;
    const refresh = store.loadWorkspaceThreads('/repo');
    catalog.threadCount = 0;
    await store.loadList();
    assert.equal(completeReads(), 4, 'A changed catalog must share the in-flight read');
    changing.resolve({ data: [], nextCursor: null });
    await refresh;
    responses.threads = async () => ({ data: [], nextCursor: null });
    await store.loadList();
    await tick();
    assert.equal(
      completeReads(),
      5,
      'A mid-read catalog change must not be stamped as already read',
    );
  } finally {
    store.dispose();
  }
});

test('Harmony a notification opens its conversation before directory, models or profile persistence', async () => {
  const { store, responses, calls, context, captureNotification } = mockedStore();
  const models = deferred<{ data: object[] }>();
  const saving = deferred<void>();
  let subscribed = 0;
  let navigation: Promise<void> | undefined;
  try {
    await store.initialize(context);
    responses.models = () => models.promise;
    responses.save = () => saving.promise;
    responses.workspaces = () => {
      throw new Error('Notification must not scan unrelated directories');
    };
    responses.command = async (method, params) => {
      assert.equal(method, 'thread.subscribe');
      subscribed++;
      const result = snapshot('notification content', 4);
      result.thread.id = (JSON.parse(params) as { threadId: string }).threadId;
      return JSON.stringify(result);
    };
    captureNotification('server-a', 'local', 'notified-thread');
    navigation = store.openNotification();
    await tick();
    await tick();
    assert.equal(store.screen, 'chat');
    assert.equal(store.selected, 'notified-thread');
    assert.equal(store.snapshot?.items[0].text, 'notification content');
    assert.ok(subscribed > 0);
    assert.deepEqual(calls.workspaceReads, []);
    assert.equal(calls.identify.length, 1);
    models.resolve({ data: [{ id: 'background-model' }] });
    await tick();
    assert.deepEqual(store.models, [{ id: 'background-model' }]);
  } finally {
    models.resolve({ data: [] });
    saving.resolve();
    await navigation;
    store.dispose();
  }
});

test('Harmony newer notifications and manual navigation invalidate an older target initialization', async () => {
  for (const next of ['notification', 'servers']) {
    const { store, responses, calls, context, captureNotification } = mockedStore();
    const oldBoot = deferred<Bootstrap>();
    let older: Promise<void> | undefined;
    const opened: string[] = [];
    try {
      await store.initialize(context);
      responses.bootstrap = () => oldBoot.promise;
      responses.command = async (_method, params) => {
        const id = (JSON.parse(params) as { threadId: string }).threadId;
        opened.push(id);
        const result = snapshot(id, 4);
        result.thread.id = id;
        return JSON.stringify(result);
      };
      captureNotification('server-a', 'local', 'older');
      older = store.openNotification();
      await tick();
      assert.equal(store.activeTargetId, 'local');
      assert.equal(store.boot, undefined);
      if (next === 'notification') {
        responses.bootstrap = async () => connectedBootstrap();
        captureNotification('server-a', 'local', 'newer');
        await store.openNotification();
        assert.equal(store.selected, 'newer');
      } else await store.showServers();
      oldBoot.resolve(connectedBootstrap());
      await older;
      await tick();
      assert.equal(opened.includes('older'), false);
      assert.equal(store.screen, next === 'notification' ? 'chat' : 'servers');
      assert.deepEqual(calls.workspaceReads, []);
    } finally {
      oldBoot.resolve(connectedBootstrap());
      await older;
      store.dispose();
    }
  }
});

test('Harmony notification model options cannot overwrite a replacement target', async () => {
  const { store, responses, context, captureNotification } = mockedStore();
  const oldModels = deferred<{ data: object[] }>();
  try {
    await store.initialize(context);
    responses.models = () => oldModels.promise;
    captureNotification('server-a', 'local', 'notified-thread');
    await store.openNotification();
    await store.showServers();
    responses.models = async () => ({ data: [{ id: 'current-model' }] });
    await store.chooseTarget('server-a', 'local');
    oldModels.resolve({ data: [{ id: 'old-model' }] });
    await tick();
    assert.deepEqual(store.models, [{ id: 'current-model' }]);
  } finally {
    oldModels.resolve({ data: [] });
    store.dispose();
  }
});

test('Harmony an expanded index error falls back to complete data while current unauthorized previews expire login', async () => {
  for (const expired of [false, true]) {
    const { store, activate, responses, unauthorized } = mockedStore();
    activate();
    store.expandedWorkspaces = ['/repo'];
    const complete = deferred<ThreadPageResult>();
    responses.threads = () => complete.promise;
    responses.indexedThreads = async () => {
      throw expired ? unauthorized() : new Error('unsupported index');
    };
    const reading = store.loadWorkspaceThreads('/repo');
    try {
      await tick();
      if (expired) {
        assert.equal(store.api, undefined);
        assert.equal(store.screen, 'servers');
      } else {
        assert.equal(store.workspacePage('/repo').error, '');
        assert.equal(store.workspacePage('/repo').busy, true);
      }
      const row = { ...snapshot('', 1).thread, cwd: '/repo' };
      complete.resolve({ data: [row], nextCursor: 'complete' });
      await reading;
      assert.equal(store.workspacePage('/repo').threads.length, expired ? 0 : 1);
    } finally {
      complete.resolve({ data: [], nextCursor: null });
      await reading;
      store.dispose();
    }
  }
});

test('Harmony a directory refresh during pagination queues one complete prefix revalidation', async () => {
  const { store, activate, responses, calls } = mockedStore();
  activate();
  store.expandedWorkspaces = ['/repo'];
  const first = { ...snapshot('', 1).thread, id: 'first', cwd: '/repo' };
  const second = { ...first, id: 'second' };
  responses.threads = async () => ({ data: [first], nextCursor: 'second' });
  try {
    await store.loadWorkspaceThreads('/repo');
    const more = deferred<ThreadPageResult>();
    responses.threads = () => more.promise;
    const pagination = store.loadWorkspaceThreads('/repo', true);
    await store.loadList(undefined, true);
    await store.loadList(undefined, true);
    assert.equal(calls.threadReads.filter((call) => !call.indexed).length, 2);
    responses.threads = async (_search, _cwd, cursor) =>
      cursor
        ? { data: [second], nextCursor: 'remaining' }
        : { data: [], nextCursor: 'after-archive' };
    more.resolve({ data: [second], nextCursor: 'remaining' });
    await pagination;
    await tick();
    assert.equal(calls.threadReads.filter((call) => !call.indexed).length, 4);
    assert.deepEqual(store.workspacePage('/repo').threads, [second]);
    assert.equal(store.workspacePage('/repo').loadedPages, 2);
    assert.equal(store.workspacePage('/repo').cursor, 'remaining');
  } finally {
    store.dispose();
  }
});

test('Harmony filters both thread views without losing hidden pages or their cursors', async () => {
  const { store, responses, context } = mockedStore();
  const now = Date.now();
  const old: ThreadSummary = {
    ...snapshot('', 1).thread,
    id: 'old',
    status: 'idle',
    updatedAt: now - 4 * 86400000,
  };
  const recent: ThreadSummary = { ...old, id: 'recent', updatedAt: now };
  const loaded: { cwd?: string; cursor?: string }[] = [];
  responses.threads = async (_search, cwd, cursor) => {
    loaded.push({ cwd, cursor });
    return cursor ? { data: [recent], nextCursor: null } : { data: [old], nextCursor: 'more' };
  };
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    store.mode = 'all';
    await store.loadList();
    store.expandedWorkspaces = ['/repo'];
    await store.loadWorkspaceThreads('/repo');
    assert.deepEqual(store.displayedThreads, []);
    assert.deepEqual(store.displayedWorkspaceThreads('/repo'), []);
    assert.deepEqual(store.threads, [old]);
    assert.deepEqual(store.workspacePage('/repo').threads, [old]);
    assert.equal(store.nextThreads, 'more');
    assert.equal(store.workspacePage('/repo').cursor, 'more');
    store.showHidden = true;
    assert.deepEqual(store.displayedThreads, [old]);
    assert.equal(store.hiddenReason(old), 'inactive');
    store.showHidden = false;
    store.search = 'Test';
    assert.equal(store.includeHiddenThreads, true);
    assert.deepEqual(store.displayedWorkspaceThreads('/repo'), [old]);
    store.search = '';
    await store.loadMore();
    await store.loadWorkspaceThreads('/repo', true);
    assert.deepEqual(store.displayedThreads, [recent]);
    assert.deepEqual(store.displayedWorkspaceThreads('/repo'), [recent]);
    assert.equal(store.threads.length, 2);
    assert.equal(store.workspacePage('/repo').threads.length, 2);
    assert.equal(store.nextThreads, '');
    assert.equal(store.workspacePage('/repo').cursor, '');
    assert.ok(loaded.some((page) => page.cwd === undefined && page.cursor === 'more'));
    assert.ok(loaded.some((page) => page.cwd === '/repo' && page.cursor === 'more'));
    store.hideThread('recent');
    assert.deepEqual(store.displayedThreads, []);
    assert.deepEqual(store.displayedWorkspaceThreads('/repo'), []);
    assert.equal(store.hiddenReason(recent), 'manual');
  } finally {
    store.dispose();
  }
});

test('Harmony hides only workspaces whose complete membership is hidden, even when pinned, and search restores access', () => {
  const { store, activate } = mockedStore();
  activate();
  const now = Date.now();
  store.visibilityNow = now;
  const old: ThreadSummary = {
    ...snapshot('', 1).thread,
    id: 'old',
    cwd: '/old',
    status: 'idle',
    updatedAt: now - 4 * 86400000,
  };
  const recent: ThreadSummary = { ...old, id: 'recent', cwd: '/mixed', updatedAt: now };
  store.workspaces = [
    {
      cwd: '/old',
      threadCount: 1,
      activeCount: 0,
      updatedAt: old.updatedAt,
      visibilityThreads: [old],
    },
    {
      cwd: '/mixed',
      threadCount: 2,
      activeCount: 0,
      updatedAt: now,
      visibilityThreads: [old, recent],
    },
    { cwd: '/partial', threadCount: 2, activeCount: 0, updatedAt: now, visibilityThreads: [old] },
    { cwd: '/legacy', threadCount: 1, activeCount: 0, updatedAt: old.updatedAt },
  ];
  store.workspacePins = ['/old'];
  store.activeServerId = 'server-a';
  store.activeTargetId = 'local';
  try {
    assert.deepEqual(
      store.displayedWorkspaces.map((workspace) => workspace.cwd),
      ['/mixed', '/partial', '/legacy'],
    );
    store.hideThread('recent');
    assert.deepEqual(
      store.displayedWorkspaces.map((workspace) => workspace.cwd),
      ['/partial', '/legacy'],
    );
    store.search = 'old';
    assert.equal(store.displayedWorkspaces.length, 4);
    store.search = '';
    store.showHidden = true;
    assert.equal(store.displayedWorkspaces.length, 4);
    store.showHidden = false;
    store.restoreThread('old');
    assert.ok(store.displayedWorkspaces.some((workspace) => workspace.cwd === '/old'));
    assert.deepEqual(
      store.workspacePins,
      ['/old'],
      'Visibility filtering must not remove the user pin',
    );
  } finally {
    store.dispose();
  }
});

test('Harmony new and revived thread notifications reveal a workspace and a delayed catalog cannot hide it again', async () => {
  const { store, activate } = mockedStore();
  activate();
  store.mode = 'workspaces';
  store.workspace = null;
  const old: ThreadSummary = {
    ...snapshot('', 1).thread,
    id: 'old',
    cwd: '/old',
    status: 'idle',
    updatedAt: Date.now() - 4 * 86400000,
  };
  const initial: WorkspaceSummary = {
    cwd: '/old',
    threadCount: 1,
    activeCount: 0,
    updatedAt: old.updatedAt,
    visibilityThreads: [old],
  };
  store.workspaces = [initial];
  const catalog = deferred<{ data: WorkspaceSummary[] }>();
  const other: WorkspaceSummary = {
    cwd: '/other',
    threadCount: 1,
    activeCount: 0,
    updatedAt: Date.now(),
  };
  store.api!.workspaces = (indexed) => (indexed ? Promise.resolve({ data: [] }) : catalog.promise);
  try {
    assert.deepEqual([...store.displayedWorkspaces], []);
    const loading = store.loadList();
    const revived: ThreadSummary = {
      ...old,
      status: 'active',
      activeTurnId: 'running',
      updatedAt: Date.now(),
    };
    store.receive({
      type: 'event',
      epoch: 'workspace',
      seq: 1,
      event: { type: 'thread.changed', thread: revived },
    });
    assert.deepEqual(
      store.displayedWorkspaces.map((workspace) => workspace.cwd),
      ['/old'],
    );
    assert.equal(store.workspaces[0].visibilityThreads?.[0].status, 'active');
    catalog.resolve({ data: [initial, other] });
    await loading;
    assert.deepEqual(
      store.workspaces.map((workspace) => workspace.cwd),
      ['/old', '/other'],
      'The first catalog must display unrelated directories even when one thread changed',
    );
    assert.equal(store.workspaces[0].visibilityThreads?.[0].status, 'active');
    store.threadVisibility = [{ id: old.id, mode: 'hidden' }];
    assert.deepEqual(
      store.displayedWorkspaces.map((workspace) => workspace.cwd),
      ['/other'],
      'Manual hiding must remain authoritative over a merged active status',
    );
    store.threadVisibility = [];
    const added: ThreadSummary = { ...revived, id: 'added' };
    store.receive({
      type: 'event',
      epoch: 'workspace',
      seq: 2,
      event: { type: 'thread.changed', thread: added },
    });
    assert.equal(store.workspaces[0].threadCount, 2);
    assert.equal(store.workspaces[0].visibilityThreads?.length, 2);
    const moved: ThreadSummary = { ...added, cwd: '/new-workspace' };
    store.receive({
      type: 'event',
      epoch: 'workspace',
      seq: 3,
      event: { type: 'thread.changed', thread: moved },
    });
    assert.equal(store.workspaces.find((workspace) => workspace.cwd === '/old')?.threadCount, 1);
    assert.ok(store.displayedWorkspaces.some((workspace) => workspace.cwd === '/new-workspace'));
    await store.loadList();
    assert.equal(store.workspaces.find((workspace) => workspace.cwd === '/old')?.threadCount, 1);
    assert.equal(store.workspaces.find((workspace) => workspace.cwd === '/old')?.activeCount, 1);
    const newPath = store.workspaces.find((workspace) => workspace.cwd === '/new-workspace');
    assert.ok(newPath);
    assert.equal(
      newPath.visibilityThreads,
      undefined,
      'A newly discovered path must not claim complete membership',
    );
    assert.ok(store.workspaces.some((workspace) => workspace.cwd === '/other'));
  } finally {
    catalog.resolve({ data: [] });
    store.dispose();
  }
});

test('Harmony hidden preferences persist and restore overrides inactivity only in the selected server and target', async () => {
  const { store, responses, context, preferences, savedSessions } = mockedStore();
  const restarted = mockedStore();
  savedSessions.set('https://other.example.com', {
    origin: 'https://other.example.com',
    cookie: `codex_phone=${token}`,
    deviceName: '另一台手机',
  });
  responses.targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? ('local' as const) : ('ssh' as const),
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  const old: ThreadSummary = { ...snapshot('', 1).thread, status: 'idle', updatedAt: 1 };
  let commands = 0;
  responses.command = async () => {
    commands++;
    return '{}';
  };
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    store.hideThread(old.id);
    store.restoreThread(old.id);
    store.hideThread('another');
    store.showHidden = true;
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.threadVisibility, []);
    assert.equal(store.showHidden, false);
    assert.equal(store.hiddenReason(old), 'inactive');
    store.hideThread(old.id);
    await store.chooseTarget('server-1', 'local');
    assert.deepEqual(store.threadVisibility, []);
    store.hideThread('server-only');
    await store.chooseTarget('server-a', 'local');
    assert.deepEqual(store.threadVisibility, [
      { id: old.id, mode: 'visible' },
      { id: 'another', mode: 'hidden' },
    ]);
    store.visibilityNow += 100 * 86400000;
    assert.equal(store.hiddenReason(old), '');
    await store.pinWriteTask;
    for (const [key, value] of preferences) restarted.preferences.set(key, value);
    await restarted.store.initialize(restarted.context);
    await restarted.store.chooseTarget('server-a', 'local');
    assert.deepEqual(restarted.store.threadVisibility, store.threadVisibility);
    await store.chooseTarget('server-a', 'remote');
    assert.equal(store.hiddenReason(old), 'manual');
    await store.chooseTarget('server-1', 'local');
    assert.deepEqual(store.threadVisibility, [{ id: 'server-only', mode: 'hidden' }]);
    assert.equal(commands, 0, 'hiding and restoring never sends a server mutation');
  } finally {
    store.dispose();
    restarted.store.dispose();
  }
});

test('Harmony activity events reveal inactive conversations in main and expanded lists but preserve manual hiding', async () => {
  const { store, responses, context } = mockedStore();
  const old: ThreadSummary = {
    ...snapshot('', 1).thread,
    status: 'idle',
    updatedAt: 1,
    lastActivityAt: 1,
  };
  responses.threads = async () => ({ data: [old], nextCursor: null });
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    store.mode = 'all';
    await store.loadList();
    store.expandedWorkspaces = ['/repo'];
    await store.loadWorkspaceThreads('/repo');
    assert.equal(store.displayedThreads.length, 0);
    const active: ThreadSummary = {
      ...old,
      status: 'active',
      activeTurnId: 'turn',
      updatedAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 1,
      event: { type: 'thread.changed', thread: active },
    });
    assert.deepEqual(store.displayedThreads, [active]);
    assert.deepEqual(store.displayedWorkspaceThreads('/repo'), [active]);
    store.hideThread(old.id);
    const finished: ThreadSummary = { ...active, status: 'idle', activeTurnId: undefined };
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 2,
      event: { type: 'thread.changed', thread: finished },
    });
    assert.equal(store.displayedThreads.length, 0);
    assert.equal(store.displayedWorkspaceThreads('/repo').length, 0);
    assert.equal(store.hiddenReason(finished), 'manual');
    store.restoreThread(old.id);
    assert.deepEqual(store.displayedThreads, [finished]);
    assert.deepEqual(store.displayedWorkspaceThreads('/repo'), [finished]);
  } finally {
    store.dispose();
  }
});

test('Harmony refreshes the inactivity cutoff each foreground minute and immediately after returning', async (context) => {
  const now = 1800000000000;
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const { store } = mockedStore();
  const lastActivityAt = now - 3 * 86400000 + 30000;
  const old: ThreadSummary = {
    ...snapshot('', 1).thread,
    status: 'idle',
    updatedAt: now,
    lastActivityAt,
  };
  try {
    store.screen = 'threads';
    store.threads = [old];
    store.onForeground();
    assert.deepEqual(store.displayedThreads, [old]);
    context.mock.timers.tick(60000);
    assert.equal(store.visibilityNow, now + 60000);
    assert.deepEqual(store.displayedThreads, []);
    store.background();
    context.mock.timers.tick(120000);
    assert.equal(store.visibilityNow, now + 60000);
    store.onForeground();
    assert.equal(store.visibilityNow, now + 180000);
    assert.deepEqual(store.displayedThreads, []);
    await tick();
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony ignores obsolete bottom preferences and only reads and persists pins', async () => {
  const { store, context, preferences } = mockedStore();
  const target = JSON.stringify(['server-a', 'local']);
  const legacyKeys = [
    `codex-phone:workspace-bottom:v1:${target}`,
    `codex-phone:workspace-bottom-trees:v1:${target}`,
  ];
  for (const key of legacyKeys) preferences.set(key, JSON.stringify(['/archive']));
  const reads: string[] = [],
    writes: string[] = [];
  try {
    await store.initialize(context);
    store.browserPreferences = {
      async get(key, fallback) {
        reads.push(key);
        return preferences.get(key) ?? fallback;
      },
      async put(key, value) {
        writes.push(key);
        preferences.set(key, value);
      },
      async flush() {},
      async delete() {},
    };
    await store.chooseTarget('server-a', 'local');
    store.toggleWorkspacePin('/archive');
    await store.pinWriteTask;
    assert.deepEqual(store.workspacePins, ['/archive']);
    assert.ok(reads.every((key) => !key.includes('workspace-bottom')));
    assert.ok(writes.every((key) => !key.includes('workspace-bottom')));
    for (const key of legacyKeys) assert.equal(preferences.get(key), JSON.stringify(['/archive']));
    assert.equal('workspaceBottom' in store, false);
    assert.equal('workspaceBottomTrees' in store, false);
  } finally {
    store.dispose();
  }
});

test('Harmony continues opening sessions when pin storage cannot be read or written', async () => {
  const { store, context } = mockedStore();
  try {
    await store.initialize(context);
    store.browserPreferences = {
      async get() {
        throw new Error('disk unavailable');
      },
      async put() {
        throw new Error('disk unavailable');
      },
      async flush() {},
      async delete() {},
    };
    await store.chooseTarget('server-a', 'local');
    assert.ok(store.boot);
    assert.deepEqual(store.workspacePins, []);
    store.toggleWorkspacePin('/work/a');
    await store.pinWriteTask;
    assert.deepEqual(store.workspacePins, ['/work/a']);
    assert.match(store.notice, /未能保存/);
  } finally {
    store.dispose();
  }
});

test('Harmony upgrades an authenticated legacy login in place and follows its merged client ID', async () => {
  const { store, responses, calls, context } = mockedStore();
  let device = connectedBootstrap().device;
  responses.bootstrap = async () => ({ ...connectedBootstrap(), device });
  responses.identify = async () => {
    device = { ...device, id: 'same-installation', clientType: 'harmony', authorizationCount: 2 };
    return device;
  };
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    await tick();
    assert.equal(store.boot?.device.id, 'same-installation');
    assert.equal(store.boot?.device.authorizationCount, 2);
    assert.equal(store.api?.cookie, `codex_phone=${token}`);
    assert.deepEqual(calls.identify, [
      { origin: 'https://example.com', cookie: `codex_phone=${token}`, key: installationKey },
    ]);
    assert.deepEqual(calls.pair, []);
    assert.deepEqual(calls.cleared, []);
  } finally {
    store.dispose();
  }
});

test('Harmony sends no installation identity before authenticated bootstrap succeeds', async () => {
  const { store, responses, calls, context, unauthorized } = mockedStore();
  responses.bootstrap = async () => {
    throw unauthorized();
  };
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    assert.equal(calls.identify.length, 0);
    assert.equal(calls.pair.length, 0);
    assert.equal(store.boot, undefined);
    assert.deepEqual(calls.cleared, ['https://example.com']);
  } finally {
    store.dispose();
  }
});

test('Harmony skips missing identity APIs and preserves an authenticated login on identity or secure storage failures', async () => {
  for (const failure of [404, 401, 500, 'vault']) {
    const { store, responses, calls, context, gatewayError } = mockedStore();
    if (failure === 'vault')
      responses.clientKey = async () => {
        throw new Error('安全存储不可用');
      };
    else
      responses.identify = async () => {
        throw gatewayError(failure as number);
      };
    try {
      await store.initialize(context);
      await store.chooseTarget('server-a', 'local');
      await tick();
      assert.equal(store.boot?.device.id, 'phone', String(failure));
      assert.equal(store.api?.cookie, `codex_phone=${token}`, String(failure));
      assert.deepEqual(calls.cleared, [], String(failure));
      if (failure === 404) {
        assert.equal(store.notice, '');
        assert.equal(calls.identify.length, 1);
      } else {
        assert.match(store.notice, /已有登录仍可使用/);
        responses.clientKey = async () => installationKey;
        responses.identify = async () => connectedBootstrap().device;
        await store.refresh();
        await tick();
        assert.equal(store.notice, '');
      }
    } finally {
      store.dispose();
    }
  }
});

test('Harmony re-pairing uses only the selected origin cookie and reports secure storage failures', async () => {
  for (const origin of ['https://example.com', 'https://other.example']) {
    const { store, responses, calls } = mockedStore();
    responses.save = async () => {
      throw new Error('登录凭据保存失败，重启后需重新配对。');
    };
    store.endpoint = origin;
    store.pairToken = token;
    store.deviceName = 'Mate 90 Pro Max';
    try {
      await store.pair();
      assert.deepEqual(calls.pair, [
        {
          origin,
          cookie: origin === 'https://example.com' ? `codex_phone=${token}` : '',
          key: installationKey,
          token,
          name: 'Mate 90 Pro Max',
        },
      ]);
      assert.match(store.error, /保存失败/);
      assert.equal(store.boot, undefined);
      assert.equal(store.api, undefined);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony ignores identity results after logout and never uses client type or recent-use labels as online presence', async () => {
  const { store, responses, context, calls } = mockedStore();
  const pending = deferred<Device>();
  responses.identify = async () => pending.promise;
  try {
    const initializing = store
      .initialize(context)
      .then(() => store.chooseTarget('server-a', 'local'));
    await tick();
    assert.equal(calls.identify.length, 1);
    await store.forget();
    pending.resolve({ ...connectedBootstrap().device, id: 'late-client' });
    await initializing;
    assert.equal(store.boot, undefined);
    assert.equal(store.api, undefined);
    assert.equal(store.live, false);
  } finally {
    store.dispose();
  }
  const theme = nativeModule<{
    clientTypeLabel(type?: string): string;
    lastUsedLabel(time?: number): string;
  }>('components/Theme');
  assert.equal(theme.clientTypeLabel('harmony'), 'HarmonyOS App');
  assert.equal(theme.clientTypeLabel('browser'), '浏览器');
  assert.equal(theme.clientTypeLabel(undefined), '旧版授权');
  assert.equal(theme.lastUsedLabel(undefined), '最近使用未知');
  assert.equal(theme.lastUsedLabel(0), '最近使用未知');
  assert.equal(theme.lastUsedLabel(Number.NaN), '最近使用未知');
  assert.match(theme.lastUsedLabel(1780000000000), /^最近使用 · /);
});

test('Harmony native store ignores late list and thread replies after the user changes directory or session', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  try {
    const oldList = deferred<ThreadPageResult>();
    const newThread = { ...snapshot('new', 1).thread, id: 'new', cwd: '/new' };
    responses.threads = async (_search, cwd) =>
      cwd === '/new' ? { data: [newThread], nextCursor: null } : oldList.promise;
    store.mode = 'all';
    store.search = 'old';
    const previous = store.loadList();
    store.selectWorkspace('/new');
    clearTimeout(store.searchTimer);
    await store.loadList();
    oldList.resolve({ data: [snapshot('old', 1).thread], nextCursor: 'old-page' });
    await previous;
    assert.equal(store.threads[0].id, 'new');
    assert.equal(store.workspace, '/new');
    const oldSnapshot = deferred<string>();
    responses.command = async (_method, params) => {
      const id = (JSON.parse(params) as { threadId: string }).threadId;
      if (id === 'old') return oldSnapshot.promise;
      const fresh = snapshot('latest', 1);
      fresh.thread.id = id;
      return JSON.stringify(fresh);
    };
    const oldChoice = store.chooseThread('old');
    await tick();
    await store.chooseThread('new');
    const stale = snapshot('stale', 1);
    stale.thread.id = 'old';
    oldSnapshot.resolve(JSON.stringify(stale));
    await oldChoice;
    assert.equal(store.snapshot?.thread.id, 'new');
    assert.equal(store.snapshot?.items[0].text, 'latest');
  } finally {
    store.dispose();
  }
});

test('Harmony opens read-only history, refreshes without requesting a writer and preserves drafts and attachments', async () => {
  const { store, responses, preferences, calls, activate } = mockedStore();
  activate();
  const commands: { method: string; params: object }[] = [];
  let reads = 0;
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) as object });
    return JSON.stringify({ ...snapshot(`history ${++reads}`, reads), readOnly: true });
  };
  store.selected = 'thread';
  store.draft = 'keep this draft';
  const attachment = {
    id: 'image',
    url: '/api/v1/uploads/image.png',
    name: 'image',
    localUri: 'file:///image.png',
  };
  store.attachments = [attachment];
  try {
    await store.chooseThread('thread');
    assert.equal(store.readOnly, true);
    assert.equal(store.snapshot?.items[0].text, 'history 1');
    store.snapshot!.thread.activeTurnId = 'turn';
    const settings = { model: 'original', effort: 'high', mode: 'default' as const };
    store.settings = settings;
    await store.send();
    await store.interrupt();
    await store.answerRequest('request', 'accept', []);
    await store.pickImages();
    store.removeAttachment('image');
    store.setDraft('replace draft');
    store.setModel('other');
    store.setEffort('low');
    store.setSessionMode('plan');
    assert.equal(calls.imageSelections, 0);
    assert.equal(store.error, '');
    assert.equal(store.draft, 'keep this draft');
    assert.deepEqual(store.attachments, [attachment]);
    assert.deepEqual(store.settings, settings);
    assert.equal(preferences.get('https://example.com|local|thread'), 'keep this draft');
    await store.refresh();
    assert.equal(store.snapshot?.items[0].text, 'history 2');
    assert.equal(store.readOnly, true);
    assert.deepEqual(commands, [
      { method: 'thread.subscribe', params: { threadId: 'thread' } },
      {
        method: 'thread.subscribe',
        params: { threadId: 'thread', history: historyCursor(snapshot('history 1', 1).items) },
      },
    ]);
  } finally {
    store.dispose();
  }
});

test('Harmony restores editing only through an explicit request and ignores stale refresh or history access flags', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = { ...snapshot('read-only history', 1), nextCursor: 'older', readOnly: true };
  store.draft = 'preserved on restore';
  const staleRefresh = deferred<string>();
  const stalePage = deferred<ThreadSnapshot>();
  const retry = deferred<string>();
  const refreshStarted = deferred<void>();
  const commands: { threadId: string; retryWrite?: boolean }[] = [];
  let pageReads = 0;
  responses.command = async (_method, params) => {
    const parsed = JSON.parse(params) as { threadId: string; retryWrite?: boolean };
    commands.push(parsed);
    if (parsed.retryWrite) return retry.promise;
    refreshStarted.resolve();
    return staleRefresh.promise;
  };
  responses.snapshot = async () => {
    pageReads++;
    return stalePage.promise;
  };
  try {
    const refresh = store.refresh();
    await refreshStarted.promise;
    const older = store.loadOlder();
    const recovering = store.tryResumeEditing();
    assert.equal(store.retryingWrite, true);
    await store.tryResumeEditing();
    retry.resolve(
      JSON.stringify({ ...snapshot('editable history', 3), nextCursor: 'older', readOnly: false }),
    );
    await recovering;
    assert.equal(store.readOnly, false);
    assert.equal(store.retryingWrite, false);
    assert.equal(store.draft, 'preserved on restore');
    staleRefresh.resolve(JSON.stringify({ ...snapshot('stale history', 2), readOnly: true }));
    await refresh;
    assert.equal(store.snapshot?.items[0].text, 'editable history');
    assert.equal(store.readOnly, false);
    const page = { ...snapshot('older', 1), readOnly: true };
    page.items[0].id = 'older-message';
    stalePage.resolve(page);
    await older;
    assert.equal(store.readOnly, false);
    assert.deepEqual(
      store.snapshot?.items.map((item) => item.text),
      ['editable history'],
      'an earlier connection generation cannot merge a late history response',
    );
    await store.loadOlder();
    assert.equal(
      pageReads,
      2,
      'the same page remains available for a fresh read after writer recovery',
    );
    assert.equal(store.readOnly, false);
    assert.deepEqual(
      store.snapshot?.items.map((item) => item.text),
      ['older', 'editable history'],
    );
    assert.deepEqual(commands, [{ threadId: 'thread' }, { threadId: 'thread', retryWrite: true }]);
  } finally {
    store.dispose();
  }
});

test('Harmony failed editing recovery stays read-only without retrying a writer request automatically', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.selected = 'thread';
  store.snapshot = { ...snapshot('history', 1), readOnly: true };
  store.draft = 'preserved after failure';
  let attempts = 0;
  responses.command = async () => {
    attempts++;
    throw new Error(emptyRolloutError);
  };
  try {
    await store.tryResumeEditing();
    assert.equal(attempts, 1);
    assert.equal(store.readOnly, true);
    assert.equal(store.retryingWrite, false);
    assert.equal(store.draft, 'preserved after failure');
    assert.equal(store.error, emptyRolloutError);
  } finally {
    store.dispose();
  }
});

test('Harmony stops image selection before reading or uploading when the session becomes read-only', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.selected = 'thread';
  store.snapshot = snapshot('history', 1);
  const selection = deferred<{ photoUris: string[] }>();
  responses.photoSelection = async () => selection.promise;
  try {
    const choosing = store.pickImages();
    assert.equal(calls.imageSelections, 1);
    store.snapshot = { ...store.snapshot, readOnly: true };
    selection.resolve({ photoUris: ['file:///new-image.png'] });
    await choosing;
    assert.equal(store.error, '');
    assert.deepEqual(store.attachments, []);
    assert.equal(store.uploading, false);
  } finally {
    store.dispose();
  }
});

test('Harmony native store can restore a saved login after the first offline bootstrap fails', async () => {
  const { store, responses, context } = mockedStore();
  let bootstraps = 0;
  responses.bootstrap = async () => {
    bootstraps++;
    if (bootstraps === 1) throw new Error('离线');
    return connectedBootstrap();
  };
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    assert.equal(store.checked, true);
    assert.equal(store.boot, undefined);
    await store.refresh();
    await tick();
    await store.refresh();
    const recovered = store.boot as Bootstrap | undefined;
    assert.equal(recovered?.device.id, 'phone');
    assert.equal(store.live, true);
    assert.ok(bootstraps >= 2 && bootstraps <= 5);
  } finally {
    store.dispose();
  }
});

test('Harmony a late browser list failure cannot add a connection banner to an opened conversation', async () => {
  const { store, responses, activate, gatewayError } = mockedStore();
  activate();
  store.mode = 'all';
  const complete = deferred<ThreadPageResult>();
  responses.indexedThreads = async () => ({
    data: [snapshot('preview', 1).thread],
    nextCursor: null,
  });
  responses.threads = () => complete.promise;
  const reading = store.loadList();
  try {
    await tick();
    assert.equal(store.threads.length, 1, 'An index preview allows entering the conversation');
    await store.chooseThread('thread');
    assert.equal(store.screen, 'chat');
    assert.equal(store.ready, true);
    const offline = gatewayError(0);
    offline.message = '无法连接电脑，请检查网关地址、局域网或 Tailscale 连接。';
    complete.reject(offline);
    await reading;
    assert.equal(store.error, '', 'A browser-only failure must not become a chat connection error');
    assert.equal(store.ready, true);
    assert.equal(store.snapshot?.thread.id, 'thread');
  } finally {
    complete.resolve({ data: [], nextCursor: null });
    await reading;
    store.dispose();
  }
});

test('Harmony foreground conversation sync does not wait for an older directory or model refresh', async () => {
  for (const stalled of ['directory', 'models']) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.mode = 'all';
    const directory = deferred<ThreadPageResult>();
    const models = deferred<{ data: object[] }>();
    responses.indexedThreads = async () => ({
      data: [snapshot('preview', 1).thread],
      nextCursor: null,
    });
    if (stalled === 'directory') responses.threads = () => directory.promise;
    else responses.models = () => models.promise;
    let snapshots = 0;
    responses.command = async () => JSON.stringify(snapshot(`snapshot ${++snapshots}`, snapshots));
    const oldRefresh = store.refresh();
    let oldFinished = false;
    void oldRefresh.then(() => {
      oldFinished = true;
    });
    try {
      await tick();
      await store.chooseThread('thread');
      const initialSnapshots = snapshots;
      assert.ok(initialSnapshots > 0);
      assert.equal(oldFinished, false);
      store.background();
      store.onForeground();
      await tick();
      await tick();
      assert.ok(
        snapshots > initialSnapshots,
        `A pending ${stalled} refresh must not block current chat recovery`,
      );
      assert.equal(store.snapshot?.items[0].text, `snapshot ${snapshots}`);
      assert.equal(store.ready, true);
      assert.equal(
        oldFinished,
        false,
        'Chat must recover before the old catalog request completes',
      );
    } finally {
      directory.resolve({ data: [], nextCursor: null });
      models.resolve({ data: [] });
      await oldRefresh;
      await tick();
      store.dispose();
    }
  }
});

test('Harmony delayed browser refresh failures isolate page errors without hiding current authentication failures', async () => {
  for (const failedRead of ['bootstrap', 'models']) {
    for (const status of [0, 401]) {
      for (const changeMachine of [false, true]) {
        const { store, responses, context, savedSessions, gatewayError, calls } = mockedStore();
        savedSessions.set('https://other.example', {
          origin: 'https://other.example',
          cookie: `codex_phone=${token}`,
          deviceName: '手机',
        });
        const bootstrap = deferred<Bootstrap>();
        const models = deferred<{ data: object[] }>();
        let refreshing: Promise<void> | undefined;
        let reads = 0;
        try {
          await store.initialize(context);
          await store.chooseTarget('server-a', 'local');
          await tick();
          if (failedRead === 'bootstrap') {
            responses.bootstrap = () => {
              reads++;
              return bootstrap.promise;
            };
          } else {
            responses.models = () => {
              reads++;
              return models.promise;
            };
          }
          refreshing = store.refresh();
          await tick();
          assert.equal(reads, 1);
          await store.chooseThread('thread');
          if (changeMachine) {
            responses.bootstrap = async () => connectedBootstrap();
            responses.models = async () => ({ data: [] });
            await store.chooseTarget('server-1', 'local');
            await store.chooseThread('thread');
          }
          if (failedRead === 'bootstrap') bootstrap.reject(gatewayError(status));
          else models.reject(gatewayError(status));
          await refreshing;
          await tick();
          if (status === 401 && !changeMachine) {
            assert.deepEqual(
              calls.cleared,
              ['https://example.com'],
              `${failedRead}: current authentication failure remains actionable after entering chat`,
            );
            assert.equal(store.api, undefined);
            assert.equal(store.screen, 'servers');
            assert.match(store.error, /登录已失效/);
          } else {
            assert.deepEqual(
              calls.cleared,
              [],
              `${failedRead}: unrelated or obsolete refresh failures must not revoke the current login`,
            );
            assert.equal(store.activeServerId, changeMachine ? 'server-1' : 'server-a');
            assert.equal(store.error, '');
            assert.equal(store.ready, true);
          }
        } finally {
          bootstrap.resolve(connectedBootstrap());
          models.resolve({ data: [] });
          await refreshing;
          store.dispose();
        }
      }
    }
  }
});

test('Harmony notification background models cannot leave a persistent connection banner in healthy chat', async () => {
  const { store, responses, context, captureNotification, gatewayError } = mockedStore();
  const models = deferred<{ data: object[] }>();
  try {
    await store.initialize(context);
    responses.models = () => models.promise;
    captureNotification('server-a', 'local', 'thread');
    await store.openNotification();
    assert.equal(store.screen, 'chat');
    assert.equal(store.ready, true);
    models.reject(gatewayError(0));
    await tick();
    assert.equal(
      store.error,
      '',
      'Optional model discovery must not report the chat as disconnected',
    );
    store.background();
    store.onForeground();
    await tick();
    await store.refresh();
    assert.equal(store.error, '');
    assert.equal(store.ready, true);
  } finally {
    models.resolve({ data: [] });
    store.dispose();
  }
});

test('Harmony a settings device read cannot add a late connection banner after opening chat', async () => {
  const { store, responses, activate, gatewayError } = mockedStore();
  activate();
  store.screen = 'settings';
  const devices = deferred<{ data: Device[] }>();
  responses.devices = () => devices.promise;
  const reading = store.loadDevices();
  try {
    await store.chooseThread('thread');
    devices.reject(gatewayError(0));
    await reading;
    assert.equal(store.screen, 'chat');
    assert.equal(store.error, '');
    assert.equal(store.ready, true);
  } finally {
    devices.resolve({ data: [] });
    await reading;
    store.dispose();
  }
});

test('Harmony an active background model authorization failure still expires the current login', async () => {
  const { store, responses, context, captureNotification, unauthorized, calls, savedSessions } =
    mockedStore();
  const models = deferred<{ data: object[] }>();
  try {
    await store.initialize(context);
    responses.models = () => models.promise;
    captureNotification('server-a', 'local', 'thread');
    await store.openNotification();
    assert.equal(store.ready, true);
    models.reject(unauthorized());
    await tick();
    await tick();
    assert.deepEqual(calls.cleared, ['https://example.com']);
    assert.equal(savedSessions.has('https://example.com'), false);
    assert.equal(store.api, undefined);
    assert.equal(store.screen, 'servers');
    assert.match(store.error, /登录已失效/);
  } finally {
    models.resolve({ data: [] });
    store.dispose();
  }
});

test('Harmony late catalog authentication failures expire only the API that is still current', async () => {
  for (const failedRead of ['complete', 'preview']) {
    for (const changeMachine of [false, true]) {
      const { store, responses, context, savedSessions, unauthorized, calls } = mockedStore();
      savedSessions.set('https://other.example', {
        origin: 'https://other.example',
        cookie: `codex_phone=${token}`,
        deviceName: '手机',
      });
      const complete = deferred<ThreadPageResult>();
      const preview = deferred<ThreadPageResult>();
      let reading: Promise<void> | undefined;
      try {
        await store.initialize(context);
        await store.chooseTarget('server-a', 'local');
        store.mode = 'all';
        store.threads = [snapshot('cached conversation', 1).thread];
        responses.threads = () => complete.promise;
        responses.indexedThreads = () => preview.promise;
        reading = store.loadList();
        await tick();
        await store.chooseThread('thread');
        if (changeMachine) {
          await store.chooseTarget('server-1', 'local');
          await store.chooseThread('thread');
        }
        if (failedRead === 'complete') {
          preview.resolve({ data: [], nextCursor: null });
          complete.reject(unauthorized());
        } else {
          complete.resolve({ data: [], nextCursor: null });
          await reading;
          preview.reject(unauthorized());
        }
        await reading;
        await tick();
        await tick();
        if (changeMachine) {
          assert.deepEqual(
            calls.cleared,
            [],
            `${failedRead}: an old machine must not revoke the current login`,
          );
          assert.equal(store.activeServerId, 'server-1');
          assert.equal(store.ready, true);
          assert.equal(store.error, '');
        } else {
          assert.deepEqual(
            calls.cleared,
            ['https://example.com'],
            `${failedRead}: a current API 401 must not be hidden by navigation`,
          );
          assert.equal(store.api, undefined);
          assert.equal(store.screen, 'servers');
          assert.match(store.error, /登录已失效/);
        }
      } finally {
        complete.resolve({ data: [], nextCursor: null });
        preview.resolve({ data: [], nextCursor: null });
        await reading;
        store.dispose();
      }
    }
  }
});

test('Harmony foreground resume retries a warming network once and coalesces duplicate lifecycle callbacks', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate, gatewayError, liveReadError, calls } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('cached history', 1);
  store.draft = 'keep my unsent draft';
  store.notice = 'Earlier send has an uncertain result';
  const oldClient = store.client;
  let attempts = 0;
  const methods: string[] = [];
  responses.bootstrap = async () => {
    if (++attempts === 1) throw gatewayError(0);
    return connectedBootstrap();
  };
  responses.command = async (method) => {
    methods.push(method);
    if (!attempts) throw liveReadError();
    return JSON.stringify(snapshot('recovered history', 2));
  };
  responses.snapshot = async () => {
    if (!attempts) throw gatewayError(0);
    return snapshot('recovered history', 2);
  };
  try {
    store.background();
    store.onForeground();
    store.onForeground();
    await tick();
    assert.equal(store.error, '', 'A transient network failure must not become a top banner');
    assert.equal(attempts, 1, 'One real foreground transition starts one recovery probe');
    assert.equal(store.syncing, true);
    assert.equal(store.ready, false);
    context.mock.timers.tick(500);
    await tick();
    await tick();
    assert.equal(
      calls.bootstrap.filter((call) => call.timeoutMs === 5000 && !call.includeProjects).length,
      2,
    );
    assert.notEqual(store.client, oldClient, 'Resume replaces a potentially suspended socket');
    assert.equal(store.snapshot?.items[0].text, 'recovered history');
    assert.equal(store.error, '');
    assert.equal(store.syncFailed, false);
    assert.equal(store.ready, true);
    assert.equal(store.draft, 'keep my unsent draft');
    assert.equal(store.notice, 'Earlier send has an uncertain result');
    assert.ok(methods.length > 0);
    assert.ok(
      methods.every((method) => method === 'thread.subscribe'),
      'Recovery never replays mutations',
    );
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony foreground resume reports persistent network failure only after its bounded retries', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate, gatewayError, calls } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('cached history', 1);
  const unavailable = gatewayError(0);
  unavailable.message = 'The selected computer remains unavailable';
  responses.bootstrap = async () => {
    throw unavailable;
  };
  try {
    store.background();
    store.onForeground();
    await tick();
    assert.equal(store.error, '');
    context.mock.timers.tick(500);
    await tick();
    assert.equal(store.error, '');
    context.mock.timers.tick(1000);
    await tick();
    assert.equal(calls.bootstrap.length, 3);
    assert.ok(calls.bootstrap.every((call) => call.timeoutMs === 5000 && !call.includeProjects));
    assert.equal(store.error, unavailable.message);
    assert.equal(store.syncFailed, true);
    assert.equal(store.syncing, false);
    assert.equal(store.ready, false);
    assert.equal(store.snapshot?.items[0].text, 'cached history');
    context.mock.timers.tick(20000);
    await tick();
    assert.equal(calls.bootstrap.length, 3, 'Recovery retries remain bounded');
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony foreground resume handles current authentication and non-network failures without retrying them', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const status of [401, 403]) {
      const { store, responses, activate, gatewayError, calls } = mockedStore();
      activate();
      store.screen = 'chat';
      store.selected = 'thread';
      store.snapshot = snapshot('cached history', 1);
      const failure = gatewayError(status);
      responses.bootstrap = async () => {
        throw failure;
      };
      try {
        store.background();
        store.onForeground();
        await tick();
        await tick();
        assert.equal(calls.bootstrap.length, 1);
        if (status === 401) {
          assert.deepEqual(calls.cleared, ['https://example.com']);
          assert.equal(store.api, undefined);
          assert.equal(store.screen, 'servers');
          assert.match(store.error, /登录已失效/);
        } else {
          assert.equal(store.error, failure.message);
          assert.notEqual(store.api, undefined);
          assert.deepEqual(calls.cleared, []);
        }
        context.mock.timers.tick(2000);
        await tick();
        assert.equal(calls.bootstrap.length, 1);
      } finally {
        store.dispose();
      }
    }
  } finally {
    context.mock.timers.reset();
  }
});

test('Harmony foreground resume preserves an unrelated operation error and uncertain outcome notice', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate, gatewayError } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('cached history', 1);
  store.error = 'An explicit approval was rejected';
  store.notice = 'An earlier send has an uncertain result';
  let attempts = 0;
  responses.bootstrap = async () => {
    if (++attempts === 1) throw gatewayError(0);
    return connectedBootstrap();
  };
  try {
    store.background();
    store.onForeground();
    await tick();
    assert.equal(store.error, 'An explicit approval was rejected');
    context.mock.timers.tick(500);
    await tick();
    await tick();
    assert.equal(store.ready, true);
    assert.equal(store.error, 'An explicit approval was rejected');
    assert.equal(store.notice, 'An earlier send has an uncertain result');
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony foreground resume ignores old bootstrap and catalog network failures after fresh recovery', async () => {
  for (const stage of ['bootstrap', 'catalog']) {
    const { store, responses, activate, gatewayError } = mockedStore();
    activate();
    store.mode = 'all';
    store.live = stage !== 'bootstrap';
    const oldBootstrap = deferred<Bootstrap>();
    const oldCatalog = deferred<ThreadPageResult>();
    let bootstrapReads = 0;
    let catalogReads = 0;
    const current = { ...snapshot('fresh catalog', 2).thread, title: 'Current list' };
    responses.bootstrap = () =>
      stage === 'bootstrap' && ++bootstrapReads === 1
        ? oldBootstrap.promise
        : Promise.resolve(connectedBootstrap());
    responses.threads = () =>
      stage === 'catalog' && ++catalogReads === 1
        ? oldCatalog.promise
        : Promise.resolve({ data: [current], nextCursor: null });
    const oldRefresh = store.refresh();
    try {
      await tick();
      store.background();
      store.onForeground();
      await tick();
      await tick();
      assert.equal(
        store.threads[0]?.title,
        'Current list',
        `${stage}: old reads must not block recovery`,
      );
      if (stage === 'bootstrap') oldBootstrap.reject(gatewayError(0));
      else oldCatalog.reject(gatewayError(0));
      await oldRefresh;
      await tick();
      assert.equal(
        store.error,
        '',
        `${stage}: obsolete network errors must not poison the new connection`,
      );
      assert.equal(store.threads[0]?.title, 'Current list');
      assert.equal(store.ready, true);
    } finally {
      oldBootstrap.resolve(connectedBootstrap());
      oldCatalog.resolve({ data: [], nextCursor: null });
      await oldRefresh;
      store.dispose();
    }
  }
});

test('Harmony foreground resume clears a recovered catalog error without clearing another operation error', async () => {
  const { store, responses, activate, gatewayError } = mockedStore();
  activate();
  store.mode = 'all';
  const unavailable = gatewayError(0);
  unavailable.message = 'The session catalog was temporarily unavailable';
  responses.threads = async () => {
    throw unavailable;
  };
  try {
    await store.loadList();
    assert.equal(store.error, unavailable.message);
    const thread = { ...snapshot('current list', 2).thread, title: 'Current list' };
    responses.threads = async () => ({ data: [thread], nextCursor: null });
    store.background();
    store.onForeground();
    await tick();
    await tick();
    assert.equal(store.threads[0]?.title, 'Current list');
    assert.equal(store.error, '');
    store.error = 'An unrelated explicit operation failed';
    store.background();
    store.onForeground();
    await tick();
    await tick();
    assert.equal(store.error, 'An unrelated explicit operation failed');
  } finally {
    store.dispose();
  }
});

test('Harmony foreground resume cancels scheduled retries when the user backgrounds or leaves the target', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const leave of ['background', 'servers']) {
      const { store, responses, activate, gatewayError, calls } = mockedStore();
      activate();
      store.screen = 'chat';
      store.selected = 'thread';
      store.snapshot = snapshot('cached history', 1);
      responses.bootstrap = async () => {
        throw gatewayError(0);
      };
      try {
        store.background();
        store.onForeground();
        await tick();
        if (leave === 'background') store.background();
        else await store.showServers();
        context.mock.timers.tick(2000);
        await tick();
        assert.equal(calls.bootstrap.length, 1, leave);
        assert.equal(store.error, '', leave);
      } finally {
        store.dispose();
      }
    }
  } finally {
    context.mock.timers.reset();
  }
});

test('Harmony foreground resume cancels old search and workspace timers before preflight recovery', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate, gatewayError, calls } = mockedStore();
  activate();
  const firstProbe = deferred<Bootstrap>();
  const secondProbe = deferred<Bootstrap>();
  let probes = 0;
  responses.bootstrap = () => (++probes === 1 ? firstProbe.promise : secondProbe.promise);
  responses.workspaces = async () => {
    throw gatewayError(0);
  };
  const changed = (seq: number): EventEnvelope => ({
    type: 'event',
    epoch: 'epoch',
    seq,
    event: { type: 'thread.changed', thread: snapshot(`activity ${seq}`, seq).thread },
  });
  try {
    store.mode = 'all';
    store.setSearch('pending search');
    store.mode = 'workspaces';
    store.search = '';
    store.receive(changed(1));
    store.background();
    store.receive(changed(2));
    store.onForeground();
    await tick();
    context.mock.timers.tick(1500);
    await tick();
    assert.equal(calls.workspaceReads.length, 0);
    assert.equal(calls.threadReads.length, 0);
    assert.equal(store.error, '');
    firstProbe.reject(gatewayError(0));
    await tick();
    context.mock.timers.tick(500);
    await tick();
    assert.equal(probes, 2);
    context.mock.timers.tick(1500);
    await tick();
    assert.equal(
      calls.workspaceReads.length,
      0,
      'Old and background timers cannot bypass preflight',
    );
    assert.equal(calls.threadReads.length, 0);
    assert.equal(store.error, '');
  } finally {
    responses.workspaces = async () => ({ data: [] });
    firstProbe.resolve(connectedBootstrap());
    secondProbe.resolve(connectedBootstrap());
    await tick();
    await tick();
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony foreground resume retries a transient snapshot or catalog failure after successful preflight', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const stage of ['snapshot', 'catalog']) {
      const { store, responses, activate, gatewayError } = mockedStore();
      activate();
      store.mode = 'all';
      if (stage === 'snapshot') {
        store.screen = 'chat';
        store.selected = 'thread';
        store.snapshot = snapshot('cached history', 1);
      }
      let rounds = 0;
      responses.bootstrap = async (timeoutMs) => {
        if (timeoutMs === 5000) rounds++;
        return connectedBootstrap();
      };
      const recovered = snapshot('fresh recovery', 4);
      const failed = gatewayError(0);
      failed.message = 'Read connection is still waking up';
      responses.command = async () => {
        if (rounds === 1) throw failed;
        return JSON.stringify(recovered);
      };
      responses.snapshot = async () => {
        if (rounds === 1) throw failed;
        return recovered;
      };
      responses.threads = async () => {
        if (rounds === 1) throw failed;
        return { data: [recovered.thread], nextCursor: null };
      };
      try {
        store.background();
        store.onForeground();
        await tick();
        await tick();
        assert.equal(rounds, 1, stage);
        assert.equal(
          store.error,
          '',
          `${stage}: preflight success must not end recovery too early`,
        );
        assert.equal(store.syncFailed, false, stage);
        if (stage === 'snapshot') assert.equal(store.syncing, true);
        context.mock.timers.tick(500);
        await tick();
        await tick();
        assert.equal(rounds, 2, stage);
        assert.equal(store.error, '', stage);
        assert.equal(store.syncFailed, false, stage);
        assert.equal(store.ready, true, stage);
        if (stage === 'snapshot') assert.equal(store.snapshot?.items[0].text, 'fresh recovery');
        else assert.deepEqual(store.threads, [recovered.thread]);
      } finally {
        store.dispose();
      }
    }
  } finally {
    context.mock.timers.reset();
  }
});

test('Harmony foreground resume bounds persistent snapshot and catalog failures after successful preflight', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const stage of ['snapshot', 'catalog']) {
      const { store, responses, activate, gatewayError } = mockedStore();
      activate();
      store.mode = 'all';
      if (stage === 'snapshot') {
        store.screen = 'chat';
        store.selected = 'thread';
        store.snapshot = snapshot('cached history', 1);
      }
      let rounds = 0;
      responses.bootstrap = async (timeoutMs) => {
        if (timeoutMs === 5000) rounds++;
        return connectedBootstrap();
      };
      const failed = gatewayError(0);
      failed.message = `Persistent ${stage} connection failure`;
      responses.command = async () => {
        throw failed;
      };
      responses.snapshot = async () => {
        throw failed;
      };
      responses.threads = async () => {
        throw failed;
      };
      try {
        store.background();
        store.onForeground();
        await tick();
        await tick();
        assert.equal(store.error, '', stage);
        context.mock.timers.tick(500);
        await tick();
        await tick();
        assert.equal(store.error, '', stage);
        context.mock.timers.tick(1000);
        await tick();
        await tick();
        assert.equal(rounds, 3, stage);
        assert.equal(store.error, failed.message, stage);
        assert.equal(store.syncFailed, true, stage);
        assert.equal(store.syncing, false, stage);
        context.mock.timers.tick(20000);
        await tick();
        assert.equal(rounds, 3, `${stage}: failed reads must not start an unbounded recovery loop`);
      } finally {
        store.dispose();
      }
    }
  } finally {
    context.mock.timers.reset();
  }
});

test('Harmony foreground chat recovery clears only its failed synchronization banner', async () => {
  const { store, responses, activate, gatewayError } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('cached history', 1);
  const unavailable = gatewayError(0);
  unavailable.message = '当前会话电脑暂时无法连接';
  responses.command = async () => {
    throw unavailable;
  };
  try {
    await store.refresh();
    assert.equal(store.syncFailed, true);
    assert.equal(store.error, unavailable.message);
    store.notice = 'Earlier send has an uncertain result';
    responses.command = async () => JSON.stringify(snapshot('recovered history', 2));
    store.background();
    store.onForeground();
    await tick();
    await store.refresh();
    assert.equal(store.error, '');
    assert.equal(store.syncFailed, false);
    assert.equal(store.notice, 'Earlier send has an uncertain result');
    assert.equal(store.snapshot?.items[0].text, 'recovered history');
    store.error = 'An earlier explicit operation failed';
    store.background();
    store.onForeground();
    await tick();
    await store.refresh();
    assert.equal(store.error, 'An earlier explicit operation failed');
    assert.equal(store.notice, 'Earlier send has an uncertain result');
  } finally {
    store.dispose();
  }
});

test('Harmony chat refresh bypasses stalled catalogs and keeps command notices while synchronizing', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('old history', 1);
  store.draft = 'keep this unsent draft';
  store.notice = 'Earlier send has an uncertain result';
  const catalog = deferred<{ data: WorkspaceSummary[] }>();
  let lists = 0;
  let models = 0;
  const commands: string[] = [];
  store.api!.workspaces = (indexed) => {
    if (indexed) return Promise.resolve({ data: [] });
    lists++;
    return catalog.promise;
  };
  store.api!.models = async () => {
    models++;
    throw new Error('unrelated model catalog failure');
  };
  responses.command = async (method) => {
    commands.push(method);
    return JSON.stringify(snapshot('latest history', 2));
  };
  const refreshing = store.refresh();
  try {
    await tick();
    assert.equal(store.snapshot?.items[0].text, 'latest history');
    await refreshing;
    assert.deepEqual(commands, ['thread.subscribe']);
    assert.equal(lists, 0);
    assert.equal(models, 0);
    assert.equal(store.error, '');
    assert.equal(store.notice, 'Earlier send has an uncertain result');
    assert.equal(store.draft, 'keep this unsent draft');
    // Returning to the browser restores normal catalog/model refresh.
    store.api!.models = async () => {
      models++;
      return { data: [{ id: 'refreshed-model' }] };
    };
    store.backToThreads();
    await tick();
    assert.equal(lists, 1);
    catalog.resolve({ data: [] });
    await tick();
    assert.equal(models, 1);
    assert.deepEqual(store.models, [{ id: 'refreshed-model' }]);
  } finally {
    catalog.resolve({ data: [] });
    await refreshing;
    store.dispose();
  }
});

test('Harmony restores its live connection before a slow directory request completes', async () => {
  const { store, activate } = mockedStore();
  activate();
  store.client = undefined;
  store.live = false;
  const catalog = deferred<{ data: WorkspaceSummary[] }>();
  store.api!.workspaces = (indexed) => (indexed ? Promise.resolve({ data: [] }) : catalog.promise);
  const refreshing = store.refresh();
  try {
    await tick();
    assert.ok(store.client, 'The live client must exist while catalog work is still pending');
    assert.equal(store.live, true);
    catalog.resolve({ data: [] });
    await refreshing;
    await tick();
  } finally {
    catalog.resolve({ data: [] });
    await refreshing;
    store.dispose();
  }
});

test('Harmony returns to fresh catalogs even when the previous chat can no longer be subscribed', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'deleted-thread';
  store.snapshot = {
    ...snapshot('previous chat', 1),
    thread: { ...snapshot('', 1).thread, id: 'deleted-thread' },
  };
  let subscriptions = 0;
  let lists = 0;
  let models = 0;
  responses.command = async () => {
    subscriptions++;
    throw new Error('thread no longer exists');
  };
  store.api!.workspaces = async (indexed) => {
    if (indexed) return { data: [] };
    lists++;
    return { data: [] };
  };
  store.api!.models = async () => {
    models++;
    return { data: [{ id: 'current-model' }] };
  };
  try {
    store.backToThreads();
    await tick();
    assert.equal(store.screen, 'threads');
    assert.equal(store.selected, 'deleted-thread');
    assert.equal(subscriptions, 0, 'An inactive selection must not gate catalog refresh');
    assert.equal(lists, 1);
    assert.equal(models, 1);
    assert.deepEqual(store.models, [{ id: 'current-model' }]);
    assert.equal(store.error, '');
  } finally {
    store.dispose();
  }
});

test('Harmony queues a fresh chat snapshot when reconnect resync arrives during recovery', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('old history', 1);
  const subscription = deferred<string>();
  let bootstraps = 0;
  let reads = 0;
  responses.bootstrap = () => {
    bootstraps++;
    return Promise.resolve(connectedBootstrap());
  };
  responses.command = async () => {
    reads++;
    return reads === 1
      ? subscription.promise
      : JSON.stringify(snapshot(`recovered ${reads}`, reads));
  };
  const refreshing = store.refresh();
  try {
    await tick();
    void store.refresh();
    subscription.resolve(JSON.stringify(snapshot('recovered 1', 1)));
    await refreshing;
    await tick();
    assert.equal(bootstraps, 0, 'A live authenticated chat does not wait for bootstrap');
    assert.equal(reads, 2);
    assert.equal(store.snapshot?.items[0].text, 'recovered 2');
  } finally {
    subscription.resolve(JSON.stringify(snapshot('recovered 1', 1)));
    await refreshing;
    store.dispose();
  }
});

test('Harmony native store preserves a newer draft typed while send acknowledgement is pending', async () => {
  const { store, responses, preferences, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  responses.command = async (method) =>
    method === 'turn.send' ? pending.promise : JSON.stringify(snapshot('confirmed', 4));
  store.selected = 'thread';
  store.snapshot = snapshot('previous', 1);
  store.draft = 'submitted';
  try {
    const sending = store.send();
    assert.equal(store.sending, true);
    store.setDraft('new follow-up');
    pending.resolve('{"turnId":"turn"}');
    await sending;
    assert.equal(store.draft, 'new follow-up');
    assert.equal(preferences.get('https://example.com|local|thread'), 'new follow-up');
    assert.equal(store.sending, false);
  } finally {
    store.dispose();
  }
});

test('Harmony native store ignores device/history replies from a login that has already been replaced', async () => {
  for (const request of ['devices', 'history']) {
    for (const outcome of ['success', 'unauthorized']) {
      const { store, responses, activate, unauthorized } = mockedStore();
      activate();
      const pending = deferred<void>();
      responses.devices = async () => {
        await pending.promise;
        return { data: [{ id: 'old-device', name: '旧设备', createdAt: 0, expiresAt: 100 }] };
      };
      responses.snapshot = async () => {
        await pending.promise;
        return snapshot('old-history', 1);
      };
      store.selected = 'thread';
      store.snapshot = snapshot('old', 1);
      store.snapshot.nextCursor = 'older';
      try {
        const work = request === 'devices' ? store.loadDevices() : store.loadOlder();
        await store.forget();
        activate();
        store.boot!.device.id = 'new-device';
        store.snapshot = snapshot('new', 2);
        store.error = '';
        if (outcome === 'success') pending.resolve();
        else pending.reject(unauthorized());
        await work;
        assert.equal(store.boot?.device.id, 'new-device', `${request}/${outcome}`);
        assert.deepEqual(store.devices, [], `${request}/${outcome}`);
        assert.equal(store.snapshot?.items[0].text, 'new', `${request}/${outcome}`);
        assert.equal(store.error, '', `${request}/${outcome}`);
      } finally {
        store.dispose();
      }
    }
  }
});

test('Harmony stale mutation replies cannot refresh a replacement login or clear its in-flight action state', async () => {
  for (const operation of ['interrupt', 'answer', 'async-answer', 'revoke']) {
    for (const outcome of ['success', 'failure']) {
      const { store, responses, activate } = mockedStore();
      activate();
      const pending = deferred<void>();
      let subscriptions = 0;
      responses.command = async (method) => {
        if (method === 'thread.subscribe') {
          subscriptions++;
          return JSON.stringify(snapshot('response', 1));
        }
        await pending.promise;
        return '{}';
      };
      responses.revoke = async () => {
        await pending.promise;
      };
      store.selected = 'thread';
      store.snapshot = snapshot('old', 1);
      if (operation === 'answer') {
        store.screen = 'chat';
        store.snapshot.pendingRequests = [
          {
            id: 'request',
            threadId: 'thread',
            kind: 'command',
            title: 'Approve',
            detail: '',
            decisions: ['accept', 'decline'],
          },
        ];
      }
      if (operation === 'async-answer') store.snapshot = asyncQuestionSnapshot();
      store.snapshot.thread.activeTurnId = 'turn';
      try {
        const work =
          operation === 'interrupt'
            ? store.interrupt()
            : operation === 'answer'
              ? store.answerRequest('request', 'accept', [])
              : operation === 'async-answer'
                ? store.answerAsyncQuestions('message', asyncQuestionAnswers())
                : store.revokeDevice('phone');
        assert.equal(store.busy, true);
        await store.forget();
        assert.equal(store.busy, false);
        activate();
        store.selected = 'thread';
        store.boot!.device.id = 'new-device';
        store.busy = true;
        store.error = '';
        if (outcome === 'success') pending.resolve();
        else pending.reject(new Error('old operation failed'));
        await work;
        assert.equal(store.boot?.device.id, 'new-device', `${operation}/${outcome}`);
        assert.equal(store.busy, true, `${operation}/${outcome}`);
        assert.equal(subscriptions, 0, `${operation}/${outcome}`);
        assert.equal(store.error, '', `${operation}/${outcome}`);
      } finally {
        store.dispose();
      }
    }
  }
});

test('Harmony delayed draft reads cannot resurrect an old selection with the same thread ID after pairing changes', async () => {
  const { store, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  store.drafts!.get = async () => pending.promise;
  try {
    const choosing = store.chooseThread('same-thread-id');
    await tick();
    await store.forget();
    activate();
    store.selected = 'same-thread-id';
    store.draft = 'new-session-draft';
    store.snapshot = snapshot('new-session', 2);
    pending.resolve('old-session-draft');
    await choosing;
    assert.equal(store.draft, 'new-session-draft');
    assert.equal(store.snapshot?.items[0].text, 'new-session');
  } finally {
    store.dispose();
  }
});

const emptyRolloutError =
  'failed to read thread: thread-store internal error: failed to read session metadata /sessions/rollout-test.jsonl: rollout at /sessions/rollout-test.jsonl is empty';

test('Harmony retries only the fresh rollout subscription read and sends the user message exactly once', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const commands: string[] = [];
  let subscriptions = 0;
  responses.command = async (method) => {
    commands.push(method);
    if (method === 'turn.send') return '{"turnId":"turn"}';
    if (++subscriptions < 3) throw new Error(emptyRolloutError);
    return JSON.stringify(snapshot('real response', 4));
  };
  store.selected = 'thread';
  store.snapshot = snapshot('previous', 1);
  store.draft = 'send once';
  try {
    await store.send();
    assert.deepEqual(commands, [
      'turn.send',
      'thread.subscribe',
      'thread.subscribe',
      'thread.subscribe',
    ]);
    assert.equal(store.snapshot?.items[0].text, 'real response');
    assert.equal(store.error, '');
    assert.equal(store.draft, '');
  } finally {
    store.dispose();
  }
});

test('Harmony caps empty-rollout retries and distinguishes an acknowledged send from a failed synchronization', async () => {
  for (const readError of [emptyRolloutError, 'permission denied reading session']) {
    const { store, responses, activate } = mockedStore();
    activate();
    const commands: string[] = [];
    responses.command = async (method) => {
      commands.push(method);
      if (method === 'turn.send') return '{"turnId":"turn"}';
      throw new Error(readError);
    };
    store.selected = 'thread';
    store.snapshot = snapshot('previous', 1);
    store.draft = 'already acknowledged';
    try {
      await store.send();
      assert.equal(commands.filter((method) => method === 'turn.send').length, 1);
      assert.equal(
        commands.filter((method) => method === 'thread.subscribe').length,
        readError === emptyRolloutError ? 3 : 1,
      );
      assert.match(store.notice, /消息已提交.*同步.*不要重复发送/);
      assert.equal(store.error, '');
      assert.equal(store.draft, '');
    } finally {
      store.dispose();
    }
  }
});

test('Harmony abandons delayed subscribe retries when the selected session or login changes', async () => {
  for (const change of ['selection', 'login']) {
    const { store, responses, activate } = mockedStore();
    activate();
    const firstRead = deferred<void>();
    let oldReads = 0;
    let sends = 0;
    responses.command = async (method, params) => {
      if (method === 'turn.send') {
        sends++;
        return '{"turnId":"turn"}';
      }
      const id = (JSON.parse(params) as { threadId: string }).threadId;
      if (id === 'thread') {
        oldReads++;
        firstRead.resolve();
        throw new Error(emptyRolloutError);
      }
      const incoming = snapshot('new selection', 4);
      incoming.thread.id = id;
      return JSON.stringify(incoming);
    };
    store.selected = 'thread';
    store.snapshot = snapshot('previous', 1);
    store.draft = 'send once';
    try {
      const sending = store.send();
      await firstRead.promise;
      await tick();
      if (change === 'login') {
        await store.forget();
        activate();
      }
      await store.chooseThread('other-thread');
      await sending;
      assert.equal(oldReads, 1, change);
      assert.equal(sends, 1, change);
      assert.equal(store.snapshot?.thread.id, 'other-thread', change);
      assert.equal(store.snapshot?.items[0].text, 'new selection', change);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony stores more than two Servers in independent encrypted assets without evicting logins', async () => {
  const module = mockedVault();
  const vault = new module.SessionVault();
  const identity = await vault.clientKey();
  for (let index = 0; index < 5; index++) {
    await vault.saveProfile(
      new module.ServerProfile(
        `server-${index}`,
        `https://server-${index}.example`,
        `codex_phone=${token}`,
        'Mate 90 Pro Max',
        `电脑 ${index}`,
      ),
    );
  }
  assert.equal((await new module.SessionVault().list()).length, 5);
  assert.equal(
    module.queries.some((query) => !query.hasAlias && query.returnType === 1),
    true,
  );
  assert.equal(
    module.queries.every((query) => query.returnType !== 0 || query.hasAlias),
    true,
  );
  for (const [alias, value] of module.entries) {
    if (!alias.startsWith('codex-phone.server.')) continue;
    const secret = value.get('secret') as Uint8Array;
    assert.ok(secret.byteLength <= 1024);
    assert.match(new TextDecoder().decode(secret), /server-\d\.example/);
    for (const [tag, attribute] of value) {
      if (tag === 'secret' || !(attribute instanceof Uint8Array)) continue;
      assert.doesNotMatch(
        new TextDecoder().decode(attribute),
        /\.example|Mate 90|电脑|codex_phone=/,
      );
    }
  }
  await vault.clear('https://server-1.example');
  assert.equal((await vault.list()).length, 5);
  assert.equal((await vault.loadOrigin('https://server-1.example'))?.cookie, '');
  await vault.remove('server-1');
  assert.equal((await vault.list()).length, 4);
  assert.equal(await vault.clientKey(), identity);
});

test('Harmony migrates every legacy login idempotently and preserves v1 until all new assets are durable', async () => {
  const module = mockedVault();
  const origin = 'https://old-a.example';
  const secondOrigin = 'https://old-b.example';
  const legacy = {
    version: 1,
    lastOrigin: secondOrigin,
    sessions: [
      { origin, cookie: `codex_phone=${token}`, deviceName: '旧手机 A' },
      { origin: secondOrigin, cookie: `codex_phone=${token}`, deviceName: '旧手机 B' },
    ],
  };
  module.entries.set(
    'codex-phone.sessions.v1',
    new Map([
      ['alias', new TextEncoder().encode('codex-phone.sessions.v1')],
      ['secret', new TextEncoder().encode(JSON.stringify(legacy))],
    ]),
  );
  const vault = new module.SessionVault();
  await vault.saveProfile(
    new module.ServerProfile(
      'already-migrated',
      origin,
      `codex_phone=${'c'.repeat(43)}`,
      '新名称',
      'Server A',
      'local',
      0,
    ),
  );
  module.setWriteFailure(true);
  await assert.rejects(vault.list(), /保存/);
  assert.equal(module.entries.has('codex-phone.sessions.v1'), true);
  module.setWriteFailure(false);
  const profiles = await vault.list();
  assert.equal(profiles.length, 2);
  assert.equal(
    profiles.find((profile) => profile.origin === origin)?.cookie,
    `codex_phone=${'c'.repeat(43)}`,
  );
  assert.equal(
    profiles.find((profile) => profile.origin === secondOrigin)?.cookie,
    `codex_phone=${token}`,
  );
  assert.equal((await vault.load())?.origin, secondOrigin);
  assert.equal(module.entries.has('codex-phone.sessions.v1'), false);
  assert.equal((await new module.SessionVault().list()).length, 2);
});

test('Harmony target APIs and image reads remain bound to one machine while authentication remains gateway scoped', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi(
    'https://example.com',
    `codex_phone=${token}`,
    'remote-linux',
    false,
  );
  await api.targets();
  await api.bootstrap();
  await api.threads('same', '/same/path');
  await api.upload(new ArrayBuffer(8), 'image/png');
  assert.equal(mocked.requests[0].url, 'https://example.com/api/v1/targets');
  assert.equal(mocked.requests[1].url, 'https://example.com/api/v1/targets/remote-linux/bootstrap');
  assert.match(mocked.requests[2].url, /\/targets\/remote-linux\/threads\?/);
  assert.equal(mocked.requests[3].url, 'https://example.com/api/v1/targets/remote-linux/uploads');
  await assert.rejects(api.image('/api/v1/targets/local/uploads/same.png'), /不属于/);
  await assert.rejects(api.image('/api/v1/uploads/same.png'), /不属于/);
  mocked.setResponse({ result: new Uint8Array([7]).buffer });
  await api.image('/api/v1/targets/remote-linux/uploads/same.png');
  assert.equal(mocked.requests.length, 5);
});

test('Harmony homepage groups all saved Servers and bounds foreground polling to four requests', async () => {
  const { store, responses, savedSessions, context } = mockedStore();
  for (let index = 1; index < 9; index++) {
    savedSessions.set(`https://server-${index}.example`, {
      origin: `https://server-${index}.example`,
      cookie: `codex_phone=${token}`,
      deviceName: '手机',
    });
  }
  let concurrent = 0;
  let maximum = 0;
  const gates: ReturnType<typeof deferred<void>>[] = [];
  responses.targets = async () => {
    concurrent++;
    maximum = Math.max(maximum, concurrent);
    const gate = deferred<void>();
    gates.push(gate);
    await gate.promise;
    concurrent--;
    return {
      data: [
        {
          id: 'local',
          name: '本机',
          kind: 'local',
          connection: connectedBootstrap().connection,
          capabilities: connectedBootstrap().capabilities,
        },
      ],
    };
  };
  try {
    const initializing = store.initialize(context);
    await tick();
    assert.equal(store.checked, true, 'The homepage must appear before slow Servers respond');
    assert.equal(store.screen, 'servers');
    assert.equal(store.servers.length, 9);
    assert.equal(gates.length, 4);
    for (let index = 0; index < 9; index++) {
      gates[index].resolve();
      await tick();
    }
    await initializing;
    assert.equal(maximum, 4);
    assert.equal(
      store.servers.every((entry) => entry.targets.length === 1),
      true,
    );
    assert.equal(
      store.api,
      undefined,
      'Overview polling must not select a machine or open a live socket',
    );
  } finally {
    store.dispose();
  }
});

test('Harmony machine overview treats unreachable computers normally until the current machine is opened', async () => {
  const { store, responses, context, gatewayError } = mockedStore();
  const reachableTargets = responses.targets;
  const offline = gatewayError(0);
  offline.message = '无法连接电脑，请检查网络。';
  try {
    await store.initialize(context);
    const server = store.servers.find((entry) => entry.profile.id === 'server-a')!;
    const cachedTarget = server.targets[0];
    responses.targets = async () => {
      throw offline;
    };
    await store.refreshOverview();
    assert.equal(store.screen, 'servers');
    assert.equal(store.error, '');
    assert.equal(server.error, offline.message, 'The raw reason remains available for diagnostics');
    assert.equal(server.targets[0], cachedTarget, 'Normal offline state keeps the known machines');
    assert.equal(
      machineOverview.connectionOverviewLabel(
        !!server.profile.cookie,
        !!server.error,
        server.loading,
        server.targets.length,
      ),
      '暂未连接',
    );
    assert.deepEqual(
      machineOverview.machineOverviewStatus(cachedTarget, !!server.profile.cookie && !server.error),
      { label: '状态未更新', connected: false },
    );

    responses.bootstrap = async () => {
      throw offline;
    };
    await store.chooseTarget('server-a', cachedTarget.id);
    assert.equal(store.screen, 'threads');
    assert.equal(store.activeServerId, 'server-a');
    assert.equal(
      store.error,
      offline.message,
      'Opening this machine makes its connection failure actionable',
    );

    await store.showServers();
    await store.refreshOverview();
    assert.equal(store.screen, 'servers');
    assert.equal(store.error, '', 'Leaving the machine removes its active connection warning');
    assert.equal(store.api, undefined);

    responses.targets = reachableTargets;
    await store.refreshOverview();
    assert.equal(server.error, '');
    assert.equal(server.targets[0], cachedTarget);
    assert.deepEqual(
      machineOverview.machineOverviewStatus(cachedTarget, !!server.profile.cookie && !server.error),
      { label: '已连接', connected: true },
    );
    assert.equal(store.error, '');
  } finally {
    store.dispose();
  }
});

test('Harmony a late inactive Server probe remains on its machine card during foreground chat recovery', async () => {
  const { store, responses, savedSessions, context, gatewayError } = mockedStore();
  savedSessions.set('https://offline.example', {
    origin: 'https://offline.example',
    cookie: `codex_phone=${token}`,
    deviceName: '手机',
  });
  const inactive = deferred<{ data: NativeTarget[] }>();
  let inactiveReads = 0;
  const defaultTargets = responses.targets;
  responses.targets = (origin) => {
    if (origin === 'https://offline.example') {
      inactiveReads++;
      return inactive.promise;
    }
    return defaultTargets(origin);
  };
  const initializing = store.initialize(context);
  try {
    await tick();
    await store.chooseTarget('server-a', 'local');
    await store.chooseThread('thread');
    inactive.reject(gatewayError(0));
    await initializing;
    assert.notEqual(
      store.servers.find((entry) => entry.profile.origin === 'https://offline.example')?.error,
      '',
    );
    assert.equal(store.error, '');
    assert.equal(store.ready, true);
    store.background();
    store.onForeground();
    await tick();
    await store.refresh();
    assert.equal(
      inactiveReads,
      1,
      'Chat foreground recovery must not re-probe other saved computers',
    );
    assert.equal(store.error, '');
    assert.equal(store.activeServerId, 'server-a');
    assert.equal(store.snapshot?.thread.id, 'thread');
    assert.equal(store.ready, true);
  } finally {
    inactive.resolve({ data: [] });
    await initializing;
    store.dispose();
  }
});

test('Harmony only a missing targets endpoint enables legacy local fallback; one broken Server does not affect others', async () => {
  for (const status of [404, 401, 500]) {
    const { store, responses, savedSessions, context, gatewayError } = mockedStore();
    savedSessions.set('https://other.example', {
      origin: 'https://other.example',
      cookie: `codex_phone=${token}`,
      deviceName: '手机',
    });
    responses.targets = async (origin) => {
      if (origin === 'https://example.com') throw gatewayError(status);
      return {
        data: [
          {
            id: 'remote',
            name: '远程机器',
            kind: 'ssh',
            connection: connectedBootstrap().connection,
            capabilities: connectedBootstrap().capabilities,
          },
        ],
      };
    };
    try {
      await store.initialize(context);
      const original = store.servers.find(
        (entry) => entry.profile.origin === 'https://example.com',
      )!;
      const other = store.servers.find(
        (entry) => entry.profile.origin === 'https://other.example',
      )!;
      assert.equal(other.targets[0].id, 'remote');
      assert.equal(other.error, '');
      assert.equal(original.legacy, status === 404);
      assert.equal(original.targets.length, status === 404 ? 1 : 0);
      assert.equal(!!original.profile.cookie, status !== 401);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony machine switching isolates matching thread IDs, drafts and late snapshots', async () => {
  const { store, responses, preferences, context } = mockedStore();
  responses.targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? 'local' : 'ssh',
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    await tick();
    await store.chooseThread('same');
    store.setDraft('local draft');
    await store.chooseTarget('server-a', 'remote');
    await tick();
    await store.chooseThread('same');
    assert.equal(store.draft, '');
    store.setDraft('remote draft');
    await store.chooseTarget('server-a', 'local');
    await tick();
    await store.chooseThread('same');
    assert.equal(store.draft, 'local draft');
    assert.equal(preferences.get('server-a|remote|same'), 'remote draft');
    const delayed = deferred<string>();
    responses.command = async () => delayed.promise;
    const oldChoice = store.chooseThread('same');
    await tick();
    await store.chooseTarget('server-a', 'remote');
    responses.command = async () =>
      JSON.stringify({
        ...snapshot('remote view', 4),
        thread: { ...snapshot('', 1).thread, id: 'same' },
      });
    await store.chooseThread('same');
    delayed.resolve(
      JSON.stringify({
        ...snapshot('local late', 4),
        thread: { ...snapshot('', 1).thread, id: 'same' },
      }),
    );
    await oldChoice;
    assert.equal(store.snapshot?.items[0].text, 'remote view');
    assert.equal(store.draft, 'remote draft');
  } finally {
    store.dispose();
  }
});

test('Harmony changing a Server address keeps the original login until successful pairing', async () => {
  const { store, context, savedSessions } = mockedStore();
  try {
    await store.initialize(context);
    store.editServer('server-a');
    store.endpoint = 'https://changed.example';
    store.serverName = '新的 Server';
    await store.saveServer();
    assert.equal(store.servers.length, 1);
    assert.equal(store.servers[0].profile.id, 'server-a');
    assert.equal(store.servers[0].profile.cookie, `codex_phone=${token}`);
    assert.equal(savedSessions.has('https://example.com'), true);
    assert.equal(savedSessions.has('https://changed.example'), false);
    assert.match(store.error, /配对成功前保留原连接/);
    assert.equal(store.screen, 'pair');
    store.pairToken = token;
    await store.pair();
    assert.equal(store.servers[0].profile.origin, 'https://changed.example');
    assert.notEqual(store.servers[0].profile.id, 'server-a');
    assert.equal(savedSessions.has('https://example.com'), false);
  } finally {
    store.dispose();
  }
});

test('Harmony a stale unauthorized response cannot clear a newer saved cookie', async () => {
  const module = mockedVault();
  const vault = new module.SessionVault();
  const origin = 'https://example.com';
  await vault.saveProfile(new module.ServerProfile('same-server', origin, `codex_phone=${token}`));
  const fresh = `codex_phone=${'d'.repeat(43)}`;
  await Promise.all([
    vault.saveProfile(new module.ServerProfile('same-server', origin, fresh)),
    vault.clear(origin, `codex_phone=${token}`),
  ]);
  assert.equal((await vault.loadOrigin(origin))?.cookie, fresh);
  await vault.clear(origin, fresh);
  assert.equal((await vault.loadOrigin(origin))?.cookie, '');
});

test('Harmony polls update observed machine rows in place and preserve stable Server rows on rename', async () => {
  const { store, responses, context } = mockedStore();
  try {
    await store.initialize(context);
    const server = store.servers[0];
    const machine = server.targets[0];
    responses.targets = async () => ({
      data: [
        {
          id: 'local',
          name: '重命名机器',
          kind: 'local',
          connection: {
            ...connectedBootstrap().connection,
            connected: false,
            message: 'Codex 未运行',
          },
          capabilities: connectedBootstrap().capabilities,
        },
      ],
    });
    await store.refreshOverview();
    assert.equal(store.servers[0], server);
    assert.equal(store.servers[0].targets[0], machine);
    assert.equal(machine.name, '重命名机器');
    assert.equal(machine.connection.connected, false);
    assert.equal(machine.connection.message, 'Codex 未运行');
    store.editServer(server.profile.id);
    store.serverName = '重命名 Server';
    await store.saveServer();
    assert.equal(store.servers[0], server);
    assert.equal(server.profile.name, '重命名 Server');
  } finally {
    store.dispose();
  }
});

test('Harmony inline workspace sessions load lazily, paginate, retry and discard collapsed responses', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const calls: Array<[string | undefined, string | undefined]> = [];
  const first = { ...snapshot('first', 1).thread, id: 'first', cwd: '/a' };
  const second = { ...first, id: 'second' };
  responses.threads = async (_search, cwd, cursor) => {
    calls.push([cwd, cursor]);
    return cursor
      ? { data: [first, second], nextCursor: null }
      : { data: [first], nextCursor: 'page-2' };
  };
  try {
    assert.deepEqual(store.expandedWorkspaces, []);
    assert.deepEqual(calls, []);
    store.toggleWorkspaceExpanded('/a');
    await tick();
    assert.deepEqual(calls, [['/a', undefined]]);
    assert.equal(store.workspacePage('/a').threads.length, 1);
    await store.loadWorkspaceThreads('/a', true);
    assert.equal(store.workspacePage('/a').threads.length, 2);
    assert.equal(store.workspacePage('/a').cursor, '');
    store.toggleWorkspaceExpanded('/b');
    await tick();
    assert.deepEqual(store.expandedWorkspaces, ['/a', '/b']);
    store.toggleWorkspaceExpanded('/a');
    assert.equal(store.workspacePage('/a').threads.length, 0);
    responses.threads = async () => {
      throw new Error('temporary failure');
    };
    store.toggleWorkspaceExpanded('/a');
    await tick();
    assert.equal(store.workspacePage('/a').error, 'temporary failure');
    let resolve!: (page: ThreadPageResult) => void;
    responses.threads = () =>
      new Promise((done) => {
        resolve = done;
      });
    const pending = store.loadWorkspaceThreads('/a');
    store.toggleWorkspaceExpanded('/a');
    resolve({ data: [second], nextCursor: null });
    await pending;
    assert.equal(store.workspacePage('/a').threads.length, 0);
    responses.threads = async () => ({ data: [first], nextCursor: null });
    store.toggleWorkspaceExpanded('/a');
    await tick();
    assert.equal(store.workspacePage('/a').threads[0].id, 'first');
    assert.equal(store.workspacePage('/a').error, '');
  } finally {
    store.dispose();
  }
});

test('Harmony late inline workspace replies cannot enter another machine', async () => {
  const { store, responses, context } = mockedStore();
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    let resolve!: (page: ThreadPageResult) => void;
    responses.threads = () =>
      new Promise((done) => {
        resolve = done;
      });
    store.toggleWorkspaceExpanded('/a');
    await store.showServers();
    resolve({ data: [snapshot('old target', 1).thread], nextCursor: null });
    await tick();
    assert.deepEqual(store.expandedWorkspaces, []);
    assert.deepEqual(store.workspacePage('/a').threads, []);
  } finally {
    store.dispose();
  }
});

test('Harmony reads the latest history over HTTP when the live subscription disconnects, then restores live access', async () => {
  const { store, responses, activate, liveReadError } = mockedStore();
  activate();
  const writes: string[] = [];
  let reads = 0;
  responses.command = async (method) => {
    writes.push(method);
    throw liveReadError();
  };
  responses.snapshot = async (id, cursor) => {
    reads++;
    assert.equal(id, 'thread');
    assert.equal(cursor, undefined);
    return snapshot('完整的最后一段'.repeat(5000), 4);
  };
  try {
    await store.chooseThread('thread');
    assert.equal(store.error, '');
    assert.equal(store.snapshot?.items[0].text, '完整的最后一段'.repeat(5000));
    assert.equal(store.readOnly, true);
    assert.equal(store.historyOnly, true);
    assert.equal(store.snapshot?.readOnly, undefined);
    assert.equal(store.writerReadOnly, false);
    assert.equal(store.syncView.phase, 'history');
    assert.equal(reads, 1);
    assert.deepEqual(writes, ['thread.subscribe']);
    responses.command = async () => JSON.stringify(snapshot('live restored', 5));
    await store.refresh();
    assert.equal(store.readOnly, false);
    assert.equal(store.snapshot?.items[0].text, 'live restored');
    assert.equal(store.snapshot?.warning, undefined);
  } finally {
    store.dispose();
  }
});

test('Harmony refreshes history while WebSocket is offline and discards fallback replies after selecting another thread', async () => {
  const { store, responses, activate, liveReadError } = mockedStore();
  activate();
  store.live = false;
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('stale', 1);
  responses.command = async () => {
    throw liveReadError();
  };
  const delayed = deferred<ThreadSnapshot>();
  let reads = 0;
  responses.snapshot = async () => {
    reads++;
    return delayed.promise;
  };
  try {
    const refresh = store.refresh();
    for (let i = 0; i < 10 && !reads; i++) await Promise.resolve();
    assert.equal(reads, 1);
    store.selected = 'other-thread';
    store.snapshot = {
      ...snapshot('replacement', 2),
      thread: { ...snapshot('', 1).thread, id: 'other-thread' },
    };
    delayed.resolve(snapshot('late history', 4));
    await refresh;
    assert.equal(store.snapshot?.items[0].text, 'replacement');
  } finally {
    store.dispose();
  }
});

test('Harmony HTTP recovery never conceals backend errors or an explicit editing retry failure', async () => {
  for (const explicitRetry of [false, true]) {
    const { store, responses, activate, liveReadError } = mockedStore();
    activate();
    let reads = 0;
    responses.snapshot = async () => {
      reads++;
      return snapshot('unexpected', 4);
    };
    responses.command = async () => {
      throw explicitRetry ? liveReadError() : new Error('backend permission denied');
    };
    try {
      if (explicitRetry) {
        store.selected = 'thread';
        store.snapshot = { ...snapshot('previous', 1), readOnly: true };
        await store.tryResumeEditing();
      } else {
        await store.chooseThread('thread');
      }
      assert.equal(reads, 0);
      assert.match(store.error, explicitRetry ? /会话同步未完成/ : /permission denied/);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony distinguishes an open live channel from a completed synchronization and keeps the last success time on failure', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const delayed = deferred<string>();
  const started = deferred<void>();
  responses.command = async () => {
    started.resolve();
    return delayed.promise;
  };
  try {
    const opening = store.chooseThread('thread');
    await started.promise;
    assert.equal(store.live, true);
    assert.equal(store.syncView.phase, 'syncing');
    assert.equal(store.syncView.canWrite, false);
    assert.equal(store.lastSyncedAt, 0);
    delayed.resolve(JSON.stringify(snapshot('complete', 4)));
    await opening;
    assert.equal(store.syncView.phase, 'live');
    assert.equal(store.syncView.canWrite, true);
    assert.ok(store.lastSyncedAt > 0);
    const last = store.lastSyncedAt;
    responses.command = async () => {
      throw new Error('backend failure');
    };
    await store.refresh();
    assert.equal(store.syncView.phase, 'error');
    assert.equal(store.lastSyncedAt, last);
    assert.equal(store.syncView.canWrite, false);
    responses.command = async () => JSON.stringify(snapshot('recovered', 5));
    await store.refresh();
    assert.equal(store.syncView.phase, 'live');
    assert.equal(store.error, '');
  } finally {
    store.dispose();
  }
});

test('Harmony preserves uncertain send state across sync until the user confirms, but definite rejections stay definite', async () => {
  for (const uncertain of [true, false]) {
    const { store, responses, activate, liveCommandError } = mockedStore();
    activate();
    store.selected = 'thread';
    store.screen = 'chat';
    store.snapshot = snapshot('old', 1);
    store.draft = 'do not replay';
    let sends = 0;
    responses.command = async (method) => {
      if (method === 'turn.send') {
        sends++;
        throw uncertain ? liveCommandError() : new Error('permission denied');
      }
      return JSON.stringify(snapshot('synced', 4));
    };
    try {
      await store.send();
      assert.equal(store.outcomeUnknown, uncertain);
      await store.refresh();
      assert.equal(store.outcomeUnknown, uncertain);
      assert.equal(store.syncView.phase, uncertain ? 'confirming' : 'live');
      store.confirmOutcome();
      assert.equal(store.outcomeUnknown, false);
      assert.equal(sends, 1);
      assert.equal(store.draft, 'do not replay');
    } finally {
      store.dispose();
    }
  }
});

test('Harmony submits question options and free text under their question IDs and synchronizes only after acknowledgement', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const waiting = snapshot('waiting for answers', 1);
  waiting.pendingRequests = [
    {
      id: 'request',
      threadId: 'thread',
      kind: 'userInput',
      title: 'Two questions',
      detail: '',
      questions: [
        { id: 'colour', question: 'Choose a colour', options: [{ label: 'Green' }] },
        { id: 'reason', question: 'Explain your choice' },
      ],
    },
  ];
  const acknowledged = deferred<string>();
  const commands: { method: string; params: object }[] = [];
  let subscribed = 0;
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) as object });
    if (method === 'request.respond') return acknowledged.promise;
    assert.equal(method, 'thread.subscribe');
    return JSON.stringify(++subscribed === 1 ? waiting : snapshot('answers received', 2));
  };
  const answers = [
    { id: 'colour', answers: ['Green'] },
    { id: 'reason', answers: ['绿色更清楚。\nKeep the original punctuation: "yes".'] },
  ];
  try {
    await store.chooseThread('thread');
    assert.equal(store.syncView.canWrite, true);
    assert.ok(store.lastSyncedAt > 0);
    const answering = store.answerRequest('request', '', answers);
    assert.equal(store.busy, true);
    assert.equal(store.snapshot?.pendingRequests.length, 1);
    assert.equal(subscribed, 1);
    await store.answerRequest('request', '', answers);
    assert.deepEqual(commands, [
      { method: 'thread.subscribe', params: { threadId: 'thread' } },
      {
        method: 'request.respond',
        params: {
          requestId: 'request',
          answers: { colour: ['Green'], reason: [answers[1].answers[0]] },
        },
      },
    ]);
    acknowledged.resolve('{}');
    await answering;
    assert.equal(store.busy, false);
    assert.equal(store.error, '');
    assert.equal(store.outcomeUnknown, false);
    assert.deepEqual(store.snapshot?.pendingRequests, []);
    assert.equal(store.snapshot?.items[0].text, 'answers received');
    assert.equal(subscribed, 2);
    assert.deepEqual(commands[2], {
      method: 'thread.subscribe',
      params: { threadId: 'thread', history: historyCursor(waiting.items) },
    });
    assert.deepEqual(answers[0], { id: 'colour', answers: ['Green'] });
  } finally {
    acknowledged.resolve('{}');
    store.dispose();
  }
});

test('Harmony cannot submit question answers while read-only, offline or waiting for a usable synchronization', async () => {
  const blocked: [string, (store: NativeAppStore) => void][] = [
    [
      'writer read-only',
      (store) => {
        store.snapshot!.readOnly = true;
      },
    ],
    [
      'HTTP history only',
      (store) => {
        store.historyOnly = true;
      },
    ],
    [
      'live transport offline',
      (store) => {
        store.live = false;
      },
    ],
    [
      'backend offline',
      (store) => {
        store.boot!.connection.connected = false;
      },
    ],
    [
      'snapshot still syncing',
      (store) => {
        store.syncing = true;
      },
    ],
    [
      'latest sync failed',
      (store) => {
        store.syncFailed = true;
      },
    ],
    [
      'client unavailable',
      (store) => {
        store.client = undefined;
      },
    ],
    [
      'another command pending',
      (store) => {
        store.busy = true;
      },
    ],
    [
      'editing recovery pending',
      (store) => {
        store.retryingWrite = true;
      },
    ],
  ];
  for (const [reason, block] of blocked) {
    const { store, responses, activate } = mockedStore();
    activate();
    let calls = 0;
    try {
      await store.chooseThread('thread');
      assert.equal(store.syncView.canWrite, true, reason);
      const before = store.snapshot;
      responses.command = async () => {
        calls++;
        return '{}';
      };
      block(store);
      await store.answerRequest('request', '', [{ id: 'colour', answers: ['Green'] }]);
      assert.equal(calls, 0, reason);
      assert.equal(store.snapshot, before, reason);
      assert.equal(store.outcomeUnknown, false, reason);
      assert.equal(store.error, '', reason);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony keeps uncertain question submission visible across synchronization without automatically replaying it', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  const waiting = snapshot('question awaiting an answer', 1);
  waiting.pendingRequests = [
    { id: 'request', threadId: 'thread', kind: 'userInput', title: 'Choose', detail: '' },
  ];
  const commands: string[] = [];
  let subscribed = 0;
  responses.command = async (method) => {
    commands.push(method);
    if (method === 'request.respond') throw liveCommandError();
    assert.equal(method, 'thread.subscribe');
    return JSON.stringify(++subscribed === 1 ? waiting : snapshot('answer accepted', 2));
  };
  try {
    await store.chooseThread('thread');
    await store.answerRequest('request', '', [{ id: 'colour', answers: ['Green'] }]);
    assert.equal(store.busy, false);
    assert.equal(store.outcomeUnknown, true);
    assert.equal(store.snapshot?.pendingRequests.length, 1);
    assert.match(store.notice, /结果尚未确认/);
    assert.deepEqual(commands, ['thread.subscribe', 'request.respond']);
    await store.refresh();
    assert.deepEqual(store.snapshot?.pendingRequests, []);
    assert.equal(store.snapshot?.items[0].text, 'answer accepted');
    assert.equal(store.outcomeUnknown, true);
    assert.equal(store.syncView.phase, 'confirming');
    assert.match(store.notice, /结果尚未确认/);
    assert.equal(
      store.requestState('request'),
      'unknown',
      'Disappearance is not proof that an uncertain response was accepted',
    );
    store.confirmOutcome();
    assert.equal(store.outcomeUnknown, false);
    assert.equal(store.requestState('request'), '');
    assert.equal(store.syncView.phase, 'live');
    assert.deepEqual(commands, ['thread.subscribe', 'request.respond', 'thread.subscribe']);
  } finally {
    store.dispose();
  }
});

test('Harmony can export metadata-only diagnostics even without an available gateway', async () => {
  const { store, activate } = mockedStore();
  activate();
  try {
    const serialized = await store.exportDiagnostics();
    const report = JSON.parse(serialized);
    assert.equal(report.version, 1);
    assert.equal(report.client.client, 'harmony');
    assert.equal(report.gateway, null);
    assert.ok(Array.isArray(report.client.events));
    for (const privateValue of ['example.com', token, 'thread', 'do not replay']) {
      assert.equal(serialized.includes(privateValue), false);
    }
  } finally {
    store.dispose();
  }
});

test('Harmony a superseded sync rejection cannot undo a successful editing recovery', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = { ...snapshot('read-only', 1), readOnly: true };
  const old = deferred<string>();
  const started = deferred<void>();
  responses.command = async (_method, params) => {
    if (JSON.parse(params).retryWrite)
      return JSON.stringify({ ...snapshot('editable', 5), readOnly: false });
    started.resolve();
    return old.promise;
  };
  try {
    const refresh = store.refresh();
    await started.promise;
    await store.tryResumeEditing();
    const lastSuccess = store.lastSyncedAt;
    old.reject(new Error('stale connection failure'));
    await refresh;
    assert.equal(store.readOnly, false);
    assert.equal(store.syncView.phase, 'live');
    assert.equal(store.lastSyncedAt, lastSuccess);
    assert.equal(store.error, '');
  } finally {
    store.dispose();
  }
});

test('Harmony a chat history fallback or sync failure cannot disable healthy workspace actions', () => {
  for (const historyOnly of [true, false]) {
    const { store, activate } = mockedStore();
    activate();
    store.screen = 'chat';
    store.historyOnly = historyOnly;
    store.syncFailed = !historyOnly;
    try {
      assert.equal(store.ready, false);
      store.screen = 'new';
      assert.equal(store.ready, true);
      store.screen = 'threads';
      assert.equal(store.ready, true);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony uncertain creation survives refresh and prevents duplicate creation until acknowledged', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  store.screen = 'new';
  let creates = 0;
  responses.command = async () => {
    creates++;
    throw liveCommandError();
  };
  try {
    await store.createThread('project');
    assert.equal(store.creationOutcomeUnknown, true);
    assert.equal(store.syncView.phase, 'confirming');
    await store.refresh();
    await store.createThread('project');
    assert.equal(creates, 1);
    assert.equal(store.creationOutcomeUnknown, true);
    store.confirmCreationOutcome();
    assert.equal(store.creationOutcomeUnknown, false);
    assert.equal(store.error, '');
    assert.equal(creates, 1);
  } finally {
    store.dispose();
  }
});

function asyncQuestionSnapshot(seq = 1): ThreadSnapshot {
  const current = snapshot('请选择颜色并说明原因', seq);
  current.thread.activeTurnId = 'active-turn';
  current.items[0].questions = [
    {
      id: JSON.stringify(['request_user_input_async', 'call_async', 0]),
      question: '选择哪种颜色？',
      options: [{ label: '绿色', description: '清楚易辨认' }],
    },
    { id: JSON.stringify(['request_user_input_async', 'call_async', 1]), question: '原因？' },
  ];
  return current;
}

function asyncQuestionAnswers(current = asyncQuestionSnapshot()): QuestionAnswer[] {
  return current.items[0].questions!.map((question, index) => ({
    id: question.id,
    answers: [index === 0 ? '绿色' : '第一行\n第二行，包含 "引号"。'],
  }));
}

test('Harmony ignores individual async questions locally while offline, and restores them without answering or hiding approvals', async () => {
  const { store, responses, context } = mockedStore();
  const current = asyncQuestionSnapshot();
  current.pendingRequests = [
    {
      id: 'approval',
      threadId: 'thread',
      kind: 'command',
      title: 'Approve',
      detail: '',
      decisions: ['accept'],
    },
  ];
  const commands: string[] = [];
  responses.command = async (method) => {
    commands.push(method);
    return JSON.stringify(current);
  };
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    await store.chooseThread('thread');
    const item = store.snapshot!.items[0],
      first = item.questions![0],
      second = item.questions![1];
    store.live = false;
    store.snapshot!.readOnly = true;
    store.setAsyncQuestionIgnored(item.id, first.id, true);
    assert.deepEqual(
      store.pendingAsyncQuestions.map((q) => q.questionId),
      [second.id],
    );
    assert.equal(store.pendingActionCount, 2);
    assert.deepEqual(
      store.asyncQuestionRequests(item)[0].questions?.map((q) => q.id),
      [second.id],
    );
    assert.deepEqual(
      store.ignoredAsyncQuestions(item)?.map((q) => q.id),
      [first.id],
    );
    assert.equal(store.asyncAnswerState(item), '');
    assert.equal(item.questions!.length, 2);
    assert.equal(store.snapshot!.items.length, current.items.length);
    store.setAsyncQuestionIgnored(item.id, second.id, true);
    assert.equal(store.pendingAsyncQuestions.length, 0);
    assert.equal(store.pendingRequests.length, 1);
    assert.deepEqual(store.asyncQuestionRequests(item), []);
    assert.equal(store.asyncAnswerState(item), '', 'Ignored must not be presented as answered');
    store.setAsyncQuestionIgnored('approval', 'approval', true);
    assert.equal(store.questionDismissals.length, 2);
    store.setAsyncQuestionIgnored(item.id, first.id, false);
    assert.deepEqual(
      store.pendingAsyncQuestions.map((q) => q.questionId),
      [first.id],
    );
    assert.deepEqual(
      commands.filter((m) => m !== 'thread.subscribe'),
      [],
    );
    await store.pinWriteTask;
  } finally {
    store.dispose();
  }
});

test('Harmony ignored questions persist by server, target and thread, including after restart', async () => {
  const { store, responses, context, preferences, savedSessions } = mockedStore();
  const restarted = mockedStore();
  savedSessions.set('https://other.example.com', {
    origin: 'https://other.example.com',
    cookie: `codex_phone=${token}`,
    deviceName: 'Other',
  });
  responses.targets = async () => ({
    data: ['local', 'remote'].map((id) => ({
      id,
      name: id,
      kind: id === 'local' ? ('local' as const) : ('ssh' as const),
      connection: connectedBootstrap().connection,
      capabilities: connectedBootstrap().capabilities,
    })),
  });
  const current = asyncQuestionSnapshot(),
    questionId = current.items[0].questions![0].id;
  responses.command = async (_method, params) =>
    JSON.stringify({ ...current, thread: { ...current.thread, id: JSON.parse(params).threadId } });
  restarted.responses.command = responses.command;
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    await store.chooseThread('thread');
    store.setAsyncQuestionIgnored('message', questionId, true);
    await store.chooseThread('other-thread');
    assert.equal(store.pendingAsyncQuestions.length, 2);
    await store.chooseThread('thread');
    assert.equal(store.pendingAsyncQuestions.length, 1);
    await store.chooseTarget('server-a', 'remote');
    await store.chooseThread('thread');
    assert.equal(store.pendingAsyncQuestions.length, 2);
    await store.chooseTarget('server-1', 'local');
    await store.chooseThread('thread');
    assert.equal(store.pendingAsyncQuestions.length, 2);
    await store.chooseTarget('server-a', 'local');
    await store.chooseThread('thread');
    assert.equal(store.pendingAsyncQuestions.length, 1);
    await store.pinWriteTask;
    for (const [key, value] of preferences) restarted.preferences.set(key, value);
    await restarted.store.initialize(restarted.context);
    await restarted.store.chooseTarget('server-a', 'local');
    await restarted.store.chooseThread('thread');
    assert.deepEqual(restarted.store.ignoredQuestionIds, [questionId]);
    assert.equal(restarted.store.pendingAsyncQuestions.length, 1);
  } finally {
    store.dispose();
    restarted.store.dispose();
  }
});

test('Harmony answers only the remaining questions and cannot ignore a sending, sent or uncertain answer', async () => {
  for (const uncertain of [false, true]) {
    const { store, responses, context, liveCommandError } = mockedStore();
    const current = asyncQuestionSnapshot(),
      questions = current.items[0].questions!;
    const acknowledgement = deferred<string>();
    const sends: Record<string, unknown>[] = [];
    responses.command = async (method, params) => {
      if (method !== 'turn.send') return JSON.stringify(current);
      sends.push(JSON.parse(params));
      return acknowledgement.promise;
    };
    try {
      await store.initialize(context);
      await store.chooseTarget('server-a', 'local');
      await store.chooseThread('thread');
      store.setAsyncQuestionIgnored('message', questions[0].id, true);
      const submitting = store.answerAsyncQuestions('message', [
        { id: questions[1].id, answers: ['Remaining answer'] },
      ]);
      assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), 'sending');
      store.setAsyncQuestionIgnored('message', questions[1].id, true);
      store.setAsyncQuestionIgnored('message', questions[0].id, false);
      assert.deepEqual(store.ignoredQuestionIds, [questions[0].id]);
      assert.deepEqual(
        store.ignoredAsyncQuestions(store.snapshot!.items[0])?.map((question) => question.id),
        [questions[0].id],
      );
      if (uncertain) acknowledgement.reject(liveCommandError());
      else acknowledgement.resolve('{}');
      await submitting;
      assert.equal(sends.length, 1);
      const replies = JSON.parse(String(sends[0].text).split('\n')[1]);
      assert.deepEqual(
        replies.map((q: { questionItemId: string }) => q.questionItemId),
        [questions[1].id],
      );
      assert.equal(
        store.asyncAnswerState(store.snapshot!.items[0]),
        uncertain ? 'unknown' : 'sent',
      );
      store.setAsyncQuestionIgnored('message', questions[1].id, true);
      assert.deepEqual(store.ignoredQuestionIds, [questions[0].id]);
      assert.deepEqual(
        store.ignoredAsyncQuestions(store.snapshot!.items[0])?.map((question) => question.id),
        [questions[0].id],
      );
      assert.equal(store.pendingAsyncQuestions.length, 1);
    } finally {
      acknowledgement.resolve('{}');
      store.dispose();
    }
  }
});

test('Harmony reports unsaved ignore preferences and does not leak a delayed failure across target navigation', async () => {
  const { store, responses, context } = mockedStore();
  responses.command = async () => JSON.stringify(asyncQuestionSnapshot());
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    await store.chooseThread('thread');
    store.browserPreferences = {
      get: async (_key, fallback) => fallback,
      put: async () => {
        throw new Error('storage full');
      },
      delete: async () => {},
      flush: async () => {},
    };
    const questions = store.snapshot!.items[0].questions!;
    store.setAsyncQuestionIgnored('message', questions[0].id, true);
    await store.pinWriteTask;
    assert.match(store.notice, /未能保存/);
    assert.equal(store.pendingAsyncQuestions.length, 1);
    const write = deferred<void>();
    store.browserPreferences.put = () => write.promise;
    store.setAsyncQuestionIgnored('message', questions[1].id, true);
    await tick();
    await store.showServers();
    write.reject(new Error('late storage failure'));
    await store.pinWriteTask;
    assert.equal(store.notice, '');
  } finally {
    store.dispose();
  }
});

test('Harmony refreshes new-thread workspaces, selects the browsed directory and preserves explicit choices on retry', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const discovered = {
    ...connectedBootstrap(),
    projects: [
      connectedBootstrap().projects[0],
      { id: 'remote-project', name: 'Project', path: '/another/repo' },
    ],
  };
  const loading = deferred<Bootstrap>();
  responses.bootstrap = () => loading.promise;
  const commands: { method: string; params: Record<string, unknown> }[] = [];
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) });
    return JSON.stringify(snapshot('', 1));
  };
  store.workspace = '/another/repo';
  try {
    const opening = store.openNewThread();
    assert.equal(store.screen, 'new');
    assert.equal(store.newProjectsLoading, true);
    await store.createThread('project');
    assert.deepEqual(commands, []);
    loading.resolve(discovered);
    await opening;
    assert.equal(store.newProject, 'remote-project');
    assert.equal(store.boot!.projects.length, 2);
    store.newProject = 'project';
    responses.bootstrap = async () => ({
      ...discovered,
      projects: [...discovered.projects].reverse(),
    });
    await store.refreshNewProjects();
    assert.equal(store.newProject, 'project');
    await store.createThread('invented');
    assert.deepEqual(commands, []);
    assert.match(store.error, /所选工作区已不可用/);
    store.newSettings = { mode: 'plan' };
    await store.createThread('remote-project');
    assert.deepEqual(commands[0], {
      method: 'thread.create',
      params: { projectId: 'remote-project', mode: 'plan' },
    });
  } finally {
    loading.resolve(discovered);
    store.dispose();
  }
});

test('Harmony preserves manual paths and model settings across mode switches and late catalog refreshes', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const catalog = deferred<Bootstrap>();
  responses.bootstrap = () => catalog.promise;
  const commands: { method: string; params: Record<string, unknown> }[] = [];
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) });
    return JSON.stringify(snapshot('', 1));
  };
  try {
    const opening = store.openNewThread();
    store.setNewWorkspaceMode('manual');
    store.newCwd = '  /custom/folder with spaces  ';
    store.newSettings = { model: 'chosen-model', effort: 'high', mode: 'plan' };
    store.setNewWorkspaceMode('existing');
    store.setNewWorkspaceMode('manual');
    assert.equal(store.newCwd, '  /custom/folder with spaces  ');
    catalog.resolve({
      ...connectedBootstrap(),
      projects: [{ id: 'late', name: 'Late', path: '/late' }],
    });
    await opening;
    assert.equal(store.newWorkspaceMode, 'manual');
    assert.equal(store.newCwd, '  /custom/folder with spaces  ');
    assert.deepEqual(store.newSettings, { model: 'chosen-model', effort: 'high', mode: 'plan' });
    await store.openNewThread();
    assert.equal(store.newCwd, '  /custom/folder with spaces  ');
    assert.deepEqual(store.newSettings, { model: 'chosen-model', effort: 'high', mode: 'plan' });
    assert.equal(store.newWorkspaceValid, true);
    await store.createThread('ignored-selected-id');
    assert.deepEqual(commands[0], {
      method: 'thread.create',
      params: {
        cwd: '/custom/folder with spaces',
        model: 'chosen-model',
        effort: 'high',
        mode: 'plan',
      },
    });
    assert.equal('projectId' in commands[0].params, false);
  } finally {
    catalog.resolve(connectedBootstrap());
    store.dispose();
  }
});

test('Harmony validates manual absolute paths before sending and clears the form on target exit', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  let sends = 0;
  responses.command = async () => {
    sends++;
    return '{}';
  };
  try {
    await store.openNewThread();
    store.setNewWorkspaceMode('manual');
    for (const path of [
      '',
      '   ',
      'relative/path',
      '~/notes',
      '/bad\npath',
      '/bad\0path',
      '/bad\u007fpath',
      '/tail\n',
      '/' + 'a'.repeat(4096),
    ]) {
      store.newCwd = path;
      assert.equal(store.newWorkspaceValid, false, JSON.stringify(path));
      await store.createThread('project');
    }
    assert.equal(sends, 0);
    for (const path of ['/workspace', 'C:\\workspace', '\\\\server\\share\\folder']) {
      store.newCwd = path;
      assert.equal(store.newWorkspaceValid, true, path);
    }
    store.newSettings = { model: 'model', mode: 'plan' };
    await store.showServers();
    assert.equal(store.newWorkspaceMode, 'existing');
    assert.equal(store.newCwd, '');
    assert.deepEqual(store.newSettings, {});
  } finally {
    store.dispose();
  }
});

test('Harmony exposes workspace discovery failures and rejects stale results after leaving a target', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  try {
    responses.bootstrap = async () => {
      throw new Error('discovery failed');
    };
    await store.openNewThread();
    assert.match(store.newProjectsError, /刷新失败/);
    assert.equal(store.boot!.projects.length, 1);
    assert.equal(store.newProjectsLoading, false);
    responses.bootstrap = async () => ({
      ...connectedBootstrap(),
      projectsWarning: '部分工作区暂时不可用',
    });
    await store.refreshNewProjects();
    assert.equal(store.newProjectsError, '');
    assert.equal(store.boot!.projectsWarning, '部分工作区暂时不可用');
    const pending = deferred<Bootstrap>();
    responses.bootstrap = () => pending.promise;
    const refreshing = store.refreshNewProjects();
    await store.showServers();
    pending.resolve({
      ...connectedBootstrap(),
      projects: [{ id: 'stale', name: 'Stale', path: '/stale' }],
    });
    await refreshing;
    assert.equal(store.boot, undefined);
    assert.equal(store.newProject, '');
    assert.equal(store.newProjectsLoading, false);
  } finally {
    store.dispose();
  }
});

test('Harmony clears a removed explicit workspace selection instead of silently creating in another directory', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const chosen = { id: 'chosen', name: 'Chosen', path: '/chosen' };
  responses.bootstrap = async () => ({
    ...connectedBootstrap(),
    projects: [...connectedBootstrap().projects, chosen],
  });
  const commands: string[] = [];
  responses.command = async (method) => {
    commands.push(method);
    return '{}';
  };
  try {
    await store.openNewThread();
    store.newProject = chosen.id;
    store.workspace = '/repo';
    responses.bootstrap = async () => connectedBootstrap();
    await store.refreshNewProjects();
    assert.equal(store.newProject, '');
    assert.match(store.newProjectsError, /所选工作区已不可用，请重新选择/);
    assert.equal(
      store.boot!.projects[0].id,
      'project',
      'Other valid directories remain available for an explicit choice',
    );
    await store.createThread(store.newProject);
    assert.deepEqual(commands, []);
    await store.refreshNewProjects();
    assert.equal(store.newProject, '', 'A second refresh still requires an explicit choice');
  } finally {
    store.dispose();
  }
});

test('Harmony new-thread opening never replaces a previously selected workspace when discovery falls back to configured projects', async () => {
  for (const browsed of [true, false]) {
    const { store, responses, activate } = mockedStore();
    activate();
    const chosen = { id: 'chosen', name: 'Chosen', path: '/chosen' };
    store.boot = { ...connectedBootstrap(), projects: [...connectedBootstrap().projects, chosen] };
    store.newProject = chosen.id;
    store.workspace = browsed ? chosen.path : null;
    responses.bootstrap = async () => ({
      ...connectedBootstrap(),
      projectsWarning: '工作区发现暂时失败，当前仅显示已配置项目。',
    });
    const commands: string[] = [];
    responses.command = async (method) => {
      commands.push(method);
      return '{}';
    };
    try {
      await store.openNewThread();
      assert.equal(store.newProject, '');
      assert.match(store.newProjectsError, /所选工作区已不可用，请重新选择/);
      assert.match(store.boot!.projectsWarning!, /工作区发现暂时失败/);
      await store.createThread(store.newProject);
      assert.deepEqual(commands, []);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony opening preserves an unavailable selection until refreshed fallback projects require an explicit replacement', async () => {
  for (const browsed of [true, false]) {
    const { store, responses, activate } = mockedStore();
    activate();
    const chosen = { id: 'chosen', name: 'Chosen', path: '/chosen' };
    store.boot = { ...connectedBootstrap(), projects: [...connectedBootstrap().projects, chosen] };
    store.newProject = chosen.id;
    store.workspace = browsed ? chosen.path : null;
    const degraded = {
      ...connectedBootstrap(),
      projectsWarning: '工作区发现暂时失败，当前仅显示已配置项目。',
    };
    store.boot = degraded;
    const catalog = deferred<Bootstrap>();
    responses.bootstrap = () => catalog.promise;
    const commands: string[] = [];
    responses.command = async (method) => {
      commands.push(method);
      return '{}';
    };
    try {
      const opening = store.openNewThread();
      assert.equal(
        store.newProject,
        chosen.id,
        'Opening must retain the explicit choice until discovery completes',
      );
      assert.equal(store.newWorkspaceValid, false);
      await store.createThread(store.newProject);
      catalog.resolve(degraded);
      await opening;
      assert.equal(store.newProject, '');
      assert.equal(store.newWorkspaceValid, false);
      assert.match(store.newProjectsError, /所选工作区已不可用，请重新选择/);
      assert.equal(store.boot!.projects[0].id, 'project');
      await store.createThread(store.newProject);
      assert.deepEqual(commands, []);
      await store.refreshNewProjects();
      assert.equal(
        store.newProject,
        '',
        'Retrying discovery still requires an explicit replacement',
      );
    } finally {
      catalog.resolve(degraded);
      store.dispose();
    }
  }
});

test('Harmony pending question navigation survives later messages and removes only accepted individual answers', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const current = asyncQuestionSnapshot();
  responses.command = async () => JSON.stringify(current);
  try {
    await store.chooseThread('thread');
    const original = store.pendingAsyncQuestions;
    assert.equal(original.length, 2, 'Counts each question rather than each assistant message');
    assert.deepEqual(
      original.map((question) => question.state),
      ['待回答', '待回答'],
    );
    assert.deepEqual(
      original.map((question) => question.itemId),
      ['message', 'message'],
    );
    store.snapshot!.items.push(
      ...Array.from({ length: 100 }, (_, index): ConversationItem => ({
        id: `later-${index}`,
        turnId: 'later-turn',
        type: 'agentMessage',
        role: 'assistant',
        text: `update ${index}`,
      })),
    );
    assert.deepEqual(
      store.pendingAsyncQuestions,
      original,
      'Later output cannot bury pending questions',
    );
    store.snapshot!.items.push({
      id: 'partial-answer',
      turnId: 'later-turn',
      type: 'userMessage',
      role: 'user',
      text: '绿色',
      answeredQuestionIds: [original[0].questionId],
    });
    assert.deepEqual(store.pendingAsyncQuestions, [original[1]]);
    store.snapshot!.items.push({
      id: 'not-an-answer',
      turnId: 'later-turn',
      type: 'agentMessage',
      role: 'assistant',
      text: 'unaccepted',
      answeredQuestionIds: [original[1].questionId],
    });
    assert.equal(store.pendingAsyncQuestions.length, 1);
    store.snapshot!.items.push({
      id: 'accepted-answer',
      turnId: 'later-turn',
      type: 'userMessage',
      role: 'user',
      text: '说明原因',
      answeredQuestionIds: [original[1].questionId],
    });
    assert.deepEqual(store.pendingAsyncQuestions, []);
  } finally {
    store.dispose();
  }
});

test('Harmony pending questions retain sending and uncertain answers until history accepts them', async () => {
  for (const uncertain of [false, true]) {
    const { store, responses, activate, liveCommandError } = mockedStore();
    activate();
    const current = asyncQuestionSnapshot();
    const acknowledgement = deferred<string>();
    responses.command = async (method) =>
      method === 'turn.send' ? acknowledgement.promise : JSON.stringify(current);
    try {
      await store.chooseThread('thread');
      const sending = store.answerAsyncQuestions('message', asyncQuestionAnswers());
      assert.deepEqual(
        store.pendingAsyncQuestions.map((question) => question.state),
        ['提交中', '提交中'],
      );
      if (uncertain) acknowledgement.reject(liveCommandError());
      else acknowledgement.resolve('{}');
      await sending;
      assert.deepEqual(
        store.pendingAsyncQuestions.map((question) => question.state),
        ['待确认', '待确认'],
      );
      store.snapshot!.items.push({
        id: 'accepted',
        turnId: 'turn',
        type: 'userMessage',
        role: 'user',
        text: 'accepted',
        answeredQuestionIds: asyncQuestionAnswers().map((answer) => answer.id),
      });
      assert.deepEqual(store.pendingAsyncQuestions, []);
    } finally {
      acknowledgement.resolve('{}');
      store.dispose();
    }
  }
});

test('Harmony pending-question sheets use an isolated scope across session and machine changes', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  responses.command = async () => JSON.stringify(asyncQuestionSnapshot());
  try {
    await store.chooseThread('thread');
    const originalScope = store.chatScope;
    assert.equal(store.pendingAsyncQuestions.length, 2);
    await store.chooseThread('thread');
    assert.notEqual(
      store.chatScope,
      originalScope,
      'Reopening the same session resets presentation state',
    );
    const secondScope = store.chatScope;
    store.activeTargetId = 'remote';
    assert.notEqual(store.chatScope, secondScope);
    const remoteScope = store.chatScope;
    store.activeServerId = 'another-server';
    assert.notEqual(store.chatScope, remoteScope);
    store.selected = 'other-thread';
    assert.deepEqual(
      store.pendingAsyncQuestions,
      [],
      'A stale snapshot is excluded from another session',
    );
    store.screen = 'threads';
    assert.equal(store.chatScope, '');
    assert.deepEqual(store.pendingAsyncQuestions, []);
  } finally {
    store.dispose();
  }
});

test('Harmony async answers block an active task without its turn ID and idle answers omit expectedTurnId', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const current = asyncQuestionSnapshot();
  delete current.thread.activeTurnId;
  responses.command = async () => JSON.stringify(current);
  const sends: object[] = [];
  try {
    await store.chooseThread('thread');
    responses.command = async (method, params) => {
      if (method === 'turn.send') {
        sends.push(JSON.parse(params) as object);
        return '{}';
      }
      return JSON.stringify(current);
    };
    await store.answerAsyncQuestions('message', asyncQuestionAnswers());
    assert.equal(sends.length, 0);
    assert.equal(store.busy, false);
    assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), '');
    assert.equal(store.error, '当前任务状态尚未同步，请刷新后再提交回答。');
    store.snapshot!.thread.status = 'idle';
    await store.answerAsyncQuestions('message', asyncQuestionAnswers());
    assert.equal(sends.length, 1);
    assert.equal('expectedTurnId' in sends[0], false);
  } finally {
    store.dispose();
  }
});

test('Harmony async questions send the desktop reply wrapper without touching the composer and wait for accepted history', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const current = asyncQuestionSnapshot();
  const accepted = asyncQuestionSnapshot(2);
  accepted.items.push({
    id: 'reply',
    turnId: 'active-turn',
    type: 'userMessage',
    role: 'user',
    text: '绿色',
    answeredQuestionIds: current.items[0].questions!.map((question) => question.id),
  });
  const answer = deferred<string>();
  const commands: { method: string; params: object }[] = [];
  let reads = 0;
  responses.command = async (method, params) => {
    commands.push({ method, params: JSON.parse(params) as object });
    return method === 'turn.send'
      ? answer.promise
      : JSON.stringify(++reads === 1 ? current : accepted);
  };
  try {
    await store.chooseThread('thread');
    const item = store.snapshot!.items[0];
    store.draft = '这份草稿不能被回答覆盖';
    store.attachments = [{ id: 'image', url: '/image', name: 'image', localUri: '/local' }];
    store.settings = { model: 'my-model', effort: 'high', mode: 'plan' };
    const savedAttachments = store.attachments;
    const savedSettings = store.settings;
    const answers = asyncQuestionAnswers(current);
    assert.deepEqual(store.asyncQuestionRequests(item)[0].questions, current.items[0].questions);
    const sending = store.answerAsyncQuestions(item.id, answers);
    assert.equal(store.asyncAnswerState(item), 'sending');
    await store.answerAsyncQuestions(item.id, answers);
    assert.equal(commands.length, 2);
    assert.deepEqual(commands[1], {
      method: 'turn.send',
      params: {
        threadId: 'thread',
        imageIds: [],
        expectedTurnId: 'active-turn',
        text: `<send_user_message_question_reply>\n${JSON.stringify(current.items[0].questions!.map((question, index) => ({ questionItemId: question.id, question: question.question, answer: answers[index].answers[0] })))}\n</send_user_message_question_reply>`,
      },
    });
    answer.resolve('{}');
    await sending;
    assert.equal(store.asyncAnswerState(item), 'answered');
    assert.deepEqual(store.asyncQuestionRequests(item), []);
    assert.equal(store.draft, '这份草稿不能被回答覆盖');
    assert.equal(store.attachments, savedAttachments);
    assert.equal(store.settings, savedSettings);
    await store.answerAsyncQuestions(item.id, answers);
    assert.equal(commands.filter((command) => command.method === 'turn.send').length, 1);
  } finally {
    answer.resolve('{}');
    store.dispose();
  }
});

test('Harmony async answers keep acknowledged submissions blocked when synchronization fails or history has not caught up', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const current = asyncQuestionSnapshot();
  responses.command = async () => JSON.stringify(current);
  let sends = 0;
  try {
    await store.chooseThread('thread');
    const item = store.snapshot!.items[0];
    responses.command = async (method) => {
      if (method === 'turn.send') {
        sends++;
        return '{}';
      }
      throw new Error('sync unavailable');
    };
    await store.answerAsyncQuestions(item.id, asyncQuestionAnswers());
    assert.equal(store.asyncAnswerState(item), 'sent');
    assert.equal(store.outcomeUnknown, false);
    assert.match(store.notice, /回答已提交/);
    responses.command = async () =>
      JSON.stringify({ ...current, eventCursor: { epoch: 'epoch', seq: 2 } });
    await store.refresh();
    store.confirmOutcome();
    assert.equal(store.asyncAnswerState(item), 'sent');
    await store.answerAsyncQuestions(item.id, asyncQuestionAnswers());
    assert.equal(sends, 1);
  } finally {
    store.dispose();
  }
});

test('Harmony async uncertain answers survive thread switches and reconnect without replay and only current-thread confirmation releases them', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  let sends = 0;
  responses.command = async (method, params) => {
    if (method === 'turn.send') {
      sends++;
      throw liveCommandError();
    }
    const current = asyncQuestionSnapshot(2);
    current.thread.id = (JSON.parse(params) as { threadId: string }).threadId;
    return JSON.stringify(current);
  };
  try {
    await store.chooseThread('thread');
    const item = store.snapshot!.items[0];
    await store.answerAsyncQuestions(item.id, asyncQuestionAnswers());
    assert.equal(store.asyncAnswerState(item), 'unknown');
    assert.equal(store.outcomeUnknown, true);
    await store.refresh();
    await store.answerAsyncQuestions(item.id, asyncQuestionAnswers());
    await store.chooseThread('other');
    store.confirmOutcome();
    await store.chooseThread('thread');
    assert.equal(store.asyncAnswerState(item), 'unknown');
    assert.equal(store.outcomeUnknown, true);
    assert.equal(sends, 1);
    store.confirmOutcome();
    assert.equal(store.asyncAnswerState(item), '');
    await store.answerAsyncQuestions(item.id, asyncQuestionAnswers());
    assert.equal(sends, 2);
  } finally {
    store.dispose();
  }
});

test('Harmony async answers recover definite failures and accepted history clears uncertainty without replay', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  const current = asyncQuestionSnapshot();
  responses.command = async () => JSON.stringify(current);
  try {
    await store.chooseThread('thread');
    const item = store.snapshot!.items[0];
    responses.command = async () => {
      throw new Error('permission denied');
    };
    await store.answerAsyncQuestions(item.id, asyncQuestionAnswers());
    assert.equal(store.asyncAnswerState(item), '');
    assert.equal(store.outcomeUnknown, false);
    responses.command = async () => {
      throw liveCommandError();
    };
    await store.answerAsyncQuestions(item.id, asyncQuestionAnswers());
    assert.equal(store.asyncAnswerState(item), 'unknown');
    const accepted = asyncQuestionSnapshot(3);
    accepted.items.push({
      id: 'reply',
      turnId: 'active-turn',
      type: 'userMessage',
      role: 'user',
      text: '绿色',
      answeredQuestionIds: asyncQuestionAnswers().map((answer) => answer.id),
    });
    responses.command = async () => JSON.stringify(accepted);
    await store.refresh();
    assert.equal(store.asyncAnswerState(item), 'answered');
    assert.equal(store.outcomeUnknown, false);
    assert.equal(store.error, '');
    assert.equal(store.notice, '');
  } finally {
    store.dispose();
  }
});

test('Harmony async answers reject incomplete input, already-answered IDs, and unusable sessions before dispatch', async () => {
  const blockers: ((store: NativeAppStore) => void)[] = [
    (store) => {
      store.snapshot!.readOnly = true;
    },
    (store) => {
      store.historyOnly = true;
    },
    (store) => {
      store.live = false;
    },
    (store) => {
      store.boot!.connection.connected = false;
    },
    (store) => {
      store.syncing = true;
    },
    (store) => {
      store.syncFailed = true;
    },
    (store) => {
      store.busy = true;
    },
    (store) => {
      store.retryingWrite = true;
    },
    (store) => {
      store.sending = true;
    },
    (store) => {
      store.client = undefined;
    },
  ];
  for (const block of blockers) {
    const { store, responses, activate } = mockedStore();
    activate();
    responses.command = async () => JSON.stringify(asyncQuestionSnapshot());
    try {
      await store.chooseThread('thread');
      let sends = 0;
      responses.command = async () => {
        sends++;
        return '{}';
      };
      block(store);
      await store.answerAsyncQuestions('message', asyncQuestionAnswers());
      assert.equal(sends, 0);
    } finally {
      store.dispose();
    }
  }
  const { store, responses, activate } = mockedStore();
  activate();
  const current = asyncQuestionSnapshot();
  current.items.push({
    id: 'partial',
    turnId: 'active-turn',
    type: 'userMessage',
    role: 'user',
    text: '绿色',
    answeredQuestionIds: [current.items[0].questions![0].id],
  });
  responses.command = async () => JSON.stringify(current);
  try {
    await store.chooseThread('thread');
    let sends = 0;
    responses.command = async () => {
      sends++;
      return '{}';
    };
    assert.equal(store.asyncQuestionRequests(store.snapshot!.items[0])[0].questions!.length, 1);
    await store.answerAsyncQuestions('message', []);
    assert.match(store.error, /回答所有问题/);
    await store.answerAsyncQuestions('message', asyncQuestionAnswers());
    assert.match(store.error, /未知或重复/);
    assert.equal(sends, 0);
  } finally {
    store.dispose();
  }
});

test('Harmony async answer late responses do not overwrite another thread after selection changes', async () => {
  for (const unknown of [false, true]) {
    const { store, responses, activate, liveCommandError } = mockedStore();
    activate();
    const answer = deferred<string>();
    let reads = 0;
    responses.command = async (method, params) => {
      if (method === 'turn.send') return answer.promise;
      reads++;
      const current = asyncQuestionSnapshot(reads);
      current.thread.id = (JSON.parse(params) as { threadId: string }).threadId;
      return JSON.stringify(current);
    };
    try {
      await store.chooseThread('thread');
      const sending = store.answerAsyncQuestions('message', asyncQuestionAnswers());
      await store.chooseThread('other');
      store.notice = 'keep this notice';
      store.draft = 'keep this draft';
      if (unknown) answer.reject(liveCommandError());
      else answer.resolve('{}');
      await sending;
      assert.equal(store.snapshot!.thread.id, 'other');
      assert.equal(store.notice, 'keep this notice');
      assert.equal(store.draft, 'keep this draft');
      assert.equal(store.outcomeUnknown, false);
      assert.equal(reads, 2);
      await store.chooseThread('thread');
      assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), unknown ? 'unknown' : 'sent');
    } finally {
      answer.resolve('{}');
      store.dispose();
    }
  }
});

test('Harmony renames an active session with trimmed input and updates title caches only after confirmation', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  const mutations: { method: string; params: object }[] = [];
  responses.command = async (method, params) => {
    if (method === 'thread.subscribe') return JSON.stringify(snapshot('active', 4));
    mutations.push({ method, params: JSON.parse(params) });
    return pending.promise;
  };
  try {
    await store.chooseThread('thread');
    store.threads = [store.snapshot!.thread];
    responses.threads = async () => ({ data: [store.snapshot!.thread], nextCursor: null });
    store.expandedWorkspaces = ['/repo'];
    await store.loadWorkspaceThreads('/repo');
    store.snapshot!.readOnly = true;
    store.sending = true;
    store.beginRename();
    assert.equal(store.renameName, 'Test');
    store.renameName = '  新会话名称  ';
    const saving = store.renameThread();
    assert.equal(store.renameState, 'sending');
    assert.equal(store.snapshot!.thread.title, 'Test');
    assert.equal(await store.renameThread(), false, 'A pending rename cannot be submitted twice');
    const confirmed = {
      ...store.snapshot!.thread,
      title: '新会话名称',
      status: 'idle',
      updatedAt: 9000,
    };
    pending.resolve(JSON.stringify({ thread: confirmed }));
    assert.equal(await saving, true);
    assert.equal(store.snapshot!.thread.title, '新会话名称');
    assert.equal(
      store.snapshot!.thread.status,
      'active',
      'A title reply cannot roll back live runtime',
    );
    assert.equal(
      store.snapshot!.thread.updatedAt,
      1,
      'Renaming does not change interaction recency',
    );
    assert.equal(store.threads[0].title, '新会话名称');
    assert.equal(store.workspacePage('/repo').threads[0].title, '新会话名称');
    assert.deepEqual(mutations, [
      { method: 'thread.rename', params: { threadId: 'thread', name: '新会话名称' } },
    ]);
    assert.equal(store.renameState, '');
  } finally {
    pending.resolve('{}');
    store.dispose();
  }
});

test('Harmony rejects invalid names, keeps drafts after definite errors, and avoids unchanged writes', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  let mutations = 0;
  responses.command = async (method) => {
    if (method === 'thread.subscribe') return JSON.stringify(snapshot('active', 4));
    mutations++;
    throw new Error('后端暂不支持修改名称');
  };
  try {
    await store.chooseThread('thread');
    store.beginRename();
    for (const name of [' ', 'x'.repeat(201), '\ninvalid', 'line\nbreak', 'nul\u0000']) {
      store.renameName = name.replace(/\\n/g, '\n').replace(/\\u0000/g, '\u0000');
      assert.ok(store.renameNameError, name);
      assert.equal(await store.renameThread(), false);
    }
    store.renameName = ' Test ';
    assert.equal(await store.renameThread(), true);
    assert.equal(mutations, 0);
    store.renameName = '保留输入';
    store.live = false;
    assert.equal(await store.renameThread(), false);
    store.live = true;
    assert.equal(await store.renameThread(), false);
    assert.equal(store.renameName, '保留输入');
    assert.equal(store.renameError, '后端暂不支持修改名称');
    assert.equal(store.renameState, '');
    assert.equal(store.snapshot!.thread.title, 'Test');
    assert.equal(mutations, 1);
  } finally {
    store.dispose();
  }
});

test('Harmony uncertain rename is read back without replay and remains isolated from message commands', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  let mutations = 0;
  let reads = 0;
  responses.command = async (method) => {
    if (method === 'thread.subscribe') return JSON.stringify(snapshot('active', 4));
    mutations++;
    throw liveCommandError();
  };
  responses.snapshot = async () => {
    reads++;
    return {
      ...snapshot('active', 4),
      thread: { ...snapshot('active', 4).thread, title: '确认名称' },
    };
  };
  try {
    await store.chooseThread('thread');
    store.beginRename();
    store.renameName = '确认名称';
    assert.equal(await store.renameThread(), false);
    assert.equal(store.renameState, 'unknown');
    assert.equal(
      store.outcomeUnknown,
      false,
      'Metadata rename uncertainty does not block independent messages',
    );
    assert.equal(await store.renameThread(), false);
    store.beginRename();
    assert.equal(store.renameName, '确认名称', 'Reopening retains the uncertain input');
    assert.equal(await store.refreshRenameOutcome(), true);
    assert.equal(store.snapshot!.thread.title, '确认名称');
    assert.equal(store.renameState, '');
    assert.equal(mutations, 1);
    assert.equal(reads, 1);
  } finally {
    store.dispose();
  }
});

test('Harmony rename verification retains input and allows deliberate retry when the server has another name', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  responses.command = async (method) => {
    if (method === 'thread.subscribe') return JSON.stringify(snapshot('active', 4));
    throw liveCommandError();
  };
  try {
    await store.chooseThread('thread');
    store.beginRename();
    store.renameName = '新名称';
    await store.renameThread();
    responses.snapshot = async () => {
      throw new Error('离线');
    };
    assert.equal(await store.refreshRenameOutcome(), false);
    assert.equal(store.renameState, 'unknown');
    responses.snapshot = async () => snapshot('active', 4);
    assert.equal(await store.refreshRenameOutcome(), false);
    assert.equal(store.renameState, '');
    assert.equal(store.renameName, '新名称');
    assert.match(store.renameError, /当前名称为“Test”/);
    assert.equal(store.canSaveRename, true);
  } finally {
    store.dispose();
  }
});

test('Harmony late rename replies cannot rename the newly selected session or leak errors into its editor', async () => {
  for (const reject of [false, true]) {
    const { store, responses, activate } = mockedStore();
    activate();
    const pending = deferred<string>();
    responses.command = async (method, params) =>
      method === 'thread.rename'
        ? pending.promise
        : JSON.stringify(permissionSnapshot(JSON.parse(params).threadId));
    try {
      await store.chooseThread('thread');
      store.beginRename();
      store.renameName = 'Previous';
      const saving = store.renameThread();
      await store.chooseThread('other');
      store.beginRename();
      store.renameName = 'Other draft';
      if (reject) pending.reject(new Error('Old error'));
      else
        pending.resolve(
          JSON.stringify({ thread: { ...permissionSnapshot().thread, title: 'Previous' } }),
        );
      assert.equal(await saving, false);
      assert.equal(store.snapshot!.thread.id, 'other');
      assert.equal(store.snapshot!.thread.title, 'Test');
      assert.equal(store.renameName, 'Other draft');
      assert.equal(store.renameError, '');
      assert.equal(store.renameState, '');
    } finally {
      pending.resolve('{}');
      store.dispose();
    }
  }
});

test('Harmony late rename results cannot cross a target or server context even when thread IDs coincide', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  responses.command = async (method) =>
    method === 'thread.rename' ? pending.promise : JSON.stringify(snapshot('active', 4));
  try {
    await store.chooseThread('thread');
    store.beginRename();
    store.renameName = 'Old context';
    const saving = store.renameThread();
    await store.showServers();
    activate();
    await store.chooseThread('thread');
    store.beginRename();
    store.renameName = 'Current draft';
    pending.resolve(
      JSON.stringify({ thread: { ...snapshot('active', 4).thread, title: 'Old context' } }),
    );
    assert.equal(await saving, false);
    assert.equal(store.snapshot!.thread.title, 'Test');
    assert.equal(store.renameName, 'Current draft');
    assert.equal(store.renameError, '');
  } finally {
    pending.resolve('{}');
    store.dispose();
  }
});

test('Harmony accepts a valid canonical server name and rejects malformed rename acknowledgements', async () => {
  for (const title of ['服务器当前名称', '', 'bad\nname']) {
    const { store, responses, activate } = mockedStore();
    activate();
    responses.command = async (method) =>
      method === 'thread.rename'
        ? JSON.stringify({
            thread: { ...snapshot('active', 4).thread, title: title.replace('\\n', '\n') },
          })
        : JSON.stringify(snapshot('active', 4));
    try {
      await store.chooseThread('thread');
      store.beginRename();
      store.renameName = 'Submitted';
      const valid = title === '服务器当前名称';
      assert.equal(await store.renameThread(), valid);
      assert.equal(store.renameState, valid ? '' : 'unknown');
      assert.equal(store.snapshot!.thread.title, valid ? title : 'Test');
    } finally {
      store.dispose();
    }
  }
});

test('Harmony rename verification replays newer title events over an older HTTP snapshot', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  const pending = deferred<ThreadSnapshot>();
  responses.command = async (method) => {
    if (method === 'thread.subscribe') return JSON.stringify(snapshot('active', 4));
    throw liveCommandError();
  };
  responses.snapshot = () => pending.promise;
  try {
    await store.chooseThread('thread');
    store.beginRename();
    store.renameName = 'New name';
    await store.renameThread();
    const verifying = store.refreshRenameOutcome();
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 5,
      event: {
        type: 'thread.changed',
        thread: { ...snapshot('active', 4).thread, title: 'New name' },
      },
    });
    pending.resolve(snapshot('older', 4));
    assert.equal(await verifying, true);
    assert.equal(store.snapshot!.thread.title, 'New name');
  } finally {
    pending.resolve(snapshot('older', 4));
    store.dispose();
  }
});

test('Harmony late list and workspace page reads preserve confirmed renames and pagination', async () => {
  for (const fromEvent of [false, true]) {
    const { store, responses, activate, calls } = mockedStore();
    activate();
    const listRead = deferred<ThreadPageResult>();
    const pageRead = deferred<ThreadPageResult>();
    const renameRead = deferred<string>();
    let renaming: Promise<boolean> | undefined;
    const old = snapshot('active', 4).thread;
    const other = { ...old, id: 'other', title: 'Other' };
    responses.command = async (method) =>
      method === 'thread.rename' ? renameRead.promise : JSON.stringify(snapshot('active', 4));
    responses.threads = async (_search, cwd) => (cwd ? pageRead.promise : listRead.promise);
    try {
      await store.chooseThread('thread');
      store.mode = 'all';
      store.threads = [old];
      store.expandedWorkspaces = ['/repo'];
      if (!fromEvent) {
        store.beginRename();
        store.renameName = 'Renamed';
        renaming = store.renameThread();
      }
      // The rename can complete after the user returns to the browser. Only
      // browser pages issue directory reads; chat itself must not start one.
      store.backToThreads();
      const listing = store.refreshTask;
      assert.ok(listing);
      await tick();
      assert.equal(store.screen, 'threads');
      assert.ok(calls.threadReads.some((read) => !read.indexed && read.cwd === undefined));
      const expanding = store.loadWorkspaceThreads('/repo');
      assert.ok(calls.threadReads.some((read) => !read.indexed && read.cwd === '/repo'));
      if (fromEvent) {
        store.receive({
          type: 'event',
          epoch: 'epoch',
          seq: 5,
          event: {
            type: 'thread.changed',
            thread: { ...old, title: 'Renamed' },
          },
        });
      } else {
        renameRead.resolve(JSON.stringify({ thread: { ...old, title: 'Renamed' } }));
        assert.equal(
          await renaming,
          false,
          'The completed rename must not reopen a sheet after leaving chat',
        );
        assert.equal(store.renameState, '');
        assert.equal(store.snapshot!.thread.title, 'Renamed');
      }
      listRead.resolve({ data: [old, other], nextCursor: 'list-more' });
      pageRead.resolve({ data: [old, other], nextCursor: 'page-more' });
      await Promise.all([listing, expanding]);
      assert.deepEqual(
        store.threads.map((thread) => thread.title),
        ['Renamed', 'Other'],
      );
      assert.deepEqual(
        store.workspacePage('/repo').threads.map((thread) => thread.title),
        ['Renamed', 'Other'],
      );
      assert.equal(store.nextThreads, 'list-more');
      assert.equal(store.workspacePage('/repo').cursor, 'page-more');
      responses.threads = async () => ({
        data: [{ ...old, title: 'Fresh server name' }],
        nextCursor: null,
      });
      await store.loadList();
      assert.equal(
        store.threads[0].title,
        'Fresh server name',
        'An update before the read cannot permanently override later server data',
      );
    } finally {
      renameRead.resolve(JSON.stringify({ thread: { ...old, title: 'Renamed' } }));
      await renaming;
      listRead.resolve({ data: [], nextCursor: null });
      pageRead.resolve({ data: [], nextCursor: null });
      store.dispose();
    }
  }
});

test('Harmony late filtered lists retain names newly matching the query and remove renamed nonmatches', async () => {
  for (const newName of ['Wanted', 'Different']) {
    const { store, responses, activate } = mockedStore();
    activate();
    const pending = deferred<ThreadPageResult>();
    const old = {
      ...snapshot('active', 4).thread,
      title: newName === 'Wanted' ? 'Different' : 'Wanted',
    };
    responses.threads = () => pending.promise;
    try {
      store.mode = 'all';
      store.search = 'Wanted';
      store.threads = old.title === 'Wanted' ? [old] : [];
      const listing = store.loadList();
      store.receive({
        type: 'event',
        epoch: 'epoch',
        seq: 5,
        event: {
          type: 'thread.changed',
          thread: { ...old, title: newName },
        },
      });
      pending.resolve({ data: old.title === 'Wanted' ? [old] : [], nextCursor: null });
      await listing;
      assert.deepEqual(
        store.threads.map((thread) => thread.title),
        newName === 'Wanted' ? ['Wanted'] : [],
      );
    } finally {
      pending.resolve({ data: [], nextCursor: null });
      store.dispose();
    }
  }
});

test('Harmony rename verification never discards a changed draft even if an earlier uncertain name is confirmed', async () => {
  const { store, responses, activate, liveCommandError } = mockedStore();
  activate();
  responses.command = async (method) => {
    if (method === 'thread.subscribe') return JSON.stringify(snapshot('active', 4));
    throw liveCommandError();
  };
  responses.snapshot = async () => ({
    ...snapshot('active', 4),
    thread: { ...snapshot('active', 4).thread, title: 'First' },
  });
  try {
    await store.chooseThread('thread');
    store.beginRename();
    store.renameName = 'First';
    await store.renameThread();
    store.renameName = 'Second draft';
    assert.equal(await store.refreshRenameOutcome(), false);
    assert.equal(store.renameName, 'Second draft');
    assert.equal(store.snapshot!.thread.title, 'First');
    assert.equal(store.canSaveRename, true);
  } finally {
    store.dispose();
  }
});

test('Harmony first snapshot seeds old requests but replays a newer buffered question after its cursor', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'remote';
  await store.notifications.initialize({ abilityInfo: { bundleName: 'com.example.phone' } });
  await store.notifications.enable();
  store.background();
  const pending = deferred<string>();
  responses.command = () => pending.promise;
  const opening = store.chooseThread('thread');
  await tick();
  const old: PendingRequest = {
    id: 'old-question',
    threadId: 'thread',
    kind: 'userInput',
    title: 'old',
    detail: '',
  };
  const fresh: PendingRequest = { ...old, id: 'new-question', title: 'new' };
  try {
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 4,
      event: { type: 'request.pending', request: old },
    });
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 12,
      event: { type: 'request.pending', request: fresh },
    });
    store.receive(delta(13, 'live output'));
    pending.resolve(JSON.stringify({ ...snapshot('initial', 10), pendingRequests: [old] }));
    await opening;
    await store.notifications.publications;
    await store.notifications.writes;
    assert.equal(calls.notifications.length, 1, 'Only the post-snapshot question alerts');
    assert.deepEqual(
      store.snapshot!.pendingRequests.map((request) => request.id),
      ['old-question', 'new-question'],
    );
    store.receive({
      type: 'event',
      epoch: 'reconnect',
      seq: 1,
      event: { type: 'request.pending', request: fresh },
    });
    await store.notifications.publications;
    assert.equal(calls.notifications.length, 1, 'Reconnect cannot replay the alert');
  } finally {
    store.dispose();
  }
});

test('Harmony failed initial snapshot consumes buffered history without suppressing future new questions', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'remote';
  await store.notifications.initialize({ abilityInfo: { bundleName: 'com.example.phone' } });
  await store.notifications.enable();
  const pending = deferred<string>();
  responses.command = () => pending.promise;
  const opening = store.chooseThread('thread');
  await tick();
  const request: PendingRequest = {
    id: 'old',
    threadId: 'thread',
    kind: 'userInput',
    title: 'old',
    detail: '',
  };
  try {
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 1,
      event: { type: 'request.pending', request },
    });
    pending.reject(new Error('metadata unavailable'));
    await opening;
    await store.notifications.publications;
    assert.equal(calls.notifications.length, 0);
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 2,
      event: { type: 'request.pending', request },
    });
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 3,
      event: { type: 'request.pending', request: { ...request, id: 'new' } },
    });
    await store.notifications.publications;
    assert.equal(calls.notifications.length, 1);
  } finally {
    store.dispose();
  }
});

test('Harmony clears a viewed thread and suppresses visible-session alerts while preserving background and explicit test notifications', async () => {
  const { store, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'remote';
  await store.notifications.initialize({ abilityInfo: { bundleName: 'com.example.phone' } });
  await store.notifications.enable();
  const complete = (seq: number, turnId = `turn-${seq}`) =>
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq,
      event: { type: 'turn.completed', threadId: 'thread', turnId, status: 'completed' },
    });
  const question = (seq: number, kind: PendingRequest['kind'] = 'userInput') =>
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq,
      event: {
        type: 'request.pending',
        request: { id: `request-${seq}`, threadId: 'thread', kind, title: '', detail: '' },
      },
    });
  try {
    complete(5);
    question(6);
    question(7, 'command');
    await store.notifications.publications;
    assert.equal(calls.notifications.length, 3);
    await store.chooseThread('thread');
    await store.notifications.publications;
    assert.deepEqual(
      calls.canceledNotifications,
      calls.notifications.map((entry) => entry.id),
    );

    complete(8);
    question(9);
    question(10, 'command');
    await store.notifications.publications;
    assert.equal(
      calls.notifications.length,
      3,
      'The visible thread consumes new reminders silently',
    );
    await store.notifications.test({ serverId: 'server', targetId: 'remote', threadId: 'thread' });
    assert.equal(
      calls.notifications.length,
      4,
      'Explicit notification testing is still available in the visible thread',
    );

    store.background();
    complete(11);
    question(12);
    question(13, 'command');
    await store.notifications.publications;
    assert.equal(
      calls.notifications.length,
      7,
      'Selection alone does not suppress notifications while backgrounded',
    );
    store.onForeground();
    await store.notifications.publications;
    assert.equal(
      calls.canceledNotifications.length,
      7,
      'Restoring the thread clears all of its categories, including the test',
    );

    store.background();
    complete(14, 'turn-8');
    await store.notifications.publications;
    assert.equal(
      calls.notifications.length,
      7,
      'A reminder consumed while visible is not replayed in the background',
    );
    store.onForeground();
    store.backToThreads();
    complete(15);
    await store.notifications.publications;
    assert.equal(
      calls.notifications.length,
      8,
      'A selected thread outside the chat screen is not considered viewed',
    );
  } finally {
    store.dispose();
  }
});

test('Harmony failed or background-only thread opens retain notifications until the conversation is displayed', async () => {
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'remote';
  await store.notifications.initialize({ abilityInfo: { bundleName: 'com.example.phone' } });
  await store.notifications.enable();
  store.receive({
    type: 'event',
    epoch: 'epoch',
    seq: 5,
    event: { type: 'turn.completed', threadId: 'thread', turnId: 'turn-5', status: 'completed' },
  });
  await store.notifications.publications;
  responses.command = async () => {
    throw new Error('temporarily unavailable');
  };
  try {
    await store.chooseThread('thread');
    await store.notifications.publications;
    assert.equal(store.snapshot, undefined);
    assert.equal(
      calls.canceledNotifications.length,
      0,
      'An unsuccessful open does not mark the session as viewed',
    );
    store.background();
    responses.command = async () => JSON.stringify(snapshot('confirmed', 6));
    await store.chooseThread('thread');
    await store.notifications.publications;
    assert.ok(store.snapshot);
    assert.equal(
      calls.canceledNotifications.length,
      0,
      'A snapshot which finishes in the background is not viewed',
    );
    store.onForeground();
    await store.notifications.publications;
    assert.deepEqual(calls.canceledNotifications, [calls.notifications[0]!.id]);
  } finally {
    store.dispose();
  }
});

test('Harmony removes notifications from older versions when thread metadata or a snapshot identifies a subagent', async () => {
  for (const source of ['metadata', 'legacy', 'snapshot']) {
    const { store, responses, calls, activate } = mockedStore();
    activate();
    store.activeServerId = 'server';
    store.activeTargetId = 'remote';
    await store.notifications.initialize({ abilityInfo: { bundleName: 'com.example.phone' } });
    await store.notifications.enable();
    store.background();
    try {
      store.receive({
        type: 'event',
        epoch: 'epoch',
        seq: 5,
        event: {
          type: 'turn.completed',
          threadId: 'thread',
          turnId: 'old-alert',
          status: 'completed',
        },
      });
      await store.notifications.publications;
      assert.equal(calls.notifications.length, 1);
      const child = {
        ...snapshot('child', 6).thread,
        isSubagent: source === 'legacy' ? undefined : true,
        source: source === 'legacy' ? 'subAgent' : 'exec',
      };
      if (source === 'snapshot') {
        responses.command = async () => JSON.stringify({ ...snapshot('child', 6), thread: child });
        await store.chooseThread('thread');
      } else {
        store.receive({
          type: 'event',
          epoch: 'epoch',
          seq: 6,
          event: { type: 'thread.changed', thread: child },
        });
      }
      await store.notifications.publications;
      assert.deepEqual(calls.canceledNotifications, [calls.notifications[0]!.id], source);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony cached conversations show immediately as previews, gate actions and reconcile only fresh history', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  const cached = snapshot('cached reply', 1);
  cached.items.unshift({
    id: 'old-page',
    turnId: 'old',
    type: 'agentMessage',
    role: 'assistant',
    text: 'stale old page',
  });
  cached.nextCursor = 'earlier';
  cached.pendingRequests = [
    {
      id: 'approval',
      threadId: 'thread',
      kind: 'command',
      title: 'old approval',
      detail: '',
      decisions: ['accept'],
    },
  ];
  cached.metadata = { permissions: { updatedAt: 1, approvalPolicy: 'never' } };
  store.snapshotCache.put(
    JSON.stringify(['', 'local', 'https://example.com', sha256(`codex_phone=${token}`)]),
    cached,
  );
  const pending = deferred<string>();
  const commands: string[] = [];
  let historyReads = 0;
  responses.command = (method) => {
    commands.push(method);
    return pending.promise;
  };
  responses.snapshot = async () => {
    historyReads++;
    return cached;
  };
  const opening = store.chooseThread('thread');
  try {
    assert.equal(store.snapshot?.items[1].text, 'cached reply');
    assert.equal(store.loading, false);
    assert.equal(store.previewOnly, true);
    assert.equal(store.ready, false);
    assert.equal(store.readOnly, true);
    assert.equal(store.snapshot?.metadata, undefined);
    assert.deepEqual(store.pendingRequests, []);
    store.draft = 'must not send from a preview';
    await store.send();
    await store.answerRequest('approval', 'accept', []);
    store.beginRename();
    store.renameName = 'New name';
    assert.equal(store.canSaveRename, false);
    assert.equal(await store.renameThread(), false);
    await store.tryResumeEditing();
    await store.loadOlder();
    assert.deepEqual(commands, ['thread.subscribe']);
    assert.equal(historyReads, 0);
    store.receive(delta(12, ' live tail'));
    assert.equal(
      store.snapshot?.items[1].text,
      'cached reply',
      'live deltas must not mix with stale preview text',
    );
    pending.resolve(JSON.stringify(snapshot('fresh reply', 10)));
    await opening;
    assert.equal(store.previewOnly, false);
    assert.equal(store.ready, true);
    assert.equal(store.readOnly, false);
    assert.deepEqual(
      store.snapshot?.items.map((item) => item.id),
      ['message'],
    );
    assert.equal(store.snapshot?.items[0].text, 'fresh reply live tail');
  } finally {
    pending.resolve(JSON.stringify(snapshot('fresh reply', 10)));
    await opening;
    store.dispose();
  }
});

test('Harmony reads an HTTP preview after 400 ms without waiting for a pending live subscription', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  const history = snapshot('persisted preview', 6);
  history.pendingRequests = [
    { id: 'old', threadId: 'thread', kind: 'command', title: 'Old approval', detail: '' },
  ];
  history.metadata = { permissions: { updatedAt: 1, approvalPolicy: 'never' } };
  let reads = 0;
  responses.command = () => pending.promise;
  responses.snapshot = async () => {
    reads++;
    return history;
  };
  const opening = store.chooseThread('thread');
  try {
    assert.equal(store.loading, true);
    context.mock.timers.tick(399);
    await tick();
    assert.equal(reads, 0);
    context.mock.timers.tick(1);
    await tick();
    assert.equal(reads, 1);
    assert.equal(store.loading, false);
    assert.equal(store.previewOnly, true);
    assert.equal(store.syncing, true);
    assert.equal(store.ready, false);
    assert.equal(store.snapshot?.items[0].text, 'persisted preview');
    assert.equal(store.snapshot?.metadata, undefined);
    assert.deepEqual(store.pendingRequests, []);
    assert.equal(
      history.pendingRequests.length,
      1,
      'preview display must not mutate the original HTTP response',
    );
    pending.resolve(JSON.stringify(snapshot('live authoritative reply', 8)));
    await opening;
    assert.equal(store.snapshot?.items[0].text, 'live authoritative reply');
    assert.equal(store.previewOnly, false);
    assert.equal(store.ready, true);
  } finally {
    pending.resolve(JSON.stringify(snapshot('live authoritative reply', 8)));
    await opening;
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony late speculative HTTP results cannot overwrite an authoritative reply or a different conversation', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const navigation of ['stay', 'switch']) {
    const { store, responses, activate } = mockedStore();
    activate();
    const pending = deferred<string>();
    const history = deferred<ThreadSnapshot>();
    responses.command = (_method, params) => {
      const id = (JSON.parse(params) as { threadId: string }).threadId;
      if (id === 'thread') return pending.promise;
      const other = snapshot('other live reply', 8);
      other.thread.id = id;
      return Promise.resolve(JSON.stringify(other));
    };
    responses.snapshot = () => history.promise;
    const opening = store.chooseThread('thread');
    try {
      context.mock.timers.tick(400);
      await tick();
      if (navigation === 'switch') await store.chooseThread('other');
      pending.resolve(JSON.stringify(snapshot('live reply', 8)));
      await opening;
      history.resolve(snapshot('late HTTP preview', 20));
      await tick();
      assert.equal(store.snapshot?.thread.id, navigation === 'switch' ? 'other' : 'thread');
      assert.equal(
        store.snapshot?.items[0].text,
        navigation === 'switch' ? 'other live reply' : 'live reply',
      );
      assert.equal(store.previewOnly, false);
      assert.equal(store.ready, true);
    } finally {
      pending.resolve(JSON.stringify(snapshot('live reply', 8)));
      history.resolve(snapshot('late HTTP preview', 20));
      await opening;
      store.dispose();
    }
  }
  context.mock.timers.reset();
});

test('Harmony a failed authoritative subscription preserves a cached preview without enabling actions', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  store.snapshotCache.put(
    JSON.stringify(['', 'local', 'https://example.com', sha256(`codex_phone=${token}`)]),
    snapshot('cached reply', 2),
  );
  responses.command = async () => {
    throw new Error('backend read failed');
  };
  try {
    await store.chooseThread('thread');
    assert.equal(store.snapshot?.items[0].text, 'cached reply');
    assert.equal(store.loading, false);
    assert.equal(store.previewOnly, true);
    assert.equal(store.syncFailed, true);
    assert.equal(store.ready, false);
    assert.equal(store.readOnly, true);
    assert.match(store.error, /backend read failed/);
  } finally {
    store.dispose();
  }
});

test('Harmony preview caches remain scoped and logout clears cached conversation bodies', async () => {
  for (const changed of ['server', 'target', 'origin']) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.activeServerId = 'server';
    store.activeTargetId = 'local';
    const scope = JSON.stringify([
      'server',
      'local',
      'https://example.com',
      sha256(`codex_phone=${token}`),
    ]);
    store.snapshotCache.put(scope, snapshot('private cached body', 2));
    if (changed === 'server') store.activeServerId = 'other';
    else if (changed === 'target') store.activeTargetId = 'other';
    else store.api!.origin = 'https://other.example';
    const pending = deferred<string>();
    responses.command = () => pending.promise;
    const opening = store.chooseThread('thread');
    try {
      assert.equal(store.snapshot, undefined, changed);
      assert.equal(store.loading, true);
      pending.resolve(JSON.stringify(snapshot('current scope reply', 4)));
      await opening;
      await store.forget();
      if (changed === 'server')
        assert.ok(
          store.snapshotCache.get(scope, 'thread'),
          'logging out of another server preserves this authorization partition',
        );
      else assert.equal(store.snapshotCache.get(scope, 'thread'), undefined);
      assert.equal(store.snapshot, undefined);
    } finally {
      pending.resolve(JSON.stringify(snapshot('current scope reply', 4)));
      await opening;
      store.dispose();
    }
  }
});

test('Harmony coalesces concurrent snapshots but a new connection generation rejects the old result', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('previous reply', 1);
  const old = deferred<string>();
  const current = deferred<string>();
  let reads = 0;
  responses.command = () => (++reads === 1 ? old.promise : current.promise);
  const first = store.syncSnapshot();
  const joined = store.syncSnapshot();
  let second: Promise<void> | undefined;
  try {
    assert.equal(first, joined);
    assert.equal(reads, 1);
    store.syncGeneration++;
    second = store.syncSnapshot();
    assert.notEqual(second, first);
    assert.equal(reads, 2);
    current.resolve(JSON.stringify(snapshot('new connection reply', 10)));
    await second;
    old.resolve(JSON.stringify(snapshot('late old connection reply', 5)));
    await first;
    assert.equal(store.snapshot?.items[0].text, 'new connection reply');
    assert.equal(store.ready, true);
    assert.equal(store.syncFailed, false);
  } finally {
    old.resolve(JSON.stringify(snapshot('late old connection reply', 5)));
    current.resolve(JSON.stringify(snapshot('new connection reply', 10)));
    await Promise.allSettled([first, joined, ...(second ? [second] : [])]);
    store.dispose();
  }
});

test('Harmony backend reconnect invalidates pending snapshots even while the phone WebSocket stays open', async () => {
  for (const outcome of ['success', 'failure']) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.screen = 'chat';
    store.selected = 'thread';
    store.snapshot = snapshot('previous reply', 1);
    const old = deferred<string>();
    const current = deferred<string>();
    let reads = 0;
    responses.command = () => (++reads === 1 ? old.promise : current.promise);
    const first = store.syncSnapshot();
    let second: Promise<void> | undefined;
    try {
      store.receive({
        type: 'event',
        epoch: 'epoch',
        seq: 2,
        event: {
          type: 'connection',
          connection: { connected: false, message: 'backend reconnecting', sharedBackend: true },
        },
      });
      assert.equal(store.live, true, 'the phone-to-gateway socket did not close');
      assert.equal(store.ready, false);
      store.receive({
        type: 'event',
        epoch: 'epoch',
        seq: 3,
        event: {
          type: 'connection',
          connection: connectedBootstrap().connection,
        },
      });
      second = store.syncSnapshot();
      assert.notEqual(second, first, 'backend generation change must trigger a fresh snapshot');
      assert.equal(reads, 2);
      assert.equal(store.syncing, true);
      assert.equal(store.ready, false);
      if (outcome === 'success') old.resolve(JSON.stringify(snapshot('stale backend reply', 5)));
      else old.reject(new Error('old backend request failed'));
      await first;
      assert.equal(store.snapshot?.items[0].text, 'previous reply', outcome);
      assert.equal(
        store.syncing,
        true,
        'the old request must not finish the replacement synchronization',
      );
      assert.equal(
        store.ready,
        false,
        'backend connected is not proof that the replacement snapshot is ready',
      );
      assert.equal(store.syncFailed, false, 'an obsolete failure must not poison the new request');
      current.resolve(JSON.stringify(snapshot('reconnected backend reply', 10)));
      await second;
      await tick();
      assert.equal(store.snapshot?.items[0].text, 'reconnected backend reply');
      assert.equal(store.syncing, false);
      assert.equal(store.ready, true);
    } finally {
      old.resolve(JSON.stringify(snapshot('stale backend reply', 5)));
      current.resolve(JSON.stringify(snapshot('reconnected backend reply', 10)));
      await Promise.allSettled([first, ...(second ? [second] : [])]);
      store.dispose();
    }
  }
});

test('Harmony slow draft restoration does not block message display and gates typing until the draft is ready', async () => {
  const { store, activate } = mockedStore();
  activate();
  const draft = deferred<string>();
  store.drafts!.get = () => draft.promise;
  const opening = store.chooseThread('thread');
  try {
    await tick();
    assert.equal(store.snapshot?.items[0].text, 'confirmed');
    assert.equal(store.loading, false);
    assert.equal(store.previewOnly, false);
    assert.equal(store.draftLoading, true);
    assert.equal(store.ready, false);
    assert.equal(store.readOnly, true);
    store.setDraft('typing must wait for restoration');
    assert.equal(store.draft, '');
    draft.resolve('saved draft');
    await opening;
    assert.equal(store.draft, 'saved draft');
    assert.equal(store.draftLoading, false);
    assert.equal(store.ready, true);
    store.setDraft('new user input');
    assert.equal(store.draft, 'new user input');
  } finally {
    draft.resolve('saved draft');
    await opening;
    store.dispose();
  }
});

test('Harmony reopening the same thread never restores a stale draft before its pending save completes', async () => {
  const { store, preferences, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('previous reply', 1);
  store.draft = 'latest unsaved draft';
  const key = 'https://example.com|local|thread';
  preferences.set(key, 'older persisted draft');
  const saved = deferred<void>();
  store.drafts!.put = async (target, value) => {
    await saved.promise;
    preferences.set(target, value);
  };
  const opening = store.chooseThread('thread');
  try {
    await tick();
    assert.equal(
      store.snapshot?.items[0].text,
      'confirmed',
      'the message read remains independent of the draft write',
    );
    saved.resolve();
    await opening;
    assert.equal(store.draft, 'latest unsaved draft');
    assert.equal(preferences.get(key), 'latest unsaved draft');
  } finally {
    saved.resolve();
    await opening;
    store.dispose();
  }
});

test('Harmony leaving a thread before its draft is restored never saves an empty replacement or leaks previous settings', async () => {
  const { store, responses, preferences, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  store.selected = 'first';
  store.draft = 'first draft';
  store.settings = { model: 'first-model', effort: 'high' };
  const draft = deferred<string>();
  const writes: { key: string; text: string }[] = [];
  preferences.set('https://example.com|local|middle', 'middle saved draft');
  preferences.set('https://example.com|local|last', 'last saved draft');
  store.drafts!.get = (key, fallback) =>
    key.endsWith('|middle') ? draft.promise : Promise.resolve(preferences.get(key) ?? fallback);
  store.drafts!.put = async (key, text) => {
    writes.push({ key, text });
    preferences.set(key, text);
  };
  responses.command = async (_method, params) => {
    const id = (JSON.parse(params) as { threadId: string }).threadId;
    const incoming = snapshot(`${id} reply`, 5);
    incoming.thread.id = id;
    incoming.settings = { model: `${id}-model` };
    return JSON.stringify(incoming);
  };
  const middle = store.chooseThread('middle');
  try {
    assert.deepEqual(
      store.settings,
      {},
      'a new uncached selection cannot inherit the previous model',
    );
    await tick();
    assert.equal(store.snapshot?.items[0].text, 'middle reply');
    assert.equal(
      store.settings.model,
      'middle-model',
      'fresh snapshot settings do not wait for a slow draft',
    );
    assert.equal(store.draftLoading, true);
    await store.chooseThread('last');
    assert.equal(store.draft, 'last saved draft');
    assert.equal(store.settings.model, 'last-model');
    draft.resolve('middle saved draft');
    await middle;
    assert.equal(store.draft, 'last saved draft');
    assert.equal(store.settings.model, 'last-model');
    assert.equal(preferences.get('https://example.com|local|middle'), 'middle saved draft');
    assert.equal(
      writes.some((write) => write.key.endsWith('|middle')),
      false,
      'an unrestored empty editor is not a new draft',
    );
  } finally {
    draft.resolve('middle saved draft');
    await middle;
    store.dispose();
  }
});

test('Harmony uses newer HTTP preview history when live attachment returns an older cursor and replays its tail once', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  responses.command = () => pending.promise;
  responses.snapshot = async () => snapshot('newer history', 20);
  const opening = store.chooseThread('thread');
  try {
    context.mock.timers.tick(400);
    await tick();
    assert.equal(store.snapshot?.items[0].text, 'newer history');
    store.receive(delta(21, ' live tail'));
    assert.equal(store.snapshot?.items[0].text, 'newer history');
    pending.resolve(JSON.stringify({ ...snapshot('older attachment reply', 10), readOnly: false }));
    await opening;
    assert.equal(store.snapshot?.items[0].text, 'newer history live tail');
    assert.equal(store.previewOnly, false);
    assert.equal(store.readOnly, false);
    assert.equal(store.ready, true);
  } finally {
    pending.resolve(JSON.stringify(snapshot('older attachment reply', 10)));
    await opening;
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony streams one timeline update per text batch and ignores unrelated layout events', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('base', 1);
  let changed = 0;
  store.onTimelineChanged = () => changed++;
  try {
    for (let seq = 2; seq <= 101; seq++) store.receive(delta(seq, 'x'));
    assert.equal(changed, 0);
    assert.equal(store.snapshot.items[0].text, 'base');
    context.mock.timers.tick(32);
    assert.equal(changed, 1);
    assert.equal(store.snapshot.items[0].text, 'base' + 'x'.repeat(100));
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 102,
      event: { type: 'thread.metadata.updated', threadId: 'thread', metadata: {} },
    });
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 103,
      event: {
        type: 'item.updated',
        threadId: 'other',
        item: { ...store.snapshot.items[0], id: 'other' },
      },
    });
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 104,
      event: { type: 'thread.changed', thread: { ...store.snapshot.thread, title: 'new title' } },
    });
    assert.equal(changed, 1);
    assert.equal(store.snapshot.thread.title, 'new title');
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 105,
      event: {
        type: 'thread.changed',
        thread: {
          ...store.snapshot.thread,
          lastActivityAt:
            (store.snapshot.thread.lastActivityAt || store.snapshot.thread.updatedAt) + 1,
        },
      },
    });
    assert.equal(
      changed,
      2,
      'New activity must allow the visible tail to acknowledge its read state',
    );
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony flushes queued text before final messages and pending approvals without waiting for the timer', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('base', 1);
  let changed = 0;
  store.onTimelineChanged = () => changed++;
  try {
    store.receive(delta(2, ' text'));
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 3,
      event: {
        type: 'item.updated',
        threadId: 'thread',
        item: { ...store.snapshot.items[0], text: 'base text final' },
      },
    });
    assert.equal(store.snapshot.items[0].text, 'base text final');
    assert.equal(changed, 2);
    store.receive(delta(4, ' tail'));
    const request: PendingRequest = {
      id: 'approval',
      threadId: 'thread',
      kind: 'command',
      title: 'Approve',
      detail: 'Synthetic command',
      decisions: ['accept', 'decline'],
    };
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 5,
      event: { type: 'request.pending', request },
    });
    assert.equal(store.snapshot.items[0].text, 'base text final tail');
    assert.deepEqual(store.snapshot.pendingRequests, [request]);
    assert.equal(changed, 4);
    context.mock.timers.tick(32);
    assert.equal(changed, 4);
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony reconciles queued deltas against a concurrent snapshot exactly once', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, activate, responses } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('base', 1);
  const response = deferred<string>();
  responses.command = () => response.promise;
  const synchronizing = store.syncSnapshot();
  try {
    store.receive(delta(2, ' x'));
    store.receive(delta(3, 'y'));
    response.resolve(JSON.stringify(snapshot('base x', 2)));
    await synchronizing;
    assert.equal(store.snapshot?.items[0].text, 'base xy');
    context.mock.timers.tick(32);
    assert.equal(store.snapshot?.items[0].text, 'base xy');
  } finally {
    response.resolve(JSON.stringify(snapshot('base x', 2)));
    await synchronizing;
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony queued text is drained before selection, target exit and disposal and cannot enter a new view', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 'thread';
  store.snapshot = snapshot('old', 1);
  try {
    store.receive(delta(2, ' tail'));
    await store.chooseThread('new-thread');
    context.mock.timers.tick(32);
    assert.equal(store.snapshot?.thread.id, 'new-thread');
    assert.equal(store.snapshot?.items[0].text, 'confirmed');
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 5,
      event: {
        type: 'item.delta',
        threadId: 'new-thread',
        itemId: 'message',
        turnId: 'turn',
        delta: ' discarded',
      },
    });
    await store.showServers();
    context.mock.timers.tick(32);
    assert.equal(store.snapshot, undefined);
    activate();
    store.snapshot = snapshot('last', 10);
    store.selected = 'thread';
    store.receive(delta(11, ' done'));
    let changes = 0;
    store.onTimelineChanged = () => changes++;
    store.dispose();
    const atDisposal = changes;
    context.mock.timers.tick(32);
    assert.equal(changes, atDisposal);
    assert.equal(store.snapshot?.items[0].text, 'last done');
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony incremental replies reconstruct authoritative deletions and order without resurrecting cached tail', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  const first = snapshot('unchanged', 1);
  first.items.push(
    { ...first.items[0], id: 'removed', text: 'gone' },
    { ...first.items[0], id: 'edited', text: 'before' },
  );
  first.history = historyCursor(first.items);
  const next = snapshot('unchanged', 2);
  next.items = [
    { ...first.items[2], text: 'after' },
    first.items[0],
    { ...first.items[0], id: 'new', text: 'added' },
  ];
  next.history = historyCursor(next.items);
  let reads = 0;
  responses.command = async (method, raw) => {
    assert.equal(method, 'thread.subscribe');
    reads++;
    const params = JSON.parse(raw);
    if (reads === 1) {
      assert.equal(params.history, undefined);
      return JSON.stringify(first);
    }
    assert.deepEqual(params.history, first.history);
    return JSON.stringify({
      ...next,
      items: [next.items[0], next.items[2]],
      delta: { baseRevision: first.history!.revision, order: next.items.map((item) => item.id) },
    });
  };
  try {
    await store.chooseThread('thread');
    await store.syncSnapshot();
    assert.equal(reads, 2);
    assert.deepEqual(
      store.snapshot!.items.map((item) => [item.id, item.text]),
      [
        ['edited', 'after'],
        ['message', 'unchanged'],
        ['new', 'added'],
      ],
    );
    assert.equal(store.ready, true);
  } finally {
    store.dispose();
  }
});

test('Harmony corrupt incremental replies fall back once without replaying commands and manual recovery is explicit', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  const first = snapshot('first', 1);
  first.history = historyCursor(first.items);
  let reads = 0;
  responses.command = async (method, raw) => {
    assert.equal(method, 'thread.subscribe');
    reads++;
    const p = JSON.parse(raw);
    if (reads === 1) return JSON.stringify(first);
    if (reads === 2) {
      assert.ok(p.history);
      assert.equal(p.forceRefresh, undefined);
      return JSON.stringify({
        ...first,
        items: [],
        delta: { baseRevision: 'wrong', order: ['message'] },
      });
    }
    if (reads === 3) {
      assert.equal(p.history, undefined);
      assert.equal(p.forceRefresh, undefined);
      return JSON.stringify(first);
    }
    assert.equal(p.forceRefresh, true);
    assert.equal(p.history, undefined);
    return JSON.stringify(first);
  };
  try {
    await store.chooseThread('thread');
    await store.syncSnapshot();
    assert.equal(reads, 3);
    await store.refreshPage();
    assert.equal(reads, 4);
    assert.equal(store.snapshot!.items[0].text, 'first');
  } finally {
    store.dispose();
  }
});

test('Harmony saved history permits local drafting while authoritative access is pending', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  const scope = JSON.stringify([
    '',
    'local',
    'https://example.com',
    sha256(`codex_phone=${token}`),
  ]);
  store.snapshotCache.put(scope, snapshot('saved', 1));
  const pending = deferred<string>();
  responses.command = () => pending.promise;
  const opening = store.chooseThread('thread');
  try {
    await tick();
    assert.equal(store.canEditDraft, true);
    assert.equal(store.ready, false);
    store.setDraft('compose without waiting');
    assert.equal(store.draft, 'compose without waiting');
    pending.resolve(JSON.stringify(snapshot('latest', 4)));
    await opening;
    assert.equal(store.draft, 'compose without waiting');
    assert.equal(store.ready, true);
  } finally {
    pending.resolve(JSON.stringify(snapshot('latest', 4)));
    await opening;
    store.dispose();
  }
});

test('Harmony ignores resync for a different conversation without triggering current history reads', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  let reads = 0;
  responses.command = async (_method, raw) => {
    reads++;
    const value = snapshot('current', reads);
    value.thread.id = JSON.parse(raw).threadId;
    return JSON.stringify(value);
  };
  try {
    await store.chooseThread('thread');
    const before = reads;
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 20,
      event: { type: 'resync', threadId: 'other' },
    });
    await tick();
    assert.equal(reads, before);
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 21,
      event: { type: 'resync', threadId: 'thread' },
    });
    await tick();
    assert.equal(reads, before + 1);
  } finally {
    store.dispose();
  }
});

test('Harmony app-private replica storage survives a restart and serialized purge cannot resurrect old content', async () => {
  const files = new Map<string, string>();
  const handles = new Map<number, string>();
  let handle = 0;
  const writePaths: string[] = [];
  const fileIo = {
    OpenMode: { CREATE: 1, WRITE_ONLY: 2, TRUNC: 4 },
    stat: async (path: string) => {
      const value = files.get(path);
      if (value === undefined) throw Error('missing');
      return { size: Buffer.byteLength(value) };
    },
    readText: async (path: string) => files.get(path)!,
    open: async (path: string) => {
      const fd = ++handle;
      handles.set(fd, path);
      return { fd };
    },
    write: async (fd: number, value: string) => {
      writePaths.push(handles.get(fd)!);
      files.set(handles.get(fd)!, value);
    },
    fsync: async () => {},
    close: async () => {},
    unlink: async (path: string) => {
      files.delete(path);
    },
    rename: async (from: string, to: string) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
  };
  const kits = new Map<string, object>([['@kit.CoreFileKit', { fileIo }]]);
  interface HistoryCache {
    put(scope: string, value: ThreadSnapshot): void;
    get(scope: string, id: string): ThreadSnapshot | undefined;
    clearServer(id: string): void;
  }
  interface Catalog {
    put(scope: string, query: string, value: string): void;
    get(scope: string, query: string): string | undefined;
    clearServer(id: string): void;
  }
  interface Store {
    restore(): Promise<void>;
    flush(): Promise<void>;
  }
  const History = nativeModule<{ SnapshotCache: new () => HistoryCache }>(
    'model/SnapshotCache',
    kits,
  ).SnapshotCache;
  const Catalog = nativeModule<{ CatalogCache: new () => Catalog }>(
    'model/CatalogCache',
    kits,
  ).CatalogCache;
  const Store = nativeModule<{
    ConversationCacheStore: new (path: string, history: HistoryCache, catalog: Catalog) => Store;
  }>('transport/ConversationCacheStore', kits).ConversationCacheStore;
  const history = new History();
  const catalog = new Catalog();
  const store = new Store('/private', history, catalog);
  const scope = '["server","target","origin","auth"]';
  history.put(scope, snapshot('persisted', 1));
  catalog.put(scope, 'workspaces', '{"data":[]}');
  await store.flush();
  const initialWrites = writePaths.length;
  await store.flush();
  assert.equal(
    writePaths.length,
    initialWrites,
    'unchanged entries and manifest are not rewritten',
  );
  history.put(scope, snapshot('persisted updated', 2));
  await store.flush();
  assert.equal(
    writePaths
      .slice(initialWrites)
      .filter((path) => !path.endsWith('/conversation-cache-v2.json.tmp')).length,
    1,
    'only the changed conversation body is written, not the catalog',
  );
  const restoredHistory = new History();
  const restoredCatalog = new Catalog();
  await new Store('/private', restoredHistory, restoredCatalog).restore();
  assert.equal(restoredHistory.get(scope, 'thread')!.items[0].text, 'persisted updated');
  assert.equal(restoredHistory.get(scope, 'thread')!.readOnly, true);
  assert.equal(restoredCatalog.get(scope, 'workspaces'), '{"data":[]}');
  const pending = store.flush();
  history.clearServer('server');
  catalog.clearServer('server');
  await store.flush();
  await pending;
  const purged = new History();
  await new Store('/private', purged, new Catalog()).restore();
  assert.equal(purged.get(scope, 'thread'), undefined);
  assert.deepEqual(
    [...files.keys()],
    ['/private/conversation-cache-v2.json'],
    'purge removes all body files after committing the empty manifest',
  );
});

test('Harmony invalid control recovery never retries and invalid full refresh retries only a normal read', async () => {
  for (const retryWrite of [false, true]) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.screen = 'chat';
    store.selected = 'thread';
    store.snapshot = { ...snapshot('known', 1), readOnly: true };
    const commands: { retryWrite?: boolean; forceRefresh?: boolean; history?: unknown }[] = [];
    responses.command = async (_method, raw) => {
      const params = JSON.parse(raw);
      commands.push(params);
      if (commands.length === 1)
        return JSON.stringify({
          ...snapshot('invalid', 2),
          delta: { baseRevision: 'invalid', order: ['message'] },
        });
      assert.equal(params.retryWrite, undefined);
      assert.equal(params.forceRefresh, undefined);
      assert.equal(params.history, undefined);
      return JSON.stringify(snapshot('recovered', 3));
    };
    try {
      if (retryWrite) await assert.rejects(store.syncSnapshot(undefined, true), /接管响应校验失败/);
      else await store.syncSnapshot(undefined, false, true);
      assert.equal(commands.length, retryWrite ? 1 : 2);
      if (!retryWrite) assert.equal(store.snapshot!.items[0].text, 'recovered');
    } finally {
      store.dispose();
    }
  }
});

test('Harmony returning to a target shows its saved list before bootstrap finishes', async () => {
  const { store, responses, context } = mockedStore();
  responses.workspaces = async () => ({
    data: [{ cwd: '/cached', threadCount: 1, activeCount: 0, updatedAt: 1 }],
  });
  let opening: Promise<void> | undefined;
  const boot = deferred<Bootstrap>();
  try {
    await store.initialize(context);
    await store.chooseTarget('server-a', 'local');
    assert.equal(store.workspaces[0].cwd, '/cached');
    await store.showServers();
    responses.bootstrap = () => boot.promise;
    opening = store.chooseTarget('server-a', 'local');
    await tick();
    assert.equal(store.screen, 'threads');
    assert.equal(store.workspaces[0]?.cwd, '/cached');
    assert.equal(store.boot, undefined);
    boot.resolve(connectedBootstrap());
    await opening;
  } catch (error) {
    throw error;
  } finally {
    boot.resolve(connectedBootstrap());
    await opening;
    store.dispose();
  }
});

test('Harmony keeps older pages only while the fresh canonical pagination version still matches', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  const first = snapshot('tail', 1);
  first.nextCursor = 'version-1:older';
  first.history = historyCursor(first.items);
  let reads = 0;
  responses.command = async () => {
    reads++;
    return JSON.stringify(
      reads === 1
        ? first
        : {
            ...first,
            eventCursor: { epoch: 'epoch', seq: reads },
            nextCursor: reads === 2 ? 'version-1:older' : 'version-2:older',
            items: [],
            delta: {
              baseRevision: first.history!.revision,
              order: first.items.map((item) => item.id),
            },
          },
    );
  };
  responses.snapshot = async () => ({
    ...first,
    items: [{ ...first.items[0], id: 'older', text: 'older page' }],
    history: undefined,
    nextCursor: null,
  });
  try {
    await store.chooseThread('thread');
    await store.loadOlder();
    assert.deepEqual(
      store.snapshot!.items.map((item) => item.id),
      ['older', 'message'],
    );
    await store.syncSnapshot();
    assert.deepEqual(
      store.snapshot!.items.map((item) => item.id),
      ['older', 'message'],
    );
    await store.syncSnapshot();
    assert.deepEqual(
      store.snapshot!.items.map((item) => item.id),
      ['message'],
      'new pagination generation invalidates the old prefix',
    );
  } finally {
    store.dispose();
  }
});

test('Harmony malformed saved catalog data is a miss and never interrupts a valid live refresh', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  const scope = JSON.stringify([
    '',
    'local',
    'https://example.com',
    sha256(`codex_phone=${token}`),
  ]);
  try {
    store.mode = 'all';
    store.catalogCache.put(
      scope,
      JSON.stringify(['threads', '', null]),
      '{"data":[{"id":"bad","cwd":"/project"}],"nextCursor":null}',
    );
    assert.doesNotThrow(() => store.restoreListCache());
    assert.deepEqual(store.threads, []);
    responses.threads = async () => ({ data: [snapshot('live', 1).thread], nextCursor: null });
    await store.loadList();
    assert.equal((store.threads as import('../shared/protocol').ThreadSummary[])[0].title, 'Test');
    store.mode = 'workspaces';
    store.workspace = null;
    store.catalogCache.put(
      scope,
      'workspaces',
      '{"data":[{"cwd":"/bad","threadCount":"many","activeCount":1,"updatedAt":1,"visibilityThreads":{}}]}',
    );
    assert.doesNotThrow(() => store.restoreListCache());
    assert.deepEqual(store.workspaces, []);
    responses.workspaces = async () => ({
      data: [{ cwd: '/live', threadCount: 1, activeCount: 0, updatedAt: 1 }],
    });
    await store.loadList();
    assert.equal(
      (store.workspaces as import('../shared/protocol').WorkspaceSummary[])[0].cwd,
      '/live',
    );
  } finally {
    store.dispose();
  }
});

test('Harmony complete workspace membership absorbs thread changes without redundant directory reads', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, calls, activate } = mockedStore();
  activate();
  store.mode = 'workspaces';
  store.workspace = null;
  const thread = snapshot('entry', 1).thread;
  store.workspaces = [
    {
      cwd: thread.cwd,
      threadCount: 1,
      activeCount: 0,
      updatedAt: 1,
      visibilityThreads: [{ id: thread.id, status: 'idle', updatedAt: 1 }],
    },
  ];
  try {
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 1,
      event: {
        type: 'thread.changed',
        thread: { ...thread, title: 'Updated preview', updatedAt: 2 },
      },
    });
    context.mock.timers.tick(2000);
    await tick();
    assert.equal(calls.workspaceReads.length, 0);
    assert.equal(store.threads[0].title, 'Updated preview');
  } finally {
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony corrupt delta recovery discards older pages even when the cursor happens to match', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const first = snapshot('tail', 1);
  first.nextCursor = 'same-cursor';
  first.history = historyCursor(first.items);
  let reads = 0;
  responses.command = async () => {
    reads++;
    if (reads === 2)
      return JSON.stringify({
        ...first,
        items: [],
        delta: { baseRevision: 'bad', order: ['message'] },
      });
    return JSON.stringify({ ...first, eventCursor: { epoch: 'epoch', seq: reads } });
  };
  responses.snapshot = async () => ({
    ...first,
    items: [{ ...first.items[0], id: 'older', text: 'old prefix' }],
    history: undefined,
    nextCursor: null,
  });
  try {
    await store.chooseThread('thread');
    await store.loadOlder();
    assert.equal(store.snapshot!.items.length, 2);
    await store.syncSnapshot();
    assert.equal(reads, 3);
    assert.deepEqual(
      store.snapshot!.items.map((item) => item.id),
      ['message'],
    );
  } finally {
    store.dispose();
  }
});

test('Harmony delivery states stay on the original user bubble through live updates and incremental history', () => {
  const delivery = nativeModule<{ messageDeliveryLabel(item: ConversationItem): string }>(
    'model/MessageDelivery',
  );
  const user: ConversationItem = {
    id: 'submitted-user',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: 'Original input\nwith a second line',
    delivery: 'sending',
    status: 'sending',
  };
  const current = snapshot('Response before confirmation', 1);
  current.items.unshift(user);
  const expected: [ConversationItem['delivery'], string][] = [
    ['sending', '正在提交'],
    ['submitted', '已提交，等待后端确认'],
    ['unknown', '结果待确认'],
    ['failed', '发送失败'],
    ['confirmed', ''],
    [undefined, ''],
  ];
  for (const [status, label] of expected) {
    const incoming = { ...user, delivery: status, status };
    const updated = state.applyEvent(current, {
      type: 'item.updated',
      threadId: 'thread',
      item: incoming,
    })!;
    assert.equal(updated.items[0].delivery, status);
    assert.equal(updated.items[0].text, user.text);
    assert.equal(delivery.messageDeliveryLabel(updated.items[0]), label);
    assert.equal(nativeActivity.activityRows(updated.items)[0].kind, 'item');
    assert.equal(
      current.items[0].delivery,
      'sending',
      'live updates do not mutate an earlier snapshot',
    );
  }
  const history = nativeModule<{
    applyHistoryDelta(base: ThreadSnapshot, incoming: ThreadSnapshot): ThreadSnapshot | undefined;
  }>('model/HistorySync');
  current.history = historyCursor(current.items);
  const confirmed = {
    ...current,
    items: [{ ...user, delivery: 'confirmed' as const, status: 'confirmed' }, current.items[1]],
  };
  confirmed.history = historyCursor(confirmed.items);
  const expanded = history.applyHistoryDelta(current, {
    ...confirmed,
    items: [confirmed.items[0]],
    delta: {
      baseRevision: current.history.revision,
      order: confirmed.items.map((item) => item.id),
    },
  })!;
  assert.equal(expanded.items[0].delivery, 'confirmed');
  assert.equal(expanded.items[0].text, user.text);
  assert.equal(delivery.messageDeliveryLabel(expanded.items[0]), '');
});

test('Harmony legacy pending input remains visible outside folded activities', () => {
  const pending: ConversationItem = {
    id: 'legacy-pending',
    turnId: 'turn',
    type: 'turnStatus',
    status: 'pending',
    text: '消息待确认\n\nOriginal input',
  };
  const rows = nativeActivity.activityRows([pending, snapshot('answer', 1).items[0]]);
  assert.equal(rows[0].kind, 'item');
  assert.equal(rows[0].items[0].text, pending.text);
});

test('Harmony matching turn completion settles current state but never a different active turn', () => {
  const current = snapshot('answer', 1);
  current.thread.activeTurnId = 'current-turn';
  current.items.unshift({
    id: 'user',
    turnId: 'current-turn',
    type: 'userMessage',
    role: 'user',
    text: 'input',
    delivery: 'submitted',
  });
  const event = {
    type: 'turn.completed' as const,
    threadId: 'thread',
    turnId: 'current-turn',
    status: 'completed' as const,
  };
  const complete = state.applyEvent(current, event)!;
  assert.equal(complete.thread.status, 'idle');
  assert.equal(complete.thread.activeTurnId, undefined);
  assert.equal(
    complete.items[0].delivery,
    'submitted',
    'a terminal turn is not proof of user delivery',
  );
  assert.equal(current.thread.activeTurnId, 'current-turn');
  assert.equal(state.applyEvent(current, { ...event, turnId: 'older-turn' }), current);
  assert.equal(state.applyEvent(current, { ...event, threadId: 'other-thread' }), current);
  assert.equal(
    state.applyEvent(current, { ...event, status: 'failed' })?.thread.status,
    'systemError',
  );
  const tracker = new state.SnapshotTracker();
  tracker.record({ type: 'event', epoch: 'epoch', seq: 2, event });
  assert.equal(tracker.reconcile(undefined, current).thread.status, 'idle');
});

test('Harmony persists completion immediately even when idle thread metadata already arrived', () => {
  const { store, activate } = mockedStore();
  activate();
  store.activeTargetId = 'local';
  store.selected = 'thread';
  store.screen = 'chat';
  store.snapshot = snapshot('finished output', 1);
  store.snapshot.thread.activeTurnId = 'turn';
  const scope = JSON.stringify([
    '',
    'local',
    'https://example.com',
    sha256(`codex_phone=${token}`),
  ]);
  try {
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 2,
      event: {
        type: 'thread.changed',
        thread: { ...store.snapshot.thread, status: 'idle', activeTurnId: undefined },
      },
    });
    assert.equal(
      store.snapshotCache.get(scope, 'thread'),
      undefined,
      'ordinary saves are coalesced',
    );
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 3,
      event: {
        type: 'turn.completed',
        threadId: 'thread',
        turnId: 'turn',
        status: 'completed',
      },
    });
    const saved = store.snapshotCache.get(scope, 'thread')!;
    assert.equal(saved.items[0].text, 'finished output');
    assert.equal(saved.thread.status, 'idle');
    assert.equal(saved.thread.activeTurnId, undefined);
  } finally {
    store.dispose();
  }
});

test('Harmony submitted send resolves without an unknown outcome and preserves later editing', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.selected = 'thread';
  store.screen = 'chat';
  store.snapshot = snapshot('previous', 1);
  store.draft = 'submitted input';
  const acknowledgement = deferred<string>();
  const user: ConversationItem = {
    id: 'submitted',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: store.draft,
    delivery: 'sending',
    status: 'sending',
  };
  const latest = snapshot('response', 4);
  latest.items = [{ ...user, delivery: 'submitted', status: 'submitted' }, latest.items[0]];
  let sends = 0;
  responses.command = async (method) => {
    if (method === 'turn.send') {
      sends++;
      return acknowledgement.promise;
    }
    return JSON.stringify(latest);
  };
  try {
    const sending = store.send();
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 2,
      event: { type: 'item.updated', threadId: 'thread', item: user },
    });
    assert.equal(store.snapshot.items.find((item) => item.id === user.id)?.delivery, 'sending');
    store.setDraft('new follow-up');
    acknowledgement.resolve('{"turnId":"turn","delivery":"submitted"}');
    await sending;
    assert.equal(store.sending, false);
    assert.equal(store.draft, 'new follow-up');
    assert.equal(store.outcomeUnknown, false);
    assert.equal(store.notice, '');
    assert.equal(store.snapshot.items.find((item) => item.id === user.id)?.delivery, 'submitted');
    assert.equal(sends, 1);
  } finally {
    acknowledgement.resolve('{}');
    store.dispose();
  }
});

test('Harmony unconfirmed delivery never settles an asynchronous question', () => {
  const { store, activate } = mockedStore();
  activate();
  store.selected = 'thread';
  store.screen = 'chat';
  const current = asyncQuestionSnapshot();
  const user: ConversationItem = {
    id: 'unconfirmed-answer',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: 'answer',
    answeredQuestionIds: asyncQuestionAnswers().map((answer) => answer.id),
  };
  try {
    for (const delivery of ['sending', 'submitted', 'unknown', 'failed'] as const) {
      store.snapshot = { ...current, items: [...current.items, { ...user, delivery }] };
      assert.equal(store.pendingAsyncQuestions.length, 2, delivery);
    }
    store.snapshot = { ...current, items: [...current.items, { ...user, delivery: 'confirmed' }] };
    assert.equal(store.pendingAsyncQuestions.length, 0);
    store.snapshot = { ...current, items: [...current.items, user] };
    assert.equal(store.pendingAsyncQuestions.length, 0, 'old gateways have no delivery field');
  } finally {
    store.dispose();
  }
});

test('Harmony cached HTTP preview never overrides authoritative state despite a higher cursor', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  const pending = deferred<string>();
  responses.command = () => pending.promise;
  responses.snapshot = async () => ({
    ...snapshot('stale cached response', 20),
    cache: { savedAt: 1 },
    readOnly: true,
  });
  const opening = store.chooseThread('thread');
  try {
    context.mock.timers.tick(400);
    await tick();
    assert.equal(store.snapshot?.items[0].text, 'stale cached response');
    const authoritative = snapshot('current response', 10);
    authoritative.thread.status = 'idle';
    pending.resolve(JSON.stringify(authoritative));
    await opening;
    assert.equal(store.snapshot?.items[0].text, 'current response');
    assert.equal(store.snapshot?.thread.status, 'idle');
    assert.equal(store.snapshot?.cache, undefined);
    assert.equal(store.ready, true);
  } finally {
    pending.resolve(JSON.stringify(snapshot('current response', 10)));
    await opening;
    store.dispose();
    context.mock.timers.reset();
  }
});

test('Harmony unknown delivery requires review once per current receipt and never replays a send', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.selected = 'thread';
  store.screen = 'chat';
  store.snapshot = snapshot('answer', 1);
  store.draft = 'do not replay';
  const unknown: ConversationItem = {
    id: 'receipt',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: 'submitted input',
    delivery: 'unknown',
    status: 'unknown',
  };
  let commands = 0;
  responses.command = async () => {
    commands++;
    return JSON.stringify({ ...snapshot('answer', 5), items: [unknown] });
  };
  try {
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 2,
      event: { type: 'item.updated', threadId: 'other', item: unknown },
    });
    assert.equal(store.deliveryOutcomePending, false);
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 3,
      event: { type: 'item.updated', threadId: 'thread', item: unknown },
    });
    assert.equal(store.outcomeUnknown, true);
    assert.equal(store.deliveryOutcomePending, true);
    await store.send();
    assert.equal(commands, 0, 'another send requires explicit review');
    assert.equal(store.draft, 'do not replay');
    store.confirmOutcome();
    assert.equal(store.deliveryOutcomePending, false);
    await store.syncSnapshot();
    assert.equal(store.outcomeUnknown, false);
    assert.equal(
      store.deliveryOutcomePending,
      false,
      'a repeated authoritative receipt does not ask again',
    );
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 6,
      event: { type: 'item.updated', threadId: 'thread', item: { ...unknown, id: 'new-receipt' } },
    });
    assert.equal(
      store.deliveryOutcomePending,
      true,
      'a different unknown submission still requires review',
    );
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 7,
      event: {
        type: 'item.updated',
        threadId: 'thread',
        item: { ...unknown, id: 'new-receipt', delivery: 'failed', status: 'failed' },
      },
    });
    assert.equal(
      store.deliveryOutcomePending,
      false,
      'a definite failure is no longer an uncertain delivery',
    );
    assert.equal(store.outcomeUnknown, false);
  } finally {
    store.dispose();
  }
});

test('Harmony authoritative unknown receipt restores review after a missed event, but a cache cannot', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const incoming = snapshot('answer', 2);
  incoming.items.unshift({
    id: 'missed',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: 'input',
    delivery: 'unknown',
    status: 'unknown',
  });
  const scope = JSON.stringify([
    '',
    'local',
    'https://example.com',
    sha256(`codex_phone=${token}`),
  ]);
  store.activeTargetId = 'local';
  store.snapshotCache.put(scope, incoming);
  const read = deferred<string>();
  responses.command = () => read.promise;
  const opening = store.chooseThread('thread');
  try {
    assert.equal(store.previewOnly, true);
    assert.equal(store.deliveryOutcomePending, false);
    read.resolve(JSON.stringify(incoming));
    await opening;
    assert.equal(store.previewOnly, false);
    assert.equal(store.deliveryOutcomePending, true);
    assert.equal(store.outcomeUnknown, true);
  } finally {
    read.resolve(JSON.stringify(incoming));
    await opening;
    store.dispose();
  }
});

test('Harmony submitted send releases its spinner while the subsequent read is pending and read failures stay reads', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  store.selected = 'thread';
  store.screen = 'chat';
  store.snapshot = snapshot('before', 1);
  store.draft = 'input';
  const read = deferred<string>();
  responses.command = async (method) =>
    method === 'turn.send' ? '{"status":"submitted","itemId":"receipt"}' : read.promise;
  const sending = store.send();
  try {
    await tick();
    assert.equal(store.sending, false);
    assert.equal(store.syncing, true);
    assert.equal(store.draft, '');
    read.reject(new Error('history unavailable'));
    await sending;
    assert.equal(store.outcomeUnknown, false);
    assert.equal(store.deliveryOutcomePending, false);
    assert.match(store.notice, /消息已提交.*同步/);
    assert.equal(store.syncFailed, true);
  } finally {
    read.resolve('{}');
    await sending;
    store.dispose();
  }
});

test('Harmony async receipt transitions leave questions pending until confirmation and release failed or reviewed answers', async () => {
  for (const terminal of ['confirmed', 'unknown', 'failed'] as const) {
    const { store, responses, activate } = mockedStore();
    activate();
    const current = asyncQuestionSnapshot();
    const receipt: ConversationItem = {
      id: 'answer-receipt',
      turnId: 'turn',
      type: 'userMessage',
      role: 'user',
      text: 'answer',
      delivery: 'submitted',
      status: 'submitted',
      answeredQuestionIds: asyncQuestionAnswers().map((answer) => answer.id),
    };
    responses.command = async (method) =>
      method === 'turn.send'
        ? JSON.stringify({ status: 'submitted', itemId: receipt.id })
        : JSON.stringify(current);
    try {
      await store.chooseThread('thread');
      current.items.push(receipt);
      await store.answerAsyncQuestions('message', asyncQuestionAnswers());
      assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), 'sent');
      assert.equal(store.pendingAsyncQuestions.length, 2);
      store.receive({
        type: 'event',
        epoch: 'epoch',
        seq: 10,
        event: {
          type: 'item.updated',
          threadId: 'thread',
          item: { ...receipt, delivery: terminal, status: terminal },
        },
      });
      if (terminal === 'confirmed') {
        assert.equal(store.pendingAsyncQuestions.length, 0);
        assert.equal(store.deliveryOutcomePending, false);
      } else if (terminal === 'unknown') {
        assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), 'unknown');
        assert.equal(store.deliveryOutcomePending, true);
        store.confirmOutcome();
        assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), '');
        assert.equal(store.deliveryOutcomePending, false);
      } else {
        assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), '');
        assert.match(store.error, /回答发送失败/);
        assert.equal(store.pendingAsyncQuestions.length, 2);
      }
    } finally {
      store.dispose();
    }
  }
});

test('Harmony reviewing an unknown receipt before a late submitted reply does not reopen its question warning', async () => {
  const { store, responses, activate } = mockedStore();
  activate();
  const current = asyncQuestionSnapshot();
  const reply = deferred<string>();
  responses.command = async (method) =>
    method === 'turn.send' ? reply.promise : JSON.stringify(current);
  const receipt: ConversationItem = {
    id: 'late-receipt',
    turnId: 'turn',
    type: 'userMessage',
    role: 'user',
    text: 'answer',
    delivery: 'unknown',
    status: 'unknown',
  };
  try {
    await store.chooseThread('thread');
    const answering = store.answerAsyncQuestions('message', asyncQuestionAnswers());
    current.items.push(receipt);
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 10,
      event: { type: 'item.updated', threadId: 'thread', item: receipt },
    });
    assert.equal(store.deliveryOutcomePending, true);
    store.confirmOutcome();
    reply.resolve(JSON.stringify({ status: 'submitted', itemId: receipt.id }));
    await answering;
    assert.equal(store.deliveryOutcomePending, false);
    assert.equal(store.outcomeUnknown, false);
    assert.equal(store.asyncAnswerState(store.snapshot!.items[0]), '');
    assert.equal(store.pendingAsyncQuestions.length, 2);
  } finally {
    reply.resolve('{}');
    store.dispose();
  }
});

test('Harmony late async receipt uses already received delivery even when its follow-up read fails', async () => {
  for (const terminal of ['unknown', 'failed'] as const) {
    const { store, responses, activate } = mockedStore();
    activate();
    const current = asyncQuestionSnapshot();
    const reply = deferred<string>();
    let reads = 0;
    responses.command = async (method) => {
      if (method === 'turn.send') return reply.promise;
      if (++reads > 1) throw new Error('follow-up history failed');
      return JSON.stringify(current);
    };
    try {
      await store.chooseThread('thread');
      const answering = store.answerAsyncQuestions('message', asyncQuestionAnswers());
      store.receive({
        type: 'event',
        epoch: 'epoch',
        seq: 10,
        event: {
          type: 'item.updated',
          threadId: 'thread',
          item: {
            id: 'late-receipt',
            turnId: 'turn',
            type: 'userMessage',
            role: 'user',
            text: 'answer',
            delivery: terminal,
            status: terminal,
          },
        },
      });
      reply.resolve('{"status":"submitted","itemId":"late-receipt"}');
      await answering;
      assert.equal(
        store.asyncAnswerState(store.snapshot!.items[0]),
        terminal === 'unknown' ? 'unknown' : '',
      );
      assert.equal(store.deliveryOutcomePending, terminal === 'unknown');
      assert.equal(store.syncFailed, true);
    } finally {
      reply.resolve('{}');
      store.dispose();
    }
  }
});

test('Harmony paints the selected chat before reading a large cached history and ignores a navigation during that yield', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const navigate of [false, true]) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.activeTargetId = 'local';
    const large = snapshot('saved output '.repeat(10000), 2);
    store.snapshotCache.put(
      JSON.stringify(['', 'local', 'https://example.com', sha256(`codex_phone=${token}`)]),
      large,
    );
    store.selected = 'previous';
    store.screen = 'chat';
    store.snapshot = {
      ...snapshot('previous thread text', 1),
      thread: { ...large.thread, id: 'previous' },
    };
    const pending = deferred<string>();
    const requested: string[] = [];
    responses.command = async (_method, params) => {
      const id = (JSON.parse(params) as { threadId: string }).threadId;
      requested.push(id);
      return id === 'thread'
        ? pending.promise
        : JSON.stringify({ ...snapshot('other reply', 5), thread: { ...large.thread, id } });
    };
    const opening = store.chooseThread('thread');
    try {
      assert.equal(store.screen, 'chat');
      assert.equal(store.selected, 'thread');
      assert.equal(
        store.snapshot,
        undefined,
        'a previous thread cannot flash under the selected thread',
      );
      assert.equal(store.syncing, true);
      assert.equal(store.loading, true);
      assert.deepEqual(requested, [], 'the UI receives a turn before parsing the large cache');
      if (navigate) await store.chooseThread('other');
      context.mock.timers.tick(0);
      await tick();
      if (navigate) {
        await opening;
        assert.equal(store.selected, 'other');
        assert.equal((store.snapshot as ThreadSnapshot | undefined)?.items[0].text, 'other reply');
        assert.deepEqual(
          requested,
          ['other'],
          'the obsolete selection cannot subscribe after its yield',
        );
      } else {
        assert.equal(
          (store.snapshot as ThreadSnapshot | undefined)?.items[0].text,
          large.items[0].text,
        );
        assert.equal(store.previewOnly, true);
        assert.equal(
          store.syncing,
          true,
          'showing cached messages must keep the update indicator running',
        );
        assert.equal(store.ready, false);
        pending.resolve(JSON.stringify(snapshot('fresh reply', 5)));
        await opening;
        assert.equal((store.snapshot as ThreadSnapshot | undefined)?.items[0].text, 'fresh reply');
        assert.equal(store.syncing, false);
        assert.equal(store.ready, true);
      }
    } finally {
      pending.resolve(JSON.stringify(snapshot('fresh reply', 5)));
      context.mock.timers.tick(0);
      await opening;
      store.dispose();
    }
  }
  context.mock.timers.reset();
});

test('Harmony bounds cached-preview reads without shortening authoritative history or pagination', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi('https://example.com', `codex_phone=${token}`, 'remote', false);
  mocked.setResponse({ result: JSON.stringify(snapshot('history', 1)) });
  await api.snapshot('thread', undefined, true);
  await api.snapshot('thread');
  await api.snapshot('thread', 'page', true);
  assert.deepEqual(
    mocked.requests.map((request) => request.options.readTimeout),
    [15000, 60000, 60000],
  );
  assert.match(mocked.requests[0].url, /thread\?preview=1$/);
  assert.match(mocked.requests[1].url, /\/thread$/);
  assert.match(mocked.requests[2].url, /thread\?cursor=page$/);
});

test('Harmony an absent live client or API ends conversation synchronization with a recoverable failure', async () => {
  for (const missing of ['client', 'api'] as const) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.activeTargetId = 'local';
    store.snapshotCache.put(
      JSON.stringify(['', 'local', 'https://example.com', sha256(`codex_phone=${token}`)]),
      snapshot('saved message', 1),
    );
    const api = store.api;
    const client = store.client;
    store[missing] = undefined;
    let commands = 0;
    responses.command = async () => {
      commands++;
      return JSON.stringify(snapshot('recovered message', 2));
    };
    try {
      await store.chooseThread('thread');
      assert.equal(store.syncing, false, missing);
      assert.equal(store.loading, false, missing);
      assert.equal(store.syncFailed, true, missing);
      assert.equal(store.ready, false, missing);
      assert.equal(commands, 0, missing);
      assert.match(store.error, /连接/, missing);
      if (missing === 'client') assert.equal(store.snapshot?.items[0].text, 'saved message');
      store.api = api;
      store.client = client;
      await store.refresh();
      assert.equal(store.syncing, false);
      assert.equal(store.syncFailed, false);
      assert.equal(store.snapshot?.items[0].text, 'recovered message');
      assert.equal(store.ready, true);
      assert.equal(commands, 1, 'retry performs one ordinary subscription');
    } finally {
      store.dispose();
    }
  }
});

function prefetched(id: string, text: string): ThreadSnapshot {
  const value = snapshot(text, 4);
  value.thread = { ...value.thread, id, updatedAt: Date.now() };
  value.items = value.items.map((item) => ({ ...item, id: `${id}-${item.id}` }));
  value.history = historyCursor(value.items);
  value.readOnly = true;
  value.cache = { savedAt: Date.now() };
  return value;
}
const prefetchScope = (server = 'server', target = 'local') =>
  JSON.stringify([server, target, 'https://example.com', sha256(`codex_phone=${token}`)]);

test('Harmony history prefetch uses the scoped readonly endpoint with an incremental hint and bounded timeout', async () => {
  const mocked = mockedGateway();
  const api = new mocked.GatewayApi('https://example.com', `codex_phone=${token}`, 'remote', false);
  const value = prefetched('thread', 'saved');
  mocked.setResponse({ result: JSON.stringify(value) });
  await api.historyPrefetch('thread', value.history);
  const request = mocked.requests[0];
  assert.equal(request.url, 'https://example.com/api/v1/targets/remote/threads/thread/history');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.readTimeout, 30000);
  assert.deepEqual(JSON.parse(String(request.options.extraData)), { history: value.history });
});

test('Harmony list prefetch is delayed, serial, limited to three visible conversations and stores only display history', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'local';
  store.mode = 'all';
  store.showHidden = true;
  const now = Date.now();
  const threads = ['hidden', 'first', 'second', 'third', 'fourth'].map((id, i) => ({
    ...prefetched(id, id).thread,
    updatedAt: now - i * 1000,
  }));
  store.threadVisibility = [{ id: 'hidden', mode: 'hidden' }];
  responses.threads = async () => ({ data: threads, nextCursor: null });
  const pending = deferred<ThreadSnapshot>();
  responses.historyPrefetch = async (id) => (id === 'first' ? pending.promise : prefetched(id, id));
  let saved = 0;
  store.localCache = { schedule: () => saved++, flush: async () => {} };
  let subscriptions = 0;
  responses.command = async () => {
    subscriptions++;
    return JSON.stringify(snapshot('', 1));
  };
  try {
    await store.loadList();
    saved = 0;
    assert.equal(calls.historyPrefetches.length, 0);
    context.mock.timers.tick(499);
    await tick();
    assert.equal(calls.historyPrefetches.length, 0);
    context.mock.timers.tick(1);
    await tick();
    assert.deepEqual(
      calls.historyPrefetches.map((call) => call.id),
      ['first'],
    );
    const first = prefetched('first', 'prefetched before opening');
    first.pendingRequests = [
      { id: 'approval', threadId: 'first', kind: 'command', title: 'run?', detail: '' },
    ];
    first.metadata = { permissions: { updatedAt: 1, approvalPolicy: 'never' } };
    pending.resolve(first);
    await store.historyPrefetchTask;
    assert.deepEqual(
      calls.historyPrefetches.map((call) => call.id),
      ['first', 'second', 'third'],
    );
    assert.equal(subscriptions, 0, 'list prefetch must never subscribe or request control');
    assert.equal(store.snapshot, undefined, 'prefetch does not select a conversation');
    assert.equal(store.selected, '');
    assert.equal(saved, 3);
    assert.deepEqual(calls.notifications, []);
    const cached = store.snapshotCache.get(prefetchScope(), 'first')!;
    assert.equal(cached.items[0].text, 'prefetched before opening');
    assert.equal(cached.readOnly, true);
    assert.deepEqual(cached.pendingRequests, []);
    assert.equal(cached.metadata, undefined);
    assert.equal(cached.eventCursor, undefined);
    assert.equal(cached.nextCursor, null);
    const incoming = deferred<string>();
    let subscribedHistory: HistorySyncCursor | undefined;
    responses.command = async (_method, params) => {
      subscribedHistory = (JSON.parse(params) as { history?: HistorySyncCursor }).history;
      return incoming.promise;
    };
    const opening = store.chooseThread('first');
    await tick();
    assert.equal(
      (store.snapshot as ThreadSnapshot | undefined)?.items[0].text,
      'prefetched before opening',
    );
    assert.equal(store.previewOnly, true);
    assert.equal(store.ready, false);
    assert.deepEqual(subscribedHistory, cached.history);
    const authoritative = { ...first, cache: undefined, pendingRequests: [], readOnly: false };
    incoming.resolve(JSON.stringify(authoritative));
    await opening;
    assert.equal(store.ready, true);
  } finally {
    pending.resolve(prefetched('first', 'done'));
    store.dispose();
  }
});

test('Harmony workspace-root prefetch uses hidden-filtered membership and loaded legacy workspace pages without fetching directories', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'local';
  const now = Date.now();
  responses.workspaces = async () => ({
    data: [
      {
        cwd: '/new',
        threadCount: 2,
        activeCount: 0,
        updatedAt: now,
        visibilityThreads: [
          { ...prefetched('hidden', '').thread, updatedAt: now },
          { ...prefetched('member', '').thread, updatedAt: now - 1000 },
        ],
      },
      { cwd: '/legacy', threadCount: 1, activeCount: 0, updatedAt: now - 2000 },
    ],
  });
  store.threadVisibility = [{ id: 'hidden', mode: 'hidden' }];
  store.workspacePages = [
    {
      ...store.workspacePage('/legacy'),
      cwd: '/legacy',
      threads: [{ ...prefetched('legacy', '').thread, updatedAt: now - 2000 }],
    },
  ];
  try {
    await store.loadList();
    context.mock.timers.tick(500);
    await store.historyPrefetchTask;
    assert.deepEqual(
      calls.historyPrefetches.map((call) => call.id),
      ['member', 'legacy'],
    );
    assert.equal(calls.threadReads.length, 0);
  } finally {
    store.dispose();
  }
});

test('Harmony prioritizes opening a conversation and rejects late prefetch after navigation, background or hiding', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['open', 'background', 'hide', 'target'] as const) {
    const { store, responses, calls, activate } = mockedStore();
    activate();
    store.activeServerId = 'server';
    store.activeTargetId = 'local';
    store.mode = 'all';
    store.threads = [prefetched('first', '').thread, prefetched('second', '').thread];
    const pending = deferred<ThreadSnapshot>();
    responses.historyPrefetch = () => pending.promise;
    try {
      store.scheduleHistoryPrefetch();
      context.mock.timers.tick(500);
      await tick();
      const task = store.historyPrefetchTask;
      assert.equal(calls.historyPrefetches.length, 1);
      if (action === 'open') {
        await store.chooseThread('other');
        assert.equal(store.snapshot?.thread.id, 'other', 'selected reads never await prefetch');
      } else if (action === 'background') store.background();
      else if (action === 'hide') store.hideThread('first');
      else store.activeTargetId = 'different';
      pending.resolve(prefetched('first', 'late'));
      await task;
      assert.equal(store.snapshotCache.get(prefetchScope(), 'first'), undefined, action);
      assert.equal(calls.historyPrefetches.length, 1, `${action} cancels remaining candidates`);
    } finally {
      pending.resolve(prefetched('first', 'done'));
      store.dispose();
    }
  }
});

test('Harmony prefetched content survives saving a retained old chat and newer cache writes win an in-flight read', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'local';
  store.mode = 'all';
  store.threads = [prefetched('first', '').thread];
  store.snapshot = { ...prefetched('first', 'old retained'), cache: undefined, readOnly: false };
  store.selected = 'first';
  store.rememberSnapshot();
  responses.historyPrefetch = async () => prefetched('first', 'new prefetch');
  try {
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await store.historyPrefetchTask;
    assert.equal(store.snapshot?.items[0].text, 'old retained');
    await store.chooseThread('other');
    assert.equal(store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text, 'new prefetch');
    const pending = deferred<string>();
    responses.command = async () => pending.promise;
    const opening = store.chooseThread('first');
    await tick();
    assert.equal(store.snapshot?.items[0].text, 'new prefetch');
    pending.resolve(
      JSON.stringify({
        ...prefetched('first', 'authoritative'),
        cache: undefined,
        readOnly: false,
      }),
    );
    await opening;
    assert.equal(store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text, 'authoritative');
    store.screen = 'threads';
    store.historyPrefetchLedger.clear();
    const read = deferred<ThreadSnapshot>();
    responses.historyPrefetch = () => read.promise;
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await tick();
    store.snapshotCache.put(prefetchScope(), prefetched('first', 'newer live cache'));
    read.resolve(prefetched('first', 'older in-flight'));
    await store.historyPrefetchTask;
    assert.equal(
      store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text,
      'newer live cache',
    );
  } finally {
    store.dispose();
  }
});

test('Harmony prefetch reconstructs incremental history and retries an invalid delta once without a hint', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'local';
  store.mode = 'all';
  const base = prefetched('first', 'old');
  const fresh = prefetched('first', 'new');
  store.threads = [fresh.thread];
  store.snapshotCache.put(prefetchScope(), base);
  let reads = 0;
  responses.historyPrefetch = async (_id, hint) => {
    reads++;
    if (reads === 1) {
      assert.deepEqual(hint, base.history);
      return {
        ...fresh,
        delta: { baseRevision: 'wrong', order: fresh.items.map((item) => item.id) },
      };
    }
    assert.equal(hint, undefined);
    return fresh;
  };
  try {
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await store.historyPrefetchTask;
    assert.equal(reads, 2);
    assert.equal(store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text, 'new');
    store.historyPrefetchLedger.clear();
    responses.historyPrefetch = async (_id, hint) => ({
      ...fresh,
      items: [],
      delta: { baseRevision: hint!.revision, order: fresh.items.map((item) => item.id) },
    });
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await store.historyPrefetchTask;
    assert.equal(calls.historyPrefetches.length, 3);
    assert.equal(store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text, 'new');
  } finally {
    store.dispose();
  }
});

test('Harmony in-flight prefetch cannot fence out newer live text before its delayed cache save', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const flushFirst of [false, true]) {
    const { store, responses, activate } = mockedStore();
    activate();
    store.activeServerId = 'server';
    store.activeTargetId = 'local';
    store.mode = 'all';
    const base = { ...prefetched('first', 'old'), cache: undefined, readOnly: false };
    store.snapshot = base;
    store.selected = 'first';
    store.threads = [base.thread];
    store.rememberSnapshot();
    const pending = deferred<ThreadSnapshot>();
    responses.historyPrefetch = () => pending.promise;
    try {
      store.scheduleHistoryPrefetch();
      context.mock.timers.tick(500);
      await tick();
      store.receive({
        type: 'event',
        epoch: 'epoch',
        seq: 5,
        event: {
          type: 'item.delta',
          threadId: 'first',
          itemId: base.items[0].id,
          turnId: 'turn',
          delta: ' live update',
        },
      });
      if (flushFirst) context.mock.timers.tick(32);
      assert.equal(store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text, 'old');
      pending.resolve(prefetched('first', 'stale prefetch'));
      await store.historyPrefetchTask;
      assert.equal(store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text, 'old');
      if (!flushFirst) context.mock.timers.tick(32);
      context.mock.timers.tick(5000);
      assert.equal(
        store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text,
        'old live update',
        'the successful live update must still be allowed to persist',
      );
    } finally {
      pending.resolve(prefetched('first', 'done'));
      store.dispose();
    }
  }
});

test('Harmony prefetch accepts backend resync and catalog preview events without discarding newly read history', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'local';
  store.mode = 'all';
  const base = { ...prefetched('first', 'old'), cache: undefined, readOnly: false };
  store.snapshot = base;
  store.selected = 'first';
  store.threads = [base.thread];
  store.rememberSnapshot();
  const pending = deferred<ThreadSnapshot>();
  responses.historyPrefetch = () => pending.promise;
  try {
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await tick();
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 5,
      event: { type: 'resync', threadId: 'first' },
    });
    store.receive({
      type: 'event',
      epoch: 'epoch',
      seq: 6,
      event: { type: 'thread.changed', thread: { ...base.thread, preview: 'latest user input' } },
    });
    pending.resolve(prefetched('first', 'fresh backend history'));
    await store.historyPrefetchTask;
    assert.equal(
      store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text,
      'fresh backend history',
    );
    context.mock.timers.tick(5000);
    assert.equal(
      store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text,
      'fresh backend history',
    );
  } finally {
    pending.resolve(prefetched('first', 'done'));
    store.dispose();
  }
});

test('Harmony list prefetch waits for a selected conversation read already in flight when returning to the list', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'local';
  store.mode = 'all';
  const pending = deferred<string>();
  responses.command = () => pending.promise;
  const opening = store.chooseThread('first');
  try {
    store.screen = 'threads';
    store.threads = [prefetched('first', '').thread];
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await tick();
    assert.equal(calls.historyPrefetches.length, 0);
    pending.resolve(
      JSON.stringify({
        ...prefetched('first', 'selected read'),
        cache: undefined,
        readOnly: false,
      }),
    );
    await opening;
    context.mock.timers.tick(500);
    await store.historyPrefetchTask;
    assert.equal(calls.historyPrefetches.length, 1);
    assert.equal(store.snapshotCache.get(prefetchScope(), 'first')?.items[0].text, 'prefetched');
  } finally {
    pending.resolve(JSON.stringify(snapshot('done', 4)));
    await opening;
    store.dispose();
  }
});

test('Harmony optional prefetch failures stay quiet and unsupported gateways stop retrying', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const status of [404, 503]) {
    const { store, responses, calls, activate, gatewayError } = mockedStore();
    activate();
    store.activeServerId = 'server';
    store.activeTargetId = 'local';
    store.mode = 'all';
    store.threads = [prefetched('first', '').thread];
    store.error = 'existing error';
    store.notice = 'send result pending';
    store.outcomeUnknown = true;
    responses.historyPrefetch = async () => {
      throw gatewayError(status);
    };
    let reads = 0;
    responses.snapshot = async () => {
      reads++;
      return snapshot('unexpected', 1);
    };
    responses.command = async () => {
      reads++;
      return JSON.stringify(snapshot('unexpected', 1));
    };
    try {
      store.scheduleHistoryPrefetch();
      context.mock.timers.tick(500);
      await store.historyPrefetchTask;
      store.scheduleHistoryPrefetch();
      context.mock.timers.tick(500);
      await store.historyPrefetchTask;
      assert.equal(
        calls.historyPrefetches.length,
        1,
        'unsupported endpoints and same-revision failures do not loop',
      );
      if (status === 404) {
        store.historyPrefetchLedger.clear();
        store.scheduleHistoryPrefetch();
        context.mock.timers.tick(500);
        await store.historyPrefetchTask;
        assert.equal(calls.historyPrefetches.length, 1);
      }
      assert.equal(reads, 0);
      assert.equal(store.error, 'existing error');
      assert.equal(store.notice, 'send result pending');
      assert.equal(store.outcomeUnknown, true);
      assert.deepEqual(calls.notifications, []);
    } finally {
      store.dispose();
    }
  }
});

test('Harmony oversized prefetched histories stop periodic full downloads until their activity changes', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { store, responses, calls, activate } = mockedStore();
  activate();
  store.activeServerId = 'server';
  store.activeTargetId = 'local';
  store.mode = 'all';
  const huge = prefetched('huge', 'x'.repeat(2 * 1024 * 1024));
  store.threads = [huge.thread];
  responses.historyPrefetch = async () => huge;
  try {
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await store.historyPrefetchTask;
    assert.equal(calls.historyPrefetches.length, 1);
    assert.equal(store.snapshotCache.get(prefetchScope(), 'huge'), undefined);
    context.mock.timers.tick(30000);
    await store.historyPrefetchTask;
    assert.equal(calls.historyPrefetches.length, 1);
    store.threads = [{ ...huge.thread, updatedAt: huge.thread.updatedAt + 1 }];
    responses.historyPrefetch = async () => prefetched('huge', 'small enough');
    store.scheduleHistoryPrefetch();
    context.mock.timers.tick(500);
    await store.historyPrefetchTask;
    assert.equal(calls.historyPrefetches.length, 2);
    assert.equal(store.snapshotCache.get(prefetchScope(), 'huge')?.items[0].text, 'small enough');
  } finally {
    store.dispose();
  }
});

test('Harmony session vault isolates a damaged server record without hiding healthy servers', async () => {
  const module = mockedVault();
  const vault = new module.SessionVault();
  await vault.saveProfile(
    new module.ServerProfile(
      'healthy-1',
      'https://healthy.example',
      `codex_phone=${token}`,
      'Mate',
      '正常电脑',
    ),
  );
  module.entries.set(
    'codex-phone.server.broken-1',
    new Map<string, Uint8Array>([
      ['alias', new TextEncoder().encode('codex-phone.server.broken-1')],
      ['label', new TextEncoder().encode('codex-phone.server.v2')],
      ['secret', new TextEncoder().encode('{broken-json')],
    ]),
  );
  const profiles = await new module.SessionVault().list();
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].id, 'healthy-1');
  assert.equal(profiles[0].origin, 'https://healthy.example');
});

test('Harmony clears unknown delivery lock when history confirms the message without a delivery field', () => {
  const { store, activate } = mockedStore();
  activate();
  store.screen = 'chat';
  store.selected = 't-delivery';
  store.previewOnly = false;
  store.historyOnly = false;
  const baseThread: ThreadSummary = {
    id: 't-delivery',
    title: 'Delivery',
    preview: 'hi',
    cwd: '/work',
    updatedAt: 100,
    status: 'idle',
  };
  try {
    store.snapshot = {
      thread: baseThread,
      items: [
        {
          id: 'u1',
          turnId: 'turn-1',
          type: 'userMessage',
          role: 'user',
          text: 'hi',
          delivery: 'unknown',
        },
      ],
      nextCursor: null,
      pendingRequests: [],
    };
    (store as unknown as { reconcileDeliveryOutcomes(): void }).reconcileDeliveryOutcomes();
    assert.equal(store.deliveryOutcomePending, true);
    assert.equal(store.outcomeUnknown, true);
    store.snapshot = {
      thread: baseThread,
      items: [
        {
          id: 'u1',
          turnId: 'turn-1',
          type: 'userMessage',
          role: 'user',
          text: 'hi',
        },
      ],
      nextCursor: null,
      pendingRequests: [],
    };
    (store as unknown as { reconcileDeliveryOutcomes(): void }).reconcileDeliveryOutcomes();
    assert.equal(store.deliveryOutcomePending, false);
    assert.equal(store.outcomeUnknown, false);
  } finally {
    store.dispose();
  }
});
