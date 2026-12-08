import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { normalizeRateLimits } from './rate-limits.js';
import { guardianActionDetail, guardianDeniedEvent } from './guardian.js';
import { isMcpConfirmation, mcpConfirmationDetail } from './mcp-elicitation.js';
import { userMessagePreview } from './thread-preview.js';
import {
  allowedPermissionProfiles,
  normalizePermissions,
  normalizeTokenUsage,
} from './thread-metadata.js';
import type {
  Capabilities,
  ConnectionState,
  ConversationItem,
  CreateThreadInput,
  GatewayEvent,
  InputQuestion,
  ModelOption,
  PendingRequest,
  PermissionOptions,
  RequestAnswer,
  RateLimitsSnapshot,
  SendInput,
  SessionSettings,
  ThreadSnapshot,
  ThreadMetadata,
  ThreadSummary,
  WorkspaceSummary,
} from '../shared/protocol.js';

// Wire names/shapes are pinned to codex app-server 0.162.1 generated TypeScript.
// Keep that protocol behind this adapter; the browser never receives raw RPC.
type ObjectValue = Record<string, unknown>;
type RpcId = string | number;
export interface CodexSocket {
  on(event: string, listener: (...args: any[]) => void): unknown;
  send(data: string, callback?: (error?: Error) => void): unknown;
  close(): unknown;
  terminate(): unknown;
}
export interface CodexAdapterOptions {
  socketPath: string;
  /** Injectable only for protocol tests, never configurable over HTTP. */
  socketFactory?: (url: string) => CodexSocket;
  requestTimeoutMs?: number;
  reconnectDelayMs?: number;
}
export class CodexError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CodexError';
  }
}
export function normalizeThreadName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (
    !name ||
    name.length > 200 ||
    (typeof value === 'string' && /[\u0000-\u001f\u007f]/.test(value))
  )
    throw new CodexError(
      'INVALID_THREAD_NAME',
      '会话名称须为 1–200 个字符，且不能包含换行或控制字符',
    );
  return name;
}
interface Inflight {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  mutation: boolean;
}
interface Approval {
  wireId: RpcId;
  generation: string;
  request: PendingRequest;
  params: ObjectValue;
  method: string;
  responding: boolean;
}
interface LiveItem {
  item: ConversationItem;
  revision: number;
  confirmedThrough?: number;
}
interface LiveRuntime {
  status: ThreadSummary['status'];
  turnId?: string;
  revision: number;
  confirmedThrough?: number;
}
interface HistoryRead {
  promise: Promise<ObjectValue>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}
interface ItemContext {
  user?: ConversationItem;
  retryAfter?: number;
}
interface PermissionChange {
  profileId: string;
  generation: string;
  sent: boolean;
  unknown: boolean;
  confirmed: boolean;
  confirm?: (metadata: ThreadMetadata) => void;
}
interface UserPreview {
  text: string;
  stamp: string;
  revision: number;
  itemId?: string;
  turnId?: string;
  createdAt?: number;
  live?: boolean;
  liveAt?: number;
  retryAt?: number;
  at?: number;
}
interface PreviewRead {
  thread: ThreadSummary;
  stamp: string;
  generation: string;
  revision: number;
  promise: Promise<void>;
  done(): void;
}
const record = (v: unknown): ObjectValue =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as ObjectValue) : {};
const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const json = (v: unknown): string =>
  typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v, null, 2);
const status = (v: unknown): ThreadSummary['status'] =>
  ['idle', 'active', 'systemError'].includes(str(record(v).type))
    ? (record(v).type as ThreadSummary['status'])
    : 'notLoaded';
const source = (v: unknown): string =>
  typeof v === 'string' ? v : str(record(v).custom, record(v).subAgent ? 'subAgent' : 'unknown');
const rpcKey = (id: RpcId): string => `${typeof id}:${id}`;
const knownEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const readCursorPrefix = 'phone-read-v1:';
const emptyCwdCursorPrefix = 'phone-empty-cwd-v1:';
const itemTimestamp = (value: unknown): number | undefined =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 8_640_000_000_000_000
    ? value
    : undefined;
const isAcceptedUserItem = (raw: { type?: unknown; status?: unknown }): boolean =>
  raw.type === 'userMessage' || (raw.type === 'steeringUserMessage' && raw.status === 'accepted');

const asyncQuestions = (raw: ObjectValue): InputQuestion[] | undefined => {
  if (raw.delivery !== 'async' || !str(raw.id)) return undefined;
  const questions = array(raw.questions).flatMap((value, index): InputQuestion[] => {
    const question = record(value);
    if (!str(question.title).trim()) return [];
    if (
      question.options != null &&
      (!Array.isArray(question.options) ||
        question.options.some((option) => typeof option !== 'string' || !option.trim()))
    )
      return [];
    const options = array(question.options).map((label) => ({ label: label as string }));
    return [
      {
        // Desktop identifies a question by its original position, including
        // invalid/unsupported siblings that this adapter cannot render.
        id: JSON.stringify(['request_user_input_async', raw.id, index]),
        question: question.title as string,
        ...(options.length ? { options } : {}),
      },
    ];
  });
  return questions.length ? questions : undefined;
};

const asyncQuestionReply = (
  text: string,
): { text: string; answeredQuestionIds: string[] } | undefined => {
  const match =
    /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(
      text,
    );
  if (!match) return undefined;
  try {
    const answers: unknown = JSON.parse(match[1]!);
    if (!Array.isArray(answers) || !answers.length) return undefined;
    const ids = new Set<string>(),
      readable: string[] = [];
    for (const value of answers) {
      const answer = record(value);
      if (
        Object.keys(answer).length !== 3 ||
        !str(answer.questionItemId) ||
        !str(answer.question).trim() ||
        !str(answer.answer).trim()
      )
        return undefined;
      const id: unknown = JSON.parse(answer.questionItemId as string);
      if (
        !Array.isArray(id) ||
        id.length !== 3 ||
        id[0] !== 'request_user_input_async' ||
        !str(id[1]) ||
        !Number.isSafeInteger(id[2]) ||
        id[2] < 0
      )
        return undefined;
      const questionId = JSON.stringify(id);
      if (ids.has(questionId)) return undefined;
      ids.add(questionId);
      readable.push(`${answer.question}\n${answer.answer}`);
    }
    return { text: readable.join('\n\n'), answeredQuestionIds: [...ids] };
  } catch {
    return undefined;
  }
};

/** Shared-backend client: never launches an app-server or reads rollout files. */
export class CodexAdapter extends EventEmitter {
  private socket?: CodexSocket;
  private stopped = false;
  private connecting?: Promise<void>;
  private generation = '';
  private sequence = 0;
  private inflight = new Map<string, Inflight>();
  private approvals = new Map<string, Approval>();
  private settledGuardian = new Set<string>();
  private guardianApprovalSupported: boolean | undefined;
  private watched = new Set<string>();
  private resumed = new Set<string>();
  private readOnly = new Set<string>();
  private resuming = new Map<string, Promise<void>>();
  private threads = new Map<string, ThreadSummary>();
  private settings = new Map<string, SessionSettings>();
  private metadata = new Map<string, ThreadMetadata>();
  private permissionRevisions = new Map<string, number>();
  private permissionChanges = new Map<string, PermissionChange>();
  private permissionUpdatesSupported: boolean | undefined;
  private activeFlags = new Map<string, string[]>();
  private items = new Map<string, ConversationItem>();
  private itemStartedAt = new Map<string, number>();
  private itemQuestionMetadata = new Map<
    string,
    Pick<ConversationItem, 'questions' | 'answeredQuestionIds'>
  >();
  private itemContexts = new Map<string, ItemContext>();
  private contextReads = new Map<string, Promise<ConversationItem | undefined>>();
  private liveItems = new Map<string, LiveItem>();
  private liveRuntime = new Map<string, LiveRuntime>();
  private terminalTurns = new Map<string, 'interrupted' | 'failed'>();
  private snapshotSequence = 0;
  private snapshotReads = new Set<number>();
  private pendingSnapshots = new Map<string, Promise<ThreadSnapshot>>();
  private snapshotEventRevision = 0;
  private threadSnapshotVersions = new Map<string, number>();
  private pendingHistory = new Map<string, HistoryRead>();
  private revision = 0;
  private itemRevisions = new Map<string, number>();
  private threadRevisions = new Map<string, number>();
  private threadNameRevisions = new Map<string, number>();
  private renaming = new Set<string>();
  private reconnectTimer?: NodeJS.Timeout;
  private retry = 0;
  private modelCache?: { at: number; data: ModelOption[] };
  private rateLimitCache?: { at: number; data: RateLimitsSnapshot };
  private rateLimitRead?: Promise<RateLimitsSnapshot>;
  private rateLimitRevision = 0;
  private rateLimitObserved = false;
  private workspaceScans = new Map<boolean, Promise<WorkspaceSummary[]>>();
  private threadScans = new Map<boolean, Promise<ThreadSummary[]>>();
  /** Catalog removals need protection only while a paginated scan is in flight. */
  private threadScanRemovals = new Set<Set<string>>();
  private itemsListSupported: boolean | undefined;
  private userPreviews = new Map<string, UserPreview>();
  private seenPreviewUsers = new Map<string, true>();
  private previewReads = new Map<string, PreviewRead>();
  private previewQueue: string[] = [];
  private previewReaders = 0;
  private previewRevision = 0;
  private _connection: ConnectionState = {
    connected: false,
    sharedBackend: true,
    message: '尚未连接电脑 Codex 共享后端',
  };
  private _capabilities: Capabilities = { images: false, planMode: false, liveControl: false };
  constructor(private readonly options: CodexAdapterOptions) {
    super();
  }
  get connection(): ConnectionState {
    return { ...this._connection };
  }
  get capabilities(): Capabilities {
    return { ...this._capabilities };
  }
  private event(event: GatewayEvent): void {
    // A different conversation (or account quota update) cannot stale this
    // conversation's in-flight read. Its own metadata and approvals still can.
    const threadId =
      event.type === 'thread.changed'
        ? event.thread.id
        : event.type === 'request.pending'
          ? event.request.threadId
          : 'threadId' in event
            ? event.threadId
            : undefined;
    if (threadId) this.invalidateThreadSnapshot(threadId);
    else if (event.type === 'connection' || event.type === 'resync') this.snapshotEventRevision++;
    if (event.type === 'thread.changed') this.threadRevisions.set(event.thread.id, ++this.revision);
    if (event.type === 'item.updated') {
      const key = `${event.threadId}:${event.item.id}`;
      const previous = this.items.get(key);
      // Reasoning completion may omit the summary already delivered by deltas.
      // Preserve only that item's observed text; never synthesize missing history.
      const item =
        event.item.type === 'reasoning' &&
        !event.item.text.trim() &&
        previous?.type === 'reasoning' &&
        previous.turnId === event.item.turnId &&
        previous.text.trim()
          ? { ...event.item, text: previous.text }
          : event.item;
      event = { ...event, item: this.finishItem(event.threadId, item) };
      this.observeUserPreview(event.threadId, event.item, previous);
      this.itemRevisions.set(key, ++this.revision);
      this.items.set(key, { ...event.item });
      this.liveItems.set(key, { item: { ...event.item }, revision: this.revision });
    }
    if (event.type === 'item.delta') {
      const key = `${event.threadId}:${event.itemId}`;
      this.itemRevisions.set(key, ++this.revision);
      const item = this.items.get(key);
      if (item) this.liveItems.set(key, { item: { ...item }, revision: this.revision });
    }
    if (
      event.type === 'turn.completed' ||
      event.type === 'request.pending' ||
      (event.type === 'item.updated' && event.item.questions?.length)
    ) {
      const threadId = event.type === 'request.pending' ? event.request.threadId : event.threadId;
      // Global broadcasts also contain child threads absent from thread/list. Do not
      // infer parenthood from titles, input permissions, or manual-fork metadata.
      event = { ...event, notificationEligible: this.threads.get(threadId)?.isSubagent === false };
    }
    this.emit('event', event);
  }
  private invalidateThreadSnapshot(threadId: string): void {
    this.threadSnapshotVersions.set(threadId, (this.threadSnapshotVersions.get(threadId) ?? 0) + 1);
  }
  private setConnection(connected: boolean, message: string, serverVersion?: string): void {
    this._connection = {
      connected,
      message,
      sharedBackend: true,
      ...(serverVersion ? { serverVersion } : {}),
    };
    this.event({ type: 'connection', connection: this.connection });
  }

