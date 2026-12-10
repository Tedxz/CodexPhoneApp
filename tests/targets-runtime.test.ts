import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  loadConfig,
  type Config,
  type SshTargetConfig,
  type SshAgyTargetConfig,
} from '../server/config.js';
import type { CodexAdapter } from '../server/codex.js';
import type { BackendAdapter } from '../server/backend.js';
import type { AgyAdapterOptions } from '../server/agy.js';
import {
  TargetManager,
  agySshArgs,
  probeAgyDirectory,
  type TargetManagerOptions,
} from '../server/targets.js';
import type { NodeHostInstallation } from '../server/node-host-deploy.js';
import type { SftpTransfer, SshTunnel, TunnelState, CommandSpawner } from '../server/ssh.js';
import { UploadStore } from '../server/uploads.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJVkAAAAASUVORK5CYII=',
  'base64',
);
const remote: SshTargetConfig = {
  id: 'remote',
  name: 'Remote',
  sshHost: 'my-alias',
  socketPath: '/home/test/.codex/control.sock',
  projects: [{ id: 'p', name: 'Remote project', path: '/does-not-exist-here/project' }],
  uploadDir: '/home/test/.codex-phone/uploads',
};
class FakeAdapter extends EventEmitter {
  connection = { connected: false, sharedBackend: true as const, message: 'offline' };
  capabilities = { images: true, planMode: true, liveControl: true };
  listGate: Promise<void> = Promise.resolve();
  lists = 0;
  listOptions: { includePreviews?: boolean }[] = [];
  closed = 0;
  async connect() {
    this.connection = { ...this.connection, connected: true };
    this.emit('event', { type: 'connection', connection: this.connection });
  }
  async listThreads(options: { includePreviews?: boolean } = {}) {
    this.lists++;
    this.listOptions.push(options);
    await this.listGate;
    return { data: [], nextCursor: null };
  }
  close() {
    this.closed++;
    this.connection = { ...this.connection, connected: false };
    this.emit('event', { type: 'connection', connection: this.connection });
  }
}
class FakeTunnel extends EventEmitter {
  socketPath = '/not-a-real-tunnel';
  state: TunnelState = { ready: false, stage: 'stopped', message: 'stopped' };
  start() {
    this.set({ ready: true, stage: 'ssh_ready', message: 'SSH ready' });
  }
  set(state: TunnelState) {
    this.state = state;
    this.emit('state', state);
  }
  async close() {
    this.set({ ready: false, stage: 'stopped', message: 'closed' });
  }
}
class FakeTransfer {
  calls: [string, string][] = [];
  failure = false;
  async probe() {}
  async upload(local: string, remote: string) {
    this.calls.push([local, remote]);
    if (this.failure) throw new Error('SFTP failed');
  }
  async remove() {}
  async close() {}
}
function fixture(imagePreparationTimeoutMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'phone-targets-'));
  const local = new FakeAdapter();
  const adapter = new FakeAdapter();
  const tunnel = new FakeTunnel();
  const transfer = new FakeTransfer();
  const config: Config = {
    host: '127.0.0.1',
    port: 8787,
    publicUrl: 'http://localhost:8787',
    allowedOrigins: [],
    socketPath: '/local',
    projects: [],
    dataDir: dir,
    sshTargets: [remote],
  };
  const manager = new TargetManager(config, local as unknown as CodexAdapter, {
    codexFactory: () => adapter as unknown as CodexAdapter,
    tunnelFactory: () => tunnel as unknown as SshTunnel,
    transferFactory: () => transfer as unknown as SftpTransfer,
    imagePreparationTimeoutMs,
  });
  return {
    dir,
    local,
    adapter,
    tunnel,
    transfer,
    manager,
    async close() {
      await manager.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('remote config validates identities and absolute paths without local filesystem lookup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-config-'));
  const file = join(dir, 'config.json');
  const write = (target: unknown) =>
    writeFileSync(file, JSON.stringify({ projects: [{ path: dir }], sshTargets: [target] }));
  try {
    write(remote);
    const config = loadConfig(file);
    assert.equal(config.sshTargets?.[0].projects[0].path, '/does-not-exist-here/project');
    assert.equal(config.sshTargets?.[0].uploadDir, remote.uploadDir);
    for (const override of [
      { id: 'local' },
      { id: '../bad' },
      { sshHost: '-oProxyCommand=bad' },
      { sshHost: 'host\ncommand' },
      { socketPath: '~/.codex/socket' },
      { socketPath: '/bad:path' },
      { uploadDir: '/' },
      { uploadDir: '/bad\nmkdir' },
      { projects: null },
    ]) {
      write({ ...remote, ...override });
      assert.throws(() => loadConfig(file));
    }
    writeFileSync(
      file,
      JSON.stringify({ projects: [{ path: dir }], sshTargets: [remote, remote] }),
    );
    assert.throws(() => loadConfig(file), /唯一/);
    writeFileSync(file, JSON.stringify({ projects: [{ path: dir }] }));
    assert.deepEqual(loadConfig(file).sshTargets, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSH target is ready only after a real adapter list probe; disconnect is isolated and rechecks readiness', async () => {
  const f = fixture();
  let release!: () => void;
  f.adapter.listGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.manager.start();
    assert.equal(f.manager.get('local')?.connection.connected, true);
    assert.equal(f.manager.get('remote')?.connection.connected, false);
    assert.equal(f.manager.get('remote')?.connection.stage, 'codex_checking');
    release();
    await delay(0);
    assert.equal(f.manager.get('remote')?.connection.connected, true);
    assert.equal(f.adapter.lists, 1);
    assert.deepEqual(f.adapter.listOptions, [{ includePreviews: false }]);
    f.tunnel.set({
      ready: false,
      stage: 'ssh_error',
      message: 'Auth failed',
      errorCode: 'SSH_AUTH',
    });
    assert.equal(f.manager.get('remote')?.connection.errorCode, 'SSH_AUTH');
    assert.equal(f.manager.get('local')?.connection.connected, true);
    f.tunnel.start();
    await delay(0);
    assert.equal(f.adapter.lists, 2);
    assert.equal(f.manager.get('remote')?.connection.connected, true);
  } finally {
    await f.close();
  }
});

