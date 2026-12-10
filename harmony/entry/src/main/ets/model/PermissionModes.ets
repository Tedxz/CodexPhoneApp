// Generated from shared/permission-modes.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.

export interface PermissionModeChoice {
  id: string;
  label: string;
}

export interface PermissionModeChange {
  threadId: string;
  profileId: string;
  state: 'sending' | 'unknown';
}

interface PermissionReplyProfile {
  id?: string;
}

interface PermissionReplyPermissions {
  permissionProfile?: PermissionReplyProfile;
}

interface PermissionReplyMetadata {
  permissions?: PermissionReplyPermissions;
}

interface PermissionReplyEnvelope {
  metadata?: PermissionReplyMetadata;
}

export function permissionChangeConfirmed(result: unknown, profileId: string): boolean {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const envelope = result as PermissionReplyEnvelope;
  return envelope.metadata?.permissions?.permissionProfile?.id === profileId;
}

export function permissionProfileLabel(id: string, choices?: PermissionModeChoice[]): string {
  const supplied = choices?.find((choice: PermissionModeChoice) => choice.id === id)?.label;
  if (supplied) return supplied;
  if (id === ':read-only') return '只读';
  if (id === ':workspace') return '工作区读写';
  if (id === ':danger-full-access') return '完全访问';
  return id;
}

/** A response timeout stays scoped to its thread until an explicit acknowledgement. */
export class PermissionModeChanges {
  private entries: Map<string, PermissionModeChange> = new Map();

  get(threadId: string): 'sending' | 'unknown' | undefined {
    return this.entries.get(threadId)?.state;
  }

  begin(threadId: string, profileId: string): PermissionModeChange | undefined {
    if (this.entries.has(threadId)) return undefined;
    const change: PermissionModeChange = {
      threadId: threadId,
      profileId: profileId,
      state: 'sending',
    };
    this.entries.set(threadId, change);
    return change;
  }

  finish(change: PermissionModeChange, unknown: boolean = false): boolean {
    if (this.entries.get(change.threadId) !== change) return false;
    if (unknown) change.state = 'unknown';
    else this.entries.delete(change.threadId);
    return true;
  }

  confirmUnknown(threadId: string): void {
    if (this.entries.get(threadId)?.state === 'unknown') this.entries.delete(threadId);
  }

  clear(): void {
    this.entries.clear();
  }
}
