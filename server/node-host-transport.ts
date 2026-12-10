import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { ChildProcess } from 'node:child_process';
import type { AcpTransport } from './acp.js';
import type { SshAgyTargetConfig } from './config.js';
import { CodexError } from './errors.js';
import { spawnManaged, type CommandSpawner } from './ssh.js';
import {
  ensureNodeHost,
  NodeHostError,
  nodeHostSshArgs,
  type NodeHostInstallation,
} from './node-host-deploy.js';

export interface HostTransportState {
  connected: boolean;
  stage: 'connecting' | 'ready' | 'reconnecting' | 'closed';
  message: string;
  errorCode?: string;
}

export interface HostAcpTransportOptions {
  config: SshAgyTargetConfig;
  /** Targets normally finish deployment before constructing the ACP adapter. */
  installation?: NodeHostInstallation;
  ensure?: (signal: AbortSignal) => Promise<NodeHostInstallation>;
  spawn?: CommandSpawner;
  connectTimeoutMs?: number;
  reconnectDelayMs?: number;
  reconnectTimeoutMs?: number;
  writeTimeoutMs?: number;
  maxFrameBytes?: number;
}

interface Bridge {
  child: ChildProcess;
  decoder: StringDecoder;
  buffer: string;
  hello: boolean;
  dead: boolean;
  handshakeTimer?: NodeJS.Timeout;
  writes: Set<(error: CodexError) => void>;
}

