import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { BackendAdapter, HistoryReadOptions } from './backend.js';
import { StdioAcpTransport, type AcpTransport } from './acp.js';
import { CodexError } from './errors.js';
import { associateAgyQuota } from './agy-quota.js';
import { isAgyPreviewSessionId } from './agy-previews.js';
import { userMessagePreview } from './thread-preview.js';
import { applyAgyMessageTimes, type AgyMessageTimeHistory } from './agy-message-time-match.js';
import {
  mergeAgySentMessages,
  type AgySentMessage,
  type AgySentMessages,
} from './agy-sent-messages.js';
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
  RateLimitsSnapshot,
  RequestAnswer,
  SendInput,
  SessionSettings,
  ThreadMetadata,
  ThreadSnapshot,
  ThreadSummary,
  WorkspaceSummary,
} from '../shared/protocol.js';

type Obj = Record<string, unknown>;
type WireId = string | number;
const obj = (v: unknown): Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : 'agy 操作失败');
const textContent = (value: unknown): string => {
  const c = obj(value);
  if (c.type === 'text') return str(c.text);
  if (c.type === 'resource') return str(obj(c.resource).text);
  if (c.type === 'resource_link') return `${str(c.name)} ${str(c.uri)}`.trim();
  if (c.type === 'image') return '[图片]';
  return '';
};
const printable = (value: unknown): string =>
  value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
interface Flight {
  resolve(value: unknown): void;
  reject(error: Error): void;
  mutation: boolean;
  timer?: NodeJS.Timeout;
}
interface Session {
  thread: ThreadSummary;
  items: Map<string, ConversationItem>;
  tools: Map<string, Obj>;
  bytes: number;
  order: string[];
  stableItemIds: Set<string>;
  loaded: boolean;
  writable: boolean;
  loading: boolean;
  sequence: number;
  historyTurn: number;
  historyVersion: number;
  mutating: boolean;
  streamKey?: string;
  streamType?: string;
  config: Obj[];
  modes: Obj[];
  currentMode?: string;
  settings: SessionSettings;
  metadata?: ThreadMetadata;
  warning?: string;
  promptCount: number;
  echoTexts: Set<string>;
  echoMessageIds: Set<string>;
  prompts: PromptReceipt[];
  previewRevision: number;
  previewReadAt: number;
  catalogUpdatedAt: number;
  lastUsedAt: number;
  historyCheckedAt: number;
  historyRevision?: string;
  historyDirty: boolean;
  historyCheck?: Promise<void>;
  historyBaselineRead?: Promise<void>;
  timeHydrationNeeded: boolean;
  /** Only native ACP items may establish the complete sequence used for DB timestamps. */
  timeHydrationSource?: ConversationItem[];
  contentVersion: number;
}
interface PromptReceipt {
  item: ConversationItem;
  text: string;
  confirmed: boolean;
  offset: number;
  hasImages: boolean;
  echoAllowed: boolean;
  failure?: Error;
  echoMessageId?: string;
}
interface Approval {
  wireId: WireId;
  generation: number;
  method: 'session/request_permission' | 'elicitation/create';
  request: PendingRequest;
  params: Obj;
  allow?: string;
  reject?: string;
}
export interface AgyAdapterOptions {
  command: string;
  args?: string[];
  /** Default workspace; SSH callers set the subprocess directory in their remote command. */
  cwd?: string;
  workspaceDirectory?: (path: string) => Promise<boolean>;
  loadModels?: () => Promise<ModelOption[]>;
  loadRateLimits?: () => Promise<RateLimitsSnapshot>;
  loadPreviews?: (threadIds: string[]) => Promise<Record<string, string>>;
  loadMessageTimes?: (threadId: string) => Promise<AgyMessageTimeHistory>;
  /** Fingerprint of committed step content, independent of catalog access timestamps. */
  loadHistoryRevision?: (threadId: string) => Promise<string | undefined>;
  sentMessages?: AgySentMessages;
  /** Test/configuration knobs; neither expires a completed transcript. */
  catalogMaxAgeMs?: number;
  historyCheckIntervalMs?: number;
  maxTranscriptBytes?: number;
  now?: () => number;
  /** HTTP callers must finish before the existing phone's five-second deadline. */
  rateLimitWaitMs?: number;
  transportFactory?: () => AcpTransport;
  requestTimeoutMs?: number;
  reconnectDelayMs?: number;
}

