import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import type { Config } from '../server/config.js';
import type { CodexAdapter } from '../server/codex.js';
import type { TargetRuntime } from '../server/targets.js';
import type { ConnectionState, ThreadSnapshot } from '../shared/protocol.js';
import { createGateway } from '../server/gateway.js';
import { creationProjects } from '../server/creation-projects.js';
import { UploadStore } from '../server/uploads.js';

class TargetCodex extends EventEmitter {
  connection: ConnectionState = { connected: true, message: 'ready', sharedBackend: true };
  capabilities = { images: true, planMode: true, liveControl: true };
  sends: Record<string, unknown>[] = [];
  creates: Record<string, unknown>[] = [];
  workspaceChecks: string[] = [];
  approvals: string[] = [];
  weeklyRemaining = 25;
  usageReads = 0;
  permissionWrites: { threadId: string; profileId: string }[] = [];
  renames: { threadId: string; name: string }[] = [];
  imagePath?: string;
  async listThreads() {
    return { data: [{ id: 'same-thread', title: this.connection.message }], nextCursor: null };
  }
  async listWorkspaces() {
    return [{ cwd: '/same/project', threadCount: 1, activeCount: 0, updatedAt: 0 }];
  }
  async workspaceDirectory(path: string) {
    this.workspaceChecks.push(path);
    return false;
  }
  async rateLimits() {
    this.usageReads++;
    return {
      status: 'ready',
      updatedAt: 1000,
      buckets: [
        { id: 'codex', label: 'Codex', weekly: { remainingPercent: this.weeklyRemaining } },
      ],
    };
  }
  async permissionOptions() {
    return { status: 'ready', updatedAt: 1000, profiles: [{ id: ':read-only', label: '只读' }] };
  }
  async updatePermissions(threadId: string, profileId: string) {
    this.permissionWrites.push({ threadId, profileId });
    await delay(20);
    return { metadata: { permissions: { updatedAt: 1000, permissionProfile: { id: profileId } } } };
  }
  async renameThread(threadId: string, name: string, assertAuthorized?: () => void) {
    assertAuthorized?.();
    this.renames.push({ threadId, name });
    await delay(20);
    const { thread } = await this.snapshot(threadId);
    thread.title = name;
    this.emit('event', { type: 'thread.changed', thread });
    return { thread };
  }
  async snapshot(id: string): Promise<ThreadSnapshot> {
    return {
      thread: {
        id,
        title: 'same',
        preview: '',
        cwd: '/same/project',
        status: 'idle',
        updatedAt: 0,
      },
      items: this.imagePath
        ? [
            {
              id: 'image',
              turnId: 'turn',
              type: 'userMessage',
              text: '[图片]',
              images: [this.imagePath],
            },
          ]
        : [],
      pendingRequests: [],
      nextCursor: null,
    };
  }
  subscribe(id: string) {
    return this.snapshot(id);
  }
  async createThread(input: Record<string, unknown>, assertAuthorized?: () => void) {
    assertAuthorized?.();
    this.creates.push(input);
    const snapshot = await this.snapshot('created');
    snapshot.thread.cwd = String(input.cwd);
    return snapshot;
  }
  async send(input: Record<string, unknown>) {
    this.sends.push(input);
    await delay(20);
    return { marker: this.connection.message };
  }
  async respond(id: string) {
    this.approvals.push(id);
    return { sent: true };
  }
  close() {}
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-target-gateway-'));
  const local = new TargetCodex(),
    remote = new TargetCodex();
  local.connection.message = 'local';
  remote.connection.message = 'remote';
  const config: Config = {
    host: '127.0.0.1',
    port: 0,
    publicUrl: 'https://phone.example',
    allowedOrigins: ['https://phone.example'],
    projects: [{ id: 'project', name: 'Local', path: dir }],
    socketPath: '/unused',
    dataDir: dir,
  };
  const make = (id: string, codex: TargetCodex): TargetRuntime => {
    const uploads = new UploadStore(join(dir, id));
    return {
      id,
      name: id,
      kind: id === 'local' ? 'local' : 'ssh',
      codex: codex as unknown as CodexAdapter,
      projects: [{ id: 'project', name: id, path: '/same/project' }],
      uploads,
      get connection() {
        return codex.connection;
      },
      get capabilities() {
        return codex.capabilities;
      },
      async prepareImages(ids: string[]) {
        return uploads.attach(ids);
      },
    };
  };
  const targets = [make('local', local), make('remote', remote)];
  const registry = {
    all: () => targets,
    get: (id: string) => targets.find((t) => t.id === id),
    close: async () => {},
  };
  const gateway = createGateway(config, registry);
  gateway.server.listen(0, '127.0.0.1');
  await once(gateway.server, 'listening');
  const port = (gateway.server.address() as AddressInfo).port;
  const paired = gateway.auth.pair(gateway.auth.createPairing().token, 'test')!;
  const cookie = 'codex_phone=' + paired.token;
  const sockets: WebSocket[] = [];
  const request = (path: string, options: RequestInit = {}, authenticated = true) =>
    new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        `http://127.0.0.1:${port}${path}`,
        {
          method: options.method || 'GET',
          headers: {
            Host: 'phone.example',
            Origin: 'https://phone.example',
            'x-codex-phone': '1',
            ...(authenticated ? { Cookie: cookie } : {}),
            ...((options.headers as Record<string, string>) || {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          res.on('end', () =>
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })),
          );
        },
      );
      req.on('error', reject);
      req.end(options.body);
    });
  async function connect(path: string) {
    const messages: any[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers: { Host: 'phone.example', Origin: 'https://phone.example', Cookie: cookie },
    });
    ws.on('message', (data) => messages.push(JSON.parse(String(data))));
    sockets.push(ws);
    await once(ws, 'open');
    const reply = async (id: string) => {
      for (let i = 0; i < 100; i++) {
        const value = messages.find((m) => m.id === id);
        if (value) return value;
        await delay(5);
      }
      throw new Error('reply timed out');
    };
    return { ws, messages, reply };
  }
  return {
    dir,
    gateway,
    local,
    remote,
    targets,
    request,
    connect,
    async cleanup() {
      sockets.forEach((ws) => ws.terminate());
      await gateway.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('target catalog is authenticated and independent; legacy routes remain local', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request('/api/v1/targets', {}, false)).status, 401);
    f.remote.connection = {
      connected: false,
      message: 'SSH unavailable',
      sharedBackend: true,
      stage: 'ssh',
      errorCode: 'SSH_FAILED',
    };
    const catalog = await (await f.request('/api/v1/targets')).json();
    assert.deepEqual(
      catalog.data.map((t: any) => [t.id, t.connection.connected]),
      [
        ['local', true],
        ['remote', false],
      ],
    );
    assert.equal((await (await f.request('/api/v1/bootstrap')).json()).connection.message, 'local');
    assert.equal(
      (await (await f.request('/api/v1/targets/remote/bootstrap')).json()).target.id,
      'remote',
    );
    const unknown = await f.request('/api/v1/targets/missing/threads');
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error.code, 'TARGET_NOT_FOUND');
    assert.equal((await f.request('/api/v1/targets/remote/devices')).status, 404);
  } finally {
    await f.cleanup();
  }
});

