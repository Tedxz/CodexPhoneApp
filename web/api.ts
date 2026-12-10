import type { EventEnvelope, RpcCommand, RpcReply } from '../shared/protocol';
import { diagnosticOperation, utf8Bytes } from '../shared/diagnostics';
import { diagnostics } from './diagnostics';
import { EventCursor } from './state';

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** Only transport failures of a read can use the HTTP history fallback. */
export class LiveReadError extends Error {}
/** A dispatched write may have completed even if its reply was lost. Never replay it. */
export class LiveCommandError extends Error {}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const started = Date.now();
  const operation = diagnosticOperation(path);
  const headers = new Headers(options.headers);
  if (options.method && options.method !== 'GET') headers.set('X-Codex-Phone', '1');
  if (typeof options.body === 'string' && !headers.has('Content-Type'))
    headers.set('Content-Type', 'application/json');
  try {
    const response = await fetch(`/api/v1${path}`, {
      ...options,
      headers,
      credentials: 'same-origin',
    });
    const text = await response.text();
    let body: any = {};
    try {
      body = JSON.parse(text);
    } catch {
      // Preserve compatibility with empty error responses; only metrics enter diagnostics.
    }
    diagnostics.record({
      at: Date.now(),
      layer: 'http',
      action: 'request',
      outcome: response.ok ? 'ok' : response.status === 401 ? 'unauthorized' : 'failed',
      operation,
      durationMs: Date.now() - started,
      bytes: utf8Bytes(text),
      status: response.status,
    });
    if (!response.ok)
      throw new ApiError(
        body?.error?.message || body?.message || `请求失败（${response.status}）`,
        response.status,
      );
    return body as T;
  } catch (error) {
    if (!(error instanceof ApiError))
      diagnostics.record({
        at: Date.now(),
        layer: 'http',
        action: 'request',
        outcome: options.signal?.aborted ? 'aborted' : 'failed',
        operation,
        durationMs: Date.now() - started,
      });
    throw error;
  }
}

interface PendingCommand {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
  method: RpcCommand['method'];
  read: boolean;
  dispatched: boolean;
  started: number;
}