test('remote images retain local previews, persist remote mappings, and reject another target upload', async () => {
  const f = fixture();
  try {
    f.manager.start();
    await delay(0);
    const target = f.manager.get('remote')!;
    const saved = target.uploads.save(png, 'image/png');
    const local = f.manager.get('local')!.uploads.save(png, 'image/png');
    await assert.rejects(target.prepareImages([local.id]), /其他机器/);
    const paths = await target.prepareImages([saved.id]);
    assert.equal(paths[0], remote.uploadDir + '/' + saved.id + '.png');
    assert.equal(f.transfer.calls.length, 1);
    assert.equal(target.uploads.get(saved.id)?.attached, true);
    assert.equal(target.uploads.get(saved.id)?.remotePendingPath, undefined);
    assert.equal(target.uploads.urlForPath(paths[0]), saved.url);
    assert.equal(target.uploads.urlForPath('/home/test/arbitrary.png'), undefined);
    const restored = new UploadStore(
      join(f.dir, 'targets', 'remote'),
      '/api/v1/targets/remote/uploads',
    );
    assert.equal(restored.urlForPath(paths[0]), saved.url);
    assert.deepEqual(readFileSync(restored.get(saved.id)!.path), png);
    await target.prepareImages([saved.id]);
    assert.equal(f.transfer.calls.length, 1);
  } finally {
    await f.close();
  }
});

test('failed SFTP staging leaves an unreferenced retryable upload and cleanup record', async () => {
  const f = fixture();
  try {
    f.manager.start();
    await delay(0);
    const target = f.manager.get('remote')!;
    const saved = target.uploads.save(png, 'image/png');
    f.transfer.failure = true;
    await assert.rejects(target.prepareImages([saved.id]), /SFTP failed/);
    assert.equal(target.uploads.get(saved.id)?.attached, false);
    assert.equal(target.uploads.get(saved.id)?.remotePath, undefined);
    assert.ok(target.uploads.get(saved.id)?.remotePendingPath);
    assert.equal(target.capabilities.images, false);
    assert.equal(target.connection.connected, true);
    assert.equal(target.connection.errorCode, 'SFTP_UNAVAILABLE');
    f.transfer.failure = false;
    f.tunnel.start();
    await delay(0);
    const paths = await target.prepareImages([saved.id]);
    assert.equal(paths.length, 1);
    assert.equal(target.uploads.get(saved.id)?.attached, true);
  } finally {
    await f.close();
  }
});