test('non-shared agent runtimes keep target isolation and can serve existing mobile clients', async () => {
  const f = await fixture();
  try {
    f.remote.connection = {
      connected: true,
      sharedBackend: false,
      message: 'Antigravity ACP',
      serverVersion: '1.5.26',
    };
    const catalog = await (await f.request('/api/v1/targets')).json();
    assert.equal(
      catalog.data.find((target: any) => target.id === 'local').connection.sharedBackend,
      true,
    );
    assert.equal(
      catalog.data.find((target: any) => target.id === 'remote').connection.sharedBackend,
      false,
    );
    const boot = await (await f.request('/api/v1/targets/remote/bootstrap')).json();
    assert.equal(boot.connection.sharedBackend, false);
    assert.equal(boot.capabilities.liveControl, true);
    const client = await f.connect('/api/v1/targets/remote/ws');
    client.ws.send(
      JSON.stringify({
        id: 'agy-subscribe',
        method: 'thread.subscribe',
        params: { threadId: 'same-thread' },
      }),
    );
    const reply = await client.reply('agy-subscribe');
    assert.equal(reply.result.thread.id, 'same-thread');
    assert.equal(typeof reply.result.eventCursor.epoch, 'string');
    f.remote.emit('event', {
      type: 'request.pending',
      request: {
        id: 'agy-permission',
        threadId: 'same-thread',
        kind: 'command',
        title: '允许执行命令',
        detail: 'printf marker',
        decisions: ['accept', 'decline'],
      },
    });
    client.ws.send(
      JSON.stringify({
        id: 'agy-approve',
        method: 'request.respond',
        params: { requestId: 'agy-permission', decision: 'accept' },
      }),
    );
    assert.equal((await client.reply('agy-approve')).error, undefined);
    assert.deepEqual(f.remote.approvals, ['agy-permission']);
    assert.deepEqual(f.local.approvals, []);
  } finally {
    await f.cleanup();
  }
});

test('bootstrap discovers creation workspaces from each target and keeps configured projects first', async () => {
  const f = await fixture();
  const workspace = (cwd: string) => ({ cwd, threadCount: 1, activeCount: 0, updatedAt: 1 });
  try {
    f.local.listWorkspaces = async () => [workspace('/same/project/'), workspace('/local/repo')];
    f.remote.listWorkspaces = async () => [
      workspace('/mnt/workspace/repo'),
      workspace('/other/repo'),
    ];
    const local = await (await f.request('/api/v1/bootstrap')).json();
    const scoped = await (await f.request('/api/v1/targets/local/bootstrap')).json();
    const remote = await (await f.request('/api/v1/targets/remote/bootstrap')).json();
    assert.deepEqual(local.projects, scoped.projects);
    assert.deepEqual(
      local.projects.map((p: any) => p.path),
      ['/same/project', '/local/repo'],
    );
    assert.equal(local.projects[0].id, 'project');
    assert.equal(local.projects[0].name, 'local');
    assert.equal(local.projectsWarning, undefined);
    assert.deepEqual(
      remote.projects.map((p: any) => p.path),
      ['/same/project', '/mnt/workspace/repo', '/other/repo'],
    );
    assert.equal(remote.projects[1].name, remote.projects[2].name);
    assert.notEqual(remote.projects[1].id, remote.projects[2].id);
  } finally {
    await f.cleanup();
  }
});

