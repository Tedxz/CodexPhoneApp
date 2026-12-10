// Native representation of shared/protocol.ts. Keep the wire field names stable.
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
  preview: string;
  cwd: string;
  model?: string;
  source?: string;
  isSubagent?: boolean;
  canAcceptDirectInput?: boolean;
}
export interface WorkspaceSummary {
  cwd: string;
  threadCount: number;
  activeCount: number;
  updatedAt: number;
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
  createdAt?: number;
  status?: string;
  /** Local send receipt, not inferred from assistant output. Mirrored in status for v1 history hashes. */
  delivery?: 'sending' | 'submitted' | 'confirmed' | 'unknown' | 'failed';
  images?: string[];
  questions?: InputQuestion[];
  answeredQuestionIds?: string[];
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface InputQuestion {
  id: string;
  header?: string;
  question: string;
  options?: QuestionOption[];
  isSecret?: boolean;
}

export interface PendingRequest {
  id: string;
  threadId: string;
  kind: 'command' | 'fileChange' | 'permissions' | 'guardian' | 'elicitation' | 'userInput' | 'unsupported';
  title: string;
  detail: string;
  questions?: InputQuestion[];
  decisions?: string[];
  responding?: boolean;
}

export interface QuestionAnswer {
  id: string;
  answers: string[];
}

export interface Attachment {
  id: string;
  url: string;
  name: string;
  localUri: string;
}

export interface SnapshotCursor {
  epoch: string;
  seq: number;
}

export interface HistoryItemVersion { id: string; hash: string }
export interface HistorySyncCursor { revision: string; items: HistoryItemVersion[] }
export interface HistoryDelta { baseRevision: string; order: string[] }
export interface HistoryCache { savedAt: number }

export interface ThreadSnapshot {
  thread: ThreadSummary;
  history?: HistorySyncCursor;
  delta?: HistoryDelta;
  cache?: HistoryCache;
  items: ConversationItem[];
  contextUser?: ConversationItem;
  nextCursor: string | null;
  pendingRequests: PendingRequest[];
  settings?: SessionSettings;
  warning?: string;
  readOnly?: boolean;
  eventCursor?: SnapshotCursor;
  metadata?: ThreadMetadata;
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

export interface GranularApprovalPolicy {
  sandboxApproval?: boolean;
  rules?: boolean;
  skillApproval?: boolean;
  requestPermissions?: boolean;
  mcpElicitations?: boolean;
}

export interface PermissionProfile {
  id: string;
  extends?: string;
}

export interface ThreadPermissions {
  updatedAt: number;
  approvalPolicy?: 'untrusted' | 'on-request' | 'never' | 'on-failure' | 'granular';
  granular?: GranularApprovalPolicy;
  approvalsReviewer?: 'user' | 'auto_review' | 'guardian_subagent';
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' | 'external-sandbox';
  networkAccess?: boolean;
  writableRoots?: string[];
  permissionProfile?: PermissionProfile;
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

export interface PermissionUpdateReply { metadata: ThreadMetadata }

export interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface WeeklyRateLimit {
  remainingPercent: number;
  resetsAt?: number;
}

export interface RateLimitBucket {
  id: string;
  label: string;
  model?: string;
  weekly?: WeeklyRateLimit;
}

export interface RateLimitsSnapshot {
  status: 'ready' | 'unavailable';
  updatedAt?: number;
  buckets: RateLimitBucket[];
  resetCredits?: RateLimitResetCredits;
  message?: string;
}
export interface RateLimitResetExpiration {
  count: number;
  // Unix milliseconds; null means no expiration, absent means unknown.
  expiresAt?: number | null;
}
export interface RateLimitResetCredits {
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
  clientType?: ClientType;
  lastSeenAt?: number;
  authorizationCount?: number;
  current?: boolean;
}

export interface ConnectionState {
  connected: boolean;
  message: string;
  serverVersion?: string;
  sharedBackend: boolean;
  stage?: string;
  errorCode?: string;
}

export interface Capabilities {
  images: boolean;
  planMode: boolean;
  liveControl: boolean;
}

export interface Bootstrap {
  device: Device;
  projects: Project[];
  projectsWarning?: string;
  connection: ConnectionState;
  capabilities: Capabilities;
  target?: TargetSummary;
}

// ArkTS uses an explicit event shape instead of structural discriminated unions.
// The receiver checks each variant's required fields before applying it.
export interface GatewayEvent {
  notificationEligible?: boolean;
  type: string;
  connection?: ConnectionState;
  thread?: ThreadSummary;
  threadId?: string;
  item?: ConversationItem;
  itemId?: string;
  turnId?: string;
  status?: 'completed' | 'failed' | 'interrupted';
  delta?: string;
  request?: PendingRequest;
  requestId?: string;
  reason?: 'expired';
  rateLimits?: RateLimitsSnapshot;
  metadata?: ThreadMetadata;
}

export interface EventEnvelope {
  type: 'event';
  epoch: string;
  seq: number;
  event: GatewayEvent;
}

export interface ThreadPage {
  data: ThreadSummary[];
  nextCursor: string | null;
}

export interface WorkspacePage {
  data: WorkspaceSummary[];
}

export interface ModelPage {
  data: ModelOption[];
}

export interface DevicePage {
  data: Device[];
}

export interface PairReply {
  device: Device;
}

export interface UploadResult {
  id: string;
  url: string;
}

export interface ErrorDetail {
  code: string;
  message: string;
}

export interface ErrorReply {
  error?: ErrorDetail;
  message?: string;
}

export interface TargetSummary {
  id: string;
  name: string;
  kind: 'local' | 'ssh';
  connection: ConnectionState;
  capabilities: Capabilities;
}

export interface TargetPage { data: TargetSummary[] }
