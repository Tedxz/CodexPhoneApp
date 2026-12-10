import { basename, join, posix } from 'node:path';
import { hostname } from 'node:os';
import type {
  Capabilities,
  ConnectionState,
  GatewayEvent,
  ModelOption,
  Project,
  RateLimitsSnapshot,
} from '../shared/protocol.js';
import {
  remotePath,
  type Config,
  type SshTargetConfig,
  type SshCodexTargetConfig,
  type SshAgyTargetConfig,
} from './config.js';
import { CodexAdapter, CodexError } from './codex.js';
import type { BackendAdapter } from './backend.js';
import { AgyAdapter, type AgyAdapterOptions } from './agy.js';
import { AgySentMessageStore } from './agy-sent-messages.js';
import { ensureNodeHost, type NodeHostInstallation } from './node-host-deploy.js';
import { HostAcpTransport } from './node-host-transport.js';
import { loadAgyRateLimits } from './agy-quota.js';
import { loadAgyPreviews } from './agy-previews.js';
import { loadAgyMessageTimes } from './agy-message-times.js';
import { loadAgyHistoryRevision } from './agy-history-revision.js';
import type { AgyMessageTimeHistory } from './agy-message-time-match.js';
import { UploadStore } from './uploads.js';
import {
  SftpTransfer,
  SshTunnel,
  sshOptions,
  spawnManaged,
  type CommandSpawner,
  type TunnelState,
} from './ssh.js';

export interface TargetRuntime {
  id: string;
  name: string;
  kind: 'local' | 'ssh';
  projects: Project[];
  codex: BackendAdapter;
  uploads: UploadStore;
  readonly connection: ConnectionState;
  readonly capabilities: Capabilities;
  prepareImages(ids: string[]): Promise<string[]>;
}
export interface TargetManagerOptions {
  codexFactory?: (socketPath: string) => CodexAdapter;
  agyFactory?: (options: AgyAdapterOptions) => BackendAdapter;
  /** Test-only SSH directory probe injection. */
  directorySpawner?: CommandSpawner;
  /** Test-only read-only model catalog injection. */
  catalogSpawner?: CommandSpawner;
  /** Test-only read-only account quota injection. */
  quotaSpawner?: CommandSpawner;
  /** Test-only read-only conversation preview injection. */
  previewSpawner?: CommandSpawner;
  /** Test-only read-only per-message timestamp injection. */
  messageTimeSpawner?: CommandSpawner;
  /** Test-only read-only committed-history fingerprint injection. */
  historyRevisionSpawner?: CommandSpawner;
  /** Independent node service preparation; injected for isolated runtime tests. */
  ensureNodeHost?: (
    config: SshAgyTargetConfig,
    signal: AbortSignal,
  ) => Promise<NodeHostInstallation>;
  tunnelFactory?: (target: SshCodexTargetConfig) => SshTunnel;
  transferFactory?: (target: SshTargetConfig) => SftpTransfer;
  /** Test-only deadline injection; no HTTP/config control. */
  imagePreparationTimeoutMs?: number;
}