test('pending remote cleanup metadata survives local expiry cleanup; referenced images are retained', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-remote-uploads-'));
  try {
    const store = new UploadStore(dir);
    const a = store.save(png, 'image/png');
    store.recordRemotePendingPath(a.id, '/remote/' + a.id + '.png');
    const file = join(dir, 'uploads', a.id + '.json');
    const entry = store.get(a.id)!;
    writeFileSync(file, JSON.stringify({ ...entry, createdAt: 1 }));
    const restored = new UploadStore(dir);
    assert.ok(restored.get(a.id));
    assert.equal(restored.expiredRemoteUploads().length, 1);
    restored.recordRemotePath(a.id, '/remote/' + a.id + '.png');
    restored.attachRemote([a.id]);
    assert.equal(restored.expiredRemoteUploads().length, 0);
    restored.remove(a.id);
    assert.ok(restored.get(a.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('image preparation deadline aborts staging before images can become attached', async () => {
  const f = fixture(10);
  f.transfer.upload = async (_local: string, _remote: string, signal?: AbortSignal) => {
    await new Promise<void>((_resolve, reject) =>
      signal!.addEventListener('abort', () => reject(new Error('staging aborted')), { once: true }),
    );
  };
  try {
    f.manager.start();
    await delay(0);
    const target = f.manager.get('remote')!;
    const saved = target.uploads.save(png, 'image/png');
    await assert.rejects(target.prepareImages([saved.id]), /staging aborted/);
    assert.equal(target.uploads.get(saved.id)?.attached, false);
    assert.equal(target.uploads.get(saved.id)?.remotePath, undefined);
  } finally {
    await f.close();
  }
});

const agyRemote: SshAgyTargetConfig = {
  id: 'agy-remote',
  name: 'Antigravity remote',
  sshHost: 'agy-host',
  backend: 'agy',
  transport: 'ssh-stdio',
  agy: { executable: '/home/test/.local/bin/agy', cwd: '/home/test/workspace' },
  projects: [{ id: 'agy-project', name: 'Workspace', path: '/home/test/workspace' }],
};

function agyFixture(
  quotaSpawner?: CommandSpawner,
  previewSpawner?: CommandSpawner,
  messageTimeSpawner?: CommandSpawner,
  hostEnsure?: TargetManagerOptions['ensureNodeHost'],
  historyRevisionSpawner?: CommandSpawner,
) {
  const dir = mkdtempSync(join(tmpdir(), 'phone-agy-target-'));
  const local = new FakeAdapter();
  const adapter = new FakeAdapter();
  let adapterOptions!: AgyAdapterOptions;
  let tunnelCalls = 0;
  let transferCalls = 0;
  let directoryExit = 0;
  const directoryCalls: string[][] = [];
  const manager = new TargetManager(
    {
      host: '127.0.0.1',
      port: 8787,
      publicUrl: 'http://localhost:8787',
      allowedOrigins: [],
      socketPath: '/local',
      projects: [],
      dataDir: dir,
      sshTargets: [hostEnsure ? { ...agyRemote, transport: 'node-host' as const } : agyRemote],
    },
    local as unknown as CodexAdapter,
    {
      agyFactory(options) {
        adapterOptions = options;
        return adapter as unknown as BackendAdapter;
      },
      quotaSpawner,
      previewSpawner,
      messageTimeSpawner,
      historyRevisionSpawner,
      ensureNodeHost: hostEnsure,
      tunnelFactory() {
        tunnelCalls++;
        throw new Error('agy must not create a Codex socket tunnel');
      },
      transferFactory() {
        transferCalls++;
        throw new Error('agy must not require SFTP');
      },
      directorySpawner(command, args) {
        assert.equal(command, 'ssh');
        directoryCalls.push(args);
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill() {
            queueMicrotask(() => child.emit('exit', null));
            return true;
          },
        });
        queueMicrotask(() => child.emit('exit', directoryExit));
        return child as unknown as ChildProcess;
      },
    },
  );
  return {
    dir,
    local,
    adapter,
    manager,
    adapterOptions,
    directoryCalls,
    setDirectoryExit(code: number) {
      directoryExit = code;
    },
    get tunnelCalls() {
      return tunnelCalls;
    },
    get transferCalls() {
      return transferCalls;
    },
    async close() {
      await manager.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('agy SSH targets use stdio, validate session listing, and reconnect independently', async () => {
  const f = agyFixture();
  let release!: () => void;
  f.adapter.listGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.manager.start();
    f.manager.start();
    const target = f.manager.get(agyRemote.id)!;
    assert.equal(f.adapterOptions.command, 'ssh');
    assert.deepEqual(f.adapterOptions.args, agySshArgs(agyRemote));
    assert.equal(f.tunnelCalls, 0);
    assert.equal(f.transferCalls, 0);
    assert.equal(target.connection.sharedBackend, false);
    assert.equal(target.connection.connected, false);
    assert.equal(target.connection.stage, 'agy_checking');
    assert.equal(target.capabilities.liveControl, false);
    assert.equal(f.local.connection.connected, true);
    release();
    await delay(0);
    assert.equal(target.connection.connected, true);
    assert.equal(target.capabilities.liveControl, true);
    assert.equal(f.adapter.lists, 1);
    assert.deepEqual(f.adapter.listOptions, [{ includePreviews: false }]);
    f.adapter.close();
    assert.equal(target.connection.connected, false);
    assert.equal(target.capabilities.images, false);
    await f.adapter.connect();
    await delay(0);
    assert.equal(target.connection.connected, true);
    assert.equal(f.adapter.lists, 2);
    assert.equal(f.local.connection.connected, true);
    await f.manager.close();
    assert.equal(target.connection.connected, false);
    assert.equal(target.connection.stage, 'stopped');
  } finally {
    await f.close();
  }
});

test('Node Host preparation precedes ACP handshake without blocking local Codex', async () => {
  let release!: (value: NodeHostInstallation) => void;
  let calls = 0;
  const f = agyFixture(undefined, undefined, undefined, async () => {
    calls++;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  try {
    f.manager.start();
    f.manager.start();
    assert.equal(calls, 1);
    assert.equal(f.local.connection.connected, true);
    assert.equal(f.adapter.connection.connected, false);
    assert.equal(f.manager.get(agyRemote.id)!.connection.stage, 'node_host_preparing');
    assert.equal(typeof f.adapterOptions.transportFactory, 'function');
    release({} as NodeHostInstallation);
    await delay(0);
    assert.equal(f.manager.get(agyRemote.id)!.connection.connected, true);
    assert.equal(f.adapter.lists, 1);
  } finally {
    await f.close();
  }
});

test('Node Host installation failures stay target-scoped and visible', async () => {
  const error = Object.assign(new Error('节点尚未开启用户服务保活'), {
    code: 'NODE_HOST_LINGER_REQUIRED',
  });
  const f = agyFixture(undefined, undefined, undefined, async () => {
    throw error;
  });
  try {
    f.manager.start();
    await delay(0);
    const target = f.manager.get(agyRemote.id)!;
    assert.equal(target.connection.connected, false);
    assert.equal(target.connection.stage, 'node_host_error');
    assert.equal(target.connection.errorCode, error.code);
    assert.equal(target.connection.message, error.message);
    assert.equal(f.local.connection.connected, true);
    assert.equal(f.adapter.lists, 0);
  } finally {
    await f.close();
  }
});

test('closing a target cancels installation and ignores late completion', async () => {
  let release!: (value: NodeHostInstallation) => void;
  let signal!: AbortSignal;
  const f = agyFixture(undefined, undefined, undefined, async (_, abort) => {
    signal = abort;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  try {
    f.manager.start();
    await f.manager.close();
    assert.equal(signal.aborted, true);
    release({} as NodeHostInstallation);
    await delay(0);
    assert.equal(f.adapter.connection.connected, false);
    assert.equal(f.adapter.lists, 0);
    assert.equal(f.manager.get(agyRemote.id)!.connection.stage, 'stopped');
  } finally {
    await f.close();
  }
});

test('agy target quota queries use their SSH config and stop when the target closes', async () => {
  let kills = 0;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      kills++;
      return true;
    },
  });
  const f = agyFixture((command, args) => {
    assert.equal(command, 'ssh');
    assert.equal(args.at(-2), agyRemote.sshHost);
    assert.ok(args.at(-1)!.endsWith(' usage --json'));
    return child as unknown as ChildProcess;
  });
  try {
    const reading = f.adapterOptions.loadRateLimits!();
    const assertion = assert.rejects(reading, /已取消/);
    await f.manager.close();
    await assertion;
    assert.equal(kills, 1);
    await assert.rejects(f.adapterOptions.loadRateLimits!(), /已取消/);
    assert.equal(kills, 1);
  } finally {
    await f.close();
  }
});

test('agy target preview reads are scoped to the target and cancelled on shutdown', async () => {
  let kills = 0;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      kills++;
      return true;
    },
  });
  const f = agyFixture(undefined, (command, args) => {
    assert.equal(command, 'ssh');
    assert.equal(args.at(-2), agyRemote.sshHost);
    assert.ok(args.at(-1)!.startsWith('exec python3 -c '));
    return child as unknown as ChildProcess;
  });
  try {
    const reading = f.adapterOptions.loadPreviews!(['01234567-1234-1234-1234-0123456789ab']);
    const assertion = assert.rejects(reading, /已取消/);
    await f.manager.close();
    await assertion;
    assert.equal(kills, 1);
  } finally {
    await f.close();
  }
});

test('agy target message-time reads use the selected SSH target and abort on shutdown', async () => {
  let kills = 0;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      kills++;
      return true;
    },
  });
  const f = agyFixture(undefined, undefined, (command, args) => {
    assert.equal(command, 'ssh');
    assert.equal(args.at(-2), agyRemote.sshHost);
    assert.ok(args.at(-1)!.startsWith('exec python3 -c '));
    return child as unknown as ChildProcess;
  });
  try {
    const reading = f.adapterOptions.loadMessageTimes!('01234567-1234-1234-1234-0123456789ab');
    const rejected = assert.rejects(reading);
    await f.manager.close();
    await rejected;
    assert.equal(kills, 1);
  } finally {
    await f.close();
  }
});