test('new planning sessions can use discovered workspaces while project IDs and paths remain target scoped', async () => {
  const f = await fixture();
  const workspace = (cwd: string) => ({ cwd, threadCount: 1, activeCount: 0, updatedAt: 1 });
  try {
    f.local.listWorkspaces = async () => [workspace('/local/repo')];
    f.remote.listWorkspaces = async () => [workspace('/remote/repo')];
    const local = await (await f.request('/api/v1/bootstrap')).json();
    const remote = await (await f.request('/api/v1/targets/remote/bootstrap')).json();
    const a = await f.connect('/api/v1/ws'),
      b = await f.connect('/api/v1/targets/remote/ws');
    a.ws.send(
      JSON.stringify({
        id: 'plan',
        method: 'thread.create',
        params: {
          projectId: local.projects[1].id,
          mode: 'plan',
          model: 'test-model',
          effort: 'high',
        },
      }),
    );
    assert.equal((await a.reply('plan')).result.thread.cwd, '/local/repo');
    assert.deepEqual(f.local.creates, [
      { cwd: '/local/repo', mode: 'plan', model: 'test-model', effort: 'high' },
    ]);
    b.ws.send(
      JSON.stringify({
        id: 'remote-plan',
        method: 'thread.create',
        params: { projectId: remote.projects[1].id, mode: 'plan' },
      }),
    );
    assert.equal((await b.reply('remote-plan')).result.thread.cwd, '/remote/repo');
    a.ws.send(
      JSON.stringify({
        id: 'cross-project',
        method: 'thread.create',
        params: { projectId: remote.projects[1].id },
      }),
    );
    assert.equal((await a.reply('cross-project')).error.code, 'PROJECT_UNAVAILABLE');
    for (const [index, params] of [
      { projectId: 'project', cwd: '/arbitrary/path' },
      { cwd: '/arbitrary/path' },
      { projectId: '/arbitrary/path' },
    ].entries()) {
      const id = `raw-path-${index}`;
      a.ws.send(JSON.stringify({ id, method: 'thread.create', params }));
      assert.ok((await a.reply(id)).error);
    }
    assert.equal(f.local.creates.length, 1);
    assert.equal(f.remote.creates.length, 1);
  } finally {
    await f.cleanup();
  }
});

test('manual local paths use existing directories and retain settings without discovering workspaces', async () => {
  const f = await fixture();
  try {
    const cwd = join(f.dir, 'manual path $(echo unused);`echo unused`');
    mkdirSync(cwd);
    f.local.listWorkspaces = async () => {
      throw new Error('must not scan');
    };
    const client = await f.connect('/api/v1/ws');
    client.ws.send(
      JSON.stringify({
        id: 'manual-local',
        method: 'thread.create',
        params: { cwd: `  ${cwd}  `, mode: 'plan', model: 'test-model', effort: 'high' },
      }),
    );
    assert.equal((await client.reply('manual-local')).result.thread.cwd, cwd);
    assert.deepEqual(f.local.creates, [{ cwd, mode: 'plan', model: 'test-model', effort: 'high' }]);
    assert.deepEqual(f.local.workspaceChecks, []);
    assert.deepEqual(f.remote.workspaceChecks, []);
  } finally {
    await f.cleanup();
  }
});

test('manual local paths reject missing paths, files, invalid input and ambiguous project selections', async () => {
  const f = await fixture();
  try {
    const file = join(f.dir, 'file');
    const missing = join(f.dir, 'missing');
    writeFileSync(file, 'test');
    const client = await f.connect('/api/v1/ws');
    const cases: [Record<string, unknown>, string][] = [
      [{ cwd: missing }, 'WORKSPACE_UNAVAILABLE'],
      [{ cwd: file }, 'WORKSPACE_NOT_DIRECTORY'],
      [{ cwd: `${file}/child` }, 'WORKSPACE_UNAVAILABLE'],
      [{}, 'BAD_REQUEST'],
      [{ projectId: 'project', cwd: f.dir }, 'BAD_REQUEST'],
      ...[
        null,
        1,
        '',
        '  ',
        './repo',
        '~/repo',
        '/x\u0001y',
        '/x\u007fy',
        '/' + 'x'.repeat(4096),
      ].map((cwd): [Record<string, unknown>, string] => [{ cwd }, 'INVALID_WORKSPACE_PATH']),
    ];
    for (const [i, [params, code]] of cases.entries()) {
      const id = `manual-invalid-${i}`;
      client.ws.send(JSON.stringify({ id, method: 'thread.create', params }));
      assert.equal((await client.reply(id)).error.code, code);
    }
    assert.equal(existsSync(missing), false);
    assert.deepEqual(f.local.creates, []);
  } finally {
    await f.cleanup();
  }
});

test('manual SSH paths are checked on the selected backend instead of the gateway host', async () => {
  const f = await fixture();
  try {
    const remotePath = '/remote-only/work space/$(literal);`literal`';
    f.remote.workspaceDirectory = async (path) => {
      f.remote.workspaceChecks.push(path);
      return path === remotePath;
    };
    const client = await f.connect('/api/v1/targets/remote/ws');
    client.ws.send(
      JSON.stringify({
        id: 'manual-remote',
        method: 'thread.create',
        params: { cwd: remotePath, mode: 'plan' },
      }),
    );
    assert.equal((await client.reply('manual-remote')).result.thread.cwd, remotePath);
    client.ws.send(
      JSON.stringify({ id: 'local-only', method: 'thread.create', params: { cwd: f.dir } }),
    );
    assert.equal((await client.reply('local-only')).error.code, 'WORKSPACE_NOT_DIRECTORY');
    client.ws.send(
      JSON.stringify({
        id: 'windows-remote',
        method: 'thread.create',
        params: { cwd: 'C:\\workspace' },
      }),
    );
    assert.equal((await client.reply('windows-remote')).error.code, 'INVALID_WORKSPACE_PATH');
    assert.deepEqual(f.remote.workspaceChecks, [remotePath, f.dir]);
    assert.deepEqual(f.remote.creates, [{ cwd: remotePath, mode: 'plan' }]);
    assert.deepEqual(f.local.creates, []);
    assert.deepEqual(f.local.workspaceChecks, []);
  } finally {
    await f.cleanup();
  }
});

