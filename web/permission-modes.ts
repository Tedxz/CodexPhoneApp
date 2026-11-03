export interface PermissionModeChange {
  threadId: string;
  profileId: string;
  state: 'sending' | 'unknown';
}

export function permissionChangeConfirmed(result: unknown, profileId: string): boolean {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const metadata = record(record(result).metadata);
  const permissions = record(metadata.permissions);
  return record(permissions.permissionProfile).id === profileId;
}

export function permissionProfileLabel(
  id: string,
  choices?: { id: string; label: string }[],
): string {
  const supplied = choices?.find((choice) => choice.id === id)?.label;
  if (supplied) return supplied;
  const builtins: Record<string, string> = {
    ':read-only': '只读',
    ':workspace': '工作区读写',
    ':danger-full-access': '完全访问',
  };
  return Object.hasOwn(builtins, id) ? builtins[id]! : id;
}

/** A response timeout stays scoped to its thread until an explicit acknowledgement. */
export class PermissionModeChanges {
  private entries = new Map<string, PermissionModeChange>();

  get(threadId: string): 'sending' | 'unknown' | undefined {
    return this.entries.get(threadId)?.state;
  }

  begin(threadId: string, profileId: string): PermissionModeChange | undefined {
    if (this.entries.has(threadId)) return;
    const change: PermissionModeChange = { threadId, profileId, state: 'sending' };
    this.entries.set(threadId, change);
    return change;
  }

  finish(change: PermissionModeChange, unknown = false): boolean {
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