const errorMessages: Record<string, string> = {
  HOST_EPOCH_CHANGED: '节点 Host 已重启，任务结果待确认，请同步会话后核对',
  CHANNEL_UNKNOWN: '节点连接已失效，任务结果待确认，请同步会话后核对',
  EVENT_GAP: '节点事件缓存存在缺口，正在重新同步会话',
  CHANNEL_BUSY: '节点连接仍在释放，正在重连',
  CHANNEL_CONFIG_MISMATCH: '节点连接配置不一致，已停止接入',
  HOST_DRAINING: '节点 Host 正在更新，请稍后重试',
  HOST_CAPACITY: '节点 Host 连接容量已满，请稍后重试',
  HOST_BUSY: '节点仍有运行中的请求或待处理审批，暂不能更新',
  INVALID_ARGUMENT: '节点接入配置无效，请检查可执行文件和工作路径',
  PROTOCOL_ERROR: '节点 Host 返回了不兼容的协议消息',
  AGY_START_FAILED: '节点无法启动 agy ACP，请检查可执行文件和工作路径',
  AGY_WRITE_FAILED: '节点上的 agy 写入中断，操作结果待确认，请先同步核对',
  AGY_PROTOCOL: '节点上的 agy 返回了无法识别的协议消息',
  AGY_EXITED: '节点上的 agy ACP 进程已结束',
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** One transport owns one Host channel. Reconnect only replays output: a prompt
 * or approval is never resent, even when an SSH write's outcome is uncertain. */
export class HostAcpTransport extends EventEmitter implements AcpTransport {
  private readonly channel = randomUUID();
  private readonly abort = new AbortController();
  private readonly maxFrameBytes: number;
  private readonly maxMessageBytes: number;
  private readonly initialReady: Promise<void>;
  private resolveInitial!: () => void;
  private rejectInitial!: (error: Error) => void;
  private installation?: NodeHostInstallation;
  private bridge?: Bridge;
  private epoch?: string;
  private sequence = 0;
  private connectedOnce = false;
  private stopped = false;
  private initialWaiters = 0;
  private initialBytes = 0;
  private retry?: NodeJS.Timeout;
  private deadline?: NodeJS.Timeout;
  private currentState: HostTransportState = {
    connected: false,
    stage: 'connecting',
    message: '正在连接节点 Host',
  };

  constructor(private readonly options: HostAcpTransportOptions) {
    super();
    // Host envelopes add a sequence number around the native 16 MiB ACP frame.
    this.maxMessageBytes = Math.min(options.maxFrameBytes ?? Infinity, 16 * 1024 * 1024);
    this.maxFrameBytes = options.maxFrameBytes ?? 16 * 1024 * 1024 + 1024;
    this.initialReady = new Promise<void>((resolve, reject) => {
      this.resolveInitial = resolve;
      this.rejectInitial = reject;
    });
    // An installation can fail before the adapter has issued initialize.
    void this.initialReady.catch(() => {});
    this.deadline = setTimeout(
      () => this.failed('HOST_CONNECT_TIMEOUT', '连接节点 Host 超时，请检查节点诊断'),
      options.connectTimeoutMs ?? 30_000,
    );
    this.deadline.unref();
    void this.start();
  }

  get state(): HostTransportState {
    return { ...this.currentState };
  }

  private stateChanged(state: HostTransportState): void {
    this.currentState = state;
    this.emit('state', this.state);
  }

  private async start(): Promise<void> {
    try {
      this.installation = await (this.options.installation ??
        (this.options.ensure
          ? this.options.ensure(this.abort.signal)
          : ensureNodeHost(this.options.config, { signal: this.abort.signal })));
      if (this.stopped) return;
      if (this.installation.protocol !== 1)
        return this.failed('HOST_PROTOCOL', '节点 Host 协议版本不兼容');
      this.openBridge();
    } catch (error) {
      if (!this.stopped)
        this.failed(
          error instanceof CodexError || error instanceof NodeHostError
            ? error.code
            : 'HOST_UNAVAILABLE',
          error instanceof NodeHostError
            ? error.message
            : '无法准备节点 Host，请检查节点连接与部署状态',
        );
    }
  }

  private openBridge(): void {
    if (this.stopped || !this.installation || this.bridge) return;
    let child: ChildProcess;
    try {
      child = (this.options.spawn ?? spawnManaged)(
        'ssh',
        nodeHostSshArgs(this.options.config, this.installation),
      );
    } catch {
      this.scheduleReconnect();
      return;
    }
    const bridge: Bridge = {
      child,
      decoder: new StringDecoder('utf8'),
      buffer: '',
      hello: false,
      dead: false,
      writes: new Set(),
    };
    this.bridge = bridge;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.bridge === bridge && !bridge.dead) this.receive(bridge, bridge.decoder.write(chunk));
    });
    child.stdout?.on('error', () => this.bridgeLost(bridge));
    child.stdout?.on('end', () => this.bridgeLost(bridge));
    child.stdout?.on('close', () => this.bridgeLost(bridge));
    child.stderr?.on('data', () => {});
    child.stdin?.on('error', () => this.bridgeLost(bridge));
    child.on('error', () => this.bridgeLost(bridge));
    child.on('exit', () => this.bridgeLost(bridge));
    bridge.handshakeTimer = setTimeout(
      () => this.bridgeLost(bridge),
      Math.min(this.options.connectTimeoutMs ?? 10_000, 10_000),
    );
    bridge.handshakeTimer.unref();
    const attach = {
      op: 'attach',
      protocol: 1,
      channel: this.channel,
      after: this.sequence,
      ...(this.epoch ? { epoch: this.epoch } : {}),
      provider: 'agy',
      executable: this.options.config.agy.executable,
      cwd: this.options.config.agy.cwd,
    };
    try {
      if (!child.stdin?.writable) return this.bridgeLost(bridge);
      child.stdin.write(`${JSON.stringify(attach)}\n`, (error) => {
        if (error) this.bridgeLost(bridge);
      });
    } catch {
      this.bridgeLost(bridge);
    }
  }

  private receive(bridge: Bridge, text: string): void {
    bridge.buffer += text;
    let newline: number;
    while (!this.stopped && (newline = bridge.buffer.indexOf('\n')) !== -1) {
      const line = bridge.buffer.slice(0, newline);
      bridge.buffer = bridge.buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > this.maxFrameBytes)
        return this.failed('HOST_FRAME_TOO_LARGE', '节点消息超过接收限制');
      if (!line.trim()) continue;
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        return this.failed('HOST_PROTOCOL', '节点 Host 返回了无法识别的协议消息');
      }
      if (!record(frame)) return this.failed('HOST_PROTOCOL', '节点 Host 返回了无法识别的协议消息');
      this.frame(bridge, frame);
      if (bridge !== this.bridge) return;
    }
    if (!this.stopped && Buffer.byteLength(bridge.buffer) > this.maxFrameBytes)
      this.failed('HOST_FRAME_TOO_LARGE', '节点消息超过接收限制');
  }

  private frame(bridge: Bridge, frame: Record<string, unknown>): void {
    if (frame.kind === 'error') {
      const code = typeof frame.code === 'string' ? frame.code : 'HOST_PROTOCOL';
      if (code === 'CHANNEL_BUSY') return this.bridgeLost(bridge);
      return this.failed(
        Object.hasOwn(errorMessages, code) ? code : 'HOST_PROTOCOL',
        errorMessages[code] ?? '节点 Host 返回了无法识别的错误',
      );
    }
    if (frame.kind === 'hello') {
      if (
        bridge.hello ||
        frame.protocol !== 1 ||
        frame.channel !== this.channel ||
        typeof frame.version !== 'string' ||
        !frame.version ||
        typeof frame.epoch !== 'string' ||
        !frame.epoch ||
        frame.epoch.length > 128
      )
        return this.failed('HOST_PROTOCOL', '节点 Host 握手信息不兼容');
      if (this.epoch && this.epoch !== frame.epoch)
        return this.failed('HOST_EPOCH_CHANGED', errorMessages.HOST_EPOCH_CHANGED);
      this.epoch = frame.epoch;
      bridge.hello = true;
      this.connectedOnce = true;
      if (bridge.handshakeTimer) clearTimeout(bridge.handshakeTimer);
      if (this.deadline) clearTimeout(this.deadline);
      this.deadline = undefined;
      this.stateChanged({ connected: true, stage: 'ready', message: '节点 Host 已连接' });
      this.resolveInitial();
      return;
    }
    if (
      !bridge.hello ||
      frame.kind !== 'message' ||
      !Number.isSafeInteger(frame.seq) ||
      (frame.seq as number) < 1 ||
      !record(frame.message)
    )
      return this.failed('HOST_PROTOCOL', '节点 Host 返回了不兼容的协议消息');
    if (Buffer.byteLength(JSON.stringify(frame.message)) > this.maxMessageBytes)
      return this.failed('HOST_FRAME_TOO_LARGE', '节点消息超过接收限制');
    const sequence = frame.seq as number;
    if (sequence <= this.sequence) return;
    if (sequence !== this.sequence + 1) return this.failed('EVENT_GAP', errorMessages.EVENT_GAP);
    this.sequence = sequence;
    this.emit('message', frame.message);
  }

  async send(message: unknown): Promise<void> {
    if (this.stopped) throw new CodexError('AGY_DISCONNECTED', '节点连接已关闭');
    if (!record(message)) throw new CodexError('HOST_PROTOCOL', '无效的节点协议消息');
    const native = JSON.stringify(message);
    const text = `{"kind":"message","message":${native}}\n`;
    const bytes = Buffer.byteLength(text);
    if (bytes > this.maxFrameBytes || Buffer.byteLength(native) > this.maxMessageBytes)
      throw new CodexError('HOST_FRAME_TOO_LARGE', '节点消息超过发送限制');
    if (!this.connectedOnce) {
      if (this.initialWaiters >= 8 || this.initialBytes + bytes > this.maxFrameBytes)
        throw new CodexError('HOST_CAPACITY', '节点连接尚未就绪，请稍后重试');
      this.initialWaiters++;
      this.initialBytes += bytes;
      try {
        await this.initialReady;
      } finally {
        this.initialWaiters--;
        this.initialBytes -= bytes;
      }
    }
    const bridge = this.bridge;
    if (this.stopped || !bridge?.hello || !bridge.child.stdin?.writable)
      throw new CodexError('BACKEND_UNAVAILABLE', '节点正在重连，操作尚未发送，请稍后重试');
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(
        () => this.failed('OUTCOME_UNKNOWN', '节点写入超时，操作结果待确认，请先同步核对'),
        this.options.writeTimeoutMs ?? 5000,
      );
      timer.unref();
      const failed = (error: CodexError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        bridge.writes.delete(failed);
        reject(error);
      };
      bridge.writes.add(failed);
      try {
        bridge.child.stdin!.write(text, (error) => {
          if (settled) return;
          if (error || this.stopped || this.bridge !== bridge) {
            failed(new CodexError('OUTCOME_UNKNOWN', '连接中断，操作结果待确认，请先同步核对'));
            if (!this.stopped)
              this.failed('OUTCOME_UNKNOWN', '节点写入中断，操作结果待确认，请先同步核对');
            return;
          }
          settled = true;
          clearTimeout(timer);
          bridge.writes.delete(failed);
          resolve();
        });
      } catch {
        failed(new CodexError('OUTCOME_UNKNOWN', '连接中断，操作结果待确认，请先同步核对'));
        this.failed('OUTCOME_UNKNOWN', '节点写入中断，操作结果待确认，请先同步核对');
      }
    });
  }

  private bridgeLost(bridge: Bridge): void {
    if (this.stopped || this.bridge !== bridge || bridge.dead) return;
    if (bridge.writes.size)
      return this.failed('OUTCOME_UNKNOWN', '节点写入中断，操作结果待确认，请先同步核对');
    this.bridge = undefined;
    this.disposeBridge(bridge);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.connectedOnce) {
      this.stateChanged({
        connected: false,
        stage: 'reconnecting',
        message: '节点连接中断，正在恢复实时消息',
        errorCode: 'HOST_RECONNECTING',
      });
      if (!this.deadline) {
        this.deadline = setTimeout(
          () => this.failed('HOST_RECONNECT_TIMEOUT', '节点重连超时，任务结果待确认，请同步核对'),
          this.options.reconnectTimeoutMs ?? 15_000,
        );
        this.deadline.unref();
      }
    }
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.openBridge();
    }, this.options.reconnectDelayMs ?? 500);
    this.retry.unref();
  }

  private disposeBridge(bridge: Bridge): void {
    if (bridge.dead) return;
    bridge.dead = true;
    bridge.buffer = '';
    if (bridge.handshakeTimer) clearTimeout(bridge.handshakeTimer);
    for (const reject of [...bridge.writes])
      reject(new CodexError('OUTCOME_UNKNOWN', '连接中断，操作结果待确认，请先同步核对'));
    const child = bridge.child;
    // Discard anything still queued locally; closing must not flush a late prompt.
    child.stdin?.destroy();
    // This is only the SSH bridge. The daemon and its ACP live in another service.
    child.stdio?.[3]?.destroy();
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  }

  private failed(code: string, message: string): void {
    if (this.stopped) return;
    const error = new CodexError(code, message);
    this.stop(error);
    this.emit('close', error);
  }

  private stop(error: CodexError): void {
    this.stopped = true;
    this.abort.abort();
    if (this.retry) clearTimeout(this.retry);
    if (this.deadline) clearTimeout(this.deadline);
    this.retry = undefined;
    this.deadline = undefined;
    const bridge = this.bridge;
    this.bridge = undefined;
    if (bridge) this.disposeBridge(bridge);
    this.rejectInitial(error);
    this.stateChanged({
      connected: false,
      stage: 'closed',
      message: error.message,
      errorCode: error.code,
    });
  }

  close(): void {
    if (!this.stopped) this.stop(new CodexError('AGY_DISCONNECTED', '节点连接已关闭'));
  }
}