test('manual remote metadata failures reject creation while existing project IDs remain compatible', async () => {
  const f = await fixture();
  try {
    let errorCode = 'CODEX_-32601';
    f.remote.workspaceDirectory = async () => {
      throw Object.assign(new Error('private remote details'), { code: errorCode });
    };
    const client = await f.connect('/api/v1/targets/remote/ws');
    for (const [code, expected] of [
      ['CODEX_-32601', 'WORKSPACE_CHECK_UNAVAILABLE'],
      ['CODEX_-32603', 'WORKSPACE_CHECK_FAILED'],
      ['INVALID_WORKSPACE_METADATA', 'WORKSPACE_CHECK_FAILED'],
    ]) {
      errorCode = code;
      client.ws.send(
        JSON.stringify({ id: code, method: 'thread.create', params: { cwd: '/remote/repo' } }),
      );
      const response = await client.reply(code);
      assert.equal(response.error.code, expected);
      assert.ok(!JSON.stringify(response).includes('private remote details'));
    }
    assert.deepEqual(f.remote.creates, []);
    client.ws.send(
      JSON.stringify({
        id: 'compatible',
        method: 'thread.create',
        params: { projectId: 'project' },
      }),
    );
    assert.equal((await client.reply('compatible')).result.thread.cwd, '/same/project');
    assert.deepEqual(f.remote.creates, [{ cwd: '/same/project' }]);
  } finally {
    await f.cleanup();
  }
});

test('manual remote metadata checks cannot cross backend disconnection or device revocation', async () => {
  for (const interruption of ['disconnect', 'revoke', 'revoke-error']) {
    const f = await fixture();
    try {
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      f.remote.workspaceDirectory = () =>
        new Promise<boolean>((resolve, reject) => {
          release = () =>
            interruption === 'revoke-error'
              ? reject(new Error('metadata unavailable'))
              : resolve(true);
          entered();
        });
      const client = await f.connect('/api/v1/targets/remote/ws');
      client.ws.send(
        JSON.stringify({
          id: interruption,
          method: 'thread.create',
          params: { cwd: '/remote/repo' },
        }),
      );
      await started;
      if (interruption === 'disconnect')
        f.remote.connection = { connected: false, message: 'offline', sharedBackend: true };
      else f.gateway.auth.revoke(f.gateway.auth.list()[0].id);
      release();
      if (interruption === 'disconnect')
        assert.equal((await client.reply(interruption)).error.code, 'BACKEND_UNAVAILABLE');
      else await delay(30);
      assert.deepEqual(f.remote.creates, []);
      assert.equal(
        client.messages.some((message) => message.id === interruption && message.result),
        false,
      );
    } finally {
      await f.cleanup();
    }
  }
});

test('discovered workspace IDs are revalidated at creation instead of trusting an earlier bootstrap', async () => {
  const f = await fixture();
  try {
    f.local.listWorkspaces = async () => [
      { cwd: '/removed/workspace', threadCount: 1, activeCount: 0, updatedAt: 1 },
    ];
    const before = await (await f.request('/api/v1/bootstrap')).json();
    f.local.listWorkspaces = async () => [];
    const client = await f.connect('/api/v1/ws');
    client.ws.send(
      JSON.stringify({
        id: 'removed-project',
        method: 'thread.create',
        params: { projectId: before.projects[1].id },
      }),
    );
    assert.equal((await client.reply('removed-project')).error.code, 'PROJECT_UNAVAILABLE');
    assert.deepEqual(f.local.creates, []);
  } finally {
    await f.cleanup();
  }
});

test('workspace discovery failure and offline bootstrap preserve configured choices with a visible warning', async () => {
  const f = await fixture();
  try {
    let reads = 0;
    f.local.listWorkspaces = async () => {
      reads++;
      throw new Error('private-workspace-error');
    };
    const boot = await (await f.request('/api/v1/bootstrap')).json();
    assert.deepEqual(boot.projects, f.targets[0].projects);
    assert.match(boot.projectsWarning, /读取失败/);
    assert.ok(!JSON.stringify(boot).includes('private-workspace-error'));
    const client = await f.connect('/api/v1/ws');
    client.ws.send(
      JSON.stringify({
        id: 'configured-project',
        method: 'thread.create',
        params: { projectId: 'project' },
      }),
    );
    assert.equal((await client.reply('configured-project')).result.thread.cwd, '/same/project');
    assert.equal(reads, 1);
    client.ws.send(
      JSON.stringify({
        id: 'unknown-project',
        method: 'thread.create',
        params: { projectId: 'unknown' },
      }),
    );
    assert.equal((await client.reply('unknown-project')).error.code, 'WORKSPACES_UNAVAILABLE');
    assert.equal(f.local.creates.length, 1);
    f.local.connection = { connected: false, message: 'offline', sharedBackend: true };
    const offline = await (await f.request('/api/v1/bootstrap')).json();
    assert.deepEqual(offline.projects, f.targets[0].projects);
    assert.match(offline.projectsWarning, /离线/);
    assert.equal(reads, 2);
    client.ws.send(
      JSON.stringify({
        id: 'offline-project',
        method: 'thread.create',
        params: { projectId: 'project' },
      }),
    );
    assert.equal((await client.reply('offline-project')).error.code, 'BACKEND_UNAVAILABLE');
    assert.equal(f.local.creates.length, 1);
  } finally {
    await f.cleanup();
  }
});

