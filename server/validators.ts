export const UUID_PATTERN = /^[a-f0-9-]{36}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export interface ParsedQuestionReply {
  answeredQuestionIds: string[];
  readable: string;
}

/** Shared parser for `<send_user_message_question_reply>` payloads across preview and history paths. */
export function parseQuestionReply(text: string): ParsedQuestionReply | undefined {
  const match =
    /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(
      text,
    );
  if (!match) return undefined;
  try {
    const values: unknown = JSON.parse(match[1]);
    if (!Array.isArray(values) || !values.length) return undefined;
    const ids = new Set<string>();
    const answeredQuestionIds: string[] = [];
    const lines: string[] = [];
    for (const value of values) {
      if (!isRecord(value)) return undefined;
      if (
        Object.keys(value).length !== 3 ||
        typeof value.questionItemId !== 'string' ||
        typeof value.question !== 'string' ||
        !value.question.trim() ||
        typeof value.answer !== 'string' ||
        !value.answer.trim()
      )
        return undefined;
      const id: unknown = JSON.parse(value.questionItemId);
      if (
        !Array.isArray(id) ||
        id.length !== 3 ||
        id[0] !== 'request_user_input_async' ||
        typeof id[1] !== 'string' ||
        !id[1] ||
        !Number.isSafeInteger(id[2]) ||
        id[2] < 0
      )
        return undefined;
      const key = JSON.stringify(id);
      if (ids.has(key)) return undefined;
      ids.add(key);
      answeredQuestionIds.push(key);
      lines.push(`${value.question}\n${value.answer}`);
    }
    return { answeredQuestionIds, readable: lines.join('\n\n') };
  } catch {
    return undefined;
  }
}