/** Official Antigravity ACP v1. The transport may attach to an independent Node Host. */
export class AgyAdapter extends EventEmitter implements BackendAdapter {
  private transport?: AcpTransport;
  private stopped = true;
  private generation = 0;
  private opening?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private nextId = 0;
  private flights = new Map<WireId, Flight>();
  private sessions = new Map<string, Session>();
  private transcriptBytes = 0;
  private loads = new Map<string, Promise<Session>>();
  private sentMessageWrites = new Map<string, Promise<void>>();
  private approvals = new Map<string, Approval>();
  private agentCapabilities: Obj = {};
  private modelCache?: { at: number; value: ModelOption[] };
  private modelRead?: Promise<ModelOption[]>;
  private catalogRead?: { generation: number; revision: number; promise: Promise<Session[]> };
  private catalogRevision = 0;
  private catalogCache?: { generation: number; at: number; sessions: Session[] };
  private rateLimitCache?: {
    at: number;
    data: RateLimitsSnapshot;
    models: ModelOption[];
  };
  private rateLimitRead?: Promise<RateLimitsSnapshot>;
  private previewQueue = new Map<string, { session: Session; revision: number }>();
  private previewRead?: Promise<void>;
  private messageTimeReads = new Map<string, Promise<AgyMessageTimeHistory>>();
  private messageTimeReadCount = 0;
  private _connection: ConnectionState = {
    connected: false,
    message: 'agy ACP 尚未连接',
    sharedBackend: false,
  };
  constructor(private readonly options: AgyAdapterOptions) {
    super();
  }
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
  get connection(): ConnectionState {
    return { ...this._connection };
  }
  get capabilities(): Capabilities {
    return {
      images:
        this._connection.connected && obj(this.agentCapabilities.promptCapabilities).image === true,
      planMode: this._connection.connected,
      liveControl: this._connection.connected,
    };
  }
  private event(event: GatewayEvent, session?: Session): void {
    this.emit('event', {
      ...event,
      notificationEligible: !!session && !session.loading && session.thread.isSubagent === false,
    });
  }
  connect(): Promise<void> {
    this.stopped = false;
    if (this._connection.connected) return Promise.resolve();
    if (this.opening) return this.opening;
    if (this.retry) clearTimeout(this.retry);
    const generation = ++this.generation;
    const promise = this.open(generation).finally(() => {
      if (this.opening === promise) this.opening = undefined;
    });
    this.opening = promise;
    return promise;
  }
  private async open(generation: number): Promise<void> {
    try {
      const transport = this.options.transportFactory?.() ?? new StdioAcpTransport(this.options);
      this.transport = transport;
      transport.on('message', (message) => {
        if (generation === this.generation) this.receive(obj(message));
      });
      transport.on('close', (error) => {
        if (generation === this.generation) this.disconnected(error);
      });
      const result = obj(
        await this.rpc('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'codex-phone', title: 'Codex Phone', version: '0.1.0' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
        }),
      );
      if (generation !== this.generation || this.stopped)
        throw new CodexError('DISCONNECTED', 'agy 连接已变化');
      if (result.protocolVersion !== 1)
        throw new CodexError('AGY_PROTOCOL', 'agy ACP 协议版本不兼容');
      this.agentCapabilities = obj(result.agentCapabilities);
      this._connection = {
        connected: true,
        sharedBackend: false,
        serverVersion: str(obj(result.agentInfo).version),
        message: 'Antigravity ACP 已连接',
      };
      this.event({ type: 'connection', connection: this.connection });
      // Warm the independent read-only CLI query without delaying ACP readiness.
      if (this.options.loadRateLimits) void this.rateLimits().catch(() => {});
    } catch (error) {
      if (generation === this.generation) this.disconnected(error);
      throw error;
    }
  }
  private disconnected(error: unknown): void {
    ++this.generation;
    this.transport?.close();
    this.transport = undefined;
    this.opening = undefined;
    for (const pending of this.flights.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(
        new CodexError(
          pending.mutation ? 'OUTCOME_UNKNOWN' : 'DISCONNECTED',
          pending.mutation
            ? '连接中断，操作结果待确认，请同步后核对，不会自动重发'
            : 'agy ACP 连接已中断',
        ),
      );
    }
    this.flights.clear();
    for (const approval of this.approvals.values())
      this.event({
        type: 'request.resolved',
        threadId: approval.request.threadId,
        requestId: approval.request.id,
        reason: 'expired',
      });
    this.approvals.clear();
    this.loads.clear();
    this.modelCache = undefined;
    this.modelRead = undefined;
    this.catalogRead = undefined;
    this.catalogCache = undefined;
    this.rateLimitCache = undefined;
    this.rateLimitRead = undefined;
    this.previewQueue.clear();
    this.previewRead = undefined;
    this.messageTimeReads.clear();
    for (const session of this.sessions.values()) {
      session.previewRevision++;
      session.previewReadAt = 0;
      session.loaded = false;
      session.writable = false;
      session.loading = false;
      session.historyRevision = undefined;
      session.historyCheckedAt = 0;
      session.historyDirty = false;
      session.historyCheck = undefined;
      session.historyBaselineRead = undefined;
      session.timeHydrationSource = undefined;
      session.promptCount = 0;
      session.echoTexts.clear();
      session.echoMessageIds.clear();
      for (const prompt of session.prompts) {
        if (!prompt.confirmed) this.publishDelivery(session, prompt, 'unknown');
      }
      session.prompts = [];
      if (session.thread.status === 'active') {
        session.thread.status = 'notLoaded';
        delete session.thread.activeTurnId;
        session.warning = 'agy 连接中断，任务结果尚未确认；同步会话后核对，不会重发消息';
      }
    }
    this._connection = {
      connected: false,
      sharedBackend: false,
      message:
        error instanceof CodexError && !['OUTCOME_UNKNOWN', 'DISCONNECTED'].includes(error.code)
          ? error.message
          : 'agy ACP 连接已中断',
      errorCode: error instanceof CodexError ? error.code : 'AGY_UNAVAILABLE',
    };
    this.event({ type: 'connection', connection: this.connection });
    if (!this.stopped && !this.retry) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.connect().catch(() => {});
      }, this.options.reconnectDelayMs ?? 3000);
      this.retry.unref();
    }
  }
  close(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    this.disconnected(new CodexError('DISCONNECTED', 'agy ACP 已关闭'));
  }
  /** Await receipt persistence after close, including transitions queued by an in-flight send. */
  async flushSentMessages(): Promise<void> {
    const failures: unknown[] = [];
    while (this.sentMessageWrites.size) {
      const results = await Promise.allSettled([...this.sentMessageWrites.values()]);
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
    }
    if (failures.length) throw new AggregateError(failures, '发送记录未能全部保存');
  }
  private request(
    method: string,
    params: Obj,
    mutation = false,
    timeout = this.options.requestTimeoutMs ?? 30_000,
  ): { result: Promise<unknown>; written: Promise<void> } {
    const transport = this.transport;
    if (!transport) throw new CodexError('BACKEND_UNAVAILABLE', 'agy ACP 尚未连接');
    const generation = this.generation;
    const id = ++this.nextId;
    const result = new Promise<unknown>((resolve, reject) => {
      const pending: Flight = { resolve, reject, mutation };
      if (timeout > 0) {
        pending.timer = setTimeout(() => {
          this.flights.delete(id);
          reject(
            new CodexError(
              mutation ? 'OUTCOME_UNKNOWN' : 'TIMEOUT',
              mutation
                ? 'agy 操作未及时确认，请同步后核对，不会自动重发'
                : 'agy 请求超时，请稍后重试',
            ),
          );
        }, timeout);
        pending.timer.unref();
      }
      this.flights.set(id, pending);
    });
    void result.catch(() => {});
    const written = transport.send({ jsonrpc: '2.0', id, method, params }).catch((error) => {
      const pending = this.flights.get(id);
      if (pending?.timer) clearTimeout(pending.timer);
      this.flights.delete(id);
      const failure = mutation
        ? new CodexError('OUTCOME_UNKNOWN', 'agy 写入连接中断，操作结果待确认，请先同步核对')
        : error;
      pending?.reject(failure);
      if (generation === this.generation) this.disconnected(failure);
      throw failure;
    });
    void written.catch(() => {});
    return { result, written };
  }
  private async rpc(
    method: string,
    params: Obj,
    mutation = false,
    timeout?: number,
  ): Promise<unknown> {
    const request = this.request(method, params, mutation, timeout);
    await request.written;
    return request.result;
  }
  private receive(message: Obj): void {
    if (typeof message.method === 'string') {
      if (typeof message.id === 'number' || typeof message.id === 'string')
        this.reverse(message.id, message.method, obj(message.params));
      else if (message.method === 'session/update') this.update(obj(message.params));
      return;
    }
    if (typeof message.id !== 'number' && typeof message.id !== 'string') return;
    const pending = this.flights.get(message.id);
    if (!pending) return;
    this.flights.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.error) {
      const error = obj(message.error);
      pending.reject(
        new CodexError(`AGY_${String(error.code)}`, str(error.message, 'agy 请求失败')),
      );
    } else pending.resolve(message.result);
  }
  private session(id: string, raw: Obj = {}): Session {
    let session = this.sessions.get(id);
    if (!session) {
      if (this.sessions.size >= 20_000)
        throw new CodexError('AGY_SESSION_LIMIT', 'agy 会话索引超过容量限制，请缩小目标范围后重试');
      session = {
        thread: {
          id,
          title: str(raw.title, 'Antigravity 会话'),
          preview: '',
          cwd: str(raw.cwd),
          status: 'notLoaded',
          updatedAt: 0,
          source: 'antigravity',
          canAcceptDirectInput: true,
        },
        items: new Map(),
        tools: new Map(),
        bytes: 0,
        order: [],
        stableItemIds: new Set(),
        loaded: false,
        writable: false,
        loading: false,
        sequence: 0,
        historyTurn: 0,
        historyVersion: 0,
        mutating: false,
        config: [],
        modes: [],
        settings: {},
        promptCount: 0,
        echoTexts: new Set(),
        echoMessageIds: new Set(),
        prompts: [],
        previewRevision: 0,
        previewReadAt: 0,
        catalogUpdatedAt: 0,
        lastUsedAt: this.now(),
        historyCheckedAt: 0,
        historyDirty: false,
        timeHydrationNeeded: true,
        contentVersion: 0,
      };
      this.sessions.set(id, session);
    }
    if (typeof raw.title === 'string') session.thread.title = raw.title;
    if (typeof raw.cwd === 'string') session.thread.cwd = raw.cwd;
    const updated =
      typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : num(raw.updatedAt);
    if (updated && Number.isFinite(updated)) {
      if (updated > session.catalogUpdatedAt) {
        session.previewRevision++;
        session.catalogUpdatedAt = updated;
        // A local confirmed prompt may be newer than a delayed catalog row.
        if (updated > session.thread.updatedAt) session.previewReadAt = 0;
        // A catalog timestamp is only a hint. Validate actual step content;
        // touching a session's access time must never invalidate its transcript.
        if (session.loaded && !session.loading) {
          session.historyCheckedAt = 0;
          this.checkHistory(id);
        }
      }
      session.thread.updatedAt = Math.max(session.thread.updatedAt, updated);
    }
    const meta = obj(raw._meta);
    if (raw.parentSessionId || meta.parentSessionId) session.thread.isSubagent = true;
    return session;
  }
  private async catalog(indexed = false): Promise<Session[]> {
    await this.connect();
    const generation = this.generation;
    const revision = this.catalogRevision;
    const cached = this.catalogCache;
    if (
      cached?.generation === generation &&
      (indexed ||
        (this.now() >= cached.at &&
          this.now() - cached.at < (this.options.catalogMaxAgeMs ?? 30_000)))
    )
      return cached.sessions;
    if (this.catalogRead?.generation === generation && this.catalogRead.revision === revision)
      return this.catalogRead.promise;
    const promise = this.readCatalog(generation, revision)
      .then((sessions) => {
        if (generation === this.generation && revision === this.catalogRevision)
          this.catalogCache = { generation, at: this.now(), sessions };
        return sessions;
      })
      .finally(() => {
        if (this.catalogRead?.promise === promise) this.catalogRead = undefined;
      });
    this.catalogRead = { generation, revision, promise };
    return promise;
  }
  invalidateCatalog(): void {
    this.catalogRevision++;
    this.catalogCache = undefined;
  }
  private async readCatalog(generation: number, revision: number): Promise<Session[]> {
    const found: Session[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const result = obj(await this.rpc('session/list', cursor ? { cursor } : {}));
      if (!Array.isArray(result.sessions))
        throw new CodexError('AGY_PROTOCOL', 'agy 会话列表格式不正确');
      if (generation !== this.generation) throw new CodexError('DISCONNECTED', 'agy 连接已变化');
      // An explicit refresh supersedes an older read, including its metadata.
      if (revision !== this.catalogRevision) return this.catalog();
      for (const raw of result.sessions) {
        const row = obj(raw);
        if (str(row.sessionId)) found.push(this.session(str(row.sessionId), row));
      }
      cursor = str(result.nextCursor) || undefined;
      if (!cursor) return found;
      if (seen.has(cursor)) break;
      seen.add(cursor);
    }
    throw new CodexError('AGY_LIST_INCOMPLETE', 'agy 会话列表未能完整加载，请稍后重试');
  }
  async listThreads(
    options: {
      cursor?: string;
      search?: string;
      cwd?: string;
      indexed?: boolean;
      includePreviews?: boolean;
    } = {},
  ): Promise<{ data: ThreadSummary[]; nextCursor: string | null }> {
    const catalog = await this.catalog(options.indexed);
    const all = catalog
      .map((s) => s.thread)
      .filter(
        (t) =>
          (options.cwd === undefined || options.cwd === t.cwd) &&
          (!options.search || t.title.toLowerCase().includes(options.search.toLowerCase())),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const offset = this.offset(options.cursor, 'agy-list:');
    const page = all.slice(offset, offset + 100);
    if (options.includePreviews !== false)
      this.queuePreviews(page.map((thread) => this.sessions.get(thread.id)!));
    return {
      data: page.map((t) => ({ ...t })),
      nextCursor: offset + 100 < all.length ? `agy-list:${offset + 100}` : null,
    };
  }
  private setPreview(session: Session, text: string): void {
    const preview = userMessagePreview(/^(?:\s*\[图片\])+\s*$/.test(text) ? '[图片]' : text);
    session.previewRevision++;
    session.previewReadAt = Date.now();
    this.previewQueue.delete(session.thread.id);
    if (preview === session.thread.preview) return;
    session.thread.preview = preview;
    // Preview enrichment is not new conversation activity or a system reminder.
    this.event({ type: 'thread.changed', thread: { ...session.thread } });
  }
  private historyPreview(session: Session): void {
    for (let index = session.order.length - 1; index >= 0; index--) {
      const item = session.items.get(session.order[index])!;
      if (item.role === 'user' && (!item.delivery || item.delivery === 'confirmed')) {
        this.setPreview(session, item.text || (item.images?.length ? '[图片]' : ''));
        return;
      }
    }
    this.setPreview(session, '');
  }
  private queuePreviews(sessions: Session[]): void {
    if (!this.options.loadPreviews || this.stopped || !this._connection.connected) return;
    for (const session of [...sessions].sort((a, b) => a.previewReadAt - b.previewReadAt)) {
      if (
        !isAgyPreviewSessionId(session.thread.id) ||
        session.loading ||
        session.mutating ||
        session.promptCount ||
        Date.now() - session.previewReadAt < 30_000 ||
        this.previewQueue.has(session.thread.id)
      )
        continue;
      if (this.previewQueue.size >= 200) break;
      session.previewReadAt = Date.now();
      this.previewQueue.set(session.thread.id, { session, revision: session.previewRevision });
    }
    if (!this.previewQueue.size || this.previewRead) return;
    const generation = this.generation;
    const pending = this.readPreviews(generation).finally(() => {
      if (this.previewRead === pending) this.previewRead = undefined;
      if (generation === this.generation) this.queuePreviews([]);
    });
    this.previewRead = pending;
  }
  private async readPreviews(generation: number): Promise<void> {
    const batch = [...this.previewQueue.values()].slice(0, 100);
    for (const { session } of batch) this.previewQueue.delete(session.thread.id);
    try {
      const result = await this.options.loadPreviews!(
        batch.map(({ session }) => session.thread.id),
      );
      if (generation !== this.generation || this.stopped || !this._connection.connected) return;
      for (const { session, revision } of batch) {
        if (
          session.previewRevision !== revision ||
          session.loading ||
          session.mutating ||
          session.promptCount
        )
          continue;
        const value = Object.hasOwn(result, session.thread.id)
          ? result[session.thread.id]
          : undefined;
        if (typeof value === 'string') this.setPreview(session, value);
      }
    } catch {
      // Missing Python, unsupported layouts, and read errors must not block lists.
    }
  }
  async listWorkspaces(indexed = false): Promise<WorkspaceSummary[]> {
    const groups = new Map<string, WorkspaceSummary>();
    for (const { thread: t } of await this.catalog(indexed)) {
      let group = groups.get(t.cwd);
      if (!group) {
        group = { cwd: t.cwd, threadCount: 0, activeCount: 0, updatedAt: 0, visibilityThreads: [] };
        groups.set(t.cwd, group);
      }
      group.threadCount++;
      if (t.status === 'active') group.activeCount++;
      group.updatedAt = Math.max(group.updatedAt, t.updatedAt);
      group.visibilityThreads!.push({
        id: t.id,
        status: t.status,
        updatedAt: t.updatedAt,
        ...(t.activeTurnId ? { activeTurnId: t.activeTurnId } : {}),
      });
    }
    return [...groups.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async workspaceDirectory(path: string): Promise<boolean> {
    if (!path.startsWith('/') || /[\0\r\n]/.test(path)) return false;
    if (this.options.workspaceDirectory) return this.options.workspaceDirectory(path);
    try {
      return (await stat(path)).isDirectory();
    } catch {
      return false;
    }
  }
  private offset(cursor: string | undefined, prefix: string): number {
    if (!cursor) return 0;
    if (!cursor.startsWith(prefix) || !/^\d+$/.test(cursor.slice(prefix.length)))
      throw new CodexError('INVALID_CURSOR', '会话分页已失效，请重新同步');
    const n = Number(cursor.slice(prefix.length));
    if (!Number.isSafeInteger(n)) throw new CodexError('INVALID_CURSOR', '分页信息无效');
    return n;
  }
  private async load(id: string, refresh = false): Promise<Session> {
    await this.connect();
    const existing = this.sessions.get(id);
    const pending = this.loads.get(id);
    if (pending) return pending;
    if (
      existing?.loaded &&
      ((!refresh && !existing.historyDirty) || this.protectedHistory(existing))
    ) {
      existing.lastUsedAt = this.now();
      if (existing.timeHydrationNeeded) this.hydrateMessageTimes(existing, this.generation);
      if (!refresh) this.checkHistory(id);
      return existing;
    }
    const generation = this.generation;
    const task = (async () => {
      if (!existing?.thread.cwd) await this.catalog();
      const session = this.sessions.get(id);
      if (!session?.thread.cwd)
        throw new CodexError('THREAD_NOT_FOUND', '未找到该 agy 会话或其工作目录');
      if (this.agentCapabilities.loadSession !== true)
        throw new CodexError('HISTORY_UNAVAILABLE', '当前 agy 未提供会话历史加载能力');
      session.previewRevision++;
      this.previewQueue.delete(id);
      const previousItems = session.items,
        previousOrder = session.order,
        previousTools = session.tools,
        previousStableIds = session.stableItemIds,
        previousTimeSource = session.timeHydrationSource,
        previousComplete = session.loaded,
        previousBytes = session.bytes;
      this.transcriptBytes -= session.bytes;
      session.bytes = 0;
      session.items = new Map();
      session.tools = new Map();
      session.order = [];
      session.stableItemIds = new Set();
      const loadingItems = session.items;
      session.sequence = 0;
      session.historyTurn = 0;
      session.streamKey = undefined;
      session.streamType = undefined;
      session.loading = true;
      session.lastUsedAt = this.now();
      session.timeHydrationNeeded = true;
      session.timeHydrationSource = undefined;
      try {
        // The revision must bracket the replay. A read taken only after load
        // could otherwise bless newer external steps as the version of old text.
        const beforeRevision = await this.readHistoryRevision(session);
        if (generation !== this.generation) throw new CodexError('DISCONNECTED', 'agy 连接已变化');
        const result = obj(
          await this.rpc(
            'session/load',
            { sessionId: id, cwd: session.thread.cwd, mcpServers: [] },
            false,
            this.options.requestTimeoutMs ?? 120_000,
          ),
        );
        if (generation !== this.generation) throw new CodexError('DISCONNECTED', 'agy 连接已变化');
        session.loaded = true;
        session.historyVersion++;
        session.thread.status = 'idle';
        delete session.thread.activeTurnId;
        session.warning = undefined;
        this.configuration(session, result);
        const restored = applyAgyMessageTimes(
          session.order.map((itemId) => session.items.get(itemId)!),
          {
            previous: previousOrder.map((itemId) => previousItems.get(itemId)!),
            previousComplete,
            stableIds: session.stableItemIds,
            previousStableIds,
          },
        );
        for (const item of restored)
          if (item !== session.items.get(item.id)) this.put(session, item, false);
        if (generation !== this.generation) throw new CodexError('DISCONNECTED', 'agy 连接已变化');
        let journalWarning = '';
        if (this.options.sentMessages) {
          let records: AgySentMessage[] | undefined;
          try {
            // The adapter queues transitions before invoking the store. A load
            // must not overtake an already confirmed transition still awaiting I/O.
            await this.sentMessageWrites.get(id);
            records = await this.options.sentMessages.load(id);
          } catch {
            journalWarning = '本机发送记录暂不可用，当前历史可能缺少手机发出的消息';
          }
          if (generation !== this.generation)
            throw new CodexError('DISCONNECTED', 'agy 连接已变化');
          if (records?.length) {
            const native = session.order.map((itemId) => session.items.get(itemId)!);
            const merged = mergeAgySentMessages(native, records);
            session.timeHydrationSource = native;
            this.transcriptBytes -= session.bytes;
            session.bytes = 0;
            session.items.clear();
            session.order = [];
            for (const item of merged) {
              this.put(session, item, false);
              if (generation !== this.generation)
                throw new CodexError('DISCONNECTED', 'agy 连接已变化');
            }
          }
        }
        const afterRevision = await this.readHistoryRevision(session);
        if (generation !== this.generation) throw new CodexError('DISCONNECTED', 'agy 连接已变化');
        session.historyRevision =
          beforeRevision !== undefined && beforeRevision === afterRevision
            ? afterRevision
            : undefined;
        session.historyDirty =
          beforeRevision !== undefined &&
          afterRevision !== undefined &&
          beforeRevision !== afterRevision;
        session.historyCheckedAt = this.now();
        if (this.options.loadHistoryRevision && !session.historyRevision)
          session.warning = session.historyDirty
            ? '加载期间会话在其他客户端发生变化，将继续核对历史；也可手动完整同步'
            : '历史更新校验暂不可用；当前显示已读取内容，可手动完整同步';
        if (journalWarning)
          session.warning = [session.warning, journalWarning].filter(Boolean).join('；');
        this.hydrateMessageTimes(session, generation);
        this.historyPreview(session);
        return session;
      } catch (error) {
        if (session.items === loadingItems) {
          this.transcriptBytes += previousBytes - session.bytes;
          session.bytes = previousBytes;
          session.items = previousItems;
          session.order = previousOrder;
          session.tools = previousTools;
          session.stableItemIds = previousStableIds;
          session.timeHydrationSource = previousTimeSource;
        }
        // ACP load replays through untagged notifications. After a timeout there
        // is no safe way to distinguish late replay from the next load.
        if (
          generation === this.generation &&
          error instanceof CodexError &&
          error.code === 'TIMEOUT'
        )
          this.disconnected(
            new CodexError('AGY_HISTORY_TIMEOUT', 'agy 历史载入超时，已重建连接以避免混入迟到消息'),
          );
        throw error;
      } finally {
        if (generation === this.generation) {
          session.loading = false;
          session.streamKey = undefined;
          session.streamType = undefined;
        }
      }
    })().finally(() => {
      if (this.loads.get(id) === task) this.loads.delete(id);
    });
    this.loads.set(id, task);
    return task;
  }
  private protectedHistory(session: Session): boolean {
    return (
      session.promptCount > 0 ||
      session.mutating ||
      session.prompts.some((p) => !p.confirmed) ||
      [...this.approvals.values()].some((a) => a.request.threadId === session.thread.id)
    );
  }
  private async readHistoryRevision(session: Session): Promise<string | undefined> {
    if (!this.options.loadHistoryRevision) return;
    try {
      const revision = await this.options.loadHistoryRevision(session.thread.id);
      return typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) ? revision : undefined;
    } catch {
      return undefined;
    }
  }
  /** Cheap, throttled validation for an actively viewed conversation. Never expires its text. */
  checkHistory(threadId: string): void {
    const session = this.sessions.get(threadId);
    if (
      !session?.loaded ||
      session.loading ||
      !this.options.loadHistoryRevision ||
      this.stopped ||
      !this._connection.connected ||
      this.protectedHistory(session) ||
      session.historyCheck ||
      session.historyBaselineRead ||
      (this.now() >= session.historyCheckedAt &&
        this.now() - session.historyCheckedAt < (this.options.historyCheckIntervalMs ?? 30_000))
    )
      return;
    session.historyCheckedAt = this.now();
    const generation = this.generation;
    const contentVersion = session.contentVersion;
    const check = (async () => {
      const revision = await this.readHistoryRevision(session);
      if (
        generation !== this.generation ||
        !session.loaded ||
        session.loading ||
        session.contentVersion !== contentVersion ||
        this.protectedHistory(session)
      )
        return;
      if (!revision) {
        const warning = '历史更新校验暂不可用；当前显示已读取内容，可手动完整同步';
        if (session.warning !== warning) {
          session.warning = warning;
          this.event({ type: 'resync', threadId });
        }
        return;
      }
      if (revision === session.historyRevision) {
        if (session.warning === '历史更新校验暂不可用；当前显示已读取内容，可手动完整同步') {
          session.warning = undefined;
          this.event({ type: 'resync', threadId });
        }
        return;
      }
      // Catalog timestamps alone are insufficient: ACP itself can touch them.
      // Only changed committed step bytes (or a missing baseline) require replay.
      session.historyDirty = true;
      await this.load(threadId, true);
      if (generation === this.generation) this.event({ type: 'resync', threadId });
    })()
      .catch(() => {
        if (generation === this.generation && session.loaded) {
          session.warning = '检测到会话变化，但历史更新未完成；请手动完整同步';
          this.event({ type: 'resync', threadId });
        }
      })
      .finally(() => {
        if (session.historyCheck === check) session.historyCheck = undefined;
      });
    session.historyCheck = check;
  }
  private captureOwnHistoryRevision(session: Session): void {
    session.historyRevision = undefined;
    const generation = this.generation;
    const contentVersion = session.contentVersion;
    const read = this.readHistoryRevision(session)
      .then((revision) => {
        if (
          generation !== this.generation ||
          !session.loaded ||
          session.loading ||
          session.contentVersion !== contentVersion ||
          session.promptCount ||
          session.prompts.some((prompt) => !prompt.confirmed)
        )
          return;
        session.historyRevision = revision;
        session.historyCheckedAt = this.now();
        session.historyDirty = false;
      })
      .finally(() => {
        if (session.historyBaselineRead === read) session.historyBaselineRead = undefined;
      });
    session.historyBaselineRead = read;
  }
  private hydrateMessageTimes(session: Session, generation: number): void {
    if (!this.options.loadMessageTimes || this.stopped || !this._connection.connected) return;
    const items = session.items;
    const source = session.timeHydrationSource;
    const captured = source ?? session.order.map((id) => items.get(id)!);
    const contentVersion = session.contentVersion;
    if (!captured.some((item) => item.type === 'userMessage' || item.type === 'agentMessage'))
      return;
    let read = this.messageTimeReads.get(session.thread.id);
    if (!read) {
      // Navigating between many conversations must not spawn unbounded SSH reads.
      // A skipped optional read is retried by the next explicit history refresh.
      if (this.messageTimeReadCount >= 4) return;
      this.messageTimeReadCount++;
      const pending = Promise.resolve()
        .then(() => this.options.loadMessageTimes!(session.thread.id))
        .finally(() => {
          this.messageTimeReadCount--;
          if (this.messageTimeReads.get(session.thread.id) === pending)
            this.messageTimeReads.delete(session.thread.id);
        });
      read = pending;
      this.messageTimeReads.set(session.thread.id, read);
    }
    session.timeHydrationNeeded = false;
    void read
      .then((history) => {
        if (
          this.stopped ||
          generation !== this.generation ||
          session.items !== items ||
          session.loading ||
          !this._connection.connected
        )
          return;
        if (source && session.contentVersion !== contentVersion) {
          session.timeHydrationNeeded = true;
          return;
        }
        const current = session.order.map((id) => items.get(id)!);
        const currentById = new Map(current.map((item) => [item.id, item]));
        let changed = false;
        for (const item of applyAgyMessageTimes(source ?? current, { history })) {
          const previous = currentById.get(item.id);
          if (
            !previous ||
            item.createdAt === undefined ||
            item.createdAt === previous.createdAt ||
            item.type !== previous.type ||
            item.text !== previous.text ||
            items.get(item.id) !== previous
          )
            continue;
          this.put(session, { ...previous, createdAt: item.createdAt }, false);
          if (generation !== this.generation) return;
          changed = true;
        }
        // Old clients append unknown item.updated IDs. A single refresh keeps
        // different clients' history pages intact and includes no old messages.
        // Identical reloads preserve these times and do not repeat this event.
        if (changed) this.event({ type: 'resync', threadId: session.thread.id });
      })
      .catch(() => {
        // Optional metadata failures must not block or erase the actual history.
        if (generation === this.generation && session.items === items)
          session.timeHydrationNeeded = true;
      });
  }
  private view(session: Session, cursor?: string): ThreadSnapshot {
    const end = cursor
      ? this.offset(cursor, `agy-history:${session.thread.id}:${session.historyVersion}:`)
      : session.order.length;
    if (end > session.order.length)
      throw new CodexError('INVALID_CURSOR', '会话历史已变化，请重新同步');
    const start = Math.max(0, end - 80);
    const items = session.order.slice(start, end).map((id) => ({ ...session.items.get(id)! }));
    let contextUser: ConversationItem | undefined;
    for (let index = start - 1; index >= 0; index--) {
      const item = session.items.get(session.order[index])!;
      if (item.role === 'user') {
        contextUser = { ...item };
        break;
      }
    }
    return {
      thread: { ...session.thread },
      readOnly: !session.writable || !this._connection.connected,
      items,
      ...(contextUser ? { contextUser } : {}),
      pendingRequests: [...this.approvals.values()]
        .filter((a) => a.request.threadId === session.thread.id)
        .map((a) => ({ ...a.request })),
      nextCursor: start
        ? `agy-history:${session.thread.id}:${session.historyVersion}:${start}`
        : null,
      settings: { ...session.settings },
      ...(session.metadata ? { metadata: structuredClone(session.metadata) } : {}),
      ...(session.warning ? { warning: session.warning } : {}),
    };
  }
  async snapshot(
    threadId: string,
    cursor?: string,
    options?: HistoryReadOptions,
  ): Promise<ThreadSnapshot> {
    const session = await this.load(threadId);
    // Preloading should save the result of a due source check, not a stale tail
    // that needs another list visit. The checker is throttled and only replays
    // committed changes; active prompts/approvals retain their existing guard.
    if (options?.waitForHistoryCheck && !cursor) await session.historyCheck;
    // A completed background check may start replay between the resolved cache
    // read above and this continuation. Never expose the replay's partial map.
    if (this.loads.has(threadId)) await this.loads.get(threadId);
    // Existing clients refresh the usage sheet through a conversation reload.
    if (!cursor && this.options.loadRateLimits) void this.rateLimits().catch(() => {});
    return this.view(session, cursor);
  }
  async subscribe(threadId: string, _retryWrite = false): Promise<ThreadSnapshot> {
    const session = await this.load(threadId);
    if (this.loads.has(threadId)) await this.loads.get(threadId);
    session.writable = true;
    if (this.options.loadRateLimits) void this.rateLimits().catch(() => {});
    return this.view(session);
  }
  /** Explicit recovery, never an automatic retry of prompts or approvals. */
  async refreshSnapshot(threadId: string): Promise<ThreadSnapshot> {
    return this.view(await this.load(threadId, true));
  }
  async createThread(
    input: CreateThreadInput,
    assertAuthorized?: () => void,
  ): Promise<ThreadSnapshot> {
    await this.connect();
    assertAuthorized?.();
    const result = obj(await this.rpc('session/new', { cwd: input.cwd, mcpServers: [] }, true));
    const id = str(result.sessionId);
    if (!id) throw new CodexError('AGY_PROTOCOL', 'agy 未返回新会话 ID，请先核对会话列表');
    const session = this.session(id, {
      cwd: input.cwd,
      title: '新 Antigravity 会话',
      updatedAt: Date.now(),
    });
    session.thread.isSubagent = false;
    session.thread.status = 'idle';
    session.loaded = true;
    session.writable = true;
    this.invalidateCatalog();
    this.captureOwnHistoryRevision(session);
    this.configuration(session, result);
    try {
      await this.settings(session, input, assertAuthorized);
    } catch (error) {
      session.warning = `会话已创建，但所选设置未生效：${errorMessage(error)}。请核对当前模型和模式后发送。`;
      if (error instanceof CodexError && error.code === 'OUTCOME_UNKNOWN') session.writable = false;
    }
    this.event({ type: 'thread.changed', thread: { ...session.thread } }, session);
    return this.view(session);
  }
  async renameThread(
    _threadId: string,
    _value: unknown,
    _assertAuthorized?: () => void,
  ): Promise<{ thread: ThreadSummary }> {
    throw new CodexError('RENAME_UNAVAILABLE', '当前 agy ACP 不支持直接修改会话名称');
  }
  private configuration(session: Session, result: Obj): void {
    if (Array.isArray(result.configOptions)) session.config = result.configOptions.map(obj);
    const modes = obj(result.modes);
    if (Array.isArray(modes.availableModes)) session.modes = modes.availableModes.map(obj);
    if (typeof modes.currentModeId === 'string') session.currentMode = modes.currentModeId;
    for (const option of session.config) {
      if (typeof option.currentValue !== 'string') continue;
      if (option.category === 'model' || option.id === 'model') {
        session.settings.model = option.currentValue;
        session.thread.model = option.currentValue;
      }
      if (
        option.id === 'thought_level' ||
        option.id === 'thinking_level' ||
        option.id === 'thinkingLevel' ||
        option.id === 'effort' ||
        option.id === 'reasoning_effort'
      )
        session.settings.effort = option.currentValue;
      if (option.category === 'mode' || option.id === 'mode')
        session.currentMode = option.currentValue;
    }
    if (session.currentMode)
      session.settings.mode = session.currentMode === 'plan' ? 'plan' : 'default';
  }
  private choices(option: Obj): Obj[] {
    return arr(option.options).flatMap((v) => {
      const o = obj(v);
      return Array.isArray(o.options) ? o.options.map(obj) : [o];
    });
  }
  private async settings(
    session: Session,
    input: SessionSettings,
    assertAuthorized?: () => void,
  ): Promise<void> {
    const generation = this.generation;
    for (const key of ['model', 'effort', 'mode'] as const) {
      const value = input[key];
      if (!value || value === session.settings[key]) continue;
      if (session.promptCount)
        throw new CodexError('TURN_ACTIVE', '运行中请先停止任务再调整模型或模式');
      const option = session.config.find((o) =>
        key === 'model'
          ? o.category === 'model' || o.id === 'model'
          : key === 'mode'
            ? o.category === 'mode' || o.id === 'mode'
            : [
                'thought_level',
                'thinking_level',
                'thinkingLevel',
                'effort',
                'reasoning_effort',
              ].includes(str(o.id)),
      );
      assertAuthorized?.();
      if (generation !== this.generation)
        throw new CodexError('OUTCOME_UNKNOWN', 'agy 连接已变化，请核对会话设置后重试');
      if (option && this.choices(option).some((o) => o.value === value)) {
        this.configuration(
          session,
          obj(
            await this.rpc(
              'session/set_config_option',
              { sessionId: session.thread.id, configId: option.id, value },
              true,
            ),
          ),
        );
      } else if (key === 'mode' && session.modes.some((m) => m.id === value)) {
        await this.rpc('session/set_mode', { sessionId: session.thread.id, modeId: value }, true);
        session.currentMode = value;
        session.settings.mode = value as 'default' | 'plan';
      } else
        throw new CodexError(
          'SETTING_UNAVAILABLE',
          `当前 agy 会话未提供所选${key === 'model' ? '模型' : key === 'effort' ? '思考强度' : '模式'}`,
        );
      if (generation !== this.generation)
        throw new CodexError('OUTCOME_UNKNOWN', 'agy 连接已变化，请核对会话设置后重试');
    }
  }
  private sessionModels(): ModelOption[] {
    const result = new Map<string, ModelOption>();
    for (const session of this.sessions.values()) {
      if (!session.loaded) continue;
      const model = session.config.find((o) => o.category === 'model' || o.id === 'model');
      const effort = session.config.find((o) =>
        ['thought_level', 'thinking_level', 'thinkingLevel', 'effort', 'reasoning_effort'].includes(
          str(o.id),
        ),
      );
      if (!model) continue;
      for (const option of this.choices(model)) {
        const id = str(option.value);
        if (!id) continue;
        result.set(id, {
          id,
          label: str(option.name, id),
          efforts: effort
            ? this.choices(effort)
                .map((o) => str(o.value))
                .filter(Boolean)
            : [],
          ...(id === model.currentValue ? { isDefault: true } : {}),
          ...(effort && typeof effort.currentValue === 'string'
            ? { defaultEffort: effort.currentValue }
            : {}),
        });
      }
    }
    return [...result.values()];
  }
  async models(): Promise<ModelOption[]> {
    const result = this.sessionModels();
    if (result.length) return result;
    if (!this.options.loadModels) return [];
    if (this.modelCache && Date.now() - this.modelCache.at < 60_000)
      return structuredClone(this.modelCache.value);
    if (this.modelRead) return this.modelRead;
    const generation = this.generation;
    const pending = this.options
      .loadModels()
      .then((value) => {
        if (generation !== this.generation)
          throw new CodexError('DISCONNECTED', 'agy 连接已变化，模型列表待刷新');
        this.modelCache = { at: Date.now(), value: structuredClone(value) };
        return value;
      })
      .finally(() => {
        if (this.modelRead === pending) this.modelRead = undefined;
      });
    this.modelRead = pending;
    return pending;
  }
  async rateLimits(): Promise<RateLimitsSnapshot> {
    const unavailable = (message: string): RateLimitsSnapshot => ({
      status: 'unavailable',
      buckets: [],
      message,
    });
    if (!this._connection.connected) return unavailable('连接已断开，Antigravity 周额度待刷新');
    if (!this.options.loadRateLimits) return unavailable('当前 Antigravity 目标未配置周额度查询');
    // Do not let an older CLI interpret an unknown subcommand as a prompt.
    const version = /^v?(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(this._connection.serverVersion ?? '');
    if (
      !version ||
      !(
        Number(version[1]) > 1 ||
        (Number(version[1]) === 1 &&
          (Number(version[2]) > 5 || (Number(version[2]) === 5 && Number(version[3]) >= 22)))
      )
    )
      return unavailable('周额度查询需要 agy v1.5.22 或更新版本，当前版本尚未确认支持');
    const cached = this.rateLimitCache;
    if (
      cached &&
      Date.now() - cached.at < 30_000 &&
      !cached.data.buckets.some(
        (b) => b.weekly?.resetsAt !== undefined && b.weekly.resetsAt <= Date.now(),
      )
    ) {
      const snapshot = associateAgyQuota(cached.data, [...cached.models, ...this.sessionModels()]);
      this.event({ type: 'rateLimits.updated', rateLimits: structuredClone(snapshot) });
      return snapshot;
    }
    if (!this.rateLimitRead) {
      const generation = this.generation;
      const pending = (async (): Promise<RateLimitsSnapshot> => {
        let data: RateLimitsSnapshot;
        let models: ModelOption[] = [];
        try {
          [data, models] = await Promise.all([
            this.options.loadRateLimits!(),
            this.models().catch(() => []),
          ]);
        } catch {
          data = unavailable(
            '暂时无法读取 Antigravity 周额度，请确认远端 agy 版本和登录状态后刷新',
          );
        }
        if (generation !== this.generation || !this._connection.connected)
          return unavailable('连接已变化，Antigravity 周额度待刷新');
        this.rateLimitCache = { at: Date.now(), data: structuredClone(data), models };
        const snapshot = associateAgyQuota(data, [...models, ...this.sessionModels()]);
        this.event({ type: 'rateLimits.updated', rateLimits: structuredClone(snapshot) });
        return snapshot;
      })().finally(() => {
        if (this.rateLimitRead === pending) this.rateLimitRead = undefined;
      });
      this.rateLimitRead = pending;
    }
    const pending = this.rateLimitRead;
    let timer: NodeJS.Timeout | undefined;
    try {
      return structuredClone(
        await Promise.race([
          pending,
          new Promise<RateLimitsSnapshot>((resolve) => {
            timer = setTimeout(
              () => resolve(unavailable('正在读取 Antigravity 周额度，完成后会自动更新')),
              this.options.rateLimitWaitMs ?? 2000,
            );
            timer.unref();
          }),
        ]),
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async permissionOptions(_threadId: string): Promise<PermissionOptions> {
    return {
      status: 'unavailable',
      profiles: [],
      message: 'Antigravity 的权限模式请在电脑端设置；手机仍可处理单次审批',
    };
  }
  async updatePermissions(
    _threadId: string,
    _profileId: string,
    _assertAuthorized?: () => void,
  ): Promise<{ metadata: ThreadMetadata }> {
    throw new CodexError(
      'PERMISSIONS_UNAVAILABLE',
      '当前 agy ACP 未映射权限配置，不能切换 Codex 权限模式',
    );
  }
  private saveSentMessage(
    session: Session,
    item: ConversationItem,
    anchors?: ConversationItem[],
  ): Promise<void> {
    const store = this.options.sentMessages;
    if (!store) return Promise.resolve();
    const id = session.thread.id;
    const saved = structuredClone(item);
    const savedAnchors = anchors ? structuredClone(anchors) : undefined;
    const pending = (this.sentMessageWrites.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(() => store.save(id, saved, savedAnchors))
      .finally(() => {
        if (this.sentMessageWrites.get(id) === pending) this.sentMessageWrites.delete(id);
      });
    this.sentMessageWrites.set(id, pending);
    return pending;
  }
  private publishDelivery(
    session: Session,
    receipt: PromptReceipt,
    delivery: NonNullable<ConversationItem['delivery']>,
  ): void {
    if (receipt.item.delivery === delivery) return;
    receipt.item = { ...receipt.item, delivery, status: delivery };
    this.put(session, receipt.item);
    void this.saveSentMessage(session, receipt.item).catch(() => {
      session.warning = '消息状态暂未保存，请保留当前会话并核对发送结果';
      this.event({ type: 'resync', threadId: session.thread.id });
    });
  }
  private put(session: Session, item: ConversationItem, broadcast = true): void {
    const bytes = Buffer.byteLength(JSON.stringify(item));
    const previousBytes = session.items.has(item.id)
      ? Buffer.byteLength(JSON.stringify(session.items.get(item.id)))
      : 0;
    const delta = bytes - previousBytes;
    if (delta > 0) this.makeHistoryRoom(session, delta);
    // Fail visibly rather than silently dropping history or growing without bound.
    if (
      session.bytes + delta > 32 * 1024 * 1024 ||
      this.transcriptBytes + delta > (this.options.maxTranscriptBytes ?? 96 * 1024 * 1024) ||
      (!session.items.has(item.id) && session.items.size >= 20_000)
    ) {
      this.disconnected(
        new CodexError(
          'AGY_HISTORY_TOO_LARGE',
          'agy 会话历史超过网关内存上限，请在电脑端压缩较长会话后重试',
        ),
      );
      return;
    }
    session.bytes += delta;
    this.transcriptBytes += delta;
    session.contentVersion++;
    if (!session.items.has(item.id)) session.order.push(item.id);
    session.items.set(item.id, item);
    if (broadcast && !session.loading)
      this.event({ type: 'item.updated', threadId: session.thread.id, item: { ...item } }, session);
  }
  private makeHistoryRoom(current: Session, additionalBytes: number): void {
    const limit = this.options.maxTranscriptBytes ?? 96 * 1024 * 1024;
    if (this.transcriptBytes + additionalBytes <= limit) return;
    const candidates = [...this.sessions.values()]
      .filter(
        (session) =>
          session !== current &&
          session.bytes > 0 &&
          !session.loading &&
          !session.historyCheck &&
          !this.loads.has(session.thread.id) &&
          !this.protectedHistory(session),
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const session of candidates) {
      this.transcriptBytes -= session.bytes;
      session.bytes = 0;
      session.items = new Map();
      session.tools = new Map();
      session.order = [];
      session.stableItemIds = new Set();
      session.loaded = false;
      session.writable = false;
      session.historyRevision = undefined;
      session.historyDirty = false;
      session.timeHydrationSource = undefined;
      session.historyVersion++;
      session.contentVersion++;
      if (this.transcriptBytes + additionalBytes <= limit) return;
    }
  }
  async send(input: SendInput, assertAuthorized?: () => void): Promise<unknown> {
    if (!input.text.trim() && !input.imagePaths?.length)
      throw new CodexError('INVALID_INPUT', '请输入消息或选择图片');
    const session = await this.load(input.threadId);
    const operationGeneration = this.generation;
    if (session.mutating) throw new CodexError('SEND_PENDING', '该会话正在提交消息，请等待结果');
    session.mutating = true;
    try {
      if (!session.writable) throw new CodexError('READ_ONLY', '请先接入该会话再发送消息');
      if (session.prompts.some((prompt) => prompt.item.delivery === 'unknown'))
        throw new CodexError('OUTCOME_UNKNOWN', '上条消息尚未确认，请先同步核对，不会重复发送');
      if (this.flights.size >= 240)
        throw new CodexError('SEND_PENDING', '节点仍在处理较多请求，请等待已有请求完成后再发送');
      if (input.expectedTurnId && input.expectedTurnId !== session.thread.activeTurnId)
        throw new CodexError('TURN_CHANGED', '当前任务已变化，请同步后重试');
      await this.settings(session, input, assertAuthorized);
      const prompt: Obj[] = input.text ? [{ type: 'text', text: input.text }] : [];
      for (const path of input.imagePaths ?? []) {
        if (!this.capabilities.images)
          throw new CodexError('IMAGES_UNAVAILABLE', '当前 agy 不支持图片输入');
        const info = await stat(path);
        if (!info.isFile() || info.size > 12 * 1024 * 1024)
          throw new CodexError('INVALID_IMAGE', '图片不可用或超过大小限制');
        const data = await readFile(path);
        const mimeType =
          data[0] === 0x89 && data.toString('ascii', 1, 4) === 'PNG'
            ? 'image/png'
            : data[0] === 0xff && data[1] === 0xd8
              ? 'image/jpeg'
              : data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP'
                ? 'image/webp'
                : undefined;
        if (!mimeType) throw new CodexError('INVALID_IMAGE', '仅支持 PNG、JPEG 或 WebP 图片');
        prompt.push({ type: 'image', mimeType, data: data.toString('base64') });
      }
      assertAuthorized?.();
      const generation = this.generation;
      if (
        operationGeneration !== this.generation ||
        !this._connection.connected ||
        !session.writable ||
        !session.loaded
      )
        throw new CodexError('DISCONNECTED', 'agy 已断开，尚未发送');
      const turnId = session.thread.activeTurnId ?? randomUUID();
      const item: ConversationItem = {
        id: randomUUID(),
        turnId,
        type: 'userMessage',
        role: 'user',
        text:
          input.text +
          (input.imagePaths?.length ? `\n[附加 ${input.imagePaths.length} 张图片]` : ''),
        createdAt: Date.now(),
        delivery: 'sending',
        status: 'sending',
        ...(input.imagePaths?.length ? { images: [...input.imagePaths] } : {}),
      };
      const textHash = createHash('sha256').update(input.text).digest('hex');
      const receipt: PromptReceipt = {
        item,
        text: input.text,
        confirmed: false,
        offset: 0,
        hasImages: !!input.imagePaths?.length,
        // Repeated text cannot be associated with a particular RPC by echo alone.
        echoAllowed: session.echoTexts.size < 4096 && !session.echoTexts.has(textHash),
      };
      const anchors = session.order.slice(-8).map((id) => session.items.get(id)!);
      this.put(session, item);
      try {
        await this.saveSentMessage(session, item, anchors);
      } catch {
        this.publishDelivery(session, receipt, 'failed');
        throw new CodexError('SEND_RECORD_UNAVAILABLE', '消息记录未能保存，尚未发送，请稍后重试');
      }
      try {
        assertAuthorized?.();
        if (generation !== this.generation || !this._connection.connected || !session.writable)
          throw new CodexError('DISCONNECTED', 'agy 已断开，尚未发送');
        if (this.flights.size >= 240)
          throw new CodexError('SEND_PENDING', '节点仍在处理较多请求，当前消息尚未发送');
      } catch (error) {
        this.publishDelivery(session, receipt, 'failed');
        throw error;
      }
      if (session.echoTexts.size < 4096) session.echoTexts.add(textHash);
      for (const previous of session.prompts)
        if (previous.text === input.text) previous.echoAllowed = receipt.echoAllowed = false;
      session.thread.activeTurnId = turnId;
      session.thread.status = 'active';
      session.thread.updatedAt = Date.now();
      session.promptCount++;
      session.streamKey = undefined;
      session.streamType = undefined;
      session.prompts.push(receipt);
      this.event({ type: 'thread.changed', thread: { ...session.thread } }, session);
      const call = this.request('session/prompt', { sessionId: input.threadId, prompt }, true, 0);
      void call.result.then(
        (result) => {
          if (generation !== this.generation) return;
          this.confirmPrompt(session, receipt);
          const usage = obj(obj(result).usage);
          const last = Object.fromEntries(
            [
              ['totalTokens', num(usage.totalTokens)],
              ['inputTokens', num(usage.inputTokens)],
              ['outputTokens', num(usage.outputTokens)],
              ['cachedInputTokens', num(usage.cachedReadTokens)],
              ['cacheWriteInputTokens', num(usage.cachedWriteTokens)],
              ['reasoningOutputTokens', num(usage.thoughtTokens)],
            ].filter((entry) => entry[1] !== undefined),
          );
          if (Object.keys(last).length) {
            session.metadata = {
              tokenUsage: { ...session.metadata?.tokenUsage, updatedAt: Date.now(), turnId, last },
            };
            this.event(
              {
                type: 'thread.metadata.updated',
                threadId: session.thread.id,
                metadata: session.metadata,
              },
              session,
            );
          }
          session.promptCount = Math.max(0, session.promptCount - 1);
          session.prompts = session.prompts.filter((p) => p !== receipt);
          if (!session.promptCount)
            this.finish(
              session,
              turnId,
              str(obj(result).stopReason) === 'cancelled' ? 'interrupted' : 'completed',
            );
        },
        (error) => {
          if (generation !== this.generation) return;
          if (!(error instanceof CodexError) || !/^AGY_-\d+$/.test(error.code)) {
            // A failed write callback can mean partial delivery even when the
            // transport has not emitted close. Retire this connection and force
            // history reconciliation; never turn uncertainty into a rejection.
            this.disconnected(
              new CodexError('OUTCOME_UNKNOWN', 'agy 消息传输结果待确认，请重新同步后核对'),
            );
            return;
          }
          receipt.failure = error;
          session.prompts = session.prompts.filter((p) => p !== receipt);
          session.promptCount = Math.max(0, session.promptCount - 1);
          if (!receipt.confirmed) this.publishDelivery(session, receipt, 'failed');
          this.put(session, {
            id: randomUUID(),
            turnId,
            type: 'turnStatus',
            text: `${receipt.confirmed ? '本轮执行失败' : '发送请求失败'}：${errorMessage(error)}；请核对结果${receipt.confirmed ? '' : `\n\n${item.text}`}`,
            status: 'failed',
            createdAt: Date.now(),
          });
          if (!session.promptCount) this.finish(session, turnId, 'failed');
        },
      );
      await call.written;
      if (generation !== this.generation)
        throw new CodexError('OUTCOME_UNKNOWN', '连接已变化，消息提交结果待核对，不会自动重发');
      if (receipt.failure) throw receipt.failure;
      if (!receipt.confirmed) this.publishDelivery(session, receipt, 'submitted');
      return {
        turnId,
        itemId: receipt.item.id,
        status: session.promptCount ? 'submitted' : 'completed',
        delivery: receipt.item.delivery,
      };
    } finally {
      session.mutating = false;
    }
  }
  private confirmPrompt(session: Session, receipt: PromptReceipt): void {
    if (receipt.confirmed) return;
    receipt.confirmed = true;
    if (receipt.echoMessageId && session.echoMessageIds.size < 4096)
      session.echoMessageIds.add(receipt.echoMessageId);
    this.publishDelivery(session, receipt, 'confirmed');
    this.setPreview(
      session,
      receipt.text.trim() ? receipt.text : receipt.hasImages ? '[图片]' : '',
    );
    session.streamKey = undefined;
    session.streamType = undefined;
  }
  private finish(
    session: Session,
    turnId: string,
    status: 'completed' | 'failed' | 'interrupted',
  ): void {
    session.thread.status = status === 'failed' ? 'systemError' : 'idle';
    delete session.thread.activeTurnId;
    session.thread.updatedAt = Date.now();
    session.thread.lastActivityAt = Date.now();
    session.streamKey = undefined;
    session.streamType = undefined;
    this.event({ type: 'thread.changed', thread: { ...session.thread } }, session);
    this.event({ type: 'turn.completed', threadId: session.thread.id, turnId, status }, session);
    for (const [id, approval] of this.approvals)
      if (approval.request.threadId === session.thread.id) {
        this.approvals.delete(id);
        this.event(
          {
            type: 'request.resolved',
            requestId: id,
            threadId: session.thread.id,
            reason: 'expired',
          },
          session,
        );
      }
    this.captureOwnHistoryRevision(session);
  }
  async interrupt(threadId: string, turnId: string): Promise<unknown> {
    const session = this.sessions.get(threadId);
    if (
      !session?.writable ||
      !session.thread.activeTurnId ||
      session.thread.activeTurnId !== turnId
    )
      throw new CodexError('TURN_CHANGED', '该任务已结束或发生变化，请同步后重试');
    if (!this.transport || !this._connection.connected)
      throw new CodexError('DISCONNECTED', 'agy 尚未连接');
    await this.transport.send({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: threadId },
    });
    for (const approval of [...this.approvals.values()])
      if (approval.request.threadId === threadId && !approval.request.responding)
        await this.respond(approval.request.id, { decision: 'cancel' });
    for (const item of session.items.values())
      if (item.turnId === turnId && ['pending', 'in_progress'].includes(item.status ?? ''))
        this.put(session, { ...item, status: 'cancelled' });
    return { turnId, status: 'interruptRequested' };
  }
  private update(params: Obj): void {
    const id = str(params.sessionId);
    if (!id) return;
    // Unsolicited sessions are not implicitly editable or eligible for notifications.
    const session = this.session(id),
      update = obj(params.update),
      kind = str(update.sessionUpdate);
    if (kind === 'config_option_update') {
      this.configuration(session, update);
      return;
    }
    if (kind === 'current_mode_update') {
      session.currentMode = str(update.currentModeId);
      session.settings.mode = session.currentMode === 'plan' ? 'plan' : 'default';
      return;
    }
    if (kind === 'session_info_update') {
      this.session(id, update);
      if (!session.loading)
        this.event({ type: 'thread.changed', thread: { ...session.thread } }, session);
      return;
    }
    if (kind === 'usage_update') {
      const used = num(update.used),
        size = num(update.size);
      if (used !== undefined || size !== undefined) {
        session.metadata = {
          tokenUsage: {
            ...session.metadata?.tokenUsage,
            updatedAt: Date.now(),
            ...(used !== undefined ? { contextUsedTokens: used } : {}),
            ...(size !== undefined ? { contextWindow: size } : {}),
            ...(used !== undefined && size !== undefined
              ? { contextRemainingTokens: Math.max(0, size - used) }
              : {}),
          },
        };
        if (!session.loading)
          this.event(
            { type: 'thread.metadata.updated', threadId: id, metadata: session.metadata },
            session,
          );
      }
      return;
    }
    const turnId = session.thread.activeTurnId ?? `history-${session.historyTurn}`;
    if (['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk'].includes(kind)) {
      const text = textContent(update.content);
      if (!text) return;
      if (kind === 'user_message_chunk' && !session.loading) {
        const messageId = str(update.messageId);
        if (messageId && session.echoMessageIds.has(messageId)) return;
        const unconfirmed = session.prompts.filter((p) => !p.confirmed);
        // ACP does not associate echoes with request IDs. Concurrent prompts,
        // repeated text, and image input need their own final RPC responses.
        const ambiguous =
          unconfirmed.length > 1 || unconfirmed.some((p) => p.hasImages || !p.echoAllowed);
        // Ambiguous echoes do not establish delivery, but a clearly different
        // user's message is still genuine incoming conversation content.
        if (ambiguous && unconfirmed.some((p) => p.text.includes(text))) return;
        const receipt = ambiguous ? undefined : unconfirmed[0];
        if (receipt) {
          if (
            receipt.offset &&
            (!messageId ||
              receipt.echoMessageId !== messageId ||
              !receipt.text.slice(receipt.offset).startsWith(text))
          ) {
            receipt.offset = 0;
            receipt.echoMessageId = undefined;
          }
          if (text === receipt.text) {
            receipt.offset = text.length;
            receipt.echoMessageId = messageId || undefined;
            this.confirmPrompt(session, receipt);
            return;
          } else if (messageId && receipt.text.slice(receipt.offset).startsWith(text)) {
            receipt.echoMessageId = messageId;
            receipt.offset += text.length;
            if (receipt.offset === receipt.text.length) this.confirmPrompt(session, receipt);
            return;
          } else if (receipt.text.startsWith(text)) {
            // No message boundary, or a different message: do not splice pieces
            // together into an invented acknowledgement of our prompt.
            receipt.offset = 0;
            receipt.echoMessageId = undefined;
            return;
          }
        }
      }
      if (
        kind !== session.streamType ||
        (str(update.messageId) && update.messageId !== session.streamKey)
      ) {
        if (kind === 'user_message_chunk' && session.loading) session.historyTurn++;
        session.streamKey = str(update.messageId) || `${id}:message:${++session.sequence}`;
        session.streamType = kind;
      }
      const itemId = session.streamKey!,
        prior = session.items.get(itemId);
      if (str(update.messageId)) session.stableItemIds.add(itemId);
      const item: ConversationItem = {
        id: itemId,
        turnId: session.thread.activeTurnId ?? `history-${session.historyTurn}`,
        type:
          kind === 'agent_thought_chunk'
            ? 'reasoning'
            : kind === 'user_message_chunk'
              ? 'userMessage'
              : 'agentMessage',
        ...(kind === 'agent_thought_chunk'
          ? {}
          : { role: kind === 'user_message_chunk' ? ('user' as const) : ('assistant' as const) }),
        text: (prior?.text ?? '') + text,
        ...(!session.loading ? { createdAt: prior?.createdAt ?? Date.now() } : {}),
      };
      this.put(session, item);
      if (kind === 'user_message_chunk' && !session.loading) this.setPreview(session, item.text);
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolId = str(update.toolCallId);
      if (!toolId) return;
      session.stableItemIds.add(toolId);
      session.streamKey = undefined;
      session.streamType = undefined;
      const prior = session.items.get(toolId);
      const tool = {
        ...session.tools.get(toolId),
        ...Object.fromEntries(Object.entries(update).filter(([, value]) => value != null)),
      };
      session.tools.set(toolId, tool);
      const contents = arr(tool.content)
        .map((c) => {
          const content = obj(c);
          return content.type === 'content'
            ? textContent(content.content)
            : content.type === 'diff'
              ? `${str(content.path)}\n\n---\n${str(content.oldText)}\n+++\n${str(content.newText)}`
              : '';
        })
        .filter(Boolean);
      const detail = [
        str(tool.title),
        printable(tool.rawInput),
        ...contents,
        printable(tool.rawOutput),
      ]
        .filter(Boolean)
        .join('\n\n');
      const type =
        tool.kind === 'execute'
          ? 'commandExecution'
          : ['edit', 'delete', 'move'].includes(str(tool.kind))
            ? 'fileChange'
            : (prior?.type ?? 'toolCall');
      this.put(session, {
        id: toolId,
        turnId: prior?.turnId ?? turnId,
        type,
        text: detail || prior?.text || '工具调用',
        status: str(update.status, prior?.status ?? 'pending'),
        ...(!session.loading ? { createdAt: prior?.createdAt ?? Date.now() } : {}),
      });
    } else if (kind === 'plan') {
      session.streamKey = undefined;
      session.streamType = undefined;
      this.put(session, {
        id: `${turnId}:plan`,
        turnId,
        type: 'plan',
        text: arr(update.entries)
          .map((v) => {
            const e = obj(v);
            return `${e.status === 'completed' ? '[x]' : '[ ]'} ${str(e.content)}`;
          })
          .join('\n'),
      });
    }
  }
  private reverse(wireId: WireId, method: string, params: Obj): void {
    const session = this.sessions.get(str(params.sessionId));
    const unsupported = (message: string) => {
      void this.transport
        ?.send({ jsonrpc: '2.0', id: wireId, error: { code: -32601, message } })
        .catch(() => {});
    };
    if (!session || !session.writable || session.loading) {
      unsupported('No active writable session for this client');
      return;
    }
    if (method !== 'session/request_permission' && method !== 'elicitation/create') {
      unsupported('Client capability not supported');
      return;
    }
    if (
      [...this.approvals.values()].some(
        (a) => a.generation === this.generation && a.wireId === wireId,
      )
    )
      return;
    if (this.approvals.size >= 128) {
      unsupported('Too many pending user requests');
      return;
    }
    const id = `${this.generation}:${randomUUID()}`;
    const request: PendingRequest = {
      id,
      threadId: session.thread.id,
      kind: 'unsupported',
      title: 'Antigravity 请求',
      detail: '',
      decisions: ['cancel'],
    };
    const approval: Approval = { wireId, generation: this.generation, method, request, params };
    if (method === 'session/request_permission') {
      const tool = {
          ...session.tools.get(str(obj(params.toolCall).toolCallId)),
          ...obj(params.toolCall),
        },
        options = arr(params.options).map(obj);
      // Existing clients only expose single-use allow/deny. Never map “always” to “this time”.
      approval.allow = str(options.find((o) => o.kind === 'allow_once')?.optionId) || undefined;
      approval.reject = str(options.find((o) => o.kind === 'reject_once')?.optionId) || undefined;
      if (!str(tool.title) && !tool.rawInput && !arr(tool.content).length)
        approval.allow = undefined;
      request.kind = tool.kind === 'edit' ? 'fileChange' : 'command';
      request.title = str(tool.title, 'Antigravity 请求执行操作');
      request.detail = [
        str(tool.title),
        printable(tool.rawInput),
        arr(tool.content)
          .map((c) => {
            const v = obj(c);
            return v.type === 'diff'
              ? `${str(v.path)}\n---\n${str(v.oldText)}\n+++\n${str(v.newText)}`
              : textContent(v.content);
          })
          .filter(Boolean)
          .join('\n'),
        arr(tool.locations)
          .map((v) => str(obj(v).path))
          .filter(Boolean)
          .join('\n'),
      ]
        .filter(Boolean)
        .join('\n\n');
      request.decisions = [
        ...(approval.allow ? ['accept'] : []),
        ...(approval.reject ? ['decline'] : []),
        'cancel',
      ];
    } else {
      request.title = 'Antigravity 需要回答';
      request.detail = str(params.message);
      const questions = this.formQuestions(params);
      if (questions) {
        request.kind = questions.length ? 'userInput' : 'elicitation';
        request.questions = questions;
        request.decisions = ['accept', 'decline', 'cancel'];
      } else {
        request.detail += '\n\n当前表单类型暂不支持，请取消并在电脑端处理。';
        request.decisions = ['decline', 'cancel'];
      }
    }
    this.approvals.set(id, approval);
    this.event({ type: 'request.pending', request: { ...request } }, session);
  }
  private formQuestions(params: Obj): InputQuestion[] | undefined {
    if (params.mode !== 'form') return undefined;
    const schema = obj(params.requestedSchema);
    if (
      schema.type !== 'object' ||
      !schema.properties ||
      typeof schema.properties !== 'object' ||
      Array.isArray(schema.properties)
    )
      return undefined;
    const properties = obj(schema.properties),
      required = arr(schema.required);
    if (
      Object.keys(properties).length > 30 ||
      required.some((k) => typeof k !== 'string' || !Object.hasOwn(properties, k))
    )
      return undefined;
    const questions: InputQuestion[] = [];
    for (const [id, raw] of Object.entries(properties)) {
      const p = obj(raw);
      const supported = new Set([
        'type',
        'title',
        'description',
        'default',
        'enum',
        'enumNames',
        'minLength',
        'maxLength',
        'minimum',
        'maximum',
      ]);
      if (
        Object.keys(p).some((key) => !supported.has(key)) ||
        !['string', 'boolean', 'number', 'integer'].includes(str(p.type)) ||
        p.format === 'password' ||
        p.writeOnly === true ||
        p.pattern !== undefined ||
        p.oneOf !== undefined ||
        p.anyOf !== undefined
      )
        return undefined;
      if (
        p.enum !== undefined &&
        (!Array.isArray(p.enum) || p.enum.length > 50 || p.enum.some((v) => typeof v !== 'string'))
      )
        return undefined;
      const options =
        p.type === 'boolean'
          ? [{ label: 'true' }, { label: 'false' }]
          : arr(p.enum).map((value, index) => ({
              label: String(value),
              ...(typeof arr(p.enumNames)[index] === 'string'
                ? { description: String(arr(p.enumNames)[index]) }
                : {}),
            }));
      questions.push({
        id,
        question: str(p.title, id) + (p.description ? `\n${str(p.description)}` : ''),
        ...(options.length ? { options } : {}),
      });
    }
    return questions;
  }
  async respond(requestId: string, answer: RequestAnswer): Promise<unknown> {
    const approval = this.approvals.get(requestId);
    if (
      !approval ||
      approval.generation !== this.generation ||
      approval.request.responding ||
      !this.transport ||
      !this._connection.connected
    )
      throw new CodexError('REQUEST_EXPIRED', '该请求已失效或已经处理，请同步后核对');
    let result: Obj;
    if (approval.method === 'session/request_permission') {
      const optionId =
        answer.decision === 'accept'
          ? approval.allow
          : answer.decision === 'decline'
            ? approval.reject
            : undefined;
      if (answer.decision !== 'cancel' && !optionId)
        throw new CodexError('INVALID_ANSWER', '该审批未提供所选的单次操作选项');
      result = { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    } else if (answer.decision === 'decline' || answer.decision === 'cancel')
      result = { action: answer.decision };
    else {
      if (approval.request.kind === 'unsupported')
        throw new CodexError('INVALID_ANSWER', '当前表单无法在手机端提交');
      const schema = obj(approval.params.requestedSchema),
        props = obj(schema.properties),
        content: Obj = Object.create(null) as Obj;
      if (Object.keys(answer.answers ?? {}).some((k) => !Object.hasOwn(props, k)))
        throw new CodexError('INVALID_ANSWER', '回答包含未知问题');
      for (const [id, raw] of Object.entries(props)) {
        const p = obj(raw),
          values = answer.answers?.[id];
        if (!values?.length) {
          if (arr(schema.required).includes(id))
            throw new CodexError('INVALID_ANSWER', '请回答所有必填问题');
          else continue;
        }
        if (values.length !== 1) throw new CodexError('INVALID_ANSWER', '每个问题只接受一个回答');
        const v = values[0];
        if (p.type === 'boolean') {
          if (!['true', 'false'].includes(v))
            throw new CodexError('INVALID_ANSWER', '布尔回答格式无效');
          content[id] = v === 'true';
        } else if (p.type === 'number' || p.type === 'integer') {
          const number = Number(v);
          if (
            !v.trim() ||
            !Number.isFinite(number) ||
            (p.type === 'integer' && !Number.isInteger(number)) ||
            (typeof p.minimum === 'number' && number < p.minimum) ||
            (typeof p.maximum === 'number' && number > p.maximum)
          )
            throw new CodexError('INVALID_ANSWER', '数字回答超出允许范围');
          content[id] = number;
        } else {
          if (
            (Array.isArray(p.enum) && !p.enum.includes(v)) ||
            (typeof p.minLength === 'number' && v.length < p.minLength) ||
            (typeof p.maxLength === 'number' && v.length > p.maxLength)
          )
            throw new CodexError('INVALID_ANSWER', '回答不符合选项或长度要求');
          content[id] = v;
        }
      }
      result = { action: 'accept', content };
    }
    approval.request.responding = true;
    this.event(
      { type: 'request.pending', request: { ...approval.request } },
      this.sessions.get(approval.request.threadId),
    );
    try {
      await this.transport.send({ jsonrpc: '2.0', id: approval.wireId, result });
      if (approval.generation !== this.generation)
        throw new CodexError('OUTCOME_UNKNOWN', '审批连接已变化，请核对结果');
      this.approvals.delete(requestId);
      this.event(
        { type: 'request.resolved', requestId, threadId: approval.request.threadId },
        this.sessions.get(approval.request.threadId),
      );
      return { sent: true };
    } catch {
      throw new CodexError('OUTCOME_UNKNOWN', '审批回复传输中断，结果待确认，不会自动重发');
    }
  }
}
