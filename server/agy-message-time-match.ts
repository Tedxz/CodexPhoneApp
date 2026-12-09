import { createHash } from 'node:crypto';
import type { ConversationItem } from '../shared/protocol.js';

export interface AgyMessageTimeRecord {
  stepIndex: number;
  type: 'userMessage' | 'agentMessage';
  /** SHA-256 of the exact UTF-8 message text, without trimming or normalization. */
  textSha256: string;
  /** Original item start time in Unix milliseconds; keep the record when unknown. */
  createdAt?: number;
}

export interface AgyMessageTimeHistory {
  /** Every user/assistant message was decoded in its original order. */
  complete: boolean;
  records: AgyMessageTimeRecord[];
}

export interface AgyMessageTimeOptions {
  history?: AgyMessageTimeHistory;
  previous?: readonly ConversationItem[];
  previousComplete?: boolean;
  /** Only IDs supplied by the upstream message/tool protocol, never generated IDs. */
  stableIds?: ReadonlySet<string>;
  previousStableIds?: ReadonlySet<string>;
}

const validTime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 8_640_000_000_000_000;

const isMessage = (item: ConversationItem): boolean =>
  item.type === 'userMessage' || item.type === 'agentMessage';

const sameMessage = (left: ConversationItem, right: ConversationItem): boolean =>
  left.type === right.type && left.role === right.role && left.text === right.text;

function matchedHistory(
  messages: readonly ConversationItem[],
  history: AgyMessageTimeHistory | undefined,
): readonly AgyMessageTimeRecord[] | undefined {
  if (
    history?.complete !== true ||
    !Array.isArray(history.records) ||
    messages.length !== history.records.length
  )
    return;
  let previousStep = -1;
  for (let index = 0; index < history.records.length; index++) {
    const record = history.records[index];
    if (
      !record ||
      !Number.isSafeInteger(record.stepIndex) ||
      record.stepIndex <= previousStep ||
      (record.type !== 'userMessage' && record.type !== 'agentMessage') ||
      typeof record.textSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(record.textSha256) ||
      (record.createdAt !== undefined && !validTime(record.createdAt))
    )
      return;
    previousStep = record.stepIndex;
    const item = messages[index];
    if (
      item.type !== record.type ||
      createHash('sha256').update(item.text, 'utf8').digest('hex') !== record.textSha256
    )
      return;
  }
  return history.records;
}

/**
 * Enrich a complete, finished ACP replay. Without a shared message ID, only an
 * identical complete dialogue sequence proves the position of repeated text.
 * Missing, reordered, edited, or differently chunked messages disable that
 * association rather than borrowing the time of a similar-looking message.
 */
export function applyAgyMessageTimes(
  items: readonly ConversationItem[],
  options: AgyMessageTimeOptions = {},
): ConversationItem[] {
  const messages = items.filter(isMessage);
  const records = matchedHistory(messages, options.history);
  const previous = options.previous ?? [];
  const previousMessages = previous.filter(isMessage);
  const sameDialogue =
    options.previousComplete === true &&
    messages.length === previousMessages.length &&
    messages.every((item, index) => sameMessage(item, previousMessages[index]));

  // Stable IDs can also preserve tool times, independently of dialogue changes.
  // Duplicate IDs cannot establish an unambiguous upstream identity.
  const previousById = new Map<string, ConversationItem>();
  const ambiguousIds = new Set<string>();
  const currentIds = new Set<string>();
  for (const item of previous) {
    if (previousById.has(item.id)) ambiguousIds.add(item.id);
    previousById.set(item.id, item);
  }
  for (const item of items) {
    if (currentIds.has(item.id)) ambiguousIds.add(item.id);
    currentIds.add(item.id);
  }

  let messageIndex = 0;
  return items.map((item) => {
    const index = isMessage(item) ? messageIndex++ : undefined;
    let createdAt = index !== undefined ? records?.[index].createdAt : undefined;
    if (createdAt === undefined && validTime(item.createdAt)) createdAt = item.createdAt;
    const prior = previousById.get(item.id);
    if (
      createdAt === undefined &&
      prior &&
      !ambiguousIds.has(item.id) &&
      options.stableIds?.has(item.id) &&
      options.previousStableIds?.has(item.id) &&
      sameMessage(item, prior) &&
      validTime(prior.createdAt)
    )
      createdAt = prior.createdAt;
    if (createdAt === undefined && sameDialogue && index !== undefined) {
      const priorTime = previousMessages[index].createdAt;
      if (validTime(priorTime)) createdAt = priorTime;
    }
    return createdAt === undefined || createdAt === item.createdAt ? item : { ...item, createdAt };
  });
}
