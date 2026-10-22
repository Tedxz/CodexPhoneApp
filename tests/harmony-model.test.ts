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
  QuestionAnswer,
  SessionSettings,
  ThreadSnapshot,
  ThreadSummary,
  WorkspaceSummary,
} from '../shared/protocol';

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
    new Function('exports', 'require', 'Observed', compiled)(
      exports,
      requireNative,
      (value: object) => value,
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
  maxRedirects?: number;
}
interface NativeApi {
  origin: string;
  cookie: string;
  targetPrefix: string;
  targets(): Promise<object>;
  pair(token: string, name: string, clientKey: string): Promise<{ id: string }>;
  identify(clientKey: string): Promise<Device>;
  bootstrap(): Promise<object>;
  threads(search?: string, cwd?: string, cursor?: string): Promise<object>;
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
  bootstrap(): Promise<Bootstrap>;
  identify(clientKey: string): Promise<Device>;
  pair(token: string, name: string, clientKey: string): Promise<Device>;
  threads(search: string, cwd?: string, cursor?: string): Promise<ThreadPageResult>;
  workspaces(): Promise<{ data: WorkspaceSummary[] }>;
  models(): Promise<{ data: object[] }>;
  devices(): Promise<{ data: Device[] }>;
  snapshot(id: string, cursor?: string): Promise<ThreadSnapshot>;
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
interface NativeServerEntry {
  profile: NativeProfile;
  targets: NativeTarget[];
  legacy: boolean;
  loading: boolean;
  error: string;
}
interface NativeAppStore {
  servers: NativeServerEntry[];
  activeServerId: string;
  activeTargetId: string;
  screen: string;
  serverName: string;
  editingServerId: string;
  refreshOverview(): Promise<void>;
  chooseTarget(serverId: string, targetId: string): Promise<void>;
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
  workspaceBottom: string[];
  workspaceBottomTrees: string[];
  expandedWorkspaces: string[];
  toggleWorkspaceBottom(cwd: string): void;
  toggleWorkspaceBottomTree(cwd: string): void;
  toggleWorkspaceExpanded(cwd: string): void;
  loadWorkspaceThreads(cwd: string, more?: boolean): Promise<void>;
  workspacePage(cwd: string): {
    threads: ThreadSummary[];
    cursor: string;
    busy: boolean;
    error: string;
  };
  toggleWorkspacePin(cwd: string): void;
  pinWriteTask: Promise<void>;
  browserPreferences?: StorePreferences;
  search: string;
  searchTimer: number;
  draft: string;
  attachments: { id: string; url: string; name: string; localUri: string }[];
  settings: SessionSettings;
  models: object[];
  ready: boolean;
  readOnly: boolean;
  writerReadOnly: boolean;
  historyOnly: boolean;
  syncFailed: boolean;
  syncing: boolean;
  lastSyncedAt: number;
  outcomeUnknown: boolean;
  creationOutcomeUnknown: boolean;
  syncView: { phase: string; label: string; detail: string; canWrite: boolean };
  confirmOutcome(): void;
  confirmCreationOutcome(): void;
  exportDiagnostics(): Promise<string>;
  retryingWrite: boolean;
  snapshot?: ThreadSnapshot;
  threads: ThreadSummary[];
  sending: boolean;
  busy: boolean;
  olderBusy: boolean;
  uploading: boolean;
  devices: Device[];
  endpoint: string;
  pairToken: string;
  deviceName: string;
  pair(): Promise<void>;
  loadList(cursor?: string): Promise<void>;
  selectWorkspace(cwd: string): void;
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
  send(): Promise<void>;
  createThread(projectId: string): Promise<void>;
  loadOlder(): Promise<void>;
  loadDevices(): Promise<void>;
  revokeDevice(id: string): Promise<void>;
  interrupt(): Promise<void>;
  answerRequest(id: string, decision: string, answers: object[]): Promise<void>;
  answerAsyncQuestions(itemId: string, answers: QuestionAnswer[]): Promise<void>;
  asyncQuestionRequests(item: ConversationItem): PendingRequest[];
  asyncAnswerState(item: ConversationItem): string;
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
    identify: [] as { origin: string; cookie: string; key: string }[],
    pair: [] as { origin: string; cookie: string; key: string; token: string; name: string }[],
    cleared: [] as string[],
    imageSelections: 0,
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
    bootstrap: async (): Promise<Bootstrap> => connectedBootstrap(),
    identify: async (): Promise<Device> => connectedBootstrap().device,
    pair: async (): Promise<Device> => connectedBootstrap().device,
    save: async (_session: NativeSession): Promise<void> => {},
    clientKey: async (): Promise<string> => installationKey,
    threads: async (
      _search: string,
      _cwd?: string,
      _cursor?: string,
    ): Promise<ThreadPageResult> => ({ data: [], nextCursor: null }),
    command: async (_method: string, _params: string): Promise<string> =>
      JSON.stringify(snapshot('confirmed', 4)),
    devices: async (): Promise<{ data: Device[] }> => ({ data: [] }),
    snapshot: async (_id: string, _cursor?: string): Promise<ThreadSnapshot> =>
      snapshot('confirmed', 4),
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
    bootstrap() {
      return responses.bootstrap();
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
    threads(search: string, cwd?: string, cursor?: string) {
      return responses.threads(search, cwd, cursor);
    }
    async workspaces() {
      return { data: [] };
    }
    async models() {
      return { data: [] };
    }
    devices() {
      return responses.devices();
    }
    snapshot(id: string, cursor?: string) {
      return responses.snapshot(id, cursor);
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
    unauthorized: () => new FakeGatewayError('旧登录已失效', 401),
    gatewayError: (status: number) => new FakeGatewayError('identity unavailable', status),
    liveReadError: () => new FakeLiveReadError('连接中断，会话同步未完成。'),
    liveCommandError: () => new FakeLiveCommandError('操作结果尚未确认'),
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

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
    store.toggleWorkspaceBottom('/work/a');
    store.expandedWorkspaces = ['/work/b'];
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.workspacePins, []);
    assert.deepEqual(store.expandedWorkspaces, []);
    assert.deepEqual(store.workspaceBottom, []);
    store.toggleWorkspacePin('/remote/project');
    await store.chooseTarget('server-a', 'local');
    assert.deepEqual(store.workspacePins, ['/work/b']);
    assert.deepEqual(store.workspaceBottom, ['/work/a']);
    store.toggleWorkspacePin('/work/a');
    assert.deepEqual(store.workspaceBottom, []);
    store.toggleWorkspaceBottom('/work/a');
    assert.deepEqual(store.workspacePins, ['/work/b']);
    assert.equal([...preferences.values()].includes('["/remote/project"]'), true);
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.workspacePins, ['/remote/project']);
  } finally {
    store.dispose();
  }
});

