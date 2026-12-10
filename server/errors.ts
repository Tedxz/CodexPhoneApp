/** Shared backend error contract used by Codex, AGY, Node Host and gateway layers. */
export class BackendError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BackendError';
  }
}

/** Backward-compatible alias retained for existing callers and tests. */
export { BackendError as CodexError };

export function normalizeThreadName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (
    !name ||
    name.length > 200 ||
    (typeof value === 'string' && /[\u0000-\u001f\u007f]/.test(value))
  ) {
    throw new BackendError(
      'INVALID_THREAD_NAME',
      '会话名称须为 1–200 个字符，且不能包含换行或控制字符',
    );
  }
  return name;
}
