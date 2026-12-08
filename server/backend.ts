import type { EventEmitter } from 'node:events';
import type { CodexAdapter } from './codex.js';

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
  | 'snapshot'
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
  Pick<EventEmitter, 'on' | 'off' | 'emit'>;
