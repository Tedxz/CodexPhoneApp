import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../server/gateway.js';
import type { CodexAdapter } from '../server/codex.js';
import type { Config } from '../server/config.js';
import { TargetManager, type TargetRuntime } from '../server/targets.js';
import { UploadStore } from '../server/uploads.js';
import { WebSocket } from 'ws';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConnectionState, ConversationItem, ThreadSnapshot } from '../shared/protocol.js';
import { applyHistoryDelta, validHistoryBase } from '../shared/history-sync.js';
import type { HistoryReadOptions } from '../server/backend.js';

class FakeCodex extends EventEmitter {
  connection: ConnectionState = { connected: true, message: 'Connected', sharedBackend: true };
  capabilities = { images: true, planMode: true, liveControl: true };
  calls = 0;
  subscriptions: { id: string; retryWrite: boolean }[] = [];
  readOnly = false;
  contextUser?: ConversationItem;
  listOptions?: { cursor?: string; search?: string; cwd?: string; indexed?: boolean };
  workspaceModes: boolean[] = [];
  close() {}
  async listThreads(options: {
    cursor?: string;
    search?: string;
    cwd?: string;
    indexed?: boolean;
  }) {
    this.calls++;
    this.listOptions = options;
    return { data: [], nextCursor: null };
  }
  async listWorkspaces(indexed = false) {
    this.calls++;
    this.workspaceModes.push(indexed);
    return [{ cwd: '/project', threadCount: 41, activeCount: 2, updatedAt: 1000 }];
  }
  async models() {
    return [];
  }
  async send() {
    this.calls++;
    await delay(10);
    return { turn: { id: 'turn-1' } };
  }
  async subscribe(id: string, retryWrite = false): Promise<ThreadSnapshot> {
    this.subscriptions.push({ id, retryWrite });
    return {
      thread: { id, title: 'test', cwd: '/project', preview: '', status: 'idle', updatedAt: 0 },
      ...(this.readOnly ? { readOnly: true } : {}),
      items: [],
      ...(this.contextUser ? { contextUser: this.contextUser } : {}),
      pendingRequests: [],
      nextCursor: null,
    };
  }
  async snapshot(id: string): Promise<ThreadSnapshot> {
    return this.subscribe(id);
  }
}
async function fixture(extraOrigins: string[] = [], includeRemote = false) {
  const dir = mkdtempSync(join(tmpdir(), 'phone-gateway-'));
  const config: Config = {
    host: '127.0.0.1',
    port: 8787,
    publicUrl: 'https://phone.example',
    allowedOrigins: ['https://phone.example', ...extraOrigins],
    projects: [{ id: 'repo', name: 'Repo', path: dir }],
    dataDir: dir,
    socketPath: '/unused',
  };
  const codex = new FakeCodex();
  const manager = new TargetManager(config, codex as unknown as CodexAdapter);
  const remote = includeRemote ? new FakeCodex() : undefined;
  const remoteTarget: TargetRuntime | undefined = remote
    ? {
        id: 'remote',
        name: 'Remote',
        kind: 'ssh',
        projects: [],
        codex: remote as unknown as CodexAdapter,
        uploads: new UploadStore(join(dir, 'remote')),
        get connection() {
          return remote.connection;
        },
        get capabilities() {
          return remote.capabilities;
        },
        async prepareImages() {
          return [];
        },
      }
    : undefined;
  const gateway = createGateway(
    config,
    remoteTarget
      ? {
          all: () => [...manager.all(), remoteTarget],
          get: (id) => (id === remoteTarget.id ? remoteTarget : manager.get(id)),
          close: () => manager.close(),
        }
      : manager,
  );
  const request = async (
    path: string,
    options: {
      method?: string;
      host?: string;
      origin?: string;
      cookie?: string;
      input?: unknown;
      contentType?: string;
      bytes?: Buffer;
      csrf?: boolean;
    } = {},
  ) => {
    const bytes =
      options.bytes ||
      (options.input === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(options.input)));
    const req = Readable.from([bytes]) as unknown as IncomingMessage;
    Object.assign(req, {
      method: options.method || 'GET',
      url: path,
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: options.host || 'phone.example',
        ...(options.origin ? { origin: options.origin } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.csrf ? { 'x-codex-phone': '1' } : {}),
        'content-type': options.contentType || 'application/json',
        'content-length': String(bytes.length),
      },
    });
    let status = 200;
    let data = '';
    const headers: Record<string, string> = {};
    const res = {
      headersSent: false,
      setHeader(key: string, value: string) {
        headers[key.toLowerCase()] = value;
      },
      writeHead(code: number, h: Record<string, string>) {
        status = code;
        Object.entries(h).forEach(([k, v]) => {
          headers[k.toLowerCase()] = v;
        });
      },
      end(value?: Buffer | string) {
        data = value?.toString() || '';
      },
    } as unknown as ServerResponse;
    await gateway.handler(req, res);
    return { status, headers, data, json: () => JSON.parse(data) };
  };
  return {
    dir,
    gateway,
    codex,
    remote,
    request,
    async cleanup() {
      await gateway.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test('HTTP enforces auth, host/origin and CSRF; revoked session immediately fails', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request('/api/v1/threads')).status, 401);
    assert.equal(f.codex.calls, 0);
    assert.equal((await f.request('/api/v1/health', { host: 'evil.example' })).status, 403);
    const token = f.gateway.auth.createPairing().token;
    const input = { token, name: 'Safari' };
    assert.equal(
      (
        await f.request('/api/v1/pair', {
          method: 'POST',
          input,
          csrf: true,
          origin: 'https://evil.example',
        })
      ).status,
      403,
    );
    assert.equal(
      (await f.request('/api/v1/pair', { method: 'POST', input, origin: 'https://phone.example' }))
        .status,
      403,
    );
    assert.equal(
      (await f.request('/api/v1/pair', { method: 'POST', input, csrf: true })).status,
      403,
    );
    const paired = await f.request('/api/v1/pair', {
      method: 'POST',
      input,
      csrf: true,
      origin: 'https://phone.example',
    });
    assert.equal(paired.status, 200);
    const cookie = paired.headers['set-cookie'];
    assert.ok(cookie.includes('Secure'));
    assert.equal((await f.request('/api/v1/threads', { cookie })).status, 200);
    assert.equal(f.codex.calls, 1);
    const devices = await f.request('/api/v1/devices', { cookie });
    assert.equal(devices.json().data[0].current, true);
    const revoked = await f.request('/api/v1/devices/' + paired.json().device.id, {
      method: 'DELETE',
      cookie,
      csrf: true,
      origin: 'https://phone.example',
    });
    assert.equal(revoked.status, 200);
    assert.equal((await f.request('/api/v1/bootstrap', { cookie })).status, 401);
  } finally {
    await f.cleanup();
  }
});