  connect(): Promise<void> {
    if (this._connection.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.stopped = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.connecting = this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }
  private async open(): Promise<void> {
    const generation = (this.generation = randomUUID());
    let socket: CodexSocket;
    try {
      if (!this.options.socketPath.startsWith('/') || this.options.socketPath.includes(':'))
        throw new Error('控制 socket 必须为不含冒号的绝对路径');
      const url = `ws+unix://${this.options.socketPath}:/`;
      socket = this.socket = this.options.socketFactory
        ? this.options.socketFactory(url)
        : new WebSocket(url, { handshakeTimeout: this.timeout, maxPayload: 32 * 1024 * 1024 });
      await new Promise<void>((resolve, reject) => {
        let opened = false;
        const timer = setTimeout(() => {
          reject(new Error('共享后端握手超时'));
          socket.terminate();
        }, this.timeout);
        socket.on('open', () => {
          opened = true;
          clearTimeout(timer);
          resolve();
        });
        socket.on('message', (data: unknown) => {
          if (generation === this.generation) this.receive(String(data));
        });
        socket.on('error', (error: Error) => {
          if (!opened) {
            clearTimeout(timer);
            reject(error);
          } else this.disconnect(generation, error.message);
        });
        socket.on('close', () => {
          clearTimeout(timer);
          if (!opened) reject(new Error('共享后端在握手时断开'));
          this.disconnect(generation, '与电脑 Codex 的连接已断开');
        });
      });
      if (generation !== this.generation || this.stopped)
        throw new CodexError('DISCONNECTED', this._connection.message);
      const result = record(
        await this.rpc(
          'initialize',
          {
            clientInfo: { name: 'codex_phone', title: 'Codex Phone', version: '0.1.0' },
            capabilities: { experimentalApi: true, requestAttestation: false },
          },
          false,
          true,
        ),
      );
      this.write({ method: 'initialized' });
      if (generation !== this.generation || this.stopped) throw new Error('连接已关闭');
      this.retry = 0;
      this._capabilities = { images: true, planMode: false, liveControl: true };
      this.setConnection(true, '已连接电脑 Codex 共享后端', str(result.userAgent));
      // Capability negotiation may fail on older builds; basic access remains usable.
      try {
        const modes = record(await this.rpc('collaborationMode/list', {}));
        this._capabilities.planMode = array(modes.data).some((m) => record(m).mode === 'plan');
      } catch {
        /* Older shared servers may not expose collaboration presets. */
      }
      if (generation !== this.generation || this.stopped)
        throw new CodexError('DISCONNECTED', '共享后端连接已断开');
      // Rejoin every watched thread so approval replay and background events
      // remain available. Reconnection does not need discarded history bodies.
      const waiting = [...this.watched];
      let index = 0;
      await Promise.all(
        Array.from({ length: Math.min(3, waiting.length) }, async () => {
          while (!this.stopped && generation === this.generation && index < waiting.length) {
            const id = waiting[index++];
            if (this.readOnly.has(id) || this.resumed.has(id)) continue;
            try {
              await this.resume(id);
            } catch {
              /* The next foreground read reports unavailable threads. */
            }
          }
        }),
      );
      if (this.stopped || generation !== this.generation) return;
      this.event({ type: 'resync' });
    } catch (error) {
      this.disconnect(
        generation,
        `无法连接电脑 Codex 共享后端：${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }
  private get timeout(): number {
    return this.options.requestTimeoutMs ?? 15_000;
  }
  private disconnect(generation: string, message: string): void {
    if (generation !== this.generation) return;
    this.generation = randomUUID();
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
    this.resumed.clear();
    this.resuming.clear();
    this.pendingSnapshots.clear();
    this.pendingHistory.clear();
    this.threadSnapshotVersions.clear();
    this.modelCache = undefined;
    this.rateLimitCache = undefined;
    this.rateLimitRead = undefined;
    this.rateLimitRevision++;
    this.itemsListSupported = undefined;
    // Live overlays belong to this socket generation. A reconnected subscriber
    // rebuilds them from fresh notifications and authoritative history.
    this.liveItems.clear();
    this.liveRuntime.clear();
    this.terminalTurns.clear();
    this.items.clear();
    this.itemContexts.clear();
    this.contextReads.clear();
    this.userPreviews.clear();
    this.seenPreviewUsers.clear();
    for (const read of this.previewReads.values()) read.done();
    this.previewReads.clear();
    this.previewQueue = [];
    this.itemRevisions.clear();
    this.threadRevisions.clear();
    this.threadNameRevisions.clear();
    for (const threadId of this.metadata.keys())
      this.event({ type: 'thread.metadata.updated', threadId, metadata: {} });
    this.metadata.clear();
    this.permissionRevisions.clear();
    this.permissionChanges.clear();
    this.permissionUpdatesSupported = undefined;
    for (const pending of this.inflight.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new CodexError(
          pending.mutation ? 'OUTCOME_UNKNOWN' : 'DISCONNECTED',
          pending.mutation
            ? '连接中断，操作结果未知。请同步会话确认结果后再操作，系统不会自动重发。'
            : message,
        ),
      );
    }
    this.inflight.clear();
    for (const { request } of this.approvals.values())
      this.event({
        type: 'request.resolved',
        requestId: request.id,
        threadId: request.threadId,
        reason: 'expired',
      });
    this.approvals.clear();
    this.settledGuardian.clear();
    this.guardianApprovalSupported = undefined;
    this._capabilities = { images: false, planMode: false, liveControl: false };
    if (this.rateLimitObserved)
      this.event({
        type: 'rateLimits.updated',
        rateLimits: { status: 'unavailable', buckets: [], message: '连接已断开，额度待刷新' },
      });
    this.setConnection(false, message);
    this.event({ type: 'resync' });
    if (!this.stopped && !this.reconnectTimer) {
      const delay = Math.min((this.options.reconnectDelayMs ?? 1_000) * 2 ** this.retry++, 30_000);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        void this.connect().catch(() => {});
      }, delay);
      this.reconnectTimer.unref();
    }
  }
  close(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.disconnect(this.generation, '网关已停止连接');
    this.watched.clear();
  }
  private write(message: unknown, callback?: (error?: Error) => void): void {
    if (!this.socket) throw new CodexError('DISCONNECTED', '电脑 Codex 未连接');
    this.socket.send(JSON.stringify(message), callback);
  }
  private rpc(
    method: string,
    params: unknown,
    mutation = false,
    initializing = false,
    timeoutMs = this.timeout,
    signal?: AbortSignal,
  ): Promise<any> {
    if (!this.socket || (!initializing && !this._connection.connected))
      return Promise.reject(new CodexError('DISCONNECTED', '电脑 Codex 未连接'));
    if (signal?.aborted) return Promise.reject(new CodexError('TIMEOUT', '历史页面读取已结束'));
    const generation = this.generation,
      id = `${generation}:${++this.sequence}`;
    let abort: (() => void) | undefined;
    const pending = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.inflight.delete(rpcKey(id));
          reject(
            new CodexError(
              mutation ? 'OUTCOME_UNKNOWN' : 'TIMEOUT',
              mutation
                ? '操作等待超时，结果未知。请同步会话确认结果；系统不会自动重发。'
                : `${method} 请求超时`,
            ),
          );
        },
        Math.min(this.timeout, timeoutMs),
      );
      this.inflight.set(rpcKey(id), { resolve, reject, timer, mutation });
      if (signal) {
        abort = () => {
          clearTimeout(timer);
          this.inflight.delete(rpcKey(id));
          reject(new CodexError('TIMEOUT', '历史页面读取已结束'));
        };
        signal.addEventListener('abort', abort, { once: true });
      }
      try {
        this.write({ id, method, params }, (error) => {
          if (error) this.disconnect(generation, error.message);
        });
      } catch (error) {
        clearTimeout(timer);
        this.inflight.delete(rpcKey(id));
        reject(error);
      }
    });
    return pending.finally(() => {
      if (abort) signal?.removeEventListener('abort', abort);
    });
  }
  private receive(raw: string): void {
    let msg: ObjectValue;
    try {
      msg = record(JSON.parse(raw));
    } catch {
      return;
    }
    const id = msg.id;
    if ((typeof id === 'string' || typeof id === 'number') && !msg.method) {
      const pending = this.inflight.get(rpcKey(id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.inflight.delete(rpcKey(id));
      if (msg.error) {
        const err = record(msg.error);
        pending.reject(
          new CodexError(
            `CODEX_${String(err.code ?? 'ERROR')}`,
            str(err.message, 'Codex 请求失败'),
          ),
        );
      } else pending.resolve(msg.result);
    } else if (typeof msg.method === 'string') {
      if (typeof id === 'string' || typeof id === 'number')
        this.receiveRequest(id, msg.method, record(msg.params));
      else this.notification(msg.method, record(msg.params));
    }
  }
  private remember(
    raw: unknown,
    readRevision = Number.POSITIVE_INFINITY,
    cache = true,
  ): ThreadSummary {
    const thread = record(raw),
      id = str(thread.id),
      before = this.threads.get(id);
    if (before && (this.threadRevisions.get(id) ?? 0) > readRevision) return before;
    const turns = array(thread.turns).map(record),
      active = turns.find((t) => t.status === 'inProgress');
    const live = this.liveRuntime.get(id),
      nextStatus = live?.status ?? status(thread.status);
    const recencyAt =
        typeof thread.recencyAt === 'number' ? itemTimestamp(thread.recencyAt * 1000) : undefined,
      lastActivityAt =
        recencyAt === undefined
          ? before?.lastActivityAt
          : Math.max(before?.lastActivityAt ?? recencyAt, recencyAt);
    const summary: ThreadSummary = {
      id,
      title: str(thread.name) || str(thread.preview).slice(0, 100) || '新会话',
      preview: '',
      cwd: str(thread.cwd),
      updatedAt: Number(thread.updatedAt ?? 0) * 1000,
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      status: nextStatus,
      ...(str(thread.model) ? { model: str(thread.model) } : {}),
      source: thread.source === undefined ? (before?.source ?? 'unknown') : source(thread.source),
      isSubagent:
        before?.isSubagent === true ||
        !!str(thread.parentThreadId).trim() ||
        thread.source === 'subAgent' ||
        Object.prototype.hasOwnProperty.call(record(thread.source), 'subAgent'),
      ...(typeof thread.canAcceptDirectInput === 'boolean'
        ? { canAcceptDirectInput: thread.canAcceptDirectInput }
        : {}),
      ...(nextStatus === 'active' && (live?.turnId || active || before?.activeTurnId)
        ? { activeTurnId: live?.turnId ?? (active ? str(active.id) : before!.activeTurnId) }
        : {}),
    };
    const preview = this.userPreviews.get(id);
    if (preview && (preview.live || preview.stamp === this.previewStamp(summary)))
      summary.preview = preview.text;
    // A late index preview must not replace metadata repaired by a complete read.
    if (!cache) return summary;
    this.threads.set(id, summary);
    this.activeFlags.set(
      id,
      array(record(thread.status).activeFlags).map((v) => str(v)),
    );
    this.settings.set(id, {
      ...this.settings.get(id),
      ...(str(thread.model) ? { model: str(thread.model) } : {}),
      ...(str(thread.reasoningEffort) ? { effort: str(thread.reasoningEffort) } : {}),
    });
    return summary;
  }
  private rememberSettings(
    id: string,
    raw: unknown,
    readRevision = Number.POSITIVE_INFINITY,
  ): void {
    const s = record(raw),
      mode = record(s.collaborationMode);
    this.settings.set(id, {
      ...this.settings.get(id),
      ...(str(s.model) ? { model: str(s.model) } : {}),
      ...(str(s.reasoningEffort ?? s.effort) ? { effort: str(s.reasoningEffort ?? s.effort) } : {}),
      ...(mode.mode === 'plan' || mode.mode === 'default' ? { mode: mode.mode } : {}),
    });
    if ((this.permissionRevisions.get(id) ?? 0) > readRevision) return;
    if (
      [
        'approvalPolicy',
        'approvalsReviewer',
        'sandbox',
        'sandboxPolicy',
        'activePermissionProfile',
      ].some((key) => key in s)
    ) {
      const previous = this.metadata.get(id) ?? {};
      const permissions = normalizePermissions(s, Date.now());
      const metadata: ThreadMetadata = {
        ...(previous.tokenUsage ? { tokenUsage: previous.tokenUsage } : {}),
        ...(permissions ? { permissions } : {}),
      };
      this.metadata.set(id, metadata);
      this.permissionRevisions.set(id, ++this.revision);
      this.event({ type: 'thread.metadata.updated', threadId: id, metadata });
      const change = this.permissionChanges.get(id);
      if (
        change?.sent &&
        change.generation === this.generation &&
        permissions?.permissionProfile?.id === change.profileId
      ) {
        change.confirmed = true;
        change.confirm?.(metadata);
        if (change.unknown) this.permissionChanges.delete(id);
      }
    }
  }
  private async threadPage(
    options: { cursor?: string; search?: string; cwd?: string; indexed?: boolean },
    limit = 40,
  ): Promise<ObjectValue> {
    return record(
      await this.rpc('thread/list', {
        limit,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        modelProviders: [],
        sourceKinds: ['cli', 'vscode', 'appServer', 'exec', 'unknown'],
        ...(options.indexed === true ? { useStateDbOnly: true } : {}),
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        ...(options.search ? { searchTerm: options.search } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      }),
    );
  }
  private previewStamp(thread: ThreadSummary): string {
    return JSON.stringify([thread.updatedAt, thread.lastActivityAt ?? null]);
  }
  private cachePreview(threadId: string, value: UserPreview): void {
    if (value.itemId) {
      const key = JSON.stringify([threadId, value.itemId]);
      this.seenPreviewUsers.delete(key);
      this.seenPreviewUsers.set(key, true);
      if (this.seenPreviewUsers.size > 8192)
        this.seenPreviewUsers.delete(this.seenPreviewUsers.keys().next().value!);
    }
    this.userPreviews.delete(threadId);
    this.userPreviews.set(threadId, { ...value, at: Date.now() });
    if (this.userPreviews.size > 4096)
      this.userPreviews.delete(this.userPreviews.keys().next().value!);
  }
  private forgetPreview(threadId: string): void {
    this.userPreviews.delete(threadId);
    const read = this.previewReads.get(threadId);
    this.previewReads.delete(threadId);
    read?.done();
    this.previewQueue = this.previewQueue.filter((id) => id !== threadId);
  }
  private previewText(item: ConversationItem): string {
    const text = item.text || (item.images?.length ? '[图片]' : '');
    return userMessagePreview(/^(?:\s*\[图片\])+\s*$/.test(text) ? '[图片]' : text);
  }
  private previewIsProtected(preview: UserPreview | undefined): boolean {
    return preview?.live === true && Date.now() - (preview.liveAt ?? 0) < 60_000;
  }
  private observeUserPreview(
    threadId: string,
    item: ConversationItem,
    previous?: ConversationItem,
  ): void {
    if (!isAcceptedUserItem(item)) return;
    const before = this.userPreviews.get(threadId);
    // Completion replays must not promote an older, already accepted user item
    // above a more recent steering message in the same turn.
    if (
      before &&
      before.itemId !== item.id &&
      ((previous && isAcceptedUserItem(previous)) ||
        this.seenPreviewUsers.has(JSON.stringify([threadId, item.id])))
    )
      return;
    if (
      before?.createdAt !== undefined &&
      item.createdAt !== undefined &&
      item.createdAt < before.createdAt
    )
      return;
    const thread = this.threads.get(threadId);
    const text = this.previewText(item);
    this.cachePreview(threadId, {
      text,
      itemId: item.id,
      turnId: item.turnId,
      ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
      stamp: thread ? this.previewStamp(thread) : '',
      revision: ++this.previewRevision,
      live: true,
      // Completion replays and retry reads must not renew the protection. An
      // external continuation can compact the anchor out of persisted history.
      liveAt: before?.itemId === item.id ? (before.liveAt ?? Date.now()) : Date.now(),
    });
    if (thread && thread.preview !== text) {
      thread.preview = text;
      this.event({ type: 'thread.changed', thread: { ...thread } });
    }
  }
  private async hydratePreviews(threads: ThreadSummary[]): Promise<void> {
    const pending = threads.slice(0, 40).map((thread) => this.queuePreview(thread));
    // Fast local history reads can fill the first response. Slow remote history
    // never delays navigation; its confirmed result is sent as thread.changed.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 100);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    for (const thread of threads) {
      const cached = this.userPreviews.get(thread.id);
      if (cached && (cached.live || cached.stamp === this.previewStamp(thread)))
        thread.preview = cached.text;
    }
  }
  private queuePreview(thread: ThreadSummary): Promise<void> {
    const stamp = this.previewStamp(thread),
      cached = this.userPreviews.get(thread.id);
    if (
      cached &&
      cached.stamp === stamp &&
      (cached.retryAt !== undefined
        ? cached.retryAt > Date.now()
        : Date.now() - ((cached.live ? cached.liveAt : cached.at) ?? 0) < 60_000)
    )
      return Promise.resolve();
    const existing = this.previewReads.get(thread.id);
    if (existing?.stamp === stamp && existing.generation === this.generation)
      return existing.promise;
    if (existing) existing.done();
    let done!: () => void;
    const promise = new Promise<void>((resolve) => {
      done = resolve;
    });
    const read: PreviewRead = {
      thread: { ...thread },
      stamp,
      generation: this.generation,
      revision: this.previewRevision,
      promise,
      done,
    };
    this.previewReads.set(thread.id, read);
    this.previewQueue = this.previewQueue.filter((id) => id !== thread.id);
    this.previewQueue.push(thread.id);
    // Rapid scrolling cannot enqueue an unbounded copy of the account history.
    while (this.previewQueue.length > 128) {
      const id = this.previewQueue.shift()!;
      const discarded = this.previewReads.get(id);
      if (discarded) {
        this.previewReads.delete(id);
        discarded.done();
      }
    }
    this.drainPreviews();
    return promise;
  }
  private drainPreviews(): void {
    while (this.previewReaders < 2 && this.previewQueue.length && this._connection.connected) {
      const id = this.previewQueue.shift()!,
        read = this.previewReads.get(id);
      if (!read) continue;
      this.previewReaders++;
      void this.readPreview(id, read).finally(() => {
        this.previewReaders--;
        if (this.previewReads.get(id) === read) this.previewReads.delete(id);
        read.done();
        this.drainPreviews();
      });
    }
  }
  private async readPreview(threadId: string, read: PreviewRead): Promise<void> {
    const deadline = Date.now() + 3000,
      seen = new Set<string>(),
      cursors = new Set<string>();
    let cursor: string | undefined,
      bytes = 0;
    let candidate: ConversationItem | undefined;
    let complete = false;
    try {
      for (let count = 0; count < 16 && Date.now() < deadline; count++) {
        let page: ObjectValue;
        try {
          page = await this.historyPage(threadId, cursor, deadline, 1);
        } catch (error) {
          // A list preview must never fall back to an unbounded full-thread
          // read. User-initiated snapshots can still reuse their full fallback.
          if (!cursor && this.isUnmaterialized(threadId, error)) {
            complete = true;
            page = { data: [], nextCursor: null };
          } else throw error;
        }
        if (read.generation !== this.generation || this.previewReads.get(threadId) !== read) return;
        bytes += Buffer.byteLength(JSON.stringify(page));
        if (bytes > 8 * 1024 * 1024) break;
        for (const value of array(page.data)) {
          const entry = record(value),
            raw = record(entry.item),
            id = str(raw.id);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          if (!candidate && isAcceptedUserItem(raw)) candidate = this.historyItem(entry);
        }
        const current = this.userPreviews.get(threadId);
        // An index can lag a just-accepted message. A different candidate is
        // newer only if this descending history also contains that live anchor.
        if (
          candidate &&
          (!this.previewIsProtected(current) ||
            current?.itemId === candidate.id ||
            seen.has(current?.itemId ?? ''))
        ) {
          complete = true;
          break;
        }
        if (page.nextCursor == null) {
          complete = true;
          break;
        }
        if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor)) break;
        cursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }
    } catch {
      /* Optional previews never turn a readable directory into a failed list. */
    }
    if (read.generation !== this.generation || this.previewReads.get(threadId) !== read) return;
    const before = this.userPreviews.get(threadId);
    if ((before?.revision ?? 0) > read.revision) return;
    if (
      before &&
      (!complete ||
        (this.previewIsProtected(before) &&
          (!candidate || (candidate.id !== before.itemId && !seen.has(before.itemId ?? '')))))
    ) {
      this.cachePreview(threadId, { ...before, stamp: read.stamp, retryAt: Date.now() + 30_000 });
      const thread = this.threads.get(threadId) ?? read.thread;
      if (thread.preview !== before.text) {
        thread.preview = before.text;
        this.event({ type: 'thread.changed', thread: { ...thread } });
      }
      return;
    }
    const text = complete ? (candidate ? this.previewText(candidate) : '') : '';
    this.cachePreview(threadId, {
      text,
      stamp: read.stamp,
      revision: ++this.previewRevision,
      ...(candidate && complete
        ? { itemId: candidate.id, turnId: candidate.turnId, createdAt: candidate.createdAt }
        : {}),
      ...(!complete ? { retryAt: Date.now() + 30_000 } : {}),
    });
    const thread = this.threads.get(threadId) ?? read.thread;
    if (thread.preview !== text) {
      thread.preview = text;
      this.event({ type: 'thread.changed', thread: { ...thread } });
    }
  }
  async listThreads(
    options: {
      cursor?: string;
      search?: string;
      cwd?: string;
      indexed?: boolean;
      /** Internal health checks must not read conversation bodies. */
      includePreviews?: boolean;
    } = {},
  ): Promise<{ data: ThreadSummary[]; nextCursor: string | null }> {
    if (options.cwd === '') return this.listEmptyCwdThreads(options);
    if (options.cursor?.startsWith(emptyCwdCursorPrefix))
      throw new CodexError('INVALID_CURSOR', '工作路径已改变，请重新加载会话列表');
    const revision = this.revision;
    const r = await this.threadPage(options);
    const data = array(r.data)
      .map((t) => this.remember(t, revision, options.indexed !== true))
      .filter((t) => options.cwd === undefined || t.cwd === options.cwd);
    if (options.includePreviews !== false) await this.hydratePreviews(data);
    return {
      data,
      nextCursor: typeof r.nextCursor === 'string' ? r.nextCursor : null,
    };
  }
  private async listEmptyCwdThreads(options: {
    cursor?: string;
    search?: string;
    indexed?: boolean;
    includePreviews?: boolean;
  }): Promise<{
    data: ThreadSummary[];
    nextCursor: string | null;
  }> {
    const search = options.search ?? '';
    const indexed = options.indexed === true;
    let before: { id: string; updatedAt: number } | undefined;
    if (options.cursor) {
      try {
        if (!options.cursor.startsWith(emptyCwdCursorPrefix)) throw new Error();
        const encoded = options.cursor.slice(emptyCwdCursorPrefix.length);
        const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
        if (Buffer.from(decoded).toString('base64url') !== encoded) throw new Error();
        const value = record(JSON.parse(decoded));
        if (
          value.search !== search ||
          (value.indexed === true) !== indexed ||
          typeof value.id !== 'string' ||
          !value.id ||
          typeof value.updatedAt !== 'number' ||
          !Number.isFinite(value.updatedAt)
        )
          throw new Error();
        before = { id: value.id, updatedAt: value.updatedAt };
      } catch {
        throw new CodexError('INVALID_CURSOR', '工作路径或搜索条件已改变，请重新加载会话列表');
      }
    }
    // The shared server resolves cwd:'' to the user's home directory. Select
    // genuinely missing paths ourselves rather than exposing those home threads.
    const threads = (await this.allThreads(indexed))
      .filter(
        (thread) =>
          thread.cwd === '' &&
          thread.title.toLowerCase().includes(search.toLowerCase()) &&
          (!before ||
            thread.updatedAt < before.updatedAt ||
            (thread.updatedAt === before.updatedAt && thread.id > before.id)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const data = threads.slice(0, 40),
      last = data.at(-1);
    if (options.includePreviews !== false) await this.hydratePreviews(data);
    return {
      data,
      nextCursor:
        threads.length > data.length && last
          ? emptyCwdCursorPrefix +
            Buffer.from(
              JSON.stringify({
                search,
                ...(indexed ? { indexed: true } : {}),
                id: last.id,
                updatedAt: last.updatedAt,
              }),
            ).toString('base64url')
          : null,
    };
  }
  listWorkspaces(indexed = false): Promise<WorkspaceSummary[]> {
    const current = this.workspaceScans.get(indexed);
    if (current) return current;
    const scan = this.scanWorkspaces(indexed).finally(() => {
      if (this.workspaceScans.get(indexed) === scan) this.workspaceScans.delete(indexed);
    });
    this.workspaceScans.set(indexed, scan);
    return scan;
  }
  private async scanWorkspaces(indexed: boolean): Promise<WorkspaceSummary[]> {
    const workspaces = new Map<string, WorkspaceSummary>();
    for (const thread of await this.allThreads(indexed)) {
      const workspace = workspaces.get(thread.cwd) ?? {
        cwd: thread.cwd,
        threadCount: 0,
        activeCount: 0,
        updatedAt: 0,
        visibilityThreads: [],
      };
      workspace.threadCount++;
      if (thread.status === 'active') workspace.activeCount++;
      workspace.updatedAt = Math.max(workspace.updatedAt, thread.updatedAt);
      workspace.visibilityThreads!.push({
        id: thread.id,
        status: thread.status,
        updatedAt: thread.updatedAt,
        ...(thread.activeTurnId ? { activeTurnId: thread.activeTurnId } : {}),
        ...(thread.lastActivityAt !== undefined ? { lastActivityAt: thread.lastActivityAt } : {}),
      });
      workspaces.set(thread.cwd, workspace);
    }
    return [...workspaces.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt || (a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0),
    );
  }
  /** The RPC runs on this adapter's backend; never inspect remote paths on the gateway host. */
  async workspaceDirectory(path: string): Promise<boolean> {
    const metadata = record(await this.rpc('fs/getMetadata', { path }));
    if (typeof metadata.isDirectory !== 'boolean')
      throw new CodexError('INVALID_WORKSPACE_METADATA', '无法确认工作区路径是否为目录');
    return metadata.isDirectory;
  }
  private allThreads(indexed: boolean): Promise<ThreadSummary[]> {
    const current = this.threadScans.get(indexed);
    if (current) return current;
    const scan = this.scanThreads(indexed).finally(() => {
      if (this.threadScans.get(indexed) === scan) this.threadScans.delete(indexed);
    });
    this.threadScans.set(indexed, scan);
    return scan;
  }
  private async scanThreads(indexed: boolean): Promise<ThreadSummary[]> {
    const revision = this.revision;
    const threads = new Map<string, ObjectValue>();
    const cursors = new Set<string>();
    const removals = new Set<string>();
    this.threadScanRemovals.add(removals);
    let cursor: string | undefined;
    try {
      do {
        // Only explicit previews skip metadata repair. The default still includes
        // older sessions missing from the index, without reading Codex's files.
        const page = await this.threadPage({ cursor, indexed }, 200);
        for (const raw of array(page.data)) {
          const thread = record(raw),
            id = str(thread.id),
            before = threads.get(id);
          if (!before || Number(thread.updatedAt ?? 0) >= Number(before.updatedAt ?? 0))
            threads.set(id, thread);
        }
        cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
        if (cursor !== undefined) {
          if (cursors.has(cursor))
            throw new CodexError(
              'INVALID_PAGINATION',
              'Codex 会话列表返回重复分页游标，无法完整读取工作路径',
            );
          cursors.add(cursor);
        }
      } while (cursor !== undefined);
      // A new or revived thread can move ahead of the first page while later
      // pages are read. Include live membership as well as overlaying seen IDs.
      const result = new Map<string, ThreadSummary>();
      for (const [id, raw] of threads)
        if (!removals.has(id)) result.set(id, this.remember(raw, revision, !indexed));
      for (const [id, thread] of this.threads)
        if (!removals.has(id) && (this.threadRevisions.get(id) ?? 0) > revision)
          result.set(id, thread);
      return [...result.values()];
    } finally {
      // Discard stale reads or status notifications that arrived after removal.
      for (const id of removals) {
        this.forgetPreview(id);
        this.threads.delete(id);
        this.threadRevisions.delete(id);
        this.threadNameRevisions.delete(id);
        this.liveRuntime.delete(id);
      }
      this.threadScanRemovals.delete(removals);
    }
  }
  async snapshot(threadId: string, cursor?: string): Promise<ThreadSnapshot> {
    const key = JSON.stringify([
      this.generation,
      this.snapshotEventRevision,
      this.threadSnapshotVersions.get(threadId) ?? 0,
      threadId,
      cursor ?? null,
    ]);
    const existing = this.pendingSnapshots.get(key);
    if (existing) return existing;
    const readId = ++this.snapshotSequence;
    this.snapshotReads.add(readId);
    const pending = this.readSnapshot(threadId, cursor).finally(() => {
      if (this.pendingSnapshots.get(key) === pending) this.pendingSnapshots.delete(key);
      this.snapshotReads.delete(readId);
      // Every read already in flight when history catches up may still return
      // stale data, regardless of request order. Keep its overlay until all
      // those reads finish; later reads need not delay release.
      const oldest = this.snapshotReads.size ? Math.min(...this.snapshotReads) : Infinity;
      for (const [key, live] of this.liveItems)
        if (live.confirmedThrough !== undefined && live.confirmedThrough < oldest)
          this.liveItems.delete(key);
      for (const [key, live] of this.liveRuntime)
        if (live.confirmedThrough !== undefined && live.confirmedThrough < oldest)
          this.liveRuntime.delete(key);
    });
    this.pendingSnapshots.set(key, pending);
    return pending;
  }
  private async readSnapshot(
    threadId: string,
    cursor: string | undefined,
  ): Promise<ThreadSnapshot> {
    const revision = this.revision,
      previewRevision = this.previewRevision,
      generation = this.generation;
    let readResult: PromiseSettledResult<unknown>,
      pageResult: PromiseSettledResult<unknown>,
      runtimeResult: PromiseSettledResult<unknown>;
    if (cursor?.startsWith(readCursorPrefix)) {
      const read = record(await this.rpc('thread/read', { threadId, includeTurns: true }));
      const turns = this.fullTurns(read.thread);
      readResult = { status: 'fulfilled', value: read };
      pageResult = { status: 'fulfilled', value: this.fullHistoryPage(turns, cursor) };
      runtimeResult = { status: 'fulfilled', value: { data: turns.slice(-1) } };
    } else {
      [readResult, pageResult, runtimeResult] = await Promise.allSettled([
        this.rpc('thread/read', { threadId, includeTurns: false }),
        this.historyPage(threadId, cursor),
        this.rpc('thread/turns/list', {
          threadId,
          limit: 1,
          sortDirection: 'desc',
          itemsView: 'summary',
        }),
      ]);
      if (
        readResult.status === 'fulfilled' &&
        [pageResult, runtimeResult].some(
          (r) => r.status === 'rejected' && this.isTurnListUnavailable(r.reason),
        )
      ) {
        // The shared server can briefly reject list_turns while persisting a
        // newly started turn. Read actual full history for this snapshot only;
        // the next snapshot tries native pagination again.
        const read = record(await this.rpc('thread/read', { threadId, includeTurns: true }));
        const turns = this.fullTurns(read.thread);
        readResult = { status: 'fulfilled', value: read };
        if (pageResult.status === 'rejected' && this.isTurnListUnavailable(pageResult.reason))
          pageResult = { status: 'fulfilled', value: this.fullHistoryPage(turns, cursor) };
        if (runtimeResult.status === 'rejected' && this.isTurnListUnavailable(runtimeResult.reason))
          runtimeResult = { status: 'fulfilled', value: { data: turns.slice(-1) } };
      }
    }
    if (readResult.status === 'rejected') throw readResult.reason;
    const thread = this.remember(record(readResult.value).thread, revision);
    const historyResult = (result: PromiseSettledResult<unknown>): ObjectValue => {
      if (result.status === 'fulfilled') return record(result.value);
      // A new live thread has no persisted history until its first message.
      // Require both the exact backend condition and fresh idle metadata.
      if (!cursor && thread.status === 'idle' && this.isUnmaterialized(threadId, result.reason))
        return { data: [], nextCursor: null };
      throw result.reason;
    };
    const page = historyResult(pageResult),
      runtime = historyResult(runtimeResult);
    // Both lookups depend only on the history page. Keep their independent
    // bounds and consistency guards without making one wait for the other.
    const [contextUser, olderLiveIds] = await Promise.all([
      this.contextUser(threadId, page),
      cursor
        ? Promise.resolve(new Set<string>())
        : this.findOlderLiveItems(threadId, page, revision, generation),
    ]);
    if (generation !== this.generation)
      throw new CodexError('DISCONNECTED', '读取会话时后端连接已变化，请重新同步');
    const latest = array(record(runtime).data).map(record)[0];
    if (latest) this.rememberTerminalTurn(threadId, str(latest.id), latest.status);
    const liveRuntime = this.liveRuntime.get(threadId);
    if (liveRuntime) {
      const sameTurn = !liveRuntime.turnId || liveRuntime.turnId === latest?.id;
      const caughtUp =
        liveRuntime.status === 'active'
          ? latest?.status === 'inProgress'
          : liveRuntime.status === 'idle'
            ? latest && ['completed', 'interrupted', 'failed'].includes(str(latest.status))
            : status(record(record(readResult.value).thread).status) === liveRuntime.status;
      // Metadata and turn pages are separate backend reads. Both must catch
      // up before dropping state protection; either may still lag the other.
      const metadataCaughtUp =
        status(record(record(readResult.value).thread).status) === liveRuntime.status;
      if (sameTurn && caughtUp && metadataCaughtUp && liveRuntime.revision <= revision)
        liveRuntime.confirmedThrough ??= this.snapshotSequence;
      thread.status = liveRuntime.status;
      if (liveRuntime.status === 'active' && liveRuntime.turnId)
        thread.activeTurnId = liveRuntime.turnId;
      else if (liveRuntime.status !== 'active') delete thread.activeTurnId;
    } else if (
      latest?.status === 'inProgress' &&
      thread.status === 'active' &&
      (this.threadRevisions.get(threadId) ?? 0) <= revision
    )
      thread.activeTurnId = str(latest.id);
    const items = array(record(page).data)
      .map((entry) => {
        const e = record(entry);
        this.rememberTerminalTurn(threadId, str(e.turnId), e.turnStatus);
        const item = this.finishItem(threadId, this.historyItem(e)),
          key = `${threadId}:${item.id}`;
        const live = this.liveItems.get(key);
        if (live) {
          if (live.revision <= revision && this.historyCoversLive(item, live.item)) {
            // A persisted item may be even further ahead than the last event.
            // Raise the protected value, including its confirmation boundary,
            // so another in-flight response cannot shorten it again.
            if (!this.historyCoversLive(live.item, item) || live.confirmedThrough === undefined)
              live.confirmedThrough = this.snapshotSequence;
            live.item = { ...item };
          } else return { ...live.item };
        }
        // A read issued before a live delta must not roll back that delta.
        if ((this.itemRevisions.get(key) ?? 0) > revision) return { ...this.items.get(key)! };
        this.items.set(key, item);
        return item;
      })
      .reverse();
    if (!cursor) {
      if (latest?.status === 'failed' || latest?.status === 'interrupted') {
        const outcome = this.turnOutcome(latest),
          key = `${threadId}:${outcome.id}`;
        const live = this.liveItems.get(key);
        if (live && live.revision <= revision && this.historyCoversLive(outcome, live.item))
          live.confirmedThrough ??= this.snapshotSequence;
        items.push(
          live && (live.revision > revision || !this.historyCoversLive(outcome, live.item))
            ? { ...live.item }
            : outcome,
        );
      }
      const visibleTurns = new Set(items.map((i) => i.turnId));
      const ids = new Set(items.map((i) => i.id));
      // Only notifications create this overlay; cached older history pages
      // must never leak into the newest page. Keep missing live items only in
      // this page's turns (or when the backend has no older hidden page).
      for (const [key, live] of this.liveItems)
        if (
          key.startsWith(`${threadId}:`) &&
          !ids.has(live.item.id) &&
          !olderLiveIds.has(live.item.id) &&
          (page.nextCursor == null ||
            visibleTurns.has(live.item.turnId) ||
            live.item.turnId === thread.activeTurnId ||
            live.item.turnId === latest?.id)
        ) {
          items.push({ ...live.item });
          ids.add(live.item.id);
        }
      for (const [key, item] of this.items)
        if (
          key.startsWith(`${threadId}:`) &&
          !ids.has(item.id) &&
          !olderLiveIds.has(item.id) &&
          ((this.itemRevisions.get(key) ?? 0) > revision ||
            (item.id.startsWith('outcome:') && visibleTurns.has(item.turnId)))
        ) {
          items.push({ ...item });
          ids.add(item.id);
        }
    }
    if (!cursor) {
      const candidate =
        [...items].reverse().find((item) => isAcceptedUserItem(item)) ?? contextUser;
      const before = this.userPreviews.get(threadId);
      if (
        (candidate !== undefined || page.nextCursor == null) &&
        (before?.revision ?? 0) <= previewRevision &&
        (!this.previewIsProtected(before) ||
          candidate?.id === before?.itemId ||
          items.some((item) => item.id === before?.itemId))
      ) {
        const text = candidate ? this.previewText(candidate) : '';
        this.cachePreview(threadId, {
          text,
          stamp: this.previewStamp(thread),
          revision: ++this.previewRevision,
          ...(candidate
            ? { itemId: candidate.id, turnId: candidate.turnId, createdAt: candidate.createdAt }
            : {}),
          ...(!candidate && page.nextCursor != null ? { retryAt: Date.now() + 30_000 } : {}),
        });
        if (thread.preview !== text) {
          thread.preview = text;
          this.event({ type: 'thread.changed', thread: { ...thread } });
        }
      }
    }
    const readOnly = this.readOnly.has(threadId);
    const pendingRequests = readOnly
      ? []
      : [...this.approvals.values()]
          .filter((a) => a.request.threadId === threadId)
          .map((a) => a.request);
    const waiting = this.activeFlags.get(threadId)?.length;
    return {
      thread: this.threads.get(threadId)!,
      items: items.map((item) => this.finishItem(threadId, item)),
      ...(contextUser ? { contextUser } : {}),
      nextCursor:
        typeof record(page).nextCursor === 'string' ? (record(page).nextCursor as string) : null,
      pendingRequests,
      metadata: this.metadata.get(threadId) ?? {},
      settings: this.settings.get(threadId),
      ...(readOnly ? { readOnly: true } : {}),
      ...(!readOnly && waiting && !pendingRequests.length
        ? {
            warning:
              '电脑会话正在等待审批或用户回答，但共享后端尚未向此连接转发请求。请在电脑端处理；网关不会推测或自动批准。',
          }
        : {}),
    };
  }
  private historyCoversLive(history: ConversationItem, live: ConversationItem): boolean {
    const statusCaughtUp =
      history.status === live.status ||
      (live.status === 'inProgress' &&
        ['completed', 'failed', 'declined', 'interrupted'].includes(history.status ?? ''));
    return (
      history.id === live.id &&
      history.turnId === live.turnId &&
      history.type === live.type &&
      history.role === live.role &&
      statusCaughtUp &&
      history.text.startsWith(live.text) &&
      JSON.stringify(history.images) === JSON.stringify(live.images)
    );
  }
  private async findOlderLiveItems(
    threadId: string,
    newest: ObjectValue,
    revision: number,
    generation: string,
  ): Promise<Set<string>> {
    const olderIds = new Set<string>();
    let cursor = typeof newest.nextCursor === 'string' ? newest.nextCursor : undefined;
    if (!cursor || cursor.startsWith(readCursorPrefix)) return olderIds;
    const visible = array(newest.data).map(record);
    const visibleIds = new Set(visible.map((entry) => str(record(entry.item).id)));
    const turns = new Set(visible.map((entry) => str(entry.turnId)));
    const candidates = new Set(
      [...this.liveItems.entries()]
        .filter(
          ([key, live]) =>
            key.startsWith(`${threadId}:`) &&
            !visibleIds.has(live.item.id) &&
            turns.has(live.item.turnId),
        )
        .map(([, live]) => live.item.id),
    );
    // A long turn can advance past an entire page while no phone is reading.
    // Its earlier notifications are not unpersisted tail items. Locate them in
    // authoritative older pages before appending the remaining live tail.
    const deadline = Date.now() + 3000,
      cursors = new Set<string>();
    let bytes = 0;
    try {
      for (
        let count = 0;
        candidates.size && cursor && count < 16 && Date.now() < deadline;
        count++
      ) {
        if (cursors.has(cursor)) break;
        cursors.add(cursor);
        const page = await this.historyPage(threadId, cursor, deadline);
        if (generation !== this.generation) return olderIds;
        bytes += Buffer.byteLength(JSON.stringify(page));
        if (bytes > 8 * 1024 * 1024) break;
        for (const entry of array(page.data).map(record)) {
          const raw = record(entry.item),
            id = str(raw.id);
          if (!candidates.delete(id)) continue;
          olderIds.add(id);
          const live = this.liveItems.get(`${threadId}:${id}`);
          const item = this.finishItem(threadId, this.historyItem(entry));
          if (live && live.revision <= revision && this.historyCoversLive(item, live.item)) {
            live.item = { ...item };
            live.confirmedThrough ??= this.snapshotSequence;
          }
        }
        cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
      }
    } catch {
      // An unavailable older page must not discard an unconfirmed live item.
    }
    return olderIds;
  }
  private contextKey(threadId: string, itemId: string): string {
    return JSON.stringify([threadId, itemId]);
  }
  private rememberContext(key: string, context: ItemContext): void {
    this.itemContexts.delete(key);
    this.itemContexts.set(key, context);
    if (this.itemContexts.size > 8192)
      this.itemContexts.delete(this.itemContexts.keys().next().value!);
  }
  private async contextUser(
    threadId: string,
    page: ObjectValue,
  ): Promise<ConversationItem | undefined> {
    const oldest = array(page.data).map(record).at(-1);
    if (!oldest || isAcceptedUserItem(record(oldest.item))) return undefined;
    const itemId = str(record(oldest.item).id);
    if (!itemId) return undefined;
    const key = this.contextKey(threadId, itemId),
      cached = this.itemContexts.get(key);
    if (cached && (cached.retryAfter === undefined || cached.retryAfter > Date.now()))
      return cached.user && this.finishItem(threadId, cached.user);
    // Full-read fallback already has the earlier entries; do not fetch them again.
    if ('contextEntry' in page) {
      const entry = record(page.contextEntry),
        user = isAcceptedUserItem(record(entry.item))
          ? this.finishItem(threadId, this.historyItem(entry))
          : undefined;
      this.rememberContext(key, { user });
      return user;
    }
    if (typeof page.nextCursor !== 'string') {
      this.rememberContext(key, {});
      return undefined;
    }
    const existing = this.contextReads.get(key);
    if (existing) return existing;
    const generation = this.generation;
    const pending = this.scanContext(threadId, oldest, page.nextCursor, generation).finally(() => {
      if (this.contextReads.get(key) === pending) this.contextReads.delete(key);
    });
    this.contextReads.set(key, pending);
    return pending;
  }
  private async scanContext(
    threadId: string,
    oldest: ObjectValue,
    cursor: string,
    generation: string,
  ): Promise<ConversationItem | undefined> {
    const deadline = Date.now() + 3000,
      anchors = new Set([str(record(oldest.item).id)]),
      cursors = new Set<string>();
    let next: string | undefined = cursor,
      bytes = 0;
    try {
      for (let pages = 0; next !== undefined && pages < 16 && Date.now() < deadline; pages++) {
        if (cursors.has(next)) break;
        cursors.add(next);
        const page = await this.historyPage(threadId, next, deadline);
        if (generation !== this.generation) return undefined;
        bytes += Buffer.byteLength(JSON.stringify(page));
        if (bytes > 8 * 1024 * 1024) break;
        for (const value of array(page.data)) {
          const entry = record(value),
            raw = record(entry.item),
            id = str(raw.id);
          // Native cursors exclude their anchor. Repeated items make the
          // predecessor ambiguous, so avoid assigning a misleading question.
          if (!id || anchors.has(id)) throw new Error('Context pagination repeated an item');
          if (isAcceptedUserItem(raw)) {
            const user = this.finishItem(threadId, this.historyItem(entry));
            for (const anchor of anchors)
              this.rememberContext(this.contextKey(threadId, anchor), { user });
            return user;
          }
          const known = this.itemContexts.get(this.contextKey(threadId, id));
          if (known && known.retryAfter === undefined) {
            const user = known.user && this.finishItem(threadId, known.user);
            for (const anchor of anchors)
              this.rememberContext(this.contextKey(threadId, anchor), { user });
            return user;
          }
          anchors.add(id);
        }
        next = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
      }
      if (next === undefined) {
        for (const anchor of anchors) this.rememberContext(this.contextKey(threadId, anchor), {});
        return undefined;
      }
    } catch {
      // Context is optional. History remains usable when an older page fails.
    }
    if (generation === this.generation)
      this.rememberContext(this.contextKey(threadId, str(record(oldest.item).id)), {
        retryAfter: Date.now() + 30_000,
      });
    return undefined;
  }
  private noteRuntime(threadId: string, state: ThreadSummary['status'], turnId?: string): void {
    this.invalidateThreadSnapshot(threadId);
    this.liveRuntime.set(threadId, {
      status: state,
      ...(turnId ? { turnId } : {}),
      revision: ++this.revision,
    });
  }
  private rememberTerminalTurn(threadId: string, turnId: string, turnStatus: unknown): void {
    if (turnStatus === 'interrupted' || turnStatus === 'failed')
      this.terminalTurns.set(`${threadId}:${turnId}`, turnStatus);
  }
  private finishItem(threadId: string, item: ConversationItem): ConversationItem {
    // Start timestamps are immutable message metadata, not live text overlays.
    // Completion events and legacy history may omit them, including on reconnect.
    const key = `${threadId}:${item.turnId}:${item.id}`;
    const createdAt = item.createdAt ?? this.itemStartedAt.get(key);
    if (createdAt !== undefined) {
      this.itemStartedAt.delete(key);
      this.itemStartedAt.set(key, createdAt);
      if (this.itemStartedAt.size > 8192)
        this.itemStartedAt.delete(this.itemStartedAt.keys().next().value!);
      if (item.createdAt === undefined) item = { ...item, createdAt };
    }
    // Questions and accepted answers are immutable item metadata too. Some
    // completion/history payloads omit them; retain observed fields without
    // carrying accepted-answer state into a pending or rejected steering item.
    const knownQuestions = this.itemQuestionMetadata.get(key);
    const questions =
      item.type === 'agentMessage' ? (item.questions ?? knownQuestions?.questions) : undefined;
    const answeredQuestionIds =
      item.type === 'userMessage' ||
      (item.type === 'steeringUserMessage' && item.status === 'accepted')
        ? (item.answeredQuestionIds ?? knownQuestions?.answeredQuestionIds)
        : undefined;
    if (questions || answeredQuestionIds) {
      this.itemQuestionMetadata.delete(key);
      this.itemQuestionMetadata.set(key, {
        ...(questions ? { questions } : {}),
        ...(answeredQuestionIds ? { answeredQuestionIds } : {}),
      });
      if (this.itemQuestionMetadata.size > 8192)
        this.itemQuestionMetadata.delete(this.itemQuestionMetadata.keys().next().value!);
      item = {
        ...item,
        ...(questions ? { questions } : {}),
        ...(answeredQuestionIds ? { answeredQuestionIds } : {}),
      };
    }
    const terminal = this.terminalTurns.get(`${threadId}:${item.turnId}`);
    // A terminated parent cannot still have a running child. Preserve items
    // that already report their own completed/failed result and all output.
    return terminal && item.status === 'inProgress' ? { ...item, status: terminal } : item;
  }
  private isUnmaterialized(threadId: string, error: unknown): boolean {
    return (
      error instanceof CodexError &&
      error.code === 'CODEX_-32600' &&
      error.message ===
        `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`
    );
  }
  private isTurnListUnavailable(error: unknown): boolean {
    return (
      error instanceof CodexError &&
      error.code === 'CODEX_-32601' &&
      error.message === 'list_turns is not supported yet'
    );
  }
  private isActiveWriter(threadId: string, error: unknown): boolean {
    return (
      error instanceof CodexError &&
      error.code === 'CODEX_-32600' &&
      error.message === `thread ${threadId} already has an active writer`
    );
  }
  private assertWritable(threadId: string): void {
    if (this.readOnly.has(threadId))
      throw new CodexError(
        'THREAD_READ_ONLY',
        '此会话正在被其他 Codex 实例占用，当前为只读。请在原实例操作，或释放会话后重试连接。',
      );
  }
  private fullTurns(raw: unknown): ObjectValue[] {
    const thread = record(raw);
    if (!Array.isArray(thread.turns))
      throw new CodexError('INCOMPLETE_HISTORY', '后端没有提供完整轮次内容，无法可靠显示历史');
    return thread.turns.map((value) => {
      const turn = record(value);
      if (!Array.isArray(turn.items) || (turn.itemsView !== undefined && turn.itemsView !== 'full'))
        throw new CodexError('INCOMPLETE_HISTORY', '后端没有提供完整轮次内容，无法可靠显示历史');
      return turn;
    });
  }
  private fullHistoryPage(turns: ObjectValue[], cursor?: string): ObjectValue {
    const entries = turns.flatMap((turn) =>
      array(turn.items).map((item) => ({ turnId: str(turn.id), turnStatus: turn.status, item })),
    );
    let end = entries.length;
    if (cursor) {
      if (!cursor.startsWith(readCursorPrefix))
        throw new CodexError(
          'HISTORY_CURSOR_CHANGED',
          '后端历史分页能力已变化，请刷新会话后重新加载历史',
        );
      let anchor: ObjectValue;
      try {
        const encoded = cursor.slice(readCursorPrefix.length);
        if (!/^[A-Za-z0-9_-]{1,12000}$/.test(encoded)) throw new Error();
        const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
        if (Buffer.from(decoded).toString('base64url') !== encoded) throw new Error();
        anchor = record(JSON.parse(decoded));
        if (!str(anchor.turnId) || !str(anchor.itemId)) throw new Error();
      } catch {
        throw new CodexError('INVALID_CURSOR', '历史游标无效，请刷新会话');
      }
      end = entries.findIndex(
        (entry) => entry.turnId === anchor.turnId && record(entry.item).id === anchor.itemId,
      );
      if (end < 0)
        throw new CodexError(
          'HISTORY_CURSOR_CHANGED',
          '历史分页位置已变化，请刷新会话后重新加载历史',
        );
    }
    const start = Math.max(0, end - 60),
      page = entries.slice(start, end),
      first = page[0];
    return {
      data: page.reverse(),
      contextEntry:
        entries
          .slice(0, start)
          .reverse()
          .find((entry) => isAcceptedUserItem(record(entry.item))) ?? null,
      nextCursor:
        start > 0 && first
          ? readCursorPrefix +
            Buffer.from(
              JSON.stringify({ turnId: first.turnId, itemId: str(record(first.item).id) }),
            ).toString('base64url')
          : null,
    };
  }
  private historyPage(
    threadId: string,
    cursor?: string,
    deadline?: number,
    turnLimit = 10,
  ): Promise<ObjectValue> {
    const limit = deadline === undefined ? 60 : 100;
    const until = Math.min(deadline ?? Infinity, Date.now() + this.timeout);
    if (until <= Date.now())
      return Promise.reject(new CodexError('TIMEOUT', '用户消息上下文读取超时'));
    const key = JSON.stringify([
      this.generation,
      this.snapshotEventRevision,
      this.threadSnapshotVersions.get(threadId) ?? 0,
      threadId,
      cursor ?? null,
      limit,
      turnLimit,
      this.itemsListSupported === false ? 'turns' : 'items',
    ]);
    let read = this.pendingHistory.get(key);
    if (!read || read.controller.signal.aborted) {
      const controller = new AbortController();
      const created: HistoryRead = {
        controller,
        consumers: 0,
        settled: false,
        promise: this.readHistoryPage(
          threadId,
          cursor,
          limit,
          controller.signal,
          turnLimit,
        ).finally(() => {
          created.settled = true;
          if (this.pendingHistory.get(key) === created) this.pendingHistory.delete(key);
        }),
      };
      this.pendingHistory.set(key, created);
      read = created;
    }
    const shared = read;
    shared.consumers++;
    return new Promise((resolve, reject) => {
      let finished = false;
      const release = (): boolean => {
        if (finished) return false;
        finished = true;
        clearTimeout(timer);
        if (--shared.consumers === 0 && !shared.settled) shared.controller.abort();
        return true;
      };
      const timer = setTimeout(
        () => {
          if (release()) reject(new CodexError('TIMEOUT', '用户消息上下文读取超时'));
        },
        Math.max(0, until - Date.now()),
      );
      shared.promise.then(
        (page) => {
          if (release()) resolve(page);
        },
        (error: unknown) => {
          if (release()) reject(error);
        },
      );
    });
  }
  private async readHistoryPage(
    threadId: string,
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
    turnLimit: number,
  ): Promise<ObjectValue> {
    const prefix = 'phone-turns-v1:';
    const turnCursor = cursor?.startsWith(prefix);
    if (this.itemsListSupported !== false && !turnCursor) {
      try {
        const page = record(
          await this.rpc(
            'thread/items/list',
            {
              threadId,
              limit,
              sortDirection: 'desc',
              ...(cursor ? { cursor } : {}),
            },
            false,
            false,
            this.timeout,
            signal,
          ),
        );
        this.itemsListSupported = true;
        return page;
      } catch (error) {
        // 0.162.1 advertises this schema but its live control server can still
        // explicitly say "thread/items/list is not supported yet". Do not
        // conceal permission, unloaded-thread, timeout or malformed-data errors.
        if (!(error instanceof CodexError) || error.code !== 'CODEX_-32601') throw error;
        this.itemsListSupported = false;
      }
    }
    if (cursor && !turnCursor)
      throw new CodexError(
        'HISTORY_CURSOR_CHANGED',
        '后端历史分页能力已变化，请刷新会话后重新加载历史',
      );
    let nativeCursor: string | undefined;
    if (turnCursor) {
      const encoded = cursor!.slice(prefix.length);
      if (!/^[A-Za-z0-9_-]{1,12000}$/.test(encoded))
        throw new CodexError('INVALID_CURSOR', '历史游标无效，请刷新会话');
      nativeCursor = Buffer.from(encoded, 'base64url').toString('utf8');
      if (!nativeCursor || Buffer.from(nativeCursor).toString('base64url') !== encoded)
        throw new CodexError('INVALID_CURSOR', '历史游标无效，请刷新会话');
    }
    const turns = record(
      await this.rpc(
        'thread/turns/list',
        {
          threadId,
          limit: turnLimit,
          sortDirection: 'desc',
          itemsView: 'full',
          ...(nativeCursor ? { cursor: nativeCursor } : {}),
        },
        false,
        false,
        this.timeout,
        signal,
      ),
    );
    const data = array(turns.data).flatMap((value) => {
      const turn = record(value);
      if (turn.itemsView !== undefined && turn.itemsView !== 'full')
        throw new CodexError('INCOMPLETE_HISTORY', '后端没有提供完整轮次内容，无法可靠显示历史');
      // Turns arrive newest-first; items within each turn are chronological.
      // Produce the same descending item order as the native item endpoint.
      return array(turn.items)
        .map((item) => ({ turnId: str(turn.id), turnStatus: turn.status, item }))
        .reverse();
    });
    return {
      data,
      nextCursor:
        typeof turns.nextCursor === 'string'
          ? prefix + Buffer.from(turns.nextCursor).toString('base64url')
          : null,
    };
  }
  async subscribe(threadId: string, retryWrite = false): Promise<ThreadSnapshot> {
    this.watched.add(threadId);
    if (this.readOnly.has(threadId) && !retryWrite) return this.snapshot(threadId);
    if (!this.resumed.has(threadId)) await this.resume(threadId);
    return this.snapshot(threadId);
  }
  private resume(threadId: string): Promise<void> {
    const existing = this.resuming.get(threadId);
    if (existing) return existing;
    const pending = (async () => {
      const revision = this.revision;
      const generation = this.generation;
      // Do not pass cwd/model/sandbox/approval overrides while simply observing.
      let r: ObjectValue;
      try {
        r = record(
          await this.rpc('thread/resume', {
            threadId,
            excludeTurns: true,
            initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'summary' },
          }).catch((error: unknown) => {
            if (!this.isUnmaterialized(threadId, error) && !this.isTurnListUnavailable(error))
              throw error;
            // Joining an empty live thread is valid; requesting an initial
            // history page is not. Retry only that passive join.
            return this.rpc('thread/resume', { threadId, excludeTurns: true });
          }),
        );
      } catch (error) {
        if (!this.isActiveWriter(threadId, error)) throw error;
        // Observing persisted history does not need the other process's writer.
        // Keep this restriction across reconnects until an explicit retry.
        if (generation !== this.generation)
          throw new CodexError('DISCONNECTED', '接入会话时后端连接已变化');
        this.readOnly.add(threadId);
        this.invalidateThreadSnapshot(threadId);
        return;
      }
      if (generation !== this.generation)
        throw new CodexError('DISCONNECTED', '接入会话时后端连接已变化');
      this.readOnly.delete(threadId);
      const thread = this.remember(r.thread, revision);
      this.rememberSettings(threadId, r, revision);
      const active = array(record(r.initialTurnsPage).data)
        .map(record)
        .find((t) => t.status === 'inProgress');
      if (active && (this.threadRevisions.get(threadId) ?? 0) <= revision)
        thread.activeTurnId = str(active.id);
      this.resumed.add(threadId);
      this.invalidateThreadSnapshot(threadId);
    })().finally(() => {
      if (this.resuming.get(threadId) === pending) this.resuming.delete(threadId);
    });
    this.resuming.set(threadId, pending);
    return pending;
  }
  private async refreshTurn(threadId: string): Promise<boolean> {
    const revision = this.revision;
    let r: ObjectValue;
    try {
      r = record(
        await this.rpc('thread/turns/list', {
          threadId,
          limit: 1,
          sortDirection: 'desc',
          itemsView: 'summary',
        }),
      );
    } catch (error) {
      if (!this.isTurnListUnavailable(error)) throw error;
      const read = record(await this.rpc('thread/read', { threadId, includeTurns: true }));
      r = { data: this.fullTurns(read.thread).slice(-1) };
    }
    const active = array(r.data)
      .map(record)
      .find((t) => t.status === 'inProgress');
    const thread = this.threads.get(threadId);
    const live = this.liveRuntime.get(threadId);
    if (thread && (this.threadRevisions.get(threadId) ?? 0) <= revision) {
      if (live?.status === 'active' && live.turnId) thread.activeTurnId = live.turnId;
      else if (active && live?.status !== 'idle') thread.activeTurnId = str(active.id);
      else delete thread.activeTurnId;
    }
    return !!active;
  }
  async createThread(
    input: CreateThreadInput,
    assertAuthorized?: () => void,
  ): Promise<ThreadSnapshot> {
    await this.validateSettings(input);
    assertAuthorized?.();
    const r = record(
      await this.rpc(
        'thread/start',
        { cwd: input.cwd, ...(input.model ? { model: input.model } : {}) },
        true,
      ),
    );
    const thread = this.remember(r.thread);
    this.rememberSettings(thread.id, r);
    this.watched.add(thread.id);
    this.resumed.add(thread.id);
    if (input.effort || input.mode) {
      const overrides = await this.settingOverrides(thread.id, input);
      assertAuthorized?.();
      const updated = record(
        await this.rpc('thread/settings/update', { threadId: thread.id, ...overrides }, true),
      );
      this.rememberSettings(thread.id, updated.threadSettings ?? updated);
      this.settings.set(thread.id, {
        ...this.settings.get(thread.id),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
      });
    }
    return this.snapshot(thread.id);
  }
  async renameThread(
    threadId: string,
    value: unknown,
    assertAuthorized?: () => void,
  ): Promise<{ thread: ThreadSummary }> {
    const name = normalizeThreadName(value);
    if (this.renaming.has(threadId))
      throw new CodexError('RENAME_PENDING', '该会话正在修改名称，请稍后重试');
    this.renaming.add(threadId);
    const generation = this.generation;
    try {
      const revision = this.revision;
      const read = record(await this.rpc('thread/read', { threadId, includeTurns: false }));
      if (str(record(read.thread).id) !== threadId)
        throw new CodexError('INVALID_THREAD', '无法确认要修改名称的会话，请刷新后重试');
      const thread = this.remember(read.thread, revision);
      assertAuthorized?.();
      if (generation !== this.generation || !this._connection.connected)
        throw new CodexError('DISCONNECTED', '连接已变化，尚未修改会话名称');
      const nameRevision = this.threadNameRevisions.get(threadId);
      await this.rpc('thread/name/set', { threadId, name }, true);
      // A later name notification is authoritative even if it preceded this
      // acknowledgement. Status events must not suppress the confirmed name.
      const current = this.threads.get(threadId) ?? thread;
      const renamed = {
        ...current,
        title: this.threadNameRevisions.get(threadId) === nameRevision ? name : current.title,
      };
      if (generation === this.generation) {
        this.threads.set(threadId, renamed);
        this.event({ type: 'thread.changed', thread: { ...renamed } });
      }
      return { thread: renamed };
    } catch (error) {
      if (error instanceof CodexError && error.code === 'CODEX_-32601')
        throw new CodexError(
          'RENAME_UNAVAILABLE',
          '当前后端不支持修改会话名称，请更新 Codex 后重试',
        );
      throw error;
    } finally {
      this.renaming.delete(threadId);
    }
  }
  async send(input: SendInput, assertAuthorized?: () => void): Promise<unknown> {
    this.assertPermissionsSettled(input.threadId);
    this.assertWritable(input.threadId);
    if (!input.text.trim() && !input.imagePaths?.length)
      throw new CodexError('INVALID_INPUT', '请输入消息或选择图片');
    if (!this.resumed.has(input.threadId)) await this.subscribe(input.threadId);
    this.assertWritable(input.threadId);
    const revision = this.revision;
    const r = record(
      await this.rpc('thread/read', { threadId: input.threadId, includeTurns: false }),
    );
    const thread = this.remember(r.thread, revision);
    if (thread.canAcceptDirectInput === false)
      throw new CodexError('INPUT_UNAVAILABLE', '此会话的当前执行器不接受远程输入，请在电脑端操作');
    if (thread.status === 'active') await this.refreshTurn(input.threadId);
    const content: ObjectValue[] = [];
    if (input.text.trim()) content.push({ type: 'text', text: input.text, text_elements: [] });
    for (const path of input.imagePaths ?? []) content.push({ type: 'localImage', path });
    const params = { threadId: input.threadId, clientUserMessageId: randomUUID(), input: content };
    if (input.expectedTurnId || thread.status === 'active') {
      const expectedTurnId = input.expectedTurnId ?? thread.activeTurnId;
      if (!expectedTurnId)
        throw new CodexError('TURN_UNAVAILABLE', '无法确认正在运行的任务，请刷新会话后重试');
      const settings = this.settings.get(input.threadId);
      for (const key of ['model', 'effort', 'mode'] as const)
        if (input[key] && input[key] !== settings?.[key])
          throw new CodexError(
            'TURN_ACTIVE',
            '运行中的任务只能追加指令，模型、推理强度与模式请在任务结束后调整',
          );
      assertAuthorized?.();
      this.assertWritable(input.threadId);
      this.assertPermissionsSettled(input.threadId);
      const result = record(await this.rpc('turn/steer', { ...params, expectedTurnId }, true));
      return { turnId: str(result.turnId, expectedTurnId) };
    }
    const overrides = await this.settingOverrides(input.threadId, input);
    assertAuthorized?.();
    this.assertWritable(input.threadId);
    this.assertPermissionsSettled(input.threadId);
    const result = await this.rpc('turn/start', { ...params, ...overrides }, true);
    this.settings.set(input.threadId, {
      ...this.settings.get(input.threadId),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    });
    const turn = record(record(result).turn);
    return { turnId: str(turn.id), status: str(turn.status) };
  }
  async interrupt(threadId: string, turnId: string): Promise<unknown> {
    this.assertWritable(threadId);
    return this.rpc('turn/interrupt', { threadId, turnId }, true);
  }
  async rateLimits(): Promise<RateLimitsSnapshot> {
    this.rateLimitObserved = true;
    if (!this._connection.connected)
      return { status: 'unavailable', buckets: [], message: '连接已断开，额度待刷新' };
    if (this.rateLimitCache && Date.now() - this.rateLimitCache.at < 30_000)
      return this.rateLimitCache.data;
    if (this.rateLimitRead) return this.rateLimitRead;
    const generation = this.generation;
    const pending = (async (): Promise<RateLimitsSnapshot> => {
      try {
        // Notifications are sparse. Read the complete bucket set instead of
        // inventing missing metadata or overwriting other models' quotas.
        let revision: number,
          raw: unknown,
          attempts = 0;
        do {
          revision = this.rateLimitRevision;
          raw = await this.rpc('account/rateLimits/read', { excludeResetCreditDetails: false });
        } while (revision !== this.rateLimitRevision && ++attempts < 2);
        if (generation !== this.generation)
          return { status: 'unavailable', buckets: [], message: '连接已变化，额度待刷新' };
        if (revision !== this.rateLimitRevision) {
          const data: RateLimitsSnapshot = {
            status: 'unavailable',
            buckets: [],
            message: '额度正在更新，请稍后刷新',
          };
          this.event({ type: 'rateLimits.updated', rateLimits: data });
          return data;
        }
        const data = normalizeRateLimits(raw, Date.now());
        this.rateLimitCache = { at: Date.now(), data };
        this.event({ type: 'rateLimits.updated', rateLimits: data });
        return data;
      } catch {
        const data: RateLimitsSnapshot = {
          status: 'unavailable',
          buckets: [],
          message: '当前后端暂未提供可用额度，请稍后刷新',
        };
        if (generation === this.generation) {
          this.rateLimitCache = { at: Date.now(), data };
          this.event({ type: 'rateLimits.updated', rateLimits: data });
        }
        return data;
      }
    })();
    this.rateLimitRead = pending;
    try {
      return await pending;
    } finally {
      if (this.rateLimitRead === pending) this.rateLimitRead = undefined;
    }
  }

  async permissionOptions(threadId: string): Promise<PermissionOptions> {
    if (!this._connection.connected || this.permissionUpdatesSupported === false)
      return {
        status: 'unavailable',
        profiles: [],
        message: this._connection.connected
          ? '当前后端不支持直接切换权限模式'
          : '连接已断开，权限选项待刷新',
      };
    const generation = this.generation;
    try {
      const read = record(await this.rpc('thread/read', { threadId, includeTurns: false }));
      const cwd = str(record(read.thread).cwd);
      if (!cwd)
        return {
          status: 'unavailable',
          profiles: [],
          message: '无法确认当前会话工作目录，暂不能切换权限模式',
        };
      const requirements = await this.rpc('configRequirements/read', {});
      const profiles: unknown[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = record(await this.rpc('permissionProfile/list', { cursor, limit: 100, cwd }));
        if (!Array.isArray(page.data))
          throw new CodexError('PROTOCOL_ERROR', '权限模式列表格式无效');
        profiles.push(...page.data);
        if (page.nextCursor !== null && typeof page.nextCursor !== 'string')
          throw new CodexError('PROTOCOL_ERROR', '权限模式分页信息无效');
        cursor = page.nextCursor as string | null;
        if (cursor && (seen.has(cursor) || seen.size >= 20))
          throw new CodexError('PROTOCOL_ERROR', '权限模式分页不完整');
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (generation !== this.generation)
        return { status: 'unavailable', profiles: [], message: '连接已变化，权限选项待刷新' };
      return {
        status: 'ready',
        updatedAt: Date.now(),
        profiles: allowedPermissionProfiles(profiles, requirements),
      };
    } catch {
      return {
        status: 'unavailable',
        profiles: [],
        message: '无法验证后端允许的权限模式，请在电脑端处理',
      };
    }
  }

  private assertPermissionsSettled(threadId: string): void {
    if (this.permissionChanges.has(threadId))
      throw new CodexError('PERMISSIONS_PENDING', '权限切换尚未确认，请先同步核对后再操作');
  }

  async updatePermissions(
    threadId: string,
    profileId: string,
    assertAuthorized?: () => void,
  ): Promise<{ metadata: ThreadMetadata }> {
    this.assertWritable(threadId);
    if (this.permissionChanges.has(threadId))
      throw new CodexError(
        'PERMISSIONS_PENDING',
        '上次权限切换仍待后端确认，请同步后核对，系统不会重发',
      );
    const change: PermissionChange = {
      profileId,
      generation: this.generation,
      sent: false,
      unknown: false,
      confirmed: false,
    };
    this.permissionChanges.set(threadId, change);
    let timer: NodeJS.Timeout | undefined;
    try {
      if (!this.resumed.has(threadId)) await this.subscribe(threadId);
      this.assertWritable(threadId);
      const options = await this.permissionOptions(threadId);
      if (options.status !== 'ready')
        throw new CodexError('PERMISSIONS_UNAVAILABLE', options.message ?? '权限模式暂不可用');
      if (!options.profiles.some((profile) => profile.id === profileId))
        throw new CodexError(
          'PERMISSION_PROFILE_NOT_ALLOWED',
          '该权限模式不在当前后端允许的列表中，请刷新选项',
        );
      const revision = this.revision;
      const read = record(await this.rpc('thread/read', { threadId, includeTurns: false }));
      const thread = this.remember(read.thread, revision);
      const persistedActive = await this.refreshTurn(threadId);
      assertAuthorized?.();
      this.assertWritable(threadId);
      if (change.generation !== this.generation || !this._connection.connected)
        throw new CodexError('DISCONNECTED', '连接已变化，尚未切换权限');
      if (
        thread.status !== 'idle' ||
        persistedActive ||
        thread.activeTurnId ||
        this.liveRuntime.get(threadId)?.status === 'active'
      )
        throw new CodexError('TURN_ACTIVE', '请等待当前任务结束后切换权限模式');
      if (thread.canAcceptDirectInput === false)
        throw new CodexError(
          'INPUT_UNAVAILABLE',
          '此会话的执行器不支持手机直接修改，请在电脑端处理',
        );
      const confirmation = new Promise<ThreadMetadata>((resolve, reject) => {
        change.confirm = resolve;
        timer = setTimeout(
          () =>
            reject(
              new CodexError(
                'OUTCOME_UNKNOWN',
                '权限切换已发送，后端尚未确认。请同步核对，系统不会重发。',
              ),
            ),
          this.timeout,
        );
      });
      change.sent = true;
      const response = this.rpc(
        'thread/settings/update',
        { threadId, permissions: profileId },
        true,
      ).then((value: unknown) => {
        const raw = record(value);
        if (raw.threadSettings) this.rememberSettings(threadId, raw.threadSettings);
      });
      const [, metadata] = await Promise.all([response, confirmation]);
      this.permissionUpdatesSupported = true;
      this.permissionChanges.delete(threadId);
      const current = this.metadata.get(threadId) ?? metadata;
      if (current.permissions?.permissionProfile?.id !== profileId)
        throw new CodexError('PERMISSIONS_CHANGED', '权限已在另一端变化，请同步后核对当前模式');
      return { metadata: current };
    } catch (error) {
      if (
        change.sent &&
        !change.confirmed &&
        error instanceof CodexError &&
        error.code === 'OUTCOME_UNKNOWN' &&
        change.generation === this.generation
      )
        change.unknown = true;
      else if (this.permissionChanges.get(threadId) === change)
        this.permissionChanges.delete(threadId);
      if (error instanceof CodexError && error.code === 'CODEX_-32601') {
        this.permissionUpdatesSupported = false;
        throw new CodexError(
          'PERMISSIONS_UNAVAILABLE',
          '当前后端不支持直接切换权限模式，请在电脑端处理',
        );
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      change.confirm = undefined;
    }
  }

  async models(): Promise<ModelOption[]> {
    if (this.modelCache && Date.now() - this.modelCache.at < 60_000) return this.modelCache.data;
    const models: ModelOption[] = [],
      seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const r = record(
        await this.rpc('model/list', {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        }),
      );
      for (const raw of array(r.data)) {
        const m = record(raw);
        models.push({
          id: str(m.model, str(m.id)),
          label: str(m.displayName, str(m.model)),
          efforts: array(m.supportedReasoningEfforts).map((e) => str(record(e).reasoningEffort)),
          defaultEffort: str(m.defaultReasoningEffort) || undefined,
          isDefault: m.isDefault === true,
        });
      }
      cursor = typeof r.nextCursor === 'string' ? r.nextCursor : undefined;
      if (cursor && seen.has(cursor))
        throw new CodexError('PROTOCOL_ERROR', '模型目录分页游标重复');
      if (cursor) seen.add(cursor);
    } while (cursor && seen.size < 20);
    this.modelCache = { at: Date.now(), data: models };
    return models;
  }
  private async validateSettings(input: SessionSettings, inheritedModel?: string): Promise<void> {
    if (input.effort && !knownEfforts.has(input.effort))
      throw new CodexError('INVALID_EFFORT', '推理强度无效');
    if (input.mode && !['default', 'plan'].includes(input.mode))
      throw new CodexError('INVALID_MODE', '模式无效');
    if (input.mode === 'plan' && !this._capabilities.planMode)
      throw new CodexError('PLAN_UNAVAILABLE', '此共享后端未提供 Plan 模式');
    if (input.model || input.effort) {
      const models = await this.models();
      const chosen =
        models.find((m) => m.id === (input.model ?? inheritedModel)) ??
        (!input.model && !inheritedModel ? models.find((m) => m.isDefault) : undefined);
      if (input.model && !chosen)
        throw new CodexError('INVALID_MODEL', '模型不在电脑当前可用列表中');
      if (input.effort && (!chosen || !chosen.efforts.includes(input.effort)))
        throw new CodexError('INVALID_EFFORT', '该模型不支持所选推理强度');
    }
  }
  private async settingOverrides(threadId: string, input: SessionSettings): Promise<ObjectValue> {
    const saved = this.settings.get(threadId);
    await this.validateSettings(input, saved?.model);
    const result: ObjectValue = {
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
    };
    if (input.mode) {
      const model = input.model ?? saved?.model;
      if (!model) throw new CodexError('MODEL_UNAVAILABLE', '无法确认当前模型，请先选择模型');
      let effort = input.effort ?? saved?.effort ?? null;
      if (input.model && input.model !== saved?.model && !input.effort)
        effort = (await this.models()).find((m) => m.id === model)?.defaultEffort ?? null;
      result.collaborationMode = {
        mode: input.mode,
        settings: { model, reasoning_effort: effort, developer_instructions: null },
      };
    }
    return result;
  }

  private receiveRequest(wireId: RpcId, method: string, params: ObjectValue): void {
    if (method === 'currentTime/read') {
      this.write({ id: wireId, result: { currentTimeAt: Math.floor(Date.now() / 1000) } });
      return;
    }
    const threadId = str(params.threadId);
    // Authentication, attestation and unknown plugin calls belong to the desktop
    // host. Do not answer them (or leak them to a paired device) on its behalf.
    if (!threadId) return;
    const id = `${this.generation}:${rpcKey(wireId)}`;
    if (this.approvals.has(id)) return;
    let request: PendingRequest;
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const available = params.availableDecisions;
        const decisions =
          available == null
            ? ['accept', 'decline', 'cancel']
            : array(available).filter(
                (d): d is string =>
                  typeof d === 'string' && ['accept', 'decline', 'cancel'].includes(d),
              );
        request = {
          id,
          threadId,
          kind: 'command',
          title: '命令执行审批',
          detail: [
            str(params.reason),
            str(params.command),
            str(params.cwd) && `目录：${params.cwd}`,
            params.additionalPermissions && `附加权限：${json(params.additionalPermissions)}`,
            params.networkApprovalContext && `网络请求：${json(params.networkApprovalContext)}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
          decisions,
        };
        break;
      }
      case 'item/fileChange/requestApproval':
        request = {
          id,
          threadId,
          kind: 'fileChange',
          title: '文件修改审批',
          detail: [
            str(params.reason),
            params.grantRoot && `授权目录：${params.grantRoot}`,
            this.items.get(`${threadId}:${str(params.itemId)}`)?.text,
          ]
            .filter(Boolean)
            .join('\n\n'),
          decisions: ['accept', 'decline', 'cancel'],
        };
        break;
      case 'item/permissions/requestApproval':
        request = {
          id,
          threadId,
          kind: 'permissions',
          title: '本轮权限审批',
          detail: [str(params.reason), `目录：${str(params.cwd)}`, json(params.permissions)].join(
            '\n\n',
          ),
          decisions: ['accept', 'decline'],
        };
        break;
      case 'mcpServer/elicitation/request': {
        const confirmation = isMcpConfirmation(params);
        request = {
          id,
          threadId,
          kind: confirmation ? 'elicitation' : 'unsupported',
          title: confirmation ? '工具访问审批' : '请在电脑端处理',
          detail: confirmation
            ? `${mcpConfirmationDetail(params)}\n\n允许仅针对本次请求，不保存长期授权。`
            : '此 MCP 请求包含手机尚不支持的表单、验证或外部授权流程，请在电脑端处理。',
          decisions: confirmation ? ['accept', 'decline', 'cancel'] : [],
        };
        break;
      }
      case 'item/tool/requestUserInput':
        request = {
          id,
          threadId,
          kind: 'userInput',
          title: 'Codex 需要你的回答',
          detail: '',
          questions: array(params.questions).map((raw) => {
            const q = record(raw);
            return {
              id: str(q.id),
              header: str(q.header),
              question: str(q.question),
              isSecret: q.isSecret === true,
              ...(Array.isArray(q.options)
                ? {
                    options: q.options.map((raw) => {
                      const o = record(raw);
                      return { label: str(o.label), description: str(o.description) };
                    }),
                  }
                : {}),
            };
          }),
        };
        break;
      default:
        request = {
          id,
          threadId,
          kind: 'unsupported',
          title: '请在电脑端处理',
          detail: `此请求尚不支持手机处理：${method}`,
          decisions: [],
        };
    }
    this.approvals.set(id, {
      wireId,
      generation: this.generation,
      request,
      params,
      method,
      responding: false,
    });
    // Resume can replay approvals before its response promise settles. Retain
    // them for a successful explicit retry, but never expose read-only controls.
    if (!this.readOnly.has(threadId)) this.event({ type: 'request.pending', request });
  }
  private guardianReview(params: ObjectValue): void {
    const threadId = str(params.threadId),
      turnId = str(params.turnId),
      reviewId = str(params.reviewId),
      review = record(params.review);
    if (!threadId || !turnId || !reviewId) return;
    const id = `${this.generation}:guardian:${JSON.stringify([threadId, reviewId])}`;
    if (review.status !== 'denied') {
      if (this.approvals.delete(id))
        this.event({
          type: 'request.resolved',
          threadId,
          requestId: id,
          ...(review.status === 'approved' ? {} : { reason: 'expired' as const }),
        });
      return;
    }
    if (this.settledGuardian.has(id) || this.approvals.has(id)) return;
    const event = guardianDeniedEvent(params);
    const request: PendingRequest = {
      id,
      threadId,
      kind: 'guardian',
      title: '批准一次重试',
      detail: [
        guardianActionDetail(params.action),
        str(review.rationale) && `自动审查拒绝理由：${review.rationale}`,
        str(review.riskLevel) && `风险等级：${review.riskLevel}`,
        event && this.guardianApprovalSupported !== false
          ? '批准仅允许此动作重试一次，不会更改会话的批准策略。'
          : '当前后端或动作类型暂不支持手机批准，请在电脑端处理。',
      ]
        .filter(Boolean)
        .join('\n\n'),
      decisions:
        event && this.guardianApprovalSupported !== false ? ['accept', 'decline'] : ['decline'],
    };
    this.approvals.set(id, {
      wireId: id,
      generation: this.generation,
      request,
      params: { event },
      method: 'thread/approveGuardianDeniedAction',
      responding: false,
    });
    // Match the desktop's bounded recent-denial list. Old denials never grow
    // unbounded or become an automatic replay queue.
    const existing = [...this.approvals.values()].filter(
      (entry) => entry.request.threadId === threadId && entry.request.kind === 'guardian',
    );
    for (const previous of existing.slice(0, Math.max(0, existing.length - 10))) {
      this.approvals.delete(previous.request.id);
      this.settledGuardian.add(previous.request.id);
      this.event({
        type: 'request.resolved',
        threadId,
        requestId: previous.request.id,
        reason: 'expired',
      });
    }
    if (!this.readOnly.has(threadId)) this.event({ type: 'request.pending', request });
  }

