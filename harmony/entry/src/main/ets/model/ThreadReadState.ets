import { ThreadVisibilitySummary } from './Protocol';

export interface ThreadReadCheckpoint {
  id: string;
  activityAt: number;
}

export interface ThreadReadState {
  baselineAt: number;
  read: ThreadReadCheckpoint[];
}

export function threadReadKey(serverId: string, targetId: string): string {
  return `codex-phone:thread-read:v1:${JSON.stringify([serverId, targetId])}`;
}

export function threadActivityAt(thread: ThreadVisibilitySummary): number {
  const activity = thread.lastActivityAt;
  if (activity !== undefined && Number.isFinite(activity) && activity > 0) return activity;
  return Number.isFinite(thread.updatedAt) && thread.updatedAt > 0 ? thread.updatedAt : 0;
}

export function parseThreadReadState(raw: string): ThreadReadState | undefined {
  try {
    const parsed = JSON.parse(raw) as ThreadReadState;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      !Number.isFinite(parsed.baselineAt) || parsed.baselineAt < 0 || !Array.isArray(parsed.read)) return undefined;
    const read = new Map<string, ThreadReadCheckpoint>();
    parsed.read.forEach((entry: ThreadReadCheckpoint) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.id !== 'string' ||
        !entry.id || !Number.isFinite(entry.activityAt) || entry.activityAt <= 0) return;
      const previous = read.get(entry.id);
      if (!previous || previous.activityAt < entry.activityAt) read.set(entry.id, { id: entry.id, activityAt: entry.activityAt });
    });
    return { baselineAt: parsed.baselineAt, read: Array.from(read.values()) };
  } catch { return undefined; }
}

export function threadUnread(state: ThreadReadState | undefined, thread: ThreadVisibilitySummary): boolean {
  if (!state) return false;
  const checkpoint = state.read.find((entry: ThreadReadCheckpoint) => entry.id === thread.id);
  return threadActivityAt(thread) > (checkpoint ? checkpoint.activityAt : state.baselineAt);
}

export function markThreadRead(state: ThreadReadState, thread: ThreadVisibilitySummary): ThreadReadState {
  const activityAt = threadActivityAt(thread);
  const previous = state.read.find((entry: ThreadReadCheckpoint) => entry.id === thread.id);
  if (!thread.id || !activityAt || (previous && previous.activityAt >= activityAt)) return state;
  return { baselineAt: state.baselineAt,
    read: state.read.filter((entry: ThreadReadCheckpoint) => entry.id !== thread.id).concat([{ id: thread.id, activityAt }]) };
}

export function mergeThreadReadStates(stored: ThreadReadState, memory: ThreadReadState): ThreadReadState {
  const read = new Map<string, ThreadReadCheckpoint>();
  stored.read.forEach((entry: ThreadReadCheckpoint) => read.set(entry.id, entry));
  memory.read.forEach((entry: ThreadReadCheckpoint) => {
    const previous = read.get(entry.id);
    if (!previous || previous.activityAt < entry.activityAt) read.set(entry.id, entry);
  });
  return { baselineAt: Math.min(stored.baselineAt, memory.baselineAt), read: Array.from(read.values()) };
}