class RemoteTarget implements TargetRuntime {
  readonly kind = 'ssh' as const;
  readonly id: string;
  readonly name: string;
  readonly projects: Project[];
  readonly codex: CodexAdapter;
  readonly uploads: UploadStore;
  private readonly tunnel: SshTunnel;
  private readonly transfer: SftpTransfer;
  private imageReady = false;
  private stopped = false;
  private generation = 0;
  private imageTimer?: NodeJS.Timeout;
  private backendTimer?: NodeJS.Timeout;
  private backendGeneration = 0;
  private backendReady = false;
  private backendFailed = false;
  private imageFailed = false;
  private preparing = new Map<
    string,
    { promise: Promise<void>; controller: AbortController; waiters: number }
  >();
  private readonly imagePreparationTimeoutMs: number;
  constructor(
    private readonly config: SshCodexTargetConfig,
    dataDir: string,
    options: TargetManagerOptions,
  ) {
    this.id = config.id;
    this.imagePreparationTimeoutMs = options.imagePreparationTimeoutMs ?? 30_000;
    this.name = config.name;
    this.projects = config.projects;
    this.tunnel = options.tunnelFactory?.(config) ?? new SshTunnel(config);
    this.transfer = options.transferFactory?.(config) ?? new SftpTransfer(config);
    this.codex =
      options.codexFactory?.(this.tunnel.socketPath) ??
      new CodexAdapter({ socketPath: this.tunnel.socketPath });
    this.uploads = new UploadStore(
      join(dataDir, 'targets', this.id),
      `/api/v1/targets/${this.id}/uploads`,
    );
    this.tunnel.on('state', this.onTunnelState);
    this.codex.on('event', this.onCodexEvent);
  }
  get connection(): ConnectionState {
    const state = this.tunnel.state;
    if (!state.ready)
      return {
        connected: false,
        sharedBackend: true,
        stage: state.stage,
        message: state.message,
        ...(state.errorCode ? { errorCode: state.errorCode } : {}),
      };
    const backend = this.codex.connection;
    return {
      ...backend,
      connected: backend.connected && this.backendReady,
      stage: backend.connected
        ? this.backendReady
          ? 'ready'
          : 'codex_checking'
        : 'codex_connecting',
      ...(backend.connected && !this.backendReady
        ? {
            message: this.backendFailed
              ? 'Codex 共享后端只读列表验证失败，请检查目标版本和权限'
              : 'Codex 已握手，正在验证共享会话列表',
            ...(this.backendFailed ? { errorCode: 'CODEX_PROTOCOL' } : {}),
          }
        : {}),
      ...(!backend.connected ? { errorCode: 'CODEX_UNAVAILABLE' } : {}),
      ...(backend.connected && this.backendReady && this.imageFailed
        ? {
            message: `${backend.message}；SFTP 图片传输暂不可用，正在重试`,
            errorCode: 'SFTP_UNAVAILABLE',
          }
        : {}),
    };
  }
  get capabilities(): Capabilities {
    return {
      ...this.codex.capabilities,
      images: this.connection.connected && this.codex.capabilities.images && this.imageReady,
      liveControl: this.connection.connected && this.codex.capabilities.liveControl,
    };
  }
  private changed(): void {
    this.codex.emit('event', { type: 'connection', connection: this.connection });
  }
  private readonly onCodexEvent = (event: GatewayEvent) => {
    // Runtime-generated status events have a stage and must not restart probes.
    if (event.type !== 'connection' || event.connection.stage !== undefined) return;
    const generation = ++this.backendGeneration;
    this.backendReady = false;
    this.backendFailed = false;
    if (this.backendTimer) clearTimeout(this.backendTimer);
    this.backendTimer = undefined;
    if (event.connection.connected && !this.stopped) void this.checkBackend(generation);
  };
  private async checkBackend(generation: number): Promise<void> {
    try {
      await this.codex.listThreads({ includePreviews: false });
      if (this.stopped || generation !== this.backendGeneration) return;
      this.backendReady = true;
      this.backendFailed = false;
      this.changed();
    } catch {
      if (this.stopped || generation !== this.backendGeneration) return;
      this.backendFailed = true;
      this.changed();
      this.backendTimer = setTimeout(() => {
        this.backendTimer = undefined;
        void this.checkBackend(generation);
      }, 30_000);
      this.backendTimer.unref();
    }
  }
  private readonly onTunnelState = (state: TunnelState) => {
    const generation = ++this.generation;
    this.imageReady = false;
    this.imageFailed = false;
    if (this.imageTimer) clearTimeout(this.imageTimer);
    this.imageTimer = undefined;
    if (state.ready && !this.stopped) {
      void this.codex.connect().catch(() => {});
      if (this.config.uploadDir) void this.checkImages(generation);
    } else this.codex.close();
    this.changed();
  };
  private async checkImages(generation: number): Promise<void> {
    try {
      await this.transfer.probe();
      if (this.stopped || generation !== this.generation) return;
      // Only known, unreferenced uploads are eligible; never read arbitrary
      // remote history files or scan/remove other files in the directory.
      const cleanup = new AbortController();
      const cleanupTimer = setTimeout(() => cleanup.abort(), 5000);
      try {
        for (const entry of this.uploads.expiredRemoteUploads().slice(0, 4)) {
          if (cleanup.signal.aborted || this.stopped || generation !== this.generation) break;
          try {
            await this.transfer.remove(
              entry.remotePath ?? entry.remotePendingPath!,
              cleanup.signal,
            );
            this.uploads.remove(entry.id);
          } catch {
            /* Leave metadata for a later retry. */
          }
        }
      } finally {
        clearTimeout(cleanupTimer);
      }
      if (this.stopped || generation !== this.generation) return;
      this.imageReady = true;
      this.imageFailed = false;
      this.changed();
    } catch {
      if (this.stopped || generation !== this.generation) return;
      this.imageReady = false;
      this.imageFailed = true;
      this.changed();
      this.imageTimer = setTimeout(() => {
        this.imageTimer = undefined;
        void this.checkImages(generation);
      }, 30_000);
      this.imageTimer.unref();
    }
  }
  start(): void {
    this.tunnel.start();
  }
  async prepareImages(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    if (!this.connection.connected)
      throw new CodexError('BACKEND_UNAVAILABLE', '该机器的 Codex 尚未连接');
    if (!this.config.uploadDir || !this.imageReady)
      throw new CodexError(
        'IMAGES_UNAVAILABLE',
        '该机器的 SFTP 图片传输尚不可用，请检查 uploadDir 和 SFTP 配置',
      );
    const entries = this.uploads.entries(ids);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.imagePreparationTimeoutMs);
    const raceAbort = (pending: {
      promise: Promise<void>;
      controller: AbortController;
      waiters: number;
    }): Promise<void> => {
      if (controller.signal.aborted)
        return Promise.reject(
          new CodexError('IMAGE_TRANSFER_TIMEOUT', '远端图片准备超时，尚未发送消息'),
        );
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          if (pending.waiters <= 1) {
            pending.controller.abort();
            return;
          }
          reject(new CodexError('IMAGE_TRANSFER_TIMEOUT', '远端图片准备超时，尚未发送消息'));
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
        pending.promise.then(
          () => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          },
          (error) => {
            controller.signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        );
      });
    };
    let transferFailure = false;
    try {
      for (const entry of entries) {
        if (controller.signal.aborted) {
          transferFailure = true;
          throw new CodexError('IMAGE_TRANSFER_TIMEOUT', '远端图片准备超时，尚未发送消息');
        }
        if (entry.remotePath) continue;
        let pending = this.preparing.get(entry.id);
        if (!pending) {
          const remoteFile = posix.join(this.config.uploadDir, basename(entry.path));
          this.uploads.recordRemotePendingPath(entry.id, remoteFile);
          const uploadController = new AbortController();
          const task = {
            controller: uploadController,
            waiters: 0,
            promise: Promise.resolve(),
          };
          task.promise = this.transfer
            .upload(entry.path, remoteFile, uploadController.signal)
            .then(() => {
              this.uploads.recordRemotePath(entry.id, remoteFile);
            })
            .finally(() => {
              if (this.preparing.get(entry.id) === task) this.preparing.delete(entry.id);
            });
          // Avoid unhandled rejections when all callers time out before the underlying upload settles.
          void task.promise.catch(() => {});
          pending = task;
          this.preparing.set(entry.id, pending);
        }
        pending.waiters++;
        try {
          await raceAbort(pending);
        } catch (error) {
          const remaining = pending.waiters - 1;
          if (remaining === 0) {
            pending.controller.abort();
            transferFailure = true;
          } else if (!(error instanceof CodexError && error.code === 'IMAGE_TRANSFER_TIMEOUT')) {
            transferFailure = true;
          }
          throw error;
        } finally {
          pending.waiters--;
        }
      }
      if (controller.signal.aborted) {
        transferFailure = true;
        throw new CodexError('IMAGE_TRANSFER_TIMEOUT', '远端图片准备超时，尚未发送消息');
      }
      return this.uploads.attachRemote(ids);
    } catch (error) {
      if (transferFailure) {
        this.imageReady = false;
        this.imageFailed = true;
        this.changed();
        if (!this.imageTimer && !this.stopped) {
          const generation = this.generation;
          this.imageTimer = setTimeout(() => {
            this.imageTimer = undefined;
            void this.checkImages(generation);
          }, 30_000);
          this.imageTimer.unref();
        }
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  async close(): Promise<void> {
    this.stopped = true;
    ++this.generation;
    if (this.imageTimer) clearTimeout(this.imageTimer);
    if (this.backendTimer) clearTimeout(this.backendTimer);
    this.tunnel.off('state', this.onTunnelState);
    this.codex.off('event', this.onCodexEvent);
    this.codex.close();
    await Promise.all([this.tunnel.close(), this.transfer.close()]);
  }
}

/** OpenSSH executes its final argument through the remote login shell. */
function shellQuote(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error('远端参数不能包含控制字符');
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function agySshArgs(config: SshAgyTargetConfig): string[] {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(config.sshHost))
    throw new Error('agy 需要有效的 SSH Host 别名');
  const cwd = remotePath(config.agy.cwd, 'agy.cwd');
  const executable = remotePath(config.agy.executable, 'agy.executable');
  return [
    ...sshOptions(),
    '-T',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'Compression=yes',
    config.sshHost,
    `cd ${shellQuote(cwd)} && exec ${shellQuote(executable)} acp --stdio`,
  ];
}

export function agyLaunchOptions(
  config: SshAgyTargetConfig,
  workspaceDirectory: (path: string) => Promise<boolean> = (path) =>
    probeAgyDirectory(config, path),
  loadModels: () => Promise<ModelOption[]> = () => loadAgyModels(config),
  loadRateLimits: () => Promise<RateLimitsSnapshot> = () => loadAgyRateLimits(config),
  loadPreviews: (threadIds: string[]) => Promise<Record<string, string>> = (threadIds) =>
    loadAgyPreviews(config, threadIds),
  loadMessageTimes: (threadId: string) => Promise<AgyMessageTimeHistory> = (threadId) =>
    loadAgyMessageTimes(config, threadId),
  loadHistoryRevision: (threadId: string) => Promise<string | undefined> = (threadId) =>
    loadAgyHistoryRevision(config, threadId),
): AgyAdapterOptions {
  return {
    command: 'ssh',
    args: agySshArgs(config),
    cwd: config.agy.cwd,
    workspaceDirectory,
    loadModels,
    loadRateLimits,
    loadPreviews,
    loadMessageTimes,
    loadHistoryRevision,
  };
}

const agyEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

/** `agy models` is a read-only tab-separated catalog. A suffix is an effort only
 * when the human-readable label independently identifies the same effort. */
export function parseAgyModels(output: string): ModelOption[] {
  const models = new Map<string, ModelOption>();
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split('\t');
    if (columns.length !== 2) continue;
    const [slug, name] = columns.map((value) => value.trim());
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(slug) ||
      !name ||
      name.length > 512 ||
      /[\x00-\x1f\x7f]/.test(name)
    )
      continue;
    const suffix = /-(low|medium|high|xhigh|max)$/.exec(slug);
    const labelEffort = /\s+\((low|medium|high|xhigh|max)\)$/i.exec(name);
    const grouped = !!suffix && labelEffort?.[1].toLowerCase() === suffix[1];
    const id = grouped ? slug.slice(0, -suffix![0].length) : slug;
    const label = grouped ? name.slice(0, -labelEffort![0].length).trim() : name;
    if (!id || !label) continue;
    let model = models.get(id);
    if (!model) {
      model = { id, label, efforts: [] };
      models.set(id, model);
    }
    if (grouped && !model.efforts.includes(suffix![1])) model.efforts.push(suffix![1]);
  }
  for (const model of models.values())
    model.efforts.sort((a, b) => agyEfforts.indexOf(a) - agyEfforts.indexOf(b));
  return [...models.values()];
}

