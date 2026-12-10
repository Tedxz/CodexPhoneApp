import type { InputQuestion, ThreadSummary } from '../../shared/protocol.js';
import { asRecord, parseQuestionReply } from '../validators.js';

export type ObjectValue = Record<string, unknown>;
export type RpcId = string | number;

export const record = asRecord;
export const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const str = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;
export const json = (value: unknown): string =>
  typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value, null, 2);
export const status = (value: unknown): ThreadSummary['status'] =>
  ['idle', 'active', 'systemError'].includes(str(record(value).type))
    ? (record(value).type as ThreadSummary['status'])
    : 'notLoaded';
export const source = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : str(record(value).custom, record(value).subAgent ? 'subAgent' : 'unknown');
export const rpcKey = (id: RpcId): string => `${typeof id}:${id}`;
export const knownEfforts = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);
export const readCursorPrefix = 'phone-read-v1:';
export const emptyCwdCursorPrefix = 'phone-empty-cwd-v1:';

export const itemTimestamp = (value: unknown): number | undefined =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 8_640_000_000_000_000
    ? value
    : undefined;

export const isAcceptedUserItem = (raw: { type?: unknown; status?: unknown }): boolean =>
  raw.type === 'userMessage' || (raw.type === 'steeringUserMessage' && raw.status === 'accepted');

export function asyncQuestions(raw: ObjectValue): InputQuestion[] | undefined {
  if (raw.delivery !== 'async' || !str(raw.id)) return undefined;
  const questions = array(raw.questions).flatMap((value, index): InputQuestion[] => {
    const question = record(value);
    if (!str(question.title).trim()) return [];
    if (
      question.options != null &&
      (!Array.isArray(question.options) ||
        question.options.some((option) => typeof option !== 'string' || !option.trim()))
    )
      return [];
    const options = array(question.options).map((label) => ({ label: label as string }));
    return [
      {
        // Desktop identifies a question by its original position, including
        // invalid/unsupported siblings that this adapter cannot render.
        id: JSON.stringify(['request_user_input_async', raw.id, index]),
        question: question.title as string,
        ...(options.length ? { options } : {}),
      },
    ];
  });
  return questions.length ? questions : undefined;
}

export function asyncQuestionReply(
  text: string,
): { text: string; answeredQuestionIds: string[] } | undefined {
  const parsed = parseQuestionReply(text);
  return parsed
    ? { text: parsed.readable, answeredQuestionIds: parsed.answeredQuestionIds }
    : undefined;
}
