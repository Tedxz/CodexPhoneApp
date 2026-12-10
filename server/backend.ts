import type { EventEmitter } from 'node:events';
import type {
  Capabilities,
  ConnectionState,
  CreateThreadInput,
  ModelOption,
  PermissionOptions,
  RateLimitsSnapshot,
  RequestAnswer,
  SendInput,
  ThreadMetadata,
  ThreadSnapshot,
  ThreadSummary,
  WorkspaceSummary,
} from '../shared/protocol.js';

export interface HistoryReadOptions {
  /** Background prefetch can await a due source check without forcing a replay. */
  waitForHistoryCheck?: boolean;
}

export interface ListThreadsOptions {
  cursor?: string;
  search?: string;
  cwd?: string;
  indexed?: boolean;
  /** Internal health checks must not read conversation bodies. */
  includePreviews?: boolean;
}

/** Gateway-facing operations. Provider wire protocols stay behind this boundary. */
export interface BackendAdapter extends Pick<EventEmitter, 'on' | 'off' | 'emit'> {
  readonly connection: ConnectionState;
  readonly capabilities: Capabilities;
  connect(): Promise<void>;
  close(): void;
  listThreads(
    options?: ListThreadsOptions,
  ): Promise<{ data: ThreadSummary[]; nextCursor: string | null }>;
  listWorkspaces(indexed?: boolean): Promise<WorkspaceSummary[]>;
  workspaceDirectory(path: string): Promise<boolean>;
  subscribe(threadId: string, retryWrite?: boolean): Promise<ThreadSnapshot>;
  snapshot(
    threadId: string,
    cursor?: string,
    options?: HistoryReadOptions,
  ): Promise<ThreadSnapshot>;
  createThread(input: CreateThreadInput, assertAuthorized?: () => void): Promise<ThreadSnapshot>;
  renameThread(
    threadId: string,
    value: unknown,
    assertAuthorized?: () => void,
  ): Promise<{ thread: ThreadSummary }>;
  send(input: SendInput, assertAuthorized?: () => void): Promise<unknown>;
  interrupt(threadId: string, turnId: string): Promise<unknown>;
  models(): Promise<ModelOption[]>;
  rateLimits(): Promise<RateLimitsSnapshot>;
  permissionOptions(threadId: string): Promise<PermissionOptions>;
  updatePermissions(
    threadId: string,
    profileId: string,
    assertAuthorized?: () => void,
  ): Promise<{ metadata: ThreadMetadata }>;
  respond(requestId: string, answer: RequestAnswer): Promise<unknown>;
  /** Explicit recovery only; ordinary subscription must not force a full replay. */
  refreshSnapshot?: (threadId: string) => Promise<ThreadSnapshot>;
  /** Lightweight external-change validation for a currently watched session. */
  checkHistory?: (threadId: string) => void;
  invalidateCatalog?: () => void;
  /** Persist final local send receipts after disconnecting, without retrying operations. */
  flushSentMessages?: () => Promise<void>;
}