test('workspace catalog requires authentication and thread routes preserve exact cwd with search and cursor', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request('/api/v1/workspaces')).status, 401);
    assert.equal(f.codex.calls, 0);
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    const catalog = await f.request('/api/v1/workspaces', { cookie });
    assert.equal(catalog.status, 200);
    assert.deepEqual(catalog.json(), {
      data: [{ cwd: '/project', threadCount: 41, activeCount: 2, updatedAt: 1000 }],
    });
    const options = { cwd: '/Users/test/同名 repo', search: '关键词', cursor: 'next/cursor+1' };
    assert.equal(
      (await f.request('/api/v1/threads?' + new URLSearchParams(options), { cookie })).status,
      200,
    );
    assert.deepEqual(f.codex.listOptions, options);
    await f.request('/api/v1/threads?cwd=', { cookie });
    assert.equal(f.codex.listOptions?.cwd, '');
    await f.request('/api/v1/threads', { cookie });
    assert.equal(f.codex.listOptions?.cwd, undefined);
    f.gateway.auth.revoke(paired.device.id);
    assert.equal((await f.request('/api/v1/workspaces', { cookie })).status, 401);
  } finally {
    await f.cleanup();
  }
});

test('indexed preview requires explicit query and preserves authentication, filters and target isolation', async () => {
  const f = await fixture([], true);
  const remote = f.remote!;
  const prefixes = ['/api/v1', '/api/v1/targets/local', '/api/v1/targets/remote'];
  try {
    for (const prefix of prefixes)
      for (const route of ['workspaces', 'threads'])
        assert.equal((await f.request(`${prefix}/${route}?indexed=1`)).status, 401);
    assert.equal(f.codex.calls, 0);
    assert.equal(remote.calls, 0);
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    const options = { cwd: '/Users/test/同名 repo', search: '关键词', cursor: 'next/cursor+1' };
    for (const prefix of prefixes) {
      const selected = prefix.endsWith('/remote') ? remote : f.codex;
      const other = selected === remote ? f.codex : remote;
      const otherCalls = other.calls;
      for (const indexed of [undefined, '', '0', 'true', '01', '1']) {
        const query = new URLSearchParams({ ...options, force: '1' });
        if (indexed !== undefined) query.set('indexed', indexed);
        assert.equal((await f.request(`${prefix}/threads?${query}`, { cookie })).status, 200);
        assert.deepEqual(selected.listOptions, {
          ...options,
          ...(indexed === '1' ? { indexed: true } : {}),
        });
        assert.equal((await f.request(`${prefix}/workspaces?${query}`, { cookie })).status, 200);
        assert.equal(selected.workspaceModes.at(-1), indexed === '1');
      }
      await f.request(`${prefix}/threads?cwd=&indexed=1&force=1`, { cookie });
      assert.equal(selected.listOptions?.cwd, '');
      assert.equal(selected.listOptions?.indexed, true);
      assert.equal(other.calls, otherCalls);
      const boot = await f.request(`${prefix}/bootstrap?indexed=1`, { cookie });
      assert.equal(boot.status, 200);
      assert.equal(selected.workspaceModes.at(-1), false);
    }
    const calls = [f.codex.calls, remote.calls];
    for (const route of ['workspaces', 'threads']) {
      const missing = await f.request(`/api/v1/targets/missing/${route}?indexed=1`, { cookie });
      assert.equal(missing.status, 404);
      assert.equal(missing.json().error.code, 'TARGET_NOT_FOUND');
    }
    remote.connection = { connected: false, message: 'Offline', sharedBackend: true };
    for (const route of ['workspaces', 'threads'])
      assert.equal(
        (await f.request(`/api/v1/targets/remote/${route}?indexed=1`, { cookie })).status,
        route === 'workspaces' ? 200 : 503,
      );
    assert.deepEqual([f.codex.calls, remote.calls], calls);
    f.gateway.auth.revoke(paired.device.id);
    for (const prefix of prefixes)
      for (const route of ['workspaces', 'threads'])
        assert.equal((await f.request(`${prefix}/${route}?indexed=1`, { cookie })).status, 401);
    assert.deepEqual([f.codex.calls, remote.calls], calls);
  } finally {
    await f.cleanup();
  }
});