  private async respondGuardian(approval: Approval, answer: RequestAnswer): Promise<unknown> {
    const { request, params } = approval;
    if (!answer.decision || !request.decisions?.includes(answer.decision) || answer.answers)
      throw new CodexError('INVALID_DECISION', '该审批不支持此操作');
    if (answer.decision === 'decline') {
      this.approvals.delete(request.id);
      this.settledGuardian.add(request.id);
      this.event({ type: 'request.resolved', threadId: request.threadId, requestId: request.id });
      return { dismissed: true };
    }
    if (!params.event)
      throw new CodexError('UNSUPPORTED_REQUEST', '当前动作类型暂不支持手机批准，请在电脑端处理');
    approval.responding = true;
    approval.request = { ...request, responding: true };
    this.event({ type: 'request.pending', request: approval.request });
    try {
      await this.rpc(
        'thread/approveGuardianDeniedAction',
        {
          threadId: request.threadId,
          event: params.event,
        },
        true,
      );
      this.guardianApprovalSupported = true;
      this.approvals.delete(request.id);
      this.settledGuardian.add(request.id);
      this.event({ type: 'request.resolved', threadId: request.threadId, requestId: request.id });
      return { approved: true };
    } catch (error) {
      // Unknown outcomes stay locked. Reconnection expires the token; neither
      // a refresh nor another phone may replay an uncertain approval.
      if (
        error instanceof CodexError &&
        error.code !== 'OUTCOME_UNKNOWN' &&
        approval.generation === this.generation &&
        this.approvals.has(request.id)
      ) {
        approval.responding = false;
        const unsupported = error.code === 'CODEX_-32601';
        if (unsupported) this.guardianApprovalSupported = false;
        approval.request = {
          ...request,
          ...(unsupported
            ? {
                decisions: ['decline'],
                detail: `${request.detail}\n\n当前后端未实现批准重试，请在电脑端处理。`,
              }
            : {}),
        };
        this.event({ type: 'request.pending', request: approval.request });
        if (unsupported)
          throw new CodexError('UNSUPPORTED_REQUEST', '当前后端未实现批准重试，请在电脑端处理');
      }
      throw error;
    }
  }
  async respond(requestId: string, answer: RequestAnswer): Promise<unknown> {
    const approval = this.approvals.get(requestId);
    if (!approval || approval.generation !== this.generation || approval.responding)
      throw new CodexError('REQUEST_EXPIRED', '该请求已过期或已在另一端处理，请刷新会话');
    const { request, params } = approval;
    this.assertWritable(request.threadId);
    if (request.kind === 'guardian') return this.respondGuardian(approval, answer);
    let result: ObjectValue;
    if (request.kind === 'userInput') {
      const answers: Record<string, { answers: string[] }> = {};
      const questions = request.questions ?? [];
      if (Object.keys(answer.answers ?? {}).some((id) => !questions.some((q) => q.id === id)))
        throw new CodexError('INVALID_ANSWER', '回答包含未知问题');
      for (const q of questions) {
        const values = answer.answers?.[q.id];
        if (
          !values?.length ||
          values.some(
            (value) => typeof value !== 'string' || !value.trim() || value.length > 20_000,
          )
        )
          throw new CodexError('INVALID_ANSWER', '请回答所有问题');
        answers[q.id] = { answers: values };
      }
      result = { answers };
    } else if (request.kind === 'unsupported')
      throw new CodexError('UNSUPPORTED_REQUEST', '请在电脑端处理此请求');
    else {
      if (!answer.decision || !request.decisions?.includes(answer.decision))
        throw new CodexError('INVALID_DECISION', '该审批不支持此操作');
      if (request.kind === 'elicitation') {
        if (answer.answers !== undefined || !isMcpConfirmation(params))
          throw new CodexError('INVALID_ANSWER', '此请求仅支持本次确认，不能附带表单回答');
        result = {
          action: answer.decision,
          content: answer.decision === 'accept' ? {} : null,
          _meta: null,
        };
      } else if (request.kind === 'permissions') {
        const requested = record(params.permissions),
          permissions: ObjectValue = {};
        if (answer.decision === 'accept') {
          if (requested.network != null) permissions.network = requested.network;
          if (requested.fileSystem != null) permissions.fileSystem = requested.fileSystem;
        }
        result = { permissions, scope: 'turn' };
      } else result = { decision: answer.decision };
    }
    // Lock synchronously before send: two phones cannot answer one request twice.
    approval.responding = true;
    approval.request = { ...request, responding: true };
    this.event({ type: 'request.pending', request: approval.request });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new CodexError(
              'OUTCOME_UNKNOWN',
              '审批响应已发送，等待确认超时。请刷新状态，系统不会重发。',
            ),
          ),
        this.timeout,
      );
      try {
        this.write({ id: approval.wireId, result }, (error) => {
          clearTimeout(timer);
          if (error || approval.generation !== this.generation) {
            reject(new CodexError('OUTCOME_UNKNOWN', '连接中断，审批结果未知，请刷新会话确认'));
            return;
          }
          if (this.approvals.delete(requestId))
            this.event({ type: 'request.resolved', requestId, threadId: request.threadId });
          // JSON-RPC responses have no acknowledgement. This means sent, not
          // executed; the authoritative outcome arrives in subsequent events.
          resolve({ sent: true });
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  private historyItem(entry: ObjectValue): ConversationItem {
    return this.item(
      record(entry.item),
      str(entry.turnId),
      entry.startedAtMs,
      itemTimestamp(entry.completedAtMs) !== undefined
        ? 'completed'
        : ['completed', 'failed', 'interrupted'].includes(str(entry.turnStatus))
          ? str(entry.turnStatus)
          : undefined,
    );
  }

  private item(
    raw: ObjectValue,
    turnId: string,
    startedAtMs?: unknown,
    lifecycleStatus?: string,
  ): ConversationItem {
    const type = str(raw.type, 'unknown');
    const createdAt = itemTimestamp(startedAtMs);
    // Upstream reasoning has no status field. Only lifecycle events or recorded
    // completion metadata establish it; empty text is not a running signal.
    const itemState =
      str(raw.status) ||
      (type === 'reasoning'
        ? itemTimestamp(raw.completedAtMs) !== undefined
          ? 'completed'
          : lifecycleStatus
        : undefined);
    let text = '',
      role: ConversationItem['role'],
      images: string[] | undefined,
      questions: InputQuestion[] | undefined,
      answeredQuestionIds: string[] | undefined;
    switch (type) {
      case 'userMessage':
      case 'steeringUserMessage': {
        role = 'user';
        const content = array(type === 'steeringUserMessage' ? raw.input : raw.content).map(record);
        text = content
          .map((c) =>
            c.type === 'text'
              ? str(c.text)
              : c.type === 'localImage' || c.type === 'image'
                ? '[图片]'
                : c.type === 'mention' || c.type === 'skill'
                  ? `@${str(c.name)}`
                  : `[${str(c.type)}]`,
          )
          .join('\n');
        images = content
          .filter((c) => c.type === 'localImage')
          .map((c) => str(c.path))
          .filter(Boolean);
        if (isAcceptedUserItem(raw) && content.length === 1 && content[0]!.type === 'text') {
          const reply = asyncQuestionReply(text);
          if (reply) {
            text = reply.text;
            answeredQuestionIds = reply.answeredQuestionIds;
          }
        }
        break;
      }
      case 'agentMessage':
        role = 'assistant';
        text = str(raw.text);
        questions = asyncQuestions(raw);
        break;
      case 'plan':
        text = str(raw.text);
        break;
      case 'reasoning':
        text = [...array(raw.summary), ...array(raw.content)]
          .map((v) => str(v))
          .filter(Boolean)
          .join('\n\n');
        break;
      case 'commandExecution':
        text = `$ ${str(raw.command)}${str(raw.aggregatedOutput) ? `\n\n${raw.aggregatedOutput}` : ''}${raw.exitCode != null ? `\n\n退出码：${raw.exitCode}` : ''}`;
        break;
      case 'fileChange':
        text = array(raw.changes)
          .map((c) => {
            const change = record(c);
            return `${str(change.path)}\n${str(change.diff)}`;
          })
          .join('\n\n');
        break;
      case 'mcpToolCall':
        text = `${str(raw.server)} / ${str(raw.tool)}\n${json(raw.arguments)}${raw.result ? `\n\n${json(raw.result)}` : ''}${raw.error ? `\n\n${json(raw.error)}` : ''}`;
        break;
      case 'dynamicToolCall':
        text = `${str(raw.tool)}\n${json(raw.arguments)}${raw.contentItems ? `\n\n${json(raw.contentItems)}` : ''}`;
        break;
      case 'functionCallOutput':
        text = `${str(raw.name)}\n${json(raw.output)}`;
        break;
      case 'collabAgentToolCall':
        text = `${str(raw.tool)}\n${str(raw.prompt)}\n${json(raw.agentsStates)}`;
        break;
      case 'imageView':
        text = `查看图片：${str(raw.path)}`;
        break;
      case 'webSearch':
        text = json(raw.action ?? raw);
        break;
      case 'enteredReviewMode':
      case 'exitedReviewMode':
        text = str(raw.review);
        break;
      case 'contextCompaction':
        text = '上下文已压缩';
        break;
      default:
        text = json(raw);
    }
    return {
      id: str(raw.id),
      turnId,
      type,
      text,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(role ? { role } : {}),
      ...(itemState ? { status: itemState } : {}),
      ...(images?.length ? { images } : {}),
      ...(questions ? { questions } : {}),
      ...(answeredQuestionIds ? { answeredQuestionIds } : {}),
    };
  }
  private turnOutcome(turn: ObjectValue): ConversationItem {
    return {
      id: `outcome:${str(turn.id)}`,
      turnId: str(turn.id),
      type: turn.status === 'failed' ? 'error' : 'turnStatus',
      status: str(turn.status),
      text:
        turn.status === 'failed'
          ? `任务失败：${str(record(turn.error).message, '电脑后端未提供错误详情')}`
          : '任务已停止',
    };
  }
  private notification(method: string, params: ObjectValue): void {
    const threadId = str(params.threadId),
      thread = this.threads.get(threadId),
      turnId = str(params.turnId);
    switch (method) {
      case 'thread/tokenUsage/updated': {
        if (!threadId) return;
        const previous = this.metadata.get(threadId) ?? {};
        const tokenUsage = normalizeTokenUsage(params.tokenUsage, params.turnId, Date.now());
        const metadata: ThreadMetadata = {
          ...(previous.permissions ? { permissions: previous.permissions } : {}),
          ...(tokenUsage ? { tokenUsage } : {}),
        };
        this.metadata.set(threadId, metadata);
        this.event({ type: 'thread.metadata.updated', threadId, metadata });
        return;
      }
      case 'item/autoApprovalReview/started':
      case 'item/autoApprovalReview/completed':
        this.guardianReview(params);
        return;
      case 'account/rateLimits/updated':
      case 'account/updated':
        this.rateLimitRevision++;
        this.rateLimitCache = undefined;
        if (method === 'account/updated')
          this.event({
            type: 'rateLimits.updated',
            rateLimits: { status: 'unavailable', buckets: [], message: '账户已变化，额度待刷新' },
          });
        if (this.rateLimitObserved) void this.rateLimits();
        return;
      case 'thread/started':
        for (const removals of this.threadScanRemovals)
          removals.delete(str(record(params.thread).id));
        this.event({ type: 'thread.changed', thread: this.remember(params.thread) });
        return;
      case 'thread/unarchived':
        // A pending scan must not purge a later complete read of the restored
        // member. This notification contains only an ID, not a thread summary.
        for (const removals of this.threadScanRemovals) removals.delete(threadId);
        this.threadRevisions.set(threadId, ++this.revision);
        this.invalidateThreadSnapshot(threadId);
        return;
      case 'thread/status/changed':
        this.activeFlags.set(
          threadId,
          array(record(params.status).activeFlags).map((v) => str(v)),
        );
        this.noteRuntime(
          threadId,
          status(params.status),
          thread?.activeTurnId ??
            (status(params.status) === 'idle' || this.liveRuntime.get(threadId)?.status === 'active'
              ? this.liveRuntime.get(threadId)?.turnId
              : undefined),
        );
        if (thread) {
          thread.status = status(params.status);
          if (thread.status !== 'active') delete thread.activeTurnId;
          this.event({ type: 'thread.changed', thread: { ...thread } });
        }
        return;
      case 'thread/name/updated':
        if (thread) {
          thread.title = str(params.threadName, thread.title);
          this.event({ type: 'thread.changed', thread: { ...thread } });
          this.threadNameRevisions.set(threadId, this.revision);
        }
        return;
      case 'thread/settings/updated':
        this.threadRevisions.set(threadId, ++this.revision);
        this.rememberSettings(threadId, params.threadSettings);
        this.event({ type: 'resync', threadId });
        return;
      case 'turn/started':
      case 'turn/completed': {
        const turn = record(params.turn);
        if (method === 'turn/completed')
          this.rememberTerminalTurn(threadId, str(turn.id), turn.status);
        if (method === 'turn/started' || !thread?.activeTurnId || thread.activeTurnId === turn.id)
          this.noteRuntime(threadId, method === 'turn/started' ? 'active' : 'idle', str(turn.id));
        if (thread) {
          if (method === 'turn/started' || !thread.activeTurnId || thread.activeTurnId === turn.id)
            thread.status = method === 'turn/started' ? 'active' : 'idle';
          thread.updatedAt = Date.now();
          thread.lastActivityAt = thread.updatedAt;
          if (method === 'turn/started') thread.activeTurnId = str(turn.id);
          else if (!thread.activeTurnId || thread.activeTurnId === turn.id)
            delete thread.activeTurnId;
          this.event({ type: 'thread.changed', thread: { ...thread } });
        }
        for (const raw of array(turn.items)) {
          const item = this.item(
            record(raw),
            str(turn.id),
            undefined,
            method === 'turn/completed' &&
              ['completed', 'failed', 'interrupted'].includes(str(turn.status))
              ? str(turn.status)
              : undefined,
          );
          this.event({ type: 'item.updated', threadId, item });
        }
        if (method === 'turn/completed') {
          for (const [key, cached] of this.items)
            if (
              key.startsWith(`${threadId}:`) &&
              cached.turnId === turn.id &&
              cached.status === 'inProgress'
            ) {
              const item = this.finishItem(
                threadId,
                cached.type === 'reasoning' && turn.status === 'completed'
                  ? { ...cached, status: 'completed' }
                  : cached,
              );
              if (item !== cached) this.event({ type: 'item.updated', threadId, item });
            }
          if (turn.status === 'failed' || turn.status === 'interrupted')
            this.event({ type: 'item.updated', threadId, item: this.turnOutcome(turn) });
          if (
            threadId &&
            str(turn.id) &&
            (turn.status === 'completed' ||
              turn.status === 'failed' ||
              turn.status === 'interrupted')
          )
            this.event({
              type: 'turn.completed',
              threadId,
              turnId: str(turn.id),
              status: turn.status,
            });
          this.event({ type: 'resync', threadId });
        }
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const item = this.item(
          record(params.item),
          turnId,
          method === 'item/started' ? params.startedAtMs : undefined,
          method === 'item/started' ? 'inProgress' : 'completed',
        );
        this.event({ type: 'item.updated', threadId, item });
        return;
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const itemId = str(params.itemId),
          delta = str(params.delta),
          key = `${threadId}:${itemId}`;
        if (!this.items.has(key)) {
          const type = method.split('/')[1] ?? 'unknown';
          const item: ConversationItem = {
            id: itemId,
            turnId,
            type,
            text: '',
            ...(type === 'agentMessage' ? { role: 'assistant' } : {}),
            ...(type === 'reasoning' ? { status: 'inProgress' } : {}),
          };
          this.items.set(key, item);
          this.event({ type: 'item.updated', threadId, item: { ...item } });
        }
        this.items.get(key)!.text += delta;
        this.event({ type: 'item.delta', threadId, itemId, turnId, delta });
        return;
      }
      case 'item/fileChange/patchUpdated': {
        const item = this.item(
          { id: params.itemId, type: 'fileChange', changes: params.changes },
          turnId,
        );
        this.items.set(`${threadId}:${item.id}`, item);
        this.event({ type: 'item.updated', threadId, item });
        return;
      }
      case 'turn/diff/updated':
        this.event({
          type: 'item.updated',
          threadId,
          item: { id: `diff:${turnId}`, turnId, type: 'diff', text: str(params.diff) },
        });
        return;
      case 'turn/plan/updated':
        this.event({
          type: 'item.updated',
          threadId,
          item: {
            id: `plan:${turnId}`,
            turnId,
            type: 'plan',
            text: [
              str(params.explanation),
              ...array(params.plan).map((s) => {
                const step = record(s);
                return `${step.status === 'completed' ? '✓' : step.status === 'inProgress' ? '→' : '○'} ${str(step.step)}`;
              }),
            ]
              .filter(Boolean)
              .join('\n'),
          },
        });
        return;
      case 'serverRequest/resolved': {
        const id = `${this.generation}:${rpcKey(params.requestId as RpcId)}`;
        if (this.approvals.delete(id))
          this.event({ type: 'request.resolved', threadId, requestId: id });
        return;
      }
      case 'thread/closed':
      case 'thread/deleted':
      case 'thread/archived':
        this.forgetPreview(threadId);
        if (method !== 'thread/closed') {
          for (const removals of this.threadScanRemovals) removals.add(threadId);
          this.threads.delete(threadId);
          this.threadRevisions.delete(threadId);
          this.threadNameRevisions.delete(threadId);
          this.liveRuntime.delete(threadId);
        }
        this.resumed.delete(threadId);
        this.metadata.delete(threadId);
        this.permissionRevisions.delete(threadId);
        this.event({ type: 'thread.metadata.updated', threadId, metadata: {} });
        for (const [id, approval] of this.approvals)
          if (approval.request.threadId === threadId) {
            this.approvals.delete(id);
            if (approval.request.kind === 'guardian') this.settledGuardian.add(id);
            this.event({ type: 'request.resolved', threadId, requestId: id, reason: 'expired' });
          }
        this.event({ type: 'resync', threadId });
        return;
      case 'error':
        if (threadId)
          this.event({
            type: 'item.updated',
            threadId,
            item: {
              id: `error:${turnId}:${Date.now()}`,
              turnId,
              type: 'error',
              text: str(record(params.error).message, 'Codex 执行错误'),
            },
          });
        return;
    }
  }
}