test('agy target history revision reads are scoped and abort when the target closes', async () => {
  let kills = 0;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      kills++;
      return true;
    },
  });
  const f = agyFixture(undefined, undefined, undefined, undefined, (command, args) => {
    assert.equal(command, 'ssh');
    assert.equal(args.at(-2), agyRemote.sshHost);
    assert.ok(args.at(-1)!.includes('codex-phone-agy-steps-v1'));
    return child as unknown as ChildProcess;
  });
  try {
    const reading = f.adapterOptions.loadHistoryRevision!('01234567-1234-1234-1234-0123456789ab');
    const rejected = assert.rejects(reading);
    await f.manager.close();
    await rejected;
    assert.equal(kills, 1);
  } finally {
    await f.close();
  }
});

test('agy readiness ignores stale list replies after reconnect and shutdown', async () => {
  const f = agyFixture();
  let release!: () => void;
  f.adapter.listGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.manager.start();
    const target = f.manager.get(agyRemote.id)!;
    f.adapter.close();
    release();
    await delay(0);
    assert.equal(target.connection.connected, false);
    f.adapter.listGate = Promise.resolve();
    await f.adapter.connect();
    await delay(0);
    assert.equal(target.connection.connected, true);
    await f.manager.close();
    await f.adapter.connect();
    await delay(0);
    assert.equal(target.connection.connected, false);
  } finally {
    await f.close();
  }
});