test('indexed preview errors remain failures while complete list requests succeed independently', async () => {
  const f = await fixture();
  const listWorkspaces = f.codex.listWorkspaces.bind(f.codex);
  const listThreads = f.codex.listThreads.bind(f.codex);
  f.codex.listWorkspaces = async (indexed = false) => {
    if (indexed)
      throw Object.assign(new Error('Index preview unsupported'), { code: 'CODEX_-32602' });
    return listWorkspaces();
  };
  f.codex.listThreads = async (options) => {
    if (options.indexed)
      throw Object.assign(new Error('Index preview unsupported'), { code: 'CODEX_-32602' });
    return listThreads(options);
  };
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    for (const route of ['workspaces', 'threads']) {
      const [preview, full] = await Promise.all([
        f.request(`/api/v1/${route}?indexed=1`, { cookie }),
        f.request(`/api/v1/${route}`, { cookie }),
      ]);
      assert.equal(preview.status, 500);
      assert.equal(preview.json().error.code, 'CODEX_-32602');
      assert.equal('data' in preview.json(), false);
      assert.equal(full.status, 200);
      assert.ok(Array.isArray(full.json().data));
    }
    assert.deepEqual(f.codex.workspaceModes, [false]);
    assert.equal(f.codex.listOptions?.indexed, undefined);
  } finally {
    await f.cleanup();
  }
});

test('lightweight bootstrap returns configured projects without waiting for a pending workspace scan', async () => {
  const f = await fixture();
  let scans = 0;
  let releaseScan!: (value: Awaited<ReturnType<FakeCodex['listWorkspaces']>>) => void;
  const scan = new Promise<Awaited<ReturnType<FakeCodex['listWorkspaces']>>>((resolve) => {
    releaseScan = resolve;
  });
  f.codex.listWorkspaces = () => {
    scans++;
    return scan;
  };
  let deadline: NodeJS.Timeout | undefined;
  let fullRequest: ReturnType<typeof f.request> | undefined;
  try {
    assert.equal((await f.request('/api/v1/bootstrap?projects=0')).status, 401);
    assert.equal(scans, 0);
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    fullRequest = f.request('/api/v1/bootstrap', { cookie });
    assert.equal(scans, 1);
    const responses = await Promise.race([
      Promise.all([
        f.request('/api/v1/bootstrap?projects=0', { cookie }),
        f.request('/api/v1/targets/local/bootstrap?projects=0', { cookie }),
      ]),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(
          () => reject(new Error('Lightweight bootstrap waited for discovery')),
          1000,
        );
      }),
    ]);
    clearTimeout(deadline);
    for (const response of responses) {
      assert.equal(response.status, 200);
      const boot = response.json();
      assert.deepEqual(boot.projects, [{ id: 'repo', name: 'Repo', path: f.dir }]);
      assert.equal('projectsWarning' in boot, false);
      assert.equal(boot.device.id, paired.device.id);
      assert.deepEqual(boot.connection, f.codex.connection);
      assert.deepEqual(boot.capabilities, f.codex.capabilities);
    }
    assert.equal('target' in responses[0].json(), false);
    assert.equal(responses[1].json().target.id, 'local');
    assert.equal(scans, 1);
    releaseScan([{ cwd: '/project', threadCount: 1, activeCount: 0, updatedAt: 1000 }]);
    const full = await fullRequest;
    assert.equal(full.status, 200);
    assert.deepEqual(
      full.json().projects.map((project: { path: string }) => project.path),
      [f.dir, '/project'],
    );
    assert.equal('projectsWarning' in full.json(), false);
    assert.equal(
      (await f.request('/api/v1/targets/missing/bootstrap?projects=0', { cookie })).status,
      404,
    );
    f.gateway.auth.revoke(paired.device.id);
    assert.equal((await f.request('/api/v1/bootstrap?projects=0', { cookie })).status, 401);
  } finally {
    clearTimeout(deadline);
    releaseScan([]);
    await fullRequest;
    await f.cleanup();
  }
});

test('default bootstrap retains discovery failure and offline warnings while lightweight bootstrap skips discovery', async () => {
  const f = await fixture();
  let scans = 0;
  f.codex.listWorkspaces = async () => {
    scans++;
    throw new Error('private-discovery-failure');
  };
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    for (const path of ['/api/v1/bootstrap', '/api/v1/targets/local/bootstrap?projects=1']) {
      const failed = await f.request(path, { cookie });
      assert.equal(failed.status, 200);
      assert.deepEqual(failed.json().projects, [{ id: 'repo', name: 'Repo', path: f.dir }]);
      assert.match(failed.json().projectsWarning, /读取失败/);
      assert.equal(failed.data.includes('private-discovery-failure'), false);
    }
    assert.equal(scans, 2);
    f.codex.connection = { connected: false, message: 'Offline', sharedBackend: true };
    const offline = await f.request('/api/v1/bootstrap', { cookie });
    assert.equal(offline.status, 200);
    assert.equal(offline.json().connection.connected, false);
    assert.match(offline.json().projectsWarning, /离线/);
    const lightweight = await f.request('/api/v1/targets/local/bootstrap?projects=0', { cookie });
    assert.equal(lightweight.status, 200);
    assert.equal(lightweight.json().connection.connected, false);
    assert.deepEqual(lightweight.json().projects, offline.json().projects);
    assert.equal('projectsWarning' in lightweight.json(), false);
    assert.equal(scans, 2);
  } finally {
    await f.cleanup();
  }
});

class FakeBrowserSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: Record<string, any>[] = [];
  closedCode?: number;
  send(value: string) {
    this.sent.push(JSON.parse(value));
  }
  close(code?: number) {
    this.closedCode = code;
    this.readyState = WebSocket.CLOSED;
    this.emit('close', code ?? 1006);
  }
  terminate() {
    this.close();
  }
  ping() {
    this.emit('pong');
  }
}

test('diagnostics authenticate, remain available offline and omit request and backend secrets', async () => {
  const f = await fixture();
  try {
    for (const path of ['/api/v1/diagnostics', '/api/v1/targets/local/diagnostics'])
      assert.equal((await f.request(path)).status, 401);
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'secret-phone')!;
    const cookie = 'codex_phone=' + paired.token;
    const snapshot = await f.request('/api/v1/threads/secret-thread?cursor=secret-cursor', {
      cookie,
    });
    f.codex.connection = {
      connected: false,
      sharedBackend: true,
      message: 'secret-backend /private/path 100.99.1.1',
    };
    f.codex.emit('event', { type: 'connection', connection: f.codex.connection });
    assert.equal((await f.request('/api/v1/models', { cookie })).status, 503);
    const response = await f.request('/api/v1/diagnostics', { cookie });
    assert.equal(response.status, 200);
    const report = response.json();
    assert.equal(report.version, 1);
    assert.equal(report.client, 'gateway');
    const request = report.events.find((event: any) => event.operation === 'snapshot');
    assert.equal(request.layer, 'http');
    assert.equal(request.status, 200);
    assert.equal(request.bytes, Buffer.byteLength(snapshot.data));
    assert.ok(request.durationMs >= 0);
    assert.ok(
      report.events.some((event: any) => event.operation === 'models' && event.status === 503),
    );
    assert.ok(
      report.events.some(
        (event: any) => event.layer === 'backend' && event.outcome === 'unavailable',
      ),
    );
    for (const secret of [
      'secret-',
      '/private/',
      '100.99.',
      paired.token,
      paired.device.id,
      'phone.example',
    ])
      assert.equal(response.data.includes(secret), false, secret);
    assert.equal((await f.request('/api/v1/targets/local/diagnostics', { cookie })).status, 200);
    f.gateway.auth.revoke(paired.device.id);
    assert.equal((await f.request('/api/v1/diagnostics', { cookie })).status, 401);
  } finally {
    await f.cleanup();
  }
});

test('diagnostics record websocket reply sizes, errors, close codes and backpressure per device', async () => {
  const f = await fixture();
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const other = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Other')!;
    const cookie = 'codex_phone=' + paired.token;
    const ws = connectBrowser(f, cookie);
    ws.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          id: 'private-request-id',
          method: 'thread.subscribe',
          params: { threadId: 'private-thread-id' },
        }),
      ),
    );
    await delay(5);
    const reply = ws.sent.find((message) => message.id === 'private-request-id')!;
    ws.emit('error', new Error('secret-socket-error'));
    ws.bufferedAmount = 3 * 1024 * 1024;
    f.codex.emit('event', { type: 'thread.changed', threadId: 'private-thread-id' });
    assert.equal(ws.closedCode, 1013);
    const report = await f.request('/api/v1/diagnostics', { cookie });
    const events = report.json().events;
    const rpc = events.find((event: any) => event.action === 'reply');
    assert.equal(rpc.operation, 'thread.subscribe');
    assert.equal(rpc.outcome, 'success');
    assert.equal(rpc.bytes, Buffer.byteLength(JSON.stringify(reply)));
    assert.ok(rpc.durationMs >= 0);
    for (const action of ['open', 'error', 'backpressure', 'close'])
      assert.ok(
        events.some((event: any) => event.layer === 'websocket' && event.action === action),
      );
    assert.ok(events.some((event: any) => event.action === 'close' && event.closeCode === 1013));
    assert.ok(!report.data.includes('private-'));
    assert.ok(!report.data.includes('secret-socket-error'));
    const isolated = await f.request('/api/v1/diagnostics', {
      cookie: 'codex_phone=' + other.token,
    });
    assert.ok(isolated.json().events.every((event: any) => event.layer === 'backend'));
  } finally {
    await f.cleanup();
  }
});

test('diagnostics distinguish heartbeat timeout from an ordinary websocket close', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture();
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    const ws = connectBrowser(f, cookie);
    ws.ping = () => {};
    t.mock.timers.tick(15_000);
    t.mock.timers.tick(15_000);
    assert.equal(ws.readyState, WebSocket.CLOSED);
    const events = (await f.request('/api/v1/diagnostics', { cookie })).json().events;
    assert.ok(
      events.some(
        (event: any) =>
          event.action === 'heartbeat' && event.outcome === 'timeout' && event.closeCode === 1006,
      ),
    );
  } finally {
    await f.cleanup();
    t.mock.timers.reset();
  }
});

function connectBrowser(
  f: Awaited<ReturnType<typeof fixture>>,
  cookie: string,
  origin = 'https://phone.example',
  path = '/api/v1/ws',
) {
  const ws = new FakeBrowserSocket();
  f.gateway.wsServer.handleUpgrade = (req, _socket, _head, callback) =>
    callback(ws as unknown as WebSocket, req);
  let rejected = '';
  const socket = {
    end(value: string) {
      rejected = value;
    },
  } as unknown as Duplex;
  const request = {
    url: path,
    headers: { host: new URL(origin).host, origin, cookie },
  } as IncomingMessage;
  f.gateway.server.emit('upgrade', request, socket, Buffer.alloc(0));
  assert.equal(rejected, '');
  assert.equal(ws.sent[0]?.event.type, 'connection');
  return ws;
}

