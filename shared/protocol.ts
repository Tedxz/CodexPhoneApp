export type ThreadStatus = 'notLoaded' | 'idle' | 'active' | 'systemError';
export interface ThreadVisibilitySummary {
  id: string;
  status: ThreadStatus;
  activeTurnId?: string;
  updatedAt: number;
  /** Backend recency or observed turn activity in Unix milliseconds, when known. */
  lastActivityAt?: number;
}
export interface ThreadSummary extends ThreadVisibilitySummary {
  title: string;
  /** Compact text of the last confirmed user message; empty while unavailable. */
  preview: string;
  cwd: string;
  model?: string;
  source?: string;
  /** Automatically derived agent thread, identified by backend lineage/source metadata. */
  isSubagent?: boolean;
  canAcceptDirectInput?: boolean;
}
export interface WorkspaceSummary {
  cwd: string;
  threadCount: number;
  activeCount: number;
  updatedAt: number;
  /** Complete membership from the same scan as threadCount; absent on older gateways. */
  visibilityThreads?: ThreadVisibilitySummary[];
}
export interface SessionSettings {
  model?: string;
  effort?: string;
  mode?: 'default' | 'plan';
}
export interface ConversationItem {
  id: string;
  turnId: string;
  type: string;
  role?: 'user' | 'assistant';
  text: string;
  /** Recorded item start/send time in Unix milliseconds; absent when unknown. */
  createdAt?: number;
  status?: string;
  /** Local send receipt, not inferred from assistant output. Mirrored in status for v1 history hashes. */
  delivery?: 'sending' | 'submitted' | 'confirmed' | 'unknown' | 'failed';
  images?: string[];
  /** Async questions attached to an assistant message, with stable reply IDs. */
  questions?: InputQuestion[];
  /** Question IDs confirmed by an accepted user message. */
  answeredQuestionIds?: string[];
}
export interface InputQuestion {
  id: string;
  header?: string;
  question: string;
  options?: { label: string; description?: string }[];
  isSecret?: boolean;
}
export interface PendingRequest {
  id: string;
  threadId: string;
  kind:
    | 'command'
    | 'fileChange'
    | 'permissions'
    | 'guardian'
    | 'elicitation'
    | 'userInput'
    | 'unsupported';
  title: string;
  detail: string;
  questions?: InputQuestion[];
  decisions?: string[];
  /** A response is being sent or has an uncertain outcome; never replay it. */
  responding?: boolean;
}
export interface RequestAnswer {
  decision?: 'accept' | 'decline' | 'cancel';
  answers?: Record<string, string[]>;
}
export interface QuestionAnswer {
  id: string;
  answers: string[];
}
export interface TokenUsageBreakdown {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
}
export interface ThreadTokenUsage {
  updatedAt: number;
  turnId?: string;
  total?: TokenUsageBreakdown;
  last?: TokenUsageBreakdown;
  contextWindow?: number;
  contextUsedTokens?: number;
  contextRemainingTokens?: number;
}
export interface ThreadPermissions {
  updatedAt: number;
  approvalPolicy?: 'untrusted' | 'on-request' | 'never' | 'on-failure' | 'granular';
  granular?: {
    sandboxApproval?: boolean;
    rules?: boolean;
    skillApproval?: boolean;
    requestPermissions?: boolean;
    mcpElicitations?: boolean;
  };
  approvalsReviewer?: 'user' | 'auto_review' | 'guardian_subagent';
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' | 'external-sandbox';
  networkAccess?: boolean;
  writableRoots?: string[];
  permissionProfile?: { id: string; extends?: string };
}
export interface ThreadMetadata {
  tokenUsage?: ThreadTokenUsage;
  permissions?: ThreadPermissions;
}
export interface PermissionProfileOption {
  id: string;
  label: string;
  description?: string;
}
export interface PermissionOptions {
  status: 'ready' | 'unavailable';
  updatedAt?: number;
  profiles: PermissionProfileOption[];
  message?: string;
}
export interface HistoryItemVersion {
  id: string;
  hash: string;
}
/** Content-addressed tail window; independent of a live connection's event cursor. */
export interface HistorySyncCursor {
  revision: string;
  items: HistoryItemVersion[];
}
export interface ThreadSnapshot {
  thread: ThreadSummary;
  readOnly?: boolean;
  items: ConversationItem[];
  /** Nearest known user message before the first item, for paginated context. */
  contextUser?: ConversationItem;
  nextCursor: string | null;
  pendingRequests: PendingRequest[];
  settings?: SessionSettings;
  /** Latest backend observations for this thread; absent values are unknown. */
  metadata?: ThreadMetadata;
  warning?: string;
  eventCursor?: { epoch: string; seq: number };
  history?: HistorySyncCursor;
  /** Only items that changed are present; order defines the resulting window. */
  delta?: { baseRevision: string; order: string[] };
  /** Display-only persisted history, never current authority or pending requests. */
  cache?: { savedAt: number };
}
export interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}
export interface RateLimitBucket {
  id: string;
  label: string;
  /** Model explicitly associated with this quota by the backend. */
  model?: string;
  /** Only an explicitly identified seven-day window is a weekly quota. */
  weekly?: { remainingPercent: number; resetsAt?: number };
}
export interface RateLimitsSnapshot {
  status: 'ready' | 'unavailable';
  /** Time of the successful account usage read, in Unix milliseconds. */
  updatedAt?: number;
  buckets: RateLimitBucket[];
  /** Earned usage-limit resets, separate from paid workspace credits. */
  resetCredits?: RateLimitResetCredits;
  message?: string;
}
export interface RateLimitResetExpiration {
  count: number;
  /** Unix milliseconds; null explicitly means no expiration, absent means unknown. */
  expiresAt?: number | null;
}
export interface RateLimitResetCredits {
  /** Authoritative remaining count; expiration details can be incomplete. */
  availableCount: number;
  expirations?: RateLimitResetExpiration[];
}
export interface Project {
  id: string;
  name: string;
  path: string;
}
export type ClientType = 'harmony' | 'browser';
export interface Device {
  id: string;
  name: string;
  createdAt: number;
  expiresAt: number;
  current?: boolean;
  clientType?: ClientType;
  lastSeenAt?: number;
  authorizationCount?: number;
}
export interface ConnectionState {
  connected: boolean;
  message: string;
  serverVersion?: string;
  /** Whether this backend supports attaching to a shared external runtime. */
  sharedBackend: boolean;
  stage?: string;
  errorCode?: string;
}
export interface Capabilities {
  images: boolean;
  planMode: boolean;
  liveControl: boolean;
}
export interface TargetSummary {
  id: string;
  name: string;
  kind: 'local' | 'ssh';
  connection: ConnectionState;
  capabilities: Capabilities;
}
export interface Bootstrap {
  device: Device;
  projects: Project[];
  projectsWarning?: string;
  connection: ConnectionState;
  capabilities: Capabilities;
  target?: TargetSummary;
}
export type GatewayEvent = (
  | { type: 'connection'; connection: ConnectionState }
  | { type: 'rateLimits.updated'; rateLimits: RateLimitsSnapshot }
  | { type: 'thread.changed'; thread: ThreadSummary }
  | { type: 'thread.metadata.updated'; threadId: string; metadata: ThreadMetadata }
  | {
      type: 'turn.completed';
      threadId: string;
      turnId: string;
      status: 'completed' | 'failed' | 'interrupted';
    }
  | { type: 'item.updated'; threadId: string; item: ConversationItem }
  | { type: 'item.delta'; threadId: string; itemId: string; turnId: string; delta: string }
  | { type: 'request.pending'; request: PendingRequest }
  | { type: 'request.resolved'; requestId: string; threadId: string; reason?: 'expired' }
  | { type: 'resync'; threadId?: string }
) & {
  /** False keeps live UI updates but silences child/unknown-origin reminder events. */
  notificationEligible?: boolean;
};
export interface EventEnvelope {
  type: 'event';
  epoch: string;
  seq: number;
  event: GatewayEvent;
}
export interface RpcCommand {
  id: string;
  method:
    | 'thread.subscribe'
    | 'thread.create'
    | 'thread.rename'
    | 'thread.permissions.update'
    | 'turn.send'
    | 'turn.interrupt'
    | 'request.respond';
  params: Record<string, unknown>;
}
export interface RpcReply {
  id: string;
  result?: unknown;
  error?: { code: string; message: string };
}
export interface CreateThreadInput extends SessionSettings {
  cwd: string;
}
export interface SendInput extends SessionSettings {
  threadId: string;
  text: string;
  imagePaths?: string[];
  expectedTurnId?: string;
}