export class LiveClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private pending = new Map<string, PendingCommand>();
  private cursor = new EventCursor();
  private loseSocket: ((code: number) => void) | null = null;

  constructor(
    private handlers: {
      status(connected: boolean): void;
      event(envelope: EventEnvelope): void;
      resync(): void;
      unauthorized(): void;
    },
    private routePrefix = '',
  ) {}

  connect(): void {
    if (this.stopped) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;
    clearTimeout(this.retry);
    const started = Date.now();
    diagnostics.record({
      at: started,
      layer: 'websocket',
      action: 'connect',
      outcome: 'started',
      attempt: this.attempts,
    });
    const ws = new WebSocket(
      `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/v1${this.routePrefix}/ws`,
    );
    this.ws = ws;
    let disconnected = false;
    ws.onopen = () => {
      if (this.stopped || this.ws !== ws || disconnected) return;
      diagnostics.record({
        at: Date.now(),
        layer: 'websocket',
        action: 'open',
        outcome: 'ok',
        durationMs: Date.now() - started,
        attempt: this.attempts,
      });
      this.attempts = 0;
      this.handlers.status(true);
      this.handlers.resync();
    };
    ws.onmessage = ({ data }) => {
      if (this.stopped || this.ws !== ws || disconnected) return;
      const text = String(data);
      let message: EventEnvelope | RpcReply;
      try {
        message = JSON.parse(text);
      } catch {
        diagnostics.record({
          at: Date.now(),
          layer: 'websocket',
          action: 'receive',
          outcome: 'failed',
          bytes: utf8Bytes(text),
        });
        return;
      }
      if (!message || typeof message !== 'object') return;
      if ('type' in message && message.type === 'event') {
        if (
          typeof message.epoch !== 'string' ||
          !Number.isSafeInteger(message.seq) ||
          message.seq < 0 ||
          !message.event ||
          typeof message.event.type !== 'string'
        )
          return;
        const outcome = this.cursor.accept(message);
        if (outcome === 'duplicate') return;
        if (outcome === 'resync') {
          diagnostics.record({ at: Date.now(), layer: 'sync', action: 'gap', outcome: 'required' });
          this.handlers.resync();
        }
        this.handlers.event(message);
      } else if ('id' in message) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timeout);
        diagnostics.record({
          at: Date.now(),
          layer: 'websocket',
          action: 'rpc',
          outcome: message.error ? 'failed' : 'ok',
          operation: pending.method,
          durationMs: Date.now() - pending.started,
          bytes: utf8Bytes(text),
        });
        message.error
          ? pending.reject(
              message.error.code === 'OUTCOME_UNKNOWN' && !pending.read
                ? new LiveCommandError(message.error.message)
                : new Error(message.error.message),
            )
          : pending.resolve(message.result);
      }
    };
    const disconnectedSocket = (code: number) => {
      if (this.stopped || this.ws !== ws || disconnected) return;
      disconnected = true;
      diagnostics.record({
        at: Date.now(),
        layer: 'websocket',
        action: 'close',
        outcome: 'disconnected',
        closeCode: code,
      });
      this.handlers.status(false);
      this.rejectPending('disconnected');
      if (code === 4401 || code === 4001 || code === 1008) {
        this.stopped = true;
        this.handlers.unauthorized();
        return;
      }
      // Failed browser upgrades hide HTTP status; check auth without replaying writes.
      if (code === 1006)
        void api(`${this.routePrefix}/bootstrap`).catch((error) => {
          if (
            this.stopped ||
            this.ws !== ws ||
            !(error instanceof ApiError) ||
            error.status !== 401
          )
            return;
          this.stopped = true;
          clearTimeout(this.retry);
          this.handlers.unauthorized();
        });
      if (!this.stopped) {
        const attempt = ++this.attempts;
        diagnostics.record({
          at: Date.now(),
          layer: 'websocket',
          action: 'reconnect',
          outcome: 'scheduled',
          attempt,
        });
        this.retry = setTimeout(
          () => {
            if (this.ws === ws) this.ws = null;
            this.connect();
          },
          Math.min(1000 * 2 ** (attempt - 1), 15000),
        );
      }
    };
    this.loseSocket = disconnectedSocket;
    ws.onclose = (event) => disconnectedSocket(event.code);
    ws.onerror = () => {
      if (!this.stopped && this.ws === ws) {
        diagnostics.record({
          at: Date.now(),
          layer: 'websocket',
          action: 'error',
          outcome: 'failed',
        });
        disconnectedSocket(1006);
        ws.close();
      }
    };
  }

  /** Trigger immediate reconnection on foreground/network recovery without waiting for backoff. */
  reconnectNow(): void {
    if (this.stopped) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.ws = null;
    this.attempts = 0;
    this.connect();
  }

  command<T>(method: RpcCommand['method'], params: Record<string, unknown>): Promise<T> {
    const ws = this.ws;
    const read = method === 'thread.subscribe' && params.retryWrite !== true;
    if (this.stopped || !ws || ws.readyState !== WebSocket.OPEN)
      return Promise.reject(
        read
          ? new LiveReadError('实时连接尚未恢复，正在尝试读取历史。')
          : new Error('连接尚未恢复，操作未发送，请稍后再试。'),
      );
    const id =
      globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return new Promise<T>((resolve, reject) => {
      const started = Date.now();
      const timeout = setTimeout(() => {
        const item = this.pending.get(id);
        if (!item) return;
        this.pending.delete(id);
        diagnostics.record({
          at: Date.now(),
          layer: 'websocket',
          action: 'rpc',
          outcome: 'timeout',
          operation: method,
          durationMs: Date.now() - started,
        });
        reject(
          read
            ? new LiveReadError('会话同步超时，正在尝试读取历史。')
            : new LiveCommandError('响应超时，操作结果尚未确认。请核对会话后再试。'),
        );
      }, 45000);
      const pending: PendingCommand = {
        resolve: (value) => resolve(value as T),
        reject,
        timeout,
        method,
        read,
        dispatched: false,
        started,
      };
      this.pending.set(id, pending);
      try {
        const payload = JSON.stringify({ id, method, params } satisfies RpcCommand);
        ws.send(payload);
        pending.dispatched = true;
        diagnostics.record({
          at: Date.now(),
          layer: 'websocket',
          action: 'send',
          outcome: 'ok',
          operation: method,
          bytes: utf8Bytes(payload),
        });
      } catch {
        clearTimeout(timeout);
        this.pending.delete(id);
        diagnostics.record({
          at: Date.now(),
          layer: 'websocket',
          action: 'send',
          outcome: 'failed',
          operation: method,
          durationMs: Date.now() - started,
        });
        reject(
          read
            ? new LiveReadError('同步时连接中断，正在尝试读取历史。')
            : new Error('发送时连接中断，操作未发送，请稍后再试。'),
        );
        this.loseSocket?.(1006);
        ws.close();
      }
    });
  }

  private rejectPending(outcome: 'disconnected' | 'aborted'): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timeout);
      diagnostics.record({
        at: Date.now(),
        layer: 'websocket',
        action: 'rpc',
        outcome,
        operation: item.method,
        durationMs: Date.now() - item.started,
      });
      item.reject(
        outcome === 'aborted'
          ? new Error('连接已关闭。')
          : item.read
            ? new LiveReadError('实时连接中断，正在尝试读取历史。')
            : item.dispatched
              ? new LiveCommandError(
                  '连接中断，操作结果尚未确认。恢复连接后请核对会话，避免重复发送。',
                )
              : new Error('连接中断，操作未发送。'),
      );
    }
    this.pending.clear();
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.rejectPending('aborted');
    const ws = this.ws;
    this.ws = null;
    this.loseSocket = null;
    ws?.close();
  }
}