test('read-only snapshots reach clients and write-access retry requires an explicit boolean', async () => {
  const f = await fixture();
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const ws = connectBrowser(f, 'codex_phone=' + paired.token);
    f.codex.readOnly = true;
    const command = async (id: string, params: Record<string, unknown>) => {
      ws.emit('message', Buffer.from(JSON.stringify({ id, method: 'thread.subscribe', params })));
      await delay(5);
      return ws.sent.find((reply) => reply.id === id)!;
    };
    const first = await command('first-read', { threadId: 'busy-thread' });
    assert.equal(first.result.readOnly, true);
    assert.ok(first.result.eventCursor);
    assert.deepEqual(f.codex.subscriptions, [{ id: 'busy-thread', retryWrite: false }]);
    const bad = await command('invalid-retry', { threadId: 'busy-thread', retryWrite: 'true' });
    assert.ok(bad.error);
    assert.equal(f.codex.subscriptions.length, 1);
    f.codex.readOnly = false;
    const recovered = await command('explicit-retry', {
      threadId: 'busy-thread',
      retryWrite: true,
    });
    assert.equal(recovered.result.readOnly, undefined);
    assert.deepEqual(f.codex.subscriptions[1], { id: 'busy-thread', retryWrite: true });
    ws.close();
  } finally {
    await f.cleanup();
  }
});

test('context messages keep timestamps and sanitize image paths for HTTP and both WebSocket namespaces', async () => {
  const f = await fixture();
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    const saved = await f.request('/api/v1/uploads', {
      method: 'POST',
      cookie,
      csrf: true,
      origin: 'https://phone.example',
      contentType: 'image/png',
      bytes: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJVkAAAAASUVORK5CYII=',
        'base64',
      ),
    });
    assert.equal(saved.status, 201);
    const id = saved.json().id;
    f.codex.contextUser = {
      id: 'earlier-user',
      turnId: 'turn-0',
      type: 'userMessage',
      role: 'user',
      text: 'Question with an image',
      createdAt: 1_800_000_000_123,
      images: [join(f.dir, 'uploads', `${id}.png`), '/private/unmanaged.png'],
    };
    for (const prefix of ['/api/v1', '/api/v1/targets/local']) {
      const response = await f.request(`${prefix}/threads/thread-1`, { cookie });
      assert.equal(response.status, 200);
      assert.deepEqual(response.json().contextUser.images, [`${prefix}/uploads/${id}`]);
      assert.equal(response.json().contextUser.createdAt, 1_800_000_000_123);
      assert.ok(!response.data.includes('/private/'));
      const ws = connectBrowser(f, cookie, 'https://phone.example', `${prefix}/ws`);
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            id: 'context-read',
            method: 'thread.subscribe',
            params: { threadId: 'thread-1' },
          }),
        ),
      );
      await delay(5);
      const reply = ws.sent.find((message) => message.id === 'context-read');
      assert.deepEqual(reply?.result.contextUser.images, [`${prefix}/uploads/${id}`]);
      assert.equal(reply?.result.contextUser.createdAt, 1_800_000_000_123);
      assert.ok(!JSON.stringify(reply).includes('/private/'));
      ws.close();
    }
  } finally {
    await f.cleanup();
  }
});

test('identify requires cookie, trusted origin and CSRF; migration preserves cookies and exposes only public client data', async () => {
  const f = await fixture();
  const mutation = { method: 'POST', origin: 'https://phone.example', csrf: true };
  const clientKey = Buffer.alloc(32, 29).toString('base64url');
  const identity = { clientKey, clientType: 'browser' };
  const assertPublic = (device: Record<string, unknown>, current = false) => {
    assert.deepEqual(
      Object.keys(device).sort(),
      [
        'authorizationCount',
        'clientType',
        'createdAt',
        ...(current ? ['current'] : []),
        'expiresAt',
        'id',
        'lastSeenAt',
        'name',
      ].sort(),
    );
    assert.ok(!JSON.stringify(device).includes(clientKey));
  };
  try {
    const pair = await f.request('/api/v1/pair', {
      ...mutation,
      input: { token: f.gateway.auth.createPairing().token, name: 'Browser' },
    });
    assert.equal(pair.status, 200);
    const cookie = pair.headers['set-cookie'];
    const identify = { ...mutation, cookie, input: identity };
    for (const [override, status] of [
      [{ cookie: undefined }, 401],
      [{ cookie: 'codex_phone=invalid' }, 401],
      [{ origin: undefined }, 403],
      [{ origin: 'https://evil.example' }, 403],
      [{ csrf: false }, 403],
      [{ contentType: 'text/plain' }, 415],
    ] as const) {
      assert.equal(
        (await f.request('/api/v1/devices/current/identify', { ...identify, ...override })).status,
        status,
      );
    }
    assert.equal(f.gateway.auth.list()[0].clientType, undefined);
    const upgraded = await f.request('/api/v1/devices/current/identify', identify);
    assert.equal(upgraded.status, 200);
    assert.equal(upgraded.headers['set-cookie'], undefined);
    assert.equal(upgraded.json().device.id, pair.json().device.id);
    assert.equal(upgraded.json().device.clientType, 'browser');
    assertPublic(upgraded.json().device);

    // A separately authenticated legacy grant can join the same client without rotating either cookie.
    const second = await f.request('/api/v1/pair', {
      ...mutation,
      input: { token: f.gateway.auth.createPairing().token, name: 'Legacy Browser' },
    });
    const secondCookie = second.headers['set-cookie'];
    assert.notEqual(second.json().device.id, pair.json().device.id);
    const merged = await f.request('/api/v1/devices/current/identify', {
      ...identify,
      cookie: secondCookie,
    });
    assert.equal(merged.status, 200);
    assert.equal(merged.headers['set-cookie'], undefined);
    assert.equal(merged.json().device.id, pair.json().device.id);
    assert.equal(merged.json().device.authorizationCount, 2);
    assertPublic(merged.json().device);
    for (const existingCookie of [cookie, secondCookie]) {
      const boot = await f.request('/api/v1/bootstrap', { cookie: existingCookie });
      assert.equal(boot.status, 200);
      assert.equal(boot.json().device.id, pair.json().device.id);
      assertPublic(boot.json().device);
      const list = await f.request('/api/v1/devices', { cookie: existingCookie });
      assert.equal(list.status, 200);
      assert.equal(list.json().data.length, 1);
      assert.equal(list.json().data[0].current, true);
      assertPublic(list.json().data[0], true);
    }
  } finally {
    await f.cleanup();
  }
});