test('agy passes only target-scoped uploads to ACP without SFTP and honors image capabilities', async () => {
  const f = agyFixture();
  try {
    f.manager.start();
    await delay(0);
    const target = f.manager.get(agyRemote.id)!;
    const saved = target.uploads.save(png, 'image/png');
    const local = f.manager.get('local')!.uploads.save(png, 'image/png');
    await assert.rejects(target.prepareImages([local.id]), /其他机器/);
    assert.deepEqual(await target.prepareImages([saved.id]), [target.uploads.get(saved.id)!.path]);
    assert.equal(target.uploads.get(saved.id)!.attached, true);
    assert.equal(f.transferCalls, 0);
    assert.equal(target.uploads.urlForPath(target.uploads.get(saved.id)!.path), saved.url);
    f.adapter.capabilities.images = false;
    await assert.rejects(target.prepareImages([saved.id]), /不支持图片/);
    f.adapter.close();
    await assert.rejects(target.prepareImages([saved.id]), /尚未连接/);
  } finally {
    await f.close();
  }
});

test('agy workspace checks distinguish missing directories from SSH failure and reject unsafe paths', async () => {
  const f = agyFixture();
  try {
    f.manager.start();
    await delay(0);
    const check = f.adapterOptions.workspaceDirectory!;
    assert.equal(await check('/home/test/a b'), true);
    assert.equal(f.directoryCalls[0].at(-1), "test -d '/home/test/a b'");
    f.setDirectoryExit(1);
    assert.equal(await check('/missing'), false);
    f.setDirectoryExit(255);
    await assert.rejects(check('/home/test'), /核验失败/);
    await assert.rejects(check('relative'), /绝对路径/);
    await assert.rejects(check('/bad\ncommand'), /控制字符/);
    await f.manager.close();
    await assert.rejects(check('/home/test'), /已关闭/);
  } finally {
    await f.close();
  }
});

