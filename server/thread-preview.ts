function readableQuestionReply(text: string): string | undefined {
  const match =
    /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(
      text,
    );
  if (!match) return;
  try {
    const values: unknown = JSON.parse(match[1]);
    if (!Array.isArray(values) || !values.length) return;
    const ids = new Set<string>(),
      lines: string[] = [];
    for (const value of values) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const row = value as Record<string, unknown>;
      if (
        Object.keys(row).length !== 3 ||
        typeof row.questionItemId !== 'string' ||
        typeof row.question !== 'string' ||
        !row.question.trim() ||
        typeof row.answer !== 'string' ||
        !row.answer.trim()
      )
        return;
      const id: unknown = JSON.parse(row.questionItemId);
      if (
        !Array.isArray(id) ||
        id.length !== 3 ||
        id[0] !== 'request_user_input_async' ||
        typeof id[1] !== 'string' ||
        !id[1] ||
        !Number.isSafeInteger(id[2]) ||
        id[2] < 0
      )
        return;
      const key = JSON.stringify(id);
      if (ids.has(key)) return;
      ids.add(key);
      lines.push(`${row.question}\n${row.answer}`);
    }
    return lines.join('\n\n');
  } catch {
    return;
  }
}

/** Compact display text for the last confirmed user message, never an agent summary. */
export function userMessagePreview(text: string): string {
  const value = (readableQuestionReply(text) ?? text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\s+/gu, ' ')
    .trim();
  // The display bound only needs a small prefix, even for very long user input.
  const characters = Array.from(value.slice(0, 482));
  return characters.length > 240 ? characters.slice(0, 239).join('') + '…' : value;
}