test('pair rejects invalid or incomplete identities without consuming the one-time pairing code', async () => {
  const f = await fixture();
  try {
    const token = f.gateway.auth.createPairing().token;
    const clientKey = Buffer.alloc(32, 31).toString('base64url');
    const mutation = { method: 'POST', origin: 'https://phone.example', csrf: true };
    for (const identity of [
      { clientKey },
      { clientType: 'browser' },
      { clientKey: 'short', clientType: 'browser' },
      { clientKey, clientType: 'android' },
      { clientKey: null, clientType: 'browser' },
    ]) {
      const invalid = await f.request('/api/v1/pair', {
        ...mutation,
        input: { token, name: 'Browser', ...identity },
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.headers['set-cookie'], undefined);
      assert.equal(f.gateway.auth.list().length, 0);
    }
    const input = { token, name: 'Browser', clientKey, clientType: 'browser' };
    const paired = await f.request('/api/v1/pair', { ...mutation, input });
    assert.equal(paired.status, 200);
    assert.equal(paired.json().device.clientType, 'browser');
    assert.equal(paired.json().device.authorizationCount, 1);
    assert.ok(!paired.data.includes(clientKey));
    assert.ok(!paired.data.includes(token));
    assert.doesNotMatch(paired.data, /"(?:clientKeyHash|tokenHash|credentials|origin)"\s*:/);
    assert.equal((await f.request('/api/v1/pair', { ...mutation, input })).status, 401);
    assert.equal(f.gateway.auth.list().length, 1);
  } finally {
    await f.cleanup();
  }
});

test('re-pairing rotates only the current origin and deleting a client closes all its entry sockets', async () => {
  const alternateOrigin = 'http://192.168.1.2:8787';
  const f = await fixture([alternateOrigin]);
  const clientKey = Buffer.alloc(32, 37).toString('base64url');
  const pair = (origin: string, cookie?: string, key = clientKey) =>
    f.request('/api/v1/pair', {
      method: 'POST',
      origin,
      host: new URL(origin).host,
      csrf: true,
      cookie,
      input: {
        token: f.gateway.auth.createPairing().token,
        name: 'Phone',
        clientKey: key,
        clientType: 'harmony',
      },
    });
  try {
    const first = await pair('https://phone.example');
    assert.equal(first.status, 200);
    const firstCookie = first.headers['set-cookie'];
    const firstSocket = connectBrowser(f, firstCookie);
    const alternate = await pair(alternateOrigin);
    assert.equal(alternate.status, 200);
    assert.equal(alternate.json().device.id, first.json().device.id);
    assert.equal(alternate.json().device.authorizationCount, 2);
    const alternateCookie = alternate.headers['set-cookie'];
    const alternateSocket = connectBrowser(f, alternateCookie, alternateOrigin);
    assert.equal(firstSocket.readyState, WebSocket.OPEN);
    // An unrelated client must retain its authorization and live connection throughout.
    const other = await pair(
      'https://phone.example',
      undefined,
      Buffer.alloc(32, 41).toString('base64url'),
    );
    const otherCookie = other.headers['set-cookie'];
    const otherSocket = connectBrowser(f, otherCookie);
    const rotated = await pair('https://phone.example', firstCookie);
    assert.equal(rotated.status, 200);
    assert.equal(rotated.json().device.id, first.json().device.id);
    assert.equal(rotated.json().device.authorizationCount, 2);
    assert.equal(firstSocket.closedCode, 4001);
    assert.equal(alternateSocket.readyState, WebSocket.OPEN);
    assert.equal(otherSocket.readyState, WebSocket.OPEN);
    assert.equal((await f.request('/api/v1/bootstrap', { cookie: firstCookie })).status, 401);
    assert.equal((await f.request('/api/v1/bootstrap', { cookie: alternateCookie })).status, 200);
    const rotatedCookie = rotated.headers['set-cookie'];
    const rotatedSocket = connectBrowser(f, rotatedCookie);
    const removed = await f.request('/api/v1/devices/' + rotated.json().device.id, {
      method: 'DELETE',
      cookie: rotatedCookie,
      origin: 'https://phone.example',
      csrf: true,
    });
    assert.equal(removed.status, 200);
    assert.equal(rotatedSocket.closedCode, 4001);
    assert.equal(alternateSocket.closedCode, 4001);
    assert.equal(otherSocket.readyState, WebSocket.OPEN);
    for (const cookie of [rotatedCookie, alternateCookie])
      assert.equal((await f.request('/api/v1/bootstrap', { cookie })).status, 401);
    assert.equal((await f.request('/api/v1/bootstrap', { cookie: otherCookie })).status, 200);
  } finally {
    await f.cleanup();
  }
});

test('WebSocket rejects foreign origin, deduplicates writes and closes revoked devices', async () => {
  const f = await fixture();
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const ws = new FakeBrowserSocket();
    f.gateway.wsServer.handleUpgrade = (_req, _socket, _head, callback) =>
      callback(ws as unknown as WebSocket, _req);
    let rejected = '';
    const socket = {
      end(value: string) {
        rejected = value;
      },
    } as unknown as Duplex;
    const req = (origin: string) =>
      ({
        url: '/api/v1/ws',
        headers: { host: 'phone.example', origin, cookie: 'codex_phone=' + paired.token },
      }) as IncomingMessage;
    f.gateway.server.emit('upgrade', req('https://evil.example'), socket, Buffer.alloc(0));
    assert.match(rejected, /403/);
    assert.equal(ws.sent.length, 0);
    f.gateway.server.emit('upgrade', req('https://phone.example'), socket, Buffer.alloc(0));
    assert.equal(ws.sent[0].event.type, 'connection');
    const command = {
      id: 'one',
      method: 'turn.send',
      params: { threadId: 'thread-1', text: 'hello' },
    };
    ws.emit('message', Buffer.from(JSON.stringify(command)));
    ws.emit('message', Buffer.from(JSON.stringify(command)));
    await delay(30);
    assert.equal(f.codex.calls, 1);
    assert.equal(ws.sent.filter((x) => x.id === 'one' && x.result).length, 2);
    ws.emit(
      'message',
      Buffer.from(JSON.stringify({ ...command, params: { ...command.params, text: 'different' } })),
    );
    await delay(1);
    assert.ok(ws.sent.at(-1)?.error);
    assert.equal(f.codex.calls, 1);
    f.gateway.auth.revoke(paired.device.id);
    ws.emit('message', Buffer.from(JSON.stringify({ ...command, id: 'two' })));
    assert.equal(ws.closedCode, 4001);
    assert.equal(f.codex.calls, 1);
  } finally {
    await f.cleanup();
  }
});
test('images require authenticated reads and reject forged payload; no raw RPC/file endpoints', async () => {
  const f = await fixture();
  try {
    const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
    const cookie = 'codex_phone=' + paired.token;
    const options = {
      method: 'POST',
      cookie,
      csrf: true,
      origin: 'https://phone.example',
      contentType: 'image/png',
      bytes: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJVkAAAAASUVORK5CYII=',
        'base64',
      ),
    };
    const saved = await f.request('/api/v1/uploads', options);
    assert.equal(saved.status, 201);
    assert.equal((await f.request(saved.json().url)).status, 401);
    assert.equal((await f.request(saved.json().url, { cookie })).status, 200);
    assert.equal(
      (
        await f.request('/api/v1/uploads', {
          ...options,
          bytes: Buffer.from('<script>alert(1)</script>'),
        })
      ).status,
      400,
    );
    assert.equal((await f.request('/api/v1/rpc', { cookie })).status, 404);
    assert.equal((await f.request('/api/v1/file?path=/etc/passwd', { cookie })).status, 404);
  } finally {
    await f.cleanup();
  }
});