test('workspace discovery cannot cross a disconnect before creating a session', async () => {
  const f = await fixture();
  try {
    let release!: (
      value: { cwd: string; threadCount: number; activeCount: number; updatedAt: number }[],
    ) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.local.listWorkspaces = () =>
      new Promise((resolve) => {
        release = resolve;
        entered();
      });
    const client = await f.connect('/api/v1/ws');
    client.ws.send(
      JSON.stringify({
        id: 'disconnect-create',
        method: 'thread.create',
        params: { projectId: 'unknown' },
      }),
    );
    await started;
    f.local.connection = { connected: false, message: 'offline', sharedBackend: true };
    release([]);
    assert.equal((await client.reply('disconnect-create')).error.code, 'BACKEND_UNAVAILABLE');
    assert.deepEqual(f.local.creates, []);
  } finally {
    await f.cleanup();
  }
});

test('revoking a device during workspace discovery cannot create a session afterwards', async () => {
  const f = await fixture();
  try {
    const workspaces = [{ cwd: '/later/workspace', threadCount: 1, activeCount: 0, updatedAt: 1 }];
    const projectId = creationProjects([], workspaces, 'local')[0].id;
    let release!: (
      value: { cwd: string; threadCount: number; activeCount: number; updatedAt: number }[],
    ) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.local.listWorkspaces = () =>
      new Promise((resolve) => {
        release = resolve;
        entered();
      });
    const client = await f.connect('/api/v1/ws');
    client.ws.send(
      JSON.stringify({
        id: 'revoked-create',
        method: 'thread.create',
        params: { projectId },
      }),
    );
    await started;
    f.gateway.auth.revoke(f.gateway.auth.list()[0].id);
    release(workspaces);
    await delay(30);
    assert.deepEqual(f.local.creates, []);
    assert.equal(
      client.messages.some((message) => message.id === 'revoked-create' && message.result),
      false,
    );
  } finally {
    await f.cleanup();
  }
});

test('diagnostic request histories and backend state are isolated by target', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request('/api/v1/targets/remote/diagnostics', {}, false)).status, 401);
    await f.request('/api/v1/threads/private-local-thread');
    await f.request('/api/v1/targets/remote/workspaces');
    f.remote.connection = {
      connected: false,
      message: 'private-remote-error ssh://private-host/private-key',
      sharedBackend: true,
    };
    f.remote.emit('event', { type: 'connection', connection: f.remote.connection });
    const local = await (await f.request('/api/v1/diagnostics')).json();
    const remoteResponse = await f.request('/api/v1/targets/remote/diagnostics');
    assert.equal(remoteResponse.status, 200);
    const remote = await remoteResponse.json();
    assert.ok(local.events.some((event: any) => event.operation === 'snapshot'));
    assert.ok(!local.events.some((event: any) => event.operation === 'workspaces'));
    assert.ok(!local.events.some((event: any) => event.outcome === 'unavailable'));
    assert.ok(remote.events.some((event: any) => event.operation === 'workspaces'));
    assert.ok(!remote.events.some((event: any) => event.operation === 'snapshot'));
    assert.ok(
      remote.events.some(
        (event: any) => event.layer === 'backend' && event.outcome === 'unavailable',
      ),
    );
    assert.ok(!JSON.stringify({ local, remote }).includes('private-'));
    assert.equal((await f.request('/api/v1/targets/missing/diagnostics')).status, 404);
  } finally {
    await f.cleanup();
  }
});

test('weekly usage HTTP reads and events are authenticated and isolated by target', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request('/api/v1/targets/remote/rate-limits', {}, false)).status, 401);
    assert.equal(f.remote.usageReads, 0);
    f.remote.weeklyRemaining = 80;
    const local = await (await f.request('/api/v1/rate-limits')).json();
    const scoped = await (await f.request('/api/v1/targets/local/rate-limits')).json();
    const remote = await (await f.request('/api/v1/targets/remote/rate-limits')).json();
    assert.deepEqual(local, scoped);
    assert.equal(local.buckets[0].weekly.remainingPercent, 25);
    assert.equal(remote.buckets[0].weekly.remainingPercent, 80);
    const a = await f.connect('/api/v1/ws');
    const b = await f.connect('/api/v1/targets/remote/ws');
    f.remote.emit('event', { type: 'rateLimits.updated', rateLimits: remote });
    await delay(10);
    assert.equal(
      a.messages.some((m) => m.event?.type === 'rateLimits.updated'),
      false,
    );
    assert.deepEqual(
      b.messages.find((m) => m.event?.type === 'rateLimits.updated')?.event.rateLimits,
      remote,
    );
    assert.equal((await f.request('/api/v1/targets/missing/rate-limits')).status, 404);
  } finally {
    await f.cleanup();
  }
});