export async function loadAgyModels(
  config: SshAgyTargetConfig,
  options: { spawn?: CommandSpawner; signal?: AbortSignal } = {},
): Promise<ModelOption[]> {
  const args = agySshArgs(config);
  args[args.length - 1] =
    `cd ${shellQuote(config.agy.cwd)} && exec ${shellQuote(config.agy.executable)} models`;
  if (options.signal?.aborted)
    throw new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭');
  return new Promise<ModelOption[]>((resolve, reject) => {
    const child = (options.spawn ?? spawnManaged)('ssh', args);
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else {
        const models = parseAgyModels(Buffer.concat(chunks).toString('utf8'));
        if (!models.length)
          reject(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 未返回可识别的模型目录'));
        else resolve(models);
      }
    };
    const abort = () => {
      child.kill('SIGTERM');
      done(new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭'));
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      done(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 模型目录读取超时'));
    }, 30_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > 512 * 1024) {
        child.kill('SIGTERM');
        done(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 模型目录超过接收限制'));
      } else chunks.push(data);
    });
    child.stderr?.resume();
    child.stdin?.on('error', () => {});
    child.stdin?.end();
    child.once('error', () =>
      done(new CodexError('MODELS_UNAVAILABLE', '无法启动 Antigravity 模型目录读取')),
    );
    child.once('close', (code) => {
      if (code !== 0) done(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 模型目录读取失败'));
      else done();
    });
  });
}

export async function probeAgyDirectory(
  config: SshAgyTargetConfig,
  path: string,
  options: { spawn?: CommandSpawner; signal?: AbortSignal } = {},
): Promise<boolean> {
  const directory = remotePath(path, '工作路径');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(config.sshHost))
    throw new Error('agy 需要有效的 SSH Host 别名');
  if (options.signal?.aborted)
    throw new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭');
  return new Promise<boolean>((resolve, reject) => {
    const child = (options.spawn ?? spawnManaged)('ssh', [
      ...sshOptions(),
      '-T',
      '-o',
      'ClearAllForwardings=yes',
      config.sshHost,
      `test -d ${shellQuote(directory)}`,
    ]);
    let settled = false;
    const done = (error?: Error, isDirectory = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(isDirectory);
    };
    const abort = () => {
      child.kill('SIGTERM');
      done(new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭'));
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      done(new CodexError('REMOTE_PATH_UNAVAILABLE', '远端目录核验超时，尚未创建会话'));
    }, 15_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.resume();
    child.stderr?.resume();
    child.stdin?.on('error', () => {});
    child.stdin?.end();
    child.once('error', () =>
      done(new CodexError('REMOTE_PATH_UNAVAILABLE', '无法启动远端目录核验')),
    );
    child.once('exit', (code) => {
      if (code !== 0 && code !== 1)
        done(new CodexError('REMOTE_PATH_UNAVAILABLE', '远端目录核验失败，尚未创建会话'));
      else done(undefined, code === 0);
    });
  });
}

class AgyRemoteTarget implements TargetRuntime {
  readonly kind = 'ssh' as const;
  readonly id: string;
  readonly name: string;
  readonly projects: Project[];
  readonly codex: BackendAdapter;
  readonly uploads: UploadStore;
  private stopped = true;
  private backendReady = false;
  private backendFailed = false;
  private generation = 0;
  private checking?: NodeJS.Timeout;
  private publishing = false;
  private readonly directoryAbort = new AbortController();
  private installation?: NodeHostInstallation;
  private hostRetry?: NodeJS.Timeout;
  private hostGeneration = 0;
  private hostStatus?: { connected: boolean; stage: string; message: string; errorCode?: string };

  constructor(
    private readonly config: SshAgyTargetConfig,
    dataDir: string,
    private readonly options: TargetManagerOptions,
  ) {
    this.id = config.id;
    this.name = config.name;
    this.projects = config.projects;
    this.uploads = new UploadStore(
      join(dataDir, 'targets', config.id),
      `/api/v1/targets/${config.id}/uploads`,
    );
    const adapterOptions = agyLaunchOptions(
      config,
      (path) => this.workspaceDirectory(path),
      () =>
        loadAgyModels(config, {
          spawn: options.catalogSpawner,
          signal: this.directoryAbort.signal,
        }),
      () =>
        loadAgyRateLimits(config, {
          spawn: options.quotaSpawner,
          signal: this.directoryAbort.signal,
        }),
      (threadIds) =>
        loadAgyPreviews(config, threadIds, {
          spawn: options.previewSpawner,
          signal: this.directoryAbort.signal,
        }),
      (threadId) =>
        loadAgyMessageTimes(config, threadId, {
          spawn: options.messageTimeSpawner,
          signal: this.directoryAbort.signal,
        }),
      (threadId) =>
        loadAgyHistoryRevision(config, threadId, {
          spawn: options.historyRevisionSpawner,
          signal: this.directoryAbort.signal,
        }),
    );
    adapterOptions.sentMessages = new AgySentMessageStore(
      dataDir,
      JSON.stringify([config.id, config.sshHost, config.agy.executable, config.agy.cwd]),
    );
    if (config.transport !== 'ssh-stdio') {
      adapterOptions.transportFactory = () => {
        if (!this.installation || this.stopped)
          throw new CodexError('NODE_HOST_UNAVAILABLE', '节点接入服务尚未就绪');
        const generation = ++this.hostGeneration;
        const transport = new HostAcpTransport({ config, installation: this.installation });
        this.hostStatus = transport.state;
        transport.on('state', (state) => {
          if (this.stopped || generation !== this.hostGeneration) return;
          this.hostStatus = state;
          this.changed();
        });
        return transport;
      };
    }
    this.codex = options.agyFactory?.(adapterOptions) ?? new AgyAdapter(adapterOptions);
    this.codex.on('event', this.onEvent);
  }

  get connection(): ConnectionState {
    const state = this.codex.connection;
    if (!this.stopped && this.hostStatus && !this.hostStatus.connected)
      return {
        ...state,
        connected: false,
        sharedBackend: false,
        stage: `node_host_${this.hostStatus.stage}`,
        message: this.hostStatus.message,
        errorCode: this.hostStatus.errorCode,
      };
    return {
      ...state,
      connected: state.connected && this.backendReady && !this.stopped,
      sharedBackend: false,
      stage: this.stopped
        ? 'stopped'
        : !state.connected
          ? 'agy_connecting'
          : this.backendReady
            ? 'ready'
            : 'agy_checking',
      ...(state.connected && !this.backendReady && !this.stopped
        ? {
            message: this.backendFailed
              ? 'Antigravity 会话列表验证失败，请检查远端登录状态和版本'
              : 'Antigravity 已握手，正在验证会话列表',
            ...(this.backendFailed ? { errorCode: 'AGY_PROTOCOL' } : {}),
          }
        : {}),
      ...(state.connected && this.backendReady && this.installation?.updateDeferred
        ? { message: `${state.message}；节点 Host 将在空闲后更新` }
        : {}),
    };
  }

  get capabilities(): Capabilities {
    return {
      ...this.codex.capabilities,
      images: this.connection.connected && this.codex.capabilities.images,
      liveControl: this.connection.connected && this.codex.capabilities.liveControl,
    };
  }

  private changed(): void {
    this.publishing = true;
    try {
      this.codex.emit('event', { type: 'connection', connection: this.connection });
    } finally {
      this.publishing = false;
    }
  }

  private readonly onEvent = (event: GatewayEvent): void => {
    if (event.type !== 'connection' || this.publishing) return;
    const generation = ++this.generation;
    this.backendReady = false;
    this.backendFailed = false;
    if (this.checking) clearTimeout(this.checking);
    this.checking = undefined;
    if (event.connection.connected && !this.stopped) void this.checkBackend(generation);
  };

  private async checkBackend(generation: number): Promise<void> {
    try {
      await this.codex.listThreads({ includePreviews: false });
      if (this.stopped || this.generation !== generation) return;
      this.backendReady = true;
      this.backendFailed = false;
      this.changed();
    } catch {
      if (this.stopped || this.generation !== generation) return;
      this.backendFailed = true;
      this.changed();
      this.checking = setTimeout(() => {
        this.checking = undefined;
        void this.checkBackend(generation);
      }, 30_000);
      this.checking.unref();
    }
  }

  private async workspaceDirectory(path: string): Promise<boolean> {
    if (this.stopped) throw new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭');
    return probeAgyDirectory(this.config, path, {
      spawn: this.options.directorySpawner,
      signal: this.directoryAbort.signal,
    });
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.config.transport === 'ssh-stdio') void this.codex.connect().catch(() => {});
    else void this.prepareHost();
  }

  private async prepareHost(): Promise<void> {
    this.hostStatus = {
      connected: false,
      stage: 'preparing',
      message: '正在检查节点接入服务及版本，首次连接将自动安装',
    };
    this.changed();
    try {
      const signal = this.directoryAbort.signal;
      const installation = await (this.options.ensureNodeHost
        ? this.options.ensureNodeHost(this.config, signal)
        : ensureNodeHost(this.config, { signal }));
      if (this.stopped) return;
      this.installation = installation;
      this.hostStatus = undefined;
      if (installation.updateDeferred) this.scheduleHostUpdate();
      await this.codex.connect().catch(() => {});
    } catch (error) {
      if (this.stopped) return;
      this.hostStatus = {
        connected: false,
        stage: 'error',
        message: error instanceof Error ? error.message : '节点接入服务准备失败',
        errorCode:
          error && typeof error === 'object' && 'code' in error
            ? String(error.code)
            : 'NODE_HOST_UNAVAILABLE',
      };
      this.changed();
      this.hostRetry = setTimeout(() => {
        this.hostRetry = undefined;
        void this.prepareHost();
      }, 30_000);
      this.hostRetry.unref();
    }
  }

  private scheduleHostUpdate(): void {
    if (this.stopped || this.hostRetry) return;
    this.hostRetry = setTimeout(() => {
      this.hostRetry = undefined;
      void this.updateHost();
    }, 60_000);
    this.hostRetry.unref();
  }

  private async updateHost(): Promise<void> {
    try {
      const signal = this.directoryAbort.signal;
      const installation = await (this.options.ensureNodeHost
        ? this.options.ensureNodeHost(this.config, signal)
        : ensureNodeHost(this.config, { signal }));
      if (this.stopped) return;
      this.installation = installation;
      this.changed();
      if (installation.updateDeferred) this.scheduleHostUpdate();
    } catch {
      // A deferred update must not disable an otherwise working older Host.
      this.scheduleHostUpdate();
    }
  }

  async prepareImages(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    if (!this.connection.connected)
      throw new CodexError('BACKEND_UNAVAILABLE', '该机器的 Antigravity 尚未连接');
    if (!this.capabilities.images)
      throw new CodexError('IMAGES_UNAVAILABLE', '该 Antigravity 后端不支持图片输入');
    // ACP embeds only validated uploads in its prompt, so no SFTP staging is needed.
    return this.uploads.attach(ids);
  }

  async close(): Promise<void> {
    this.stopped = true;
    ++this.generation;
    ++this.hostGeneration;
    if (this.hostRetry) clearTimeout(this.hostRetry);
    this.hostRetry = undefined;
    if (this.checking) clearTimeout(this.checking);
    this.checking = undefined;
    this.codex.off('event', this.onEvent);
    this.codex.close();
    this.directoryAbort.abort();
    await this.codex.flushSentMessages?.();
  }
}