test('history prefetch returns only a bounded display replica and incremental changes without subscribing', async () => {
  const f = await fixture([], true);
  const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
  const cookie = 'codex_phone=' + paired.token;
  const reads: { target: string; id: string; options?: HistoryReadOptions }[] = [];
  const items: ConversationItem[] = Array.from({ length: 82 }, (_, index) => ({
    id: `item-${index}`,
    turnId: 'turn',
    type: index === 1 ? 'userMessage' : 'agentMessage',
    role: index === 1 ? 'user' : 'assistant',
    text: `${index} `.repeat(1000),
  }));
  const make = (id: string, target: string): ThreadSnapshot => ({
    thread: { id, title: target, cwd: '/project', preview: '', status: 'idle', updatedAt: 10 },
    items: items.map((item) => ({ ...item })),
    readOnly: false,
    metadata: { permissions: { updatedAt: 10, approvalPolicy: 'never' } },
    settings: { model: 'test-model' },
    pendingRequests: [
      { id: 'approval', threadId: id, kind: 'command', title: 'Allow?', detail: '' },
    ],
    eventCursor: { epoch: 'backend', seq: 40 },
    warning: 'writer-only warning',
    nextCursor: 'private-page-cursor',
  });
  for (const [target, adapter] of [
    ['local', f.codex],
    ['remote', f.remote!],
  ] as const) {
    adapter.snapshot = async (id: string, _cursor?: string, options?: HistoryReadOptions) => {
      reads.push({ target, id, options });
      return make(id, target);
    };
  }
  const post = (path: string, input: unknown = {}) =>
    f.request(path, {
      method: 'POST',
      cookie,
      origin: 'https://phone.example',
      csrf: true,
      input,
    });
  try {
    for (const prefix of ['/api/v1', '/api/v1/targets/remote']) {
      const path = `${prefix}/threads/shared-id/history`;
      const first = await post(path);
      assert.equal(first.status, 200);
      const preview = first.json() as ThreadSnapshot;
      assert.equal(preview.thread.title, prefix.endsWith('remote') ? 'remote' : 'local');
      assert.equal(preview.items.length, 80);
      assert.equal(preview.items[0].id, 'item-2');
      assert.equal(preview.contextUser?.id, 'item-1');
      assert.equal(preview.readOnly, true);
      assert.deepEqual(preview.pendingRequests, []);
      assert.equal(preview.metadata, undefined);
      assert.equal(preview.eventCursor, undefined);
      assert.equal(preview.warning, undefined);
      assert.equal(preview.nextCursor, null);
      assert.ok(preview.cache!.savedAt > 0);
      assert.ok(validHistoryBase(preview));
      const unchanged = (await post(path, { history: preview.history })).json() as ThreadSnapshot;
      assert.ok(unchanged.delta);
      assert.equal(unchanged.items.length, 0);
      assert.deepEqual(applyHistoryDelta(preview, unchanged)?.items, preview.items);
      items[81].text += ' changed';
      const changed = (await post(path, { history: preview.history })).json() as ThreadSnapshot;
      assert.deepEqual(
        changed.items.map((item) => item.id),
        ['item-81'],
      );
      assert.ok(validHistoryBase(applyHistoryDelta(preview, changed)!));
      const invalid = (await post(path, { history: { revision: 'invalid', items: [] } })).json();
      assert.equal(invalid.delta, undefined);
      assert.equal(invalid.items.length, 80);
      const cached = await f.request(`${prefix}/threads/shared-id?preview=1`, { cookie });
      assert.equal(cached.status, 200);
      assert.ok(validHistoryBase(cached.json()));
      assert.equal(cached.json().items.at(-1).text, items[81].text);
    }
    assert.equal(reads.length, 8);
    assert.ok(reads.every((read) => read.options?.waitForHistoryCheck === true));
    assert.deepEqual(f.codex.subscriptions, []);
    assert.deepEqual(f.remote!.subscriptions, []);
  } finally {
    await f.cleanup();
  }
});

