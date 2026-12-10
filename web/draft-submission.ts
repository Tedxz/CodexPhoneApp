/** A delayed submission receipt may only clear the content that was submitted. */
export function remainingDraftText(current: string, submitted: string): string {
  return current === submitted ? '' : current;
}

export function remainingDraftAttachments<T extends { id: string }>(
  current: T[],
  submitted: { id: string }[],
): T[] {
  const sent = new Set(submitted.map((item) => item.id));
  return current.filter((item) => !sent.has(item.id));
}