test('rename commands are target scoped, trimmed, validated and deduplicated across legacy and scoped sockets', async () => {
  const f = await fixture();
  try {
    const local = await f.connect('/api/v1/ws');
    const scoped = await f.connect('/api/v1/targets/local/ws');
    const remote = await f.connect('/api/v1/targets/remote/ws');
    for (const [index, name] of [
      '',
      ' ',
      'bad\nname',
      'bad\x7f',
      'a'.repeat(201),
      null,
    ].entries()) {
      const id = `invalid-name-${index}`;
      local.ws.send(
        JSON.stringify({ id, method: 'thread.rename', params: { threadId: 'same-thread', name } }),
      );
      assert.equal((await local.reply(id)).error.code, 'INVALID_THREAD_NAME');
    }
    local.ws.send(
      JSON.stringify({
        id: 'extra-rename',
        method: 'thread.rename',
        params: { threadId: 'same-thread', name: 'new', cwd: '/elsewhere' },
      }),
    );
    assert.ok((await local.reply('extra-rename')).error);
    assert.equal(f.local.renames.length, 0);
    const command = JSON.stringify({
      id: 'rename-one',
      method: 'thread.rename',
      params: { threadId: 'same-thread', name: '  新名称  ' },
    });
    local.ws.send(command);
    scoped.ws.send(command);
    remote.ws.send(command);
    assert.equal((await local.reply('rename-one')).result.thread.title, '新名称');
    assert.equal((await scoped.reply('rename-one')).result.thread.title, '新名称');
    assert.equal((await remote.reply('rename-one')).result.thread.title, '新名称');
    assert.deepEqual(f.local.renames, [{ threadId: 'same-thread', name: '新名称' }]);
    assert.deepEqual(f.remote.renames, [{ threadId: 'same-thread', name: '新名称' }]);
    assert.equal(
      f.local.creates.length +
        f.remote.creates.length +
        f.local.sends.length +
        f.remote.sends.length,
      0,
    );
    remote.ws.send(
      JSON.stringify({
        id: 'remote-second',
        method: 'thread.rename',
        params: { threadId: 'same-thread', name: '远端名称' },
      }),
    );
    await remote.reply('remote-second');
    assert.equal(
      local.messages.some((m) => m.event?.thread?.title === '远端名称'),
      false,
    );
    assert.equal(
      remote.messages.some((m) => m.event?.thread?.title === '远端名称'),
      true,
    );
  } finally {
    await f.cleanup();
  }
});