test('history prefetch preserves authentication and rejects control flags or oversized bodies before reading', async () => {
  const f = await fixture();
  const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
  const cookie = 'codex_phone=' + paired.token;
  const path = '/api/v1/threads/saved/history';
  let reads = 0;
  f.codex.snapshot = async () => {
    reads++;
    throw new Error('must not read');
  };
  const request = (options: Parameters<typeof f.request>[1] = {}) =>
    f.request(path, {
      method: 'POST',
      cookie,
      origin: 'https://phone.example',
      csrf: true,
      input: {},
      ...options,
    });
  try {
    assert.equal((await request({ cookie: '' })).status, 401);
    assert.equal((await request({ origin: '' })).status, 403);
    assert.equal((await request({ origin: 'https://foreign.example' })).status, 403);
    assert.equal((await request({ csrf: false })).status, 403);
    assert.equal((await request({ contentType: 'text/plain' })).status, 415);
    for (const input of [null, [], { retryWrite: true }, { forceRefresh: true }, { cursor: 'old' }])
      assert.equal((await request({ input })).status, 400);
    assert.equal((await request({ bytes: Buffer.from('{not-json') })).status, 400);
    assert.equal((await request({ input: { history: 'x'.repeat(128 * 1024) } })).status, 413);
    assert.equal(
      (
        await f.request(path + '?force=1', {
          method: 'POST',
          cookie,
          origin: 'https://phone.example',
          csrf: true,
          input: {},
        })
      ).status,
      400,
    );
    f.codex.connection.connected = false;
    assert.equal((await request()).status, 503);
    assert.equal(reads, 0);
    assert.deepEqual(f.codex.subscriptions, []);
  } finally {
    await f.cleanup();
  }
});

test('gateway negotiates HTTP compression for large JSON and caches immutable uploads with ETag 304', async () => {
  const { brotliDecompressSync } = await import('node:zlib');
  const { compressPayload, etagMatches, negotiateEncoding } =
    await import('../server/gateway/http-utils.js');
  assert.equal(negotiateEncoding('gzip, deflate, br'), 'br');
  assert.equal(negotiateEncoding('br;q=0, gzip;q=0.8'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0, gzip;q=0'), undefined);
  const sample = Buffer.from(JSON.stringify({ data: 'compressible '.repeat(300) }));
  const compressed = await compressPayload(sample, 'br');
  assert.equal(compressed.encoding, 'br');
  assert.ok(compressed.body.length < sample.length);
  assert.deepEqual(brotliDecompressSync(compressed.body), sample);
  assert.equal(etagMatches('W/"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('"other"', '"abc"'), false);

  const f = await fixture();
  const paired = f.gateway.auth.pair(f.gateway.auth.createPairing().token, 'Phone')!;
  const cookie = 'codex_phone=' + paired.token;
  try {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJVkAAAAASUVORK5CYII=',
      'base64',
    );
    const uploaded = await f.request('/api/v1/uploads', {
      method: 'POST',
      cookie,
      origin: 'https://phone.example',
      csrf: true,
      contentType: 'image/png',
      bytes: png,
    });
    assert.equal(uploaded.status, 201);
    const id = uploaded.json().id as string;
    const first = await f.request(`/api/v1/uploads/${id}`, { cookie });
    assert.equal(first.status, 200);
    assert.equal(first.headers['cache-control'], 'private, max-age=86400, immutable');
    assert.equal(first.headers.etag, `"${id}"`);
  } finally {
    await f.cleanup();
  }
});