export class TargetManager {
  private readonly targets = new Map<string, TargetRuntime>();
  private readonly remotes: (RemoteTarget | AgyRemoteTarget)[] = [];
  private started = false;
  constructor(config: Config, localAdapter?: BackendAdapter, options: TargetManagerOptions = {}) {
    const codex =
      localAdapter ??
      options.codexFactory?.(config.socketPath) ??
      new CodexAdapter({ socketPath: config.socketPath });
    const uploads = new UploadStore(config.dataDir);
    this.targets.set('local', {
      id: 'local',
      name: hostname().replace(/\.local$/i, ''),
      kind: 'local',
      projects: config.projects,
      codex,
      uploads,
      get connection() {
        return codex.connection;
      },
      get capabilities() {
        return codex.capabilities;
      },
      async prepareImages(ids) {
        return uploads.attach(ids);
      },
    });
    for (const target of config.sshTargets ?? []) {
      const runtime =
        target.backend === 'agy'
          ? new AgyRemoteTarget(target, config.dataDir, options)
          : new RemoteTarget(target, config.dataDir, options);
      this.remotes.push(runtime);
      this.targets.set(runtime.id, runtime);
    }
  }
  all(): TargetRuntime[] {
    return [...this.targets.values()];
  }
  get(id: string): TargetRuntime | undefined {
    return this.targets.get(id);
  }
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.targets
      .get('local')!
      .codex.connect()
      .catch(() => {});
    for (const target of this.remotes) target.start();
  }
  async close(): Promise<void> {
    this.targets.get('local')!.codex.close();
    await Promise.all(this.remotes.map((target) => target.close()));
  }
}