test('permission options and changes remain target scoped, reject raw overrides and share send deduplication locks', async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await f.request('/api/v1/targets/remote/threads/same-thread/permission-options', {}, false))
        .status,
      401,
    );
    const options = await (
      await f.request('/api/v1/targets/remote/threads/same-thread/permission-options')
    ).json();
    assert.deepEqual(options.profiles, [{ id: ':read-only', label: '只读' }]);
    const a = await f.connect('/api/v1/ws');
    const b = await f.connect('/api/v1/targets/remote/ws');
    a.ws.send(
      JSON.stringify({
        id: 'forbidden',
        method: 'thread.permissions.update',
        params: { threadId: 'same-thread', profileId: ':read-only', approvalPolicy: 'never' },
      }),
    );
    assert.ok((await a.reply('forbidden')).error);
    assert.equal(f.local.permissionWrites.length, 0);
    const command = JSON.stringify({
      id: 'same-permission-change',
      method: 'thread.permissions.update',
      params: { threadId: 'same-thread', profileId: ':read-only' },
    });
    a.ws.send(command);
    a.ws.send(command);
    b.ws.send(command);
    a.ws.send(
      JSON.stringify({
        id: 'concurrent-send',
        method: 'turn.send',
        params: { threadId: 'same-thread', text: 'wait' },
      }),
    );
    assert.ok((await a.reply('concurrent-send')).error);
    assert.equal(
      (await a.reply('same-permission-change')).result.metadata.permissions.permissionProfile.id,
      ':read-only',
    );
    assert.equal(
      (await b.reply('same-permission-change')).result.metadata.permissions.permissionProfile.id,
      ':read-only',
    );
    assert.deepEqual(f.local.permissionWrites, [
      { threadId: 'same-thread', profileId: ':read-only' },
    ]);
    assert.deepEqual(f.remote.permissionWrites, [
      { threadId: 'same-thread', profileId: ':read-only' },
    ]);
    assert.equal(f.local.sends.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('same request, thread and approval identifiers on two targets stay independent', async () => {
  const f = await fixture();
  try {
    const a = await f.connect('/api/v1/ws'),
      b = await f.connect('/api/v1/targets/remote/ws');
    const send = JSON.stringify({
      id: 'same-request',
      method: 'turn.send',
      params: { threadId: 'same-thread', text: 'hello' },
    });
    a.ws.send(send);
    b.ws.send(send);
    assert.equal((await a.reply('same-request')).result.marker, 'local');
    assert.equal((await b.reply('same-request')).result.marker, 'remote');
    assert.equal(f.local.sends.length, 1);
    assert.equal(f.remote.sends.length, 1);
    const approval = JSON.stringify({
      id: 'same-approval-command',
      method: 'request.respond',
      params: { requestId: 'same-approval', decision: 'accept' },
    });
    a.ws.send(approval);
    b.ws.send(approval);
    await a.reply('same-approval-command');
    await b.reply('same-approval-command');
    assert.deepEqual(f.local.approvals, ['same-approval']);
    assert.deepEqual(f.remote.approvals, ['same-approval']);
    f.remote.emit('event', {
      type: 'item.delta',
      threadId: 'same-thread',
      itemId: 'i',
      turnId: 't',
      delta: 'REMOTE_ONLY',
    });
    await delay(20);
    assert.equal(
      a.messages.some((m) => m.event?.delta === 'REMOTE_ONLY'),
      false,
    );
    assert.equal(
      b.messages.some((m) => m.event?.delta === 'REMOTE_ONLY'),
      true,
    );
    assert.notEqual(a.messages[0].epoch, b.messages[0].epoch);
  } finally {
    await f.cleanup();
  }
});

test('target uploads cannot cross machines and snapshots use the requesting route namespace', async () => {
  const f = await fixture();
  try {
    const png = Buffer.from('89504e470d0a1a0a0000000000000000', 'hex');
    const result = await f.request('/api/v1/targets/remote/uploads', {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: png,
    });
    const image = await result.json();
    assert.equal(result.status, 201);
    assert.equal(image.url, `/api/v1/targets/remote/uploads/${image.id}`);
    assert.equal((await f.request(image.url)).status, 200);
    assert.equal((await f.request('/api/v1/uploads/' + image.id)).status, 404);
    const a = await f.connect('/api/v1/targets/local/ws');
    a.ws.send(
      JSON.stringify({
        id: 'cross',
        method: 'turn.send',
        params: { threadId: 'same-thread', text: '', imageIds: [image.id] },
      }),
    );
    assert.ok((await a.reply('cross')).error);
    assert.equal(f.local.sends.length, 0);
    f.remote.imagePath = f.targets[1].uploads.get(image.id)!.path;
    const snapshot = await (await f.request('/api/v1/targets/remote/threads/same-thread')).json();
    assert.deepEqual(snapshot.items[0].images, [image.url]);
    const localImage = f.targets[0].uploads.save(png, 'image/png');
    f.local.imagePath = f.targets[0].uploads.get(localImage.id)!.path;
    assert.deepEqual(
      (await (await f.request('/api/v1/threads/same-thread')).json()).items[0].images,
      [localImage.url],
    );
    assert.deepEqual(
      (await (await f.request('/api/v1/targets/local/threads/same-thread')).json()).items[0].images,
      [`/api/v1/targets/local/uploads/${localImage.id}`],
    );
  } finally {
    await f.cleanup();
  }
});

test('failed remote image staging never starts a turn', async () => {
  const f = await fixture();
  try {
    f.targets[1].prepareImages = async () => {
      throw new Error('SFTP failed');
    };
    const b = await f.connect('/api/v1/targets/remote/ws');
    b.ws.send(
      JSON.stringify({
        id: 'failed',
        method: 'turn.send',
        params: { threadId: 'same-thread', text: 'hello', imageIds: ['unavailable'] },
      }),
    );
    assert.ok((await b.reply('failed')).error);
    assert.equal(f.remote.sends.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('revoking authorization during image staging prevents the subsequent Codex mutation', async () => {
  const f = await fixture();
  try {
    let staged = false;
    let release!: () => void;
    f.targets[1].prepareImages = async () => {
      staged = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return ['/remote/image.png'];
    };
    const b = await f.connect('/api/v1/targets/remote/ws');
    b.ws.send(
      JSON.stringify({
        id: 'revoke-staging',
        method: 'turn.send',
        params: { threadId: 'same-thread', text: 'hello', imageIds: ['image'] },
      }),
    );
    for (let i = 0; i < 50 && !staged; i++) await delay(5);
    assert.equal(staged, true);
    f.gateway.auth.revoke(f.gateway.auth.list()[0].id);
    release();
    await delay(30);
    assert.equal(f.remote.sends.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('losing verified target readiness during image staging prevents the subsequent turn', async () => {
  const f = await fixture();
  try {
    f.targets[1].prepareImages = async () => {
      f.remote.connection = {
        connected: false,
        message: 'verifying reconnected backend',
        sharedBackend: true,
      };
      return ['/remote/image.png'];
    };
    const b = await f.connect('/api/v1/targets/remote/ws');
    b.ws.send(
      JSON.stringify({
        id: 'readiness-staging',
        method: 'turn.send',
        params: { threadId: 'same-thread', text: 'hello', imageIds: ['image'] },
      }),
    );
    assert.ok((await b.reply('readiness-staging')).error);
    assert.equal(f.remote.sends.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('a cached local snapshot is formatted for each legacy or scoped client without changing deduplication scope', async () => {
  const f = await fixture();
  try {
    const image = f.targets[0].uploads.save(
      Buffer.from('89504e470d0a1a0a0000000000000000', 'hex'),
      'image/png',
    );
    f.local.imagePath = f.targets[0].uploads.get(image.id)!.path;
    const legacy = await f.connect('/api/v1/ws');
    const scoped = await f.connect('/api/v1/targets/local/ws');
    const request = JSON.stringify({
      id: 'same-subscription',
      method: 'thread.subscribe',
      params: { threadId: 'same-thread' },
    });
    legacy.ws.send(request);
    scoped.ws.send(request);
    assert.deepEqual((await legacy.reply('same-subscription')).result.items[0].images, [image.url]);
    assert.deepEqual((await scoped.reply('same-subscription')).result.items[0].images, [
      `/api/v1/targets/local/uploads/${image.id}`,
    ]);
  } finally {
    await f.cleanup();
  }
});

test('phone history synchronization returns only changed bodies and refreshes authority independently', async () => {
  const f = await fixture();
  try {
    const original = await f.remote.snapshot('incremental');
    original.readOnly = false;
    original.items = [
      {
        id: 'user',
        turnId: 'turn',
        type: 'userMessage',
        role: 'user',
        text: 'request '.repeat(2000),
      },
      {
        id: 'reply',
        turnId: 'turn',
        type: 'agentMessage',
        role: 'assistant',
        text: 'response '.repeat(2000),
      },
    ];
    let current = original;
    f.remote.snapshot = async () => structuredClone(current);
    const channel = await f.connect('/api/v1/targets/remote/ws');
    channel.ws.send(
      JSON.stringify({
        id: 'initial',
        method: 'thread.subscribe',
        params: { threadId: 'incremental' },
      }),
    );
    const first = (await channel.reply('initial')).result as ThreadSnapshot;
    assert.ok(first.history);
    assert.equal(first.items.length, 2);
    current = structuredClone(original);
    current.items[1].text += 'new text';
    current.pendingRequests = [
      {
        id: 'live-approval',
        threadId: 'incremental',
        kind: 'command',
        title: 'Current',
        detail: 'run?',
      },
    ];
    channel.ws.send(
      JSON.stringify({
        id: 'delta',
        method: 'thread.subscribe',
        params: { threadId: 'incremental', history: first.history },
      }),
    );
    const delta = (await channel.reply('delta')).result as ThreadSnapshot;
    assert.equal(delta.items.length, 1);
    assert.equal(delta.items[0].id, 'reply');
    assert.deepEqual(delta.delta?.order, ['user', 'reply']);
    assert.equal(delta.readOnly, false);
    assert.equal(delta.pendingRequests[0].id, 'live-approval');
    channel.ws.send(
      JSON.stringify({
        id: 'unchanged',
        method: 'thread.subscribe',
        params: { threadId: 'incremental', history: delta.history },
      }),
    );
    const unchanged = (await channel.reply('unchanged')).result as ThreadSnapshot;
    assert.deepEqual(unchanged.items, []);
    assert.equal(unchanged.pendingRequests[0].id, 'live-approval');
    assert.ok(JSON.stringify(unchanged).length < JSON.stringify(first).length / 10);
    assert.equal(f.remote.sends.length, 0);
    assert.equal(f.remote.approvals.length, 0);
    channel.ws.send(
      JSON.stringify({
        id: 'corrupt',
        method: 'thread.subscribe',
        params: { threadId: 'incremental', history: { revision: 'broken', items: [] } },
      }),
    );
    const recovered = (await channel.reply('corrupt')).result as ThreadSnapshot;
    assert.equal(recovered.delta, undefined);
    assert.equal(recovered.items.length, 2);
  } finally {
    await f.cleanup();
  }
});

test('saved gateway preview remains authenticated and display-only when the native backend is offline', async () => {
  const f = await fixture();
  try {
    const original = await f.remote.snapshot('saved');
    original.readOnly = false;
    original.items = [
      { id: 'reply', turnId: 'turn', type: 'agentMessage', text: 'persisted message' },
    ];
    original.pendingRequests = [
      {
        id: 'old-approval',
        threadId: 'saved',
        kind: 'command',
        title: 'Old',
        detail: 'old permission',
      },
    ];
    original.metadata = { permissions: { updatedAt: 1, approvalPolicy: 'never' } };
    let reads = 0;
    f.remote.snapshot = async () => {
      reads++;
      return original;
    };
    assert.equal((await f.request('/api/v1/targets/remote/threads/saved')).status, 200);
    f.remote.connection.connected = false;
    const reply = await f.request('/api/v1/targets/remote/threads/saved?preview=1');
    assert.equal(reply.status, 200);
    const preview = await reply.json();
    assert.equal(preview.items[0].text, 'persisted message');
    assert.equal(preview.readOnly, true);
    assert.deepEqual(preview.pendingRequests, []);
    assert.equal(preview.metadata, undefined);
    assert.equal(preview.eventCursor, undefined);
    assert.ok(preview.cache.savedAt);
    assert.equal(preview.nextCursor, null);
    assert.equal(reads, 1);
    assert.equal(
      (await f.request('/api/v1/targets/remote/threads/saved?preview=1', {}, false)).status,
      401,
    );
    assert.equal((await f.request('/api/v1/targets/remote/threads/saved')).status, 503);
    const local = await (await f.request('/api/v1/targets/local/threads/saved?preview=1')).json();
    assert.notEqual(local.items[0]?.text, 'persisted message');
  } finally {
    await f.cleanup();
  }
});

test('delta replies do not corrupt a canonical read retried across scoped and legacy namespaces', async () => {
  const f = await fixture();
  try {
    const full = await f.local.snapshot('same');
    full.items = [
      { id: 'large', turnId: 't', type: 'agentMessage', text: 'unchanged '.repeat(1000) },
    ];
    f.local.snapshot = async () => structuredClone(full);
    const scoped = await f.connect('/api/v1/targets/local/ws');
    const legacy = await f.connect('/api/v1/ws');
    scoped.ws.send(
      JSON.stringify({ id: 'base', method: 'thread.subscribe', params: { threadId: 'same' } }),
    );
    const base = (await scoped.reply('base')).result;
    const command = {
      id: 'repeat',
      method: 'thread.subscribe',
      params: { threadId: 'same', history: base.history },
    };
    scoped.ws.send(JSON.stringify(command));
    const delta = (await scoped.reply('repeat')).result;
    assert.ok(delta.delta);
    assert.deepEqual(delta.items, []);
    legacy.ws.send(JSON.stringify(command));
    const retried = (await legacy.reply('repeat')).result;
    assert.equal(retried.delta, undefined);
    assert.deepEqual(retried.items, full.items);
  } finally {
    await f.cleanup();
  }
});

test('indexed catalog reads use the authenticated persisted directory while the target reconnects', async () => {
  const f = await fixture();
  try {
    const page = await (await f.request('/api/v1/targets/remote/threads')).json();
    f.remote.connection.connected = false;
    const preview = await f.request('/api/v1/targets/remote/threads?indexed=1');
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), page);
    assert.equal(
      (await f.request('/api/v1/targets/remote/threads?indexed=1', {}, false)).status,
      401,
    );
    assert.equal((await f.request('/api/v1/targets/remote/threads')).status, 503);
  } finally {
    await f.cleanup();
  }
});
