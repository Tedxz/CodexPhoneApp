import { webSocket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { ErrorDetail, EventEnvelope } from '../model/Protocol';
import { EventCursor } from '../model/State';
import { GatewayApi, GatewayError } from './GatewayApi';
import { utf8Bytes } from '../model/Diagnostics';
import { diagnosticLog } from './Diagnostics';

export interface LiveHandlers {
  status: (connected: boolean) => void;
  event: (envelope: EventEnvelope) => void;
  resync: () => void;
  unauthorized: () => void;
}

interface CommandParams { retryWrite?: boolean; }

interface FrameHeader {
  type?: string;
  id?: string;
}

interface RpcReply {
  id: string;
  result?: Object;
  error?: ErrorDetail;
}

interface SocketHeaders {
  Cookie: string;
}

export class LiveReadError extends Error {
  constructor(message: string) { super(message); }
}

export class LiveCommandError extends Error {
  constructor(message: string) { super(message); }
}

class PendingCommand {
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  timeout: number;
  read: boolean;
  method: string;
  startedAt: number;

  constructor(resolve: (value: string) => void, reject: (error: Error) => void, timeout: number, read: boolean, method: string) {
    this.resolve = resolve;
    this.reject = reject;
    this.timeout = timeout;
    this.read = read;
    this.method = method;
    this.startedAt = Date.now();
  }
}

export class NativeLiveClient {
  private api: GatewayApi;
  private handlers: LiveHandlers;
  private ws: webSocket.WebSocket | undefined;
  private open: boolean = false;
  private stopped: boolean = false;
  private retry: number = -1;
  private attempts: number = 0;
  private generation: number = 0;
  private authProbe: Promise<void> | undefined = undefined;
  private authProbeGeneration: number = -1;
  private pending: Map<string, PendingCommand> = new Map();
  private cursor: EventCursor = new EventCursor();

  constructor(api: GatewayApi, handlers: LiveHandlers) {
    this.api = api;
    this.handlers = handlers;
  }

  connect(): void {
    if (this.stopped || this.ws) return;
    clearTimeout(this.retry);
    this.generation++;
    const connectedAt = Date.now();
    diagnosticLog.record({ at: connectedAt, layer: 'websocket', action: 'connect', outcome: 'start', attempt: this.attempts });
    const socket = webSocket.createWebSocket();
    this.ws = socket;
    socket.on('open', (_error: BusinessError, _value: Object) => {
      if (this.stopped || this.ws !== socket) return;
      diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'open', outcome: 'success', durationMs: Date.now() - connectedAt });
      this.open = true;
      this.authProbe = undefined;
      this.authProbeGeneration = -1;
      this.attempts = 0;
      this.handlers.status(true);
      this.handlers.resync();
    });
    socket.on('message', (_error: BusinessError, value: string | ArrayBuffer) => {
      if (this.stopped || this.ws !== socket || typeof value !== 'string') return;
      this.receive(value);
    });
    socket.on('close', (_error: BusinessError, value: webSocket.CloseResult) => {
      this.disconnected(socket, value.code);
    });
    socket.on('error', (_error: BusinessError) => {
      if (this.ws === socket) diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'error', outcome: 'failure' });
      this.disconnected(socket, 1006);
    });
    // NetworkKit/libwebsockets synthesizes Origin from the connection URL.
    // Adding Origin as a custom header produces TWO values and fails the
    // gateway's exact-origin validation. API 26 adds non-default port support.
    const headers: SocketHeaders = { Cookie: this.api.cookie };
    const options: webSocket.WebSocketRequestOptions = { header: headers, supportOriginPort: true };
    const endpoint = this.api.origin.replace(/^http/, 'ws') + this.api.targetPrefix + '/ws';
    socket.connect(endpoint, options).catch(() => this.disconnected(socket, 1006));
  }

  command(method: string, params: string): Promise<string> {
    const socket = this.ws;
    let read = method === 'thread.subscribe';
    if (['thread.subscribe', 'thread.create', 'thread.rename', 'thread.permissions.update', 'turn.send', 'turn.interrupt', 'request.respond'].indexOf(method) < 0) {
      return Promise.reject(new Error('不支持此操作。'));
    }
    try {
      const parsed = JSON.parse(params) as CommandParams;
      if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('invalid');
      if (parsed.retryWrite === true) read = false;
    } catch {
      return Promise.reject(new Error('操作参数格式无效。'));
    }
    if (this.stopped || !socket || !this.open) return Promise.reject(read
      ? new LiveReadError('实时连接尚未恢复，暂时无法同步会话。')
      : new Error('连接尚未恢复，操作未发送，请稍后再试。'));
    const id = util.generateRandomUUID(true);
    const payload = `{"id":${JSON.stringify(id)},"method":${JSON.stringify(method)},"params":${params}}`;
    const startedAt = Date.now();
    diagnosticLog.record({ at: startedAt, layer: 'websocket', action: 'request', outcome: 'start', operation: method, bytes: utf8Bytes(payload) });
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'timeout', outcome: read ? 'timeout' : 'unknown', operation: method, durationMs: Date.now() - startedAt });
        reject(read ? new LiveReadError('会话同步超时，请重新同步。')
          : new LiveCommandError('响应超时，操作结果尚未确认。请核对会话后再试。'));
      }, 45000);
      this.pending.set(id, new PendingCommand(resolve, reject, timeout, read, method));
      socket.send(payload).catch(() => {
        const command = this.pending.get(id);
        if (command) {
          clearTimeout(command.timeout);
          this.pending.delete(id);
          diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'error', outcome: read ? 'failure' : 'unknown', operation: method, durationMs: Date.now() - startedAt });
          if (read) command.reject(new LiveReadError('连接中断，会话同步未完成。') as Error);
          else command.reject(new LiveCommandError('发送时连接中断，请核对会话确认操作结果。') as Error);
        }
        // Some native send failures do not emit a separate close/error event.
        // Reconnect and resync, but never replay this uncertain command.
        this.disconnected(socket, 1006);
      });
    });
  }

  close(): void {
    this.stopped = true;
    this.generation++;
    this.authProbe = undefined;
    this.authProbeGeneration = -1;
    clearTimeout(this.retry);
    this.rejectPending('连接已关闭。');
    const socket = this.ws;
    this.ws = undefined;
    this.open = false;
    this.release(socket);
  }

  private receive(text: string): void {
    let header: FrameHeader;
    try {
      header = JSON.parse(text) as FrameHeader;
    } catch {
      return;
    }
    if (!header || typeof header !== 'object') return;
    if (header.type === 'event') {
      const envelope = JSON.parse(text) as EventEnvelope;
      if (typeof envelope.epoch !== 'string' || !Number.isSafeInteger(envelope.seq) || envelope.seq < 0 || !envelope.event || typeof envelope.event.type !== 'string') return;
      const outcome = this.cursor.accept(envelope);
      if (outcome !== 'apply') diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'event', outcome: outcome, operation: 'events' });
      if (outcome === 'duplicate') return;
      if (outcome === 'resync') this.handlers.resync();
      this.handlers.event(envelope);
      return;
    }
    if (!header.id) return;
    const command = this.pending.get(header.id);
    if (!command) return;
    this.pending.delete(header.id);
    clearTimeout(command.timeout);
    const reply = JSON.parse(text) as RpcReply;
    diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'response', outcome: reply.error ? 'failure' : 'success', operation: command.method, durationMs: Date.now() - command.startedAt, bytes: utf8Bytes(text) });
    if (reply.error && reply.error.code === 'OUTCOME_UNKNOWN' && !command.read) command.reject(new LiveCommandError(reply.error.message) as Error);
    else if (reply.error) command.reject(new Error(reply.error.message || '操作失败，请重新同步。'));
    else command.resolve(JSON.stringify(reply.result === undefined ? null : reply.result));
  }

  private disconnected(socket: webSocket.WebSocket, code: number): void {
    if (this.stopped || this.ws !== socket) return;
    diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'close', outcome: 'disconnected', closeCode: code });
    this.ws = undefined;
    this.open = false;
    this.handlers.status(false);
    this.rejectPending('连接中断，操作结果尚未确认。恢复连接后请核对会话，避免重复发送。', true);
    this.release(socket);
    if (code === 4401 || code === 4001 || code === 1008) {
      this.stopped = true;
      this.handlers.unauthorized();
      return;
    }
    // Failed upgrades can conceal HTTP 401; an authenticated probe avoids an
    // endless reconnect loop after a device is revoked or its cookie expires.
    this.probeAuthorization();
    diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'retry', outcome: 'pending', attempt: this.attempts + 1 });
    this.retry = setTimeout(() => this.connect(), Math.min(1000 * Math.pow(2, this.attempts++), 15000));
  }

  private probeAuthorization(): void {
    this.authProbeGeneration = this.generation;
    if (this.authProbe) return;
    // A failed upgrade needs only authentication, not a full workspace scan.
    // Repeated failures share the pending probe; a reopened socket supersedes it.
    const probe = this.api.bootstrap(5000, false).then(() => {}).catch((error: Error) => {
      if (this.authProbe !== probe || this.stopped || this.open || this.authProbeGeneration !== this.generation ||
        !(error instanceof GatewayError) || error.status !== 401) return;
      this.close();
      this.handlers.unauthorized();
    }).finally(() => {
      if (this.authProbe === probe) this.authProbe = undefined;
    });
    this.authProbe = probe;
  }

  private rejectPending(message: string, disconnected: boolean = false): void {
    this.pending.forEach((command: PendingCommand) => {
      clearTimeout(command.timeout);
      if (disconnected && command.read) command.reject(new LiveReadError('连接中断，会话同步未完成。恢复连接后会重新同步。') as Error);
      else if (!command.read) command.reject(new LiveCommandError(disconnected ? message : '连接已关闭，操作结果尚未确认。请核对后再试。') as Error);
      else command.reject(new Error(message));
      diagnosticLog.record({ at: Date.now(), layer: 'websocket', action: 'command', outcome: !command.read ? 'unknown' : 'canceled', operation: command.method, durationMs: Date.now() - command.startedAt });
    });
    this.pending.clear();
  }

  private release(socket: webSocket.WebSocket | undefined): void {
    if (!socket) return;
    socket.off('open');
    socket.off('message');
    socket.off('close');
    socket.off('error');
    socket.close().catch(() => {});
  }
}