test('agy SSH launch quotes literal executable and working directory through a real shell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-agy-quote-'));
  const cwd = join(dir, "workspace ' ; touch INJECTED ; # $() `x`");
  const executable = join(dir, "agy ' $() `x`");
  try {
    mkdirSync(cwd);
    writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\n', { mode: 0o700 });
    const args = agySshArgs({ ...agyRemote, agy: { executable, cwd } });
    assert.ok(args.includes('BatchMode=yes'));
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    assert.ok(args.includes('ServerAliveInterval=15'));
    assert.ok(args.includes('ClearAllForwardings=yes'));
    assert.ok(args.includes('Compression=yes'), 'legacy ACP history must also use compression');
    assert.equal(args.at(-2), agyRemote.sshHost);
    const output = execFileSync('/bin/sh', ['-c', args.at(-1)!], { cwd: dir, encoding: 'utf8' });
    assert.deepEqual(output.trimEnd().split('\n'), [cwd, 'acp', '--stdio']);
    assert.equal(existsSync(join(dir, 'INJECTED')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy directory probes abort on target shutdown without waiting for SSH timeout', async () => {
  const controller = new AbortController();
  let killed = 0;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      killed++;
      return true;
    },
  });
  const pending = probeAgyDirectory(agyRemote, '/workspace', {
    signal: controller.signal,
    spawn: () => child as unknown as ChildProcess,
  });
  controller.abort();
  await assert.rejects(pending, /已关闭/);
  assert.equal(killed, 1);
  child.emit('exit', 0);
  await assert.rejects(
    probeAgyDirectory(agyRemote, '/workspace', {
      signal: controller.signal,
      spawn: () => {
        throw new Error('must not spawn after shutdown');
      },
    }),
    /已关闭/,
  );
});

test('concurrent remote image preparation does not abort a shared upload when only the first caller times out', async () => {
  const f = fixture(25);
  let finishUpload!: () => void;
  let aborted = false;
  let uploads = 0;
  f.transfer.upload = async (_local: string, _remote: string, signal?: AbortSignal) => {
    uploads++;
    signal?.addEventListener('abort', () => {
      aborted = true;
    });
    await new Promise<void>((resolve, reject) => {
      finishUpload = resolve;
      signal?.addEventListener('abort', () => reject(new Error('staging aborted')), { once: true });
    });
  };
  try {
    f.manager.start();
    await delay(0);
    const target = f.manager.get('remote')!;
    const saved = target.uploads.save(png, 'image/png');
    const first = target.prepareImages([saved.id]);
    await delay(15);
    const second = target.prepareImages([saved.id]);
    await assert.rejects(first, { code: 'IMAGE_TRANSFER_TIMEOUT' });
    assert.equal(aborted, false);
    assert.equal(uploads, 1);
    finishUpload();
    const paths = await second;
    assert.equal(paths.length, 1);
    assert.equal(target.uploads.get(saved.id)?.attached, true);
    assert.equal(target.capabilities.images, true);
  } finally {
    await f.close();
  }
});