test('Harmony subtree placement persists, isolates machines and keeps later pin overrides', async () => {
  const { store, responses, context, preferences } = mockedStore();
  const restarted = mockedStore();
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
    store.toggleWorkspacePin('/work/app');
    store.toggleWorkspacePin('/work/app/child');
    store.toggleWorkspacePin('/work/app-old');
    store.toggleWorkspaceBottom('/work/app/manual');
    store.toggleWorkspaceBottomTree('/work/app');
    assert.deepEqual(store.workspacePins, ['/work/app-old']);
    assert.deepEqual(store.workspaceBottomTrees, ['/work/app']);
    assert.deepEqual(store.workspaceBottom, ['/work/app/manual']);
    store.toggleWorkspaceBottomTree('');
    assert.deepEqual(store.workspaceBottomTrees, ['/work/app']);
    store.toggleWorkspacePin('/work/app/child');
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.workspaceBottomTrees, []);
    store.toggleWorkspaceBottomTree('/remote');
    await store.chooseTarget('server-a', 'local');
    assert.deepEqual(store.workspaceBottomTrees, ['/work/app']);
    assert.deepEqual(store.workspacePins, ['/work/app-old', '/work/app/child']);
    await store.pinWriteTask;
    for (const [key, value] of preferences) restarted.preferences.set(key, value);
    await restarted.store.initialize(restarted.context);
    await restarted.store.chooseTarget('server-a', 'local');
    assert.deepEqual(restarted.store.workspaceBottomTrees, ['/work/app']);
    assert.deepEqual(restarted.store.workspacePins, ['/work/app-old', '/work/app/child']);
    store.toggleWorkspaceBottomTree('/work/app/nested');
    store.toggleWorkspaceBottomTree('/work/app');
    assert.deepEqual(store.workspaceBottomTrees, ['/work/app/nested']);
    assert.deepEqual(store.workspaceBottom, ['/work/app/manual']);
    assert.deepEqual(store.workspacePins, ['/work/app-old', '/work/app/child']);
    await store.chooseTarget('server-a', 'remote');
    assert.deepEqual(store.workspaceBottomTrees, ['/remote']);
  } finally {
    store.dispose();
    restarted.store.dispose();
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
    store.toggleWorkspaceBottomTree('/archive');
    await store.pinWriteTask;
    assert.deepEqual(store.workspacePins, ['/work/a']);
    assert.deepEqual(store.workspaceBottomTrees, ['/archive']);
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
      { method: 'thread.subscribe', params: { threadId: 'thread' } },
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
  responses.command = async (_method, params) => {
    const parsed = JSON.parse(params) as { threadId: string; retryWrite?: boolean };
    commands.push(parsed);
    if (parsed.retryWrite) return retry.promise;
    refreshStarted.resolve();
    return staleRefresh.promise;
  };
  responses.snapshot = async () => stalePage.promise;
  try {
    const refresh = store.refresh();
    await refreshStarted.promise;
    const older = store.loadOlder();
    const recovering = store.tryResumeEditing();
    assert.equal(store.retryingWrite, true);
    await store.tryResumeEditing();
    retry.resolve(JSON.stringify({ ...snapshot('editable history', 3), readOnly: false }));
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
  store.api!.workspaces = () => {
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
  store.api!.workspaces = () => catalog.promise;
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
  store.api!.workspaces = async () => {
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
  const bootstrap = deferred<Bootstrap>();
  let bootstraps = 0;
  let reads = 0;
  responses.bootstrap = () => {
    bootstraps++;
    return bootstraps === 1 ? bootstrap.promise : Promise.resolve(connectedBootstrap());
  };
  responses.command = async () => JSON.stringify(snapshot(`recovered ${++reads}`, reads));
  const refreshing = store.refresh();
  try {
    await tick();
    void store.refresh();
    bootstrap.resolve(connectedBootstrap());
    await refreshing;
    await tick();
    assert.equal(bootstraps, 2);
    assert.equal(reads, 2);
    assert.equal(store.snapshot?.items[0].text, 'recovered 2');
  } finally {
    bootstrap.resolve(connectedBootstrap());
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
      assert.match(store.notice, /消息已发送.*同步.*不要重复发送/);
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
      params: { threadId: 'thread' },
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
    store.confirmOutcome();
    assert.equal(store.outcomeUnknown, false);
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
    assert.match(store.notice, /回答已发送/);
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
    assert.match(store.notice, /回答已确认/);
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
