import type { EventEmitter } from 'node:events';
import type { CodexAdapter } from './codex.js';
import type { ThreadSnapshot } from '../shared/protocol.js';

export interface HistoryReadOptions {
  /** Background prefetch can await a due source check without forcing a replay. */
  waitForHistoryCheck?: boolean;
}

/** Gateway-facing operations. Provider wire protocols stay behind this boundary. */
export type BackendAdapter = Pick<
  CodexAdapter,
  | 'connection'
  | 'capabilities'
  | 'connect'
  | 'close'
  | 'listThreads'
  | 'listWorkspaces'
  | 'workspaceDirectory'
  | 'subscribe'
  | 'createThread'
  | 'renameThread'
  | 'send'
  | 'interrupt'
  | 'models'
  | 'rateLimits'
  | 'permissionOptions'
  | 'updatePermissions'
  | 'respond'
> &
  Pick<EventEmitter, 'on' | 'off' | 'emit'> & {
    snapshot: (
      threadId: string,
      cursor?: string,
      options?: HistoryReadOptions,
    ) => Promise<ThreadSnapshot>;
    /** Explicit recovery only; ordinary subscription must not force a full replay. */
    refreshSnapshot?: (threadId: string) => Promise<import('../shared/protocol.js').ThreadSnapshot>;
    /** Lightweight external-change validation for a currently watched session. */
    checkHistory?: (threadId: string) => void;
    invalidateCatalog?: () => void;
    /** Persist final local send receipts after disconnecting, without retrying operations. */
    flushSentMessages?: () => Promise<void>;
  };
