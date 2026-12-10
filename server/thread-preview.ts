import { parseQuestionReply } from './validators.js';

/** Compact display text for the last confirmed user message, never an agent summary. */
export function userMessagePreview(text: string): string {
  const value = (parseQuestionReply(text)?.readable ?? text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\s+/gu, ' ')
    .trim();
  // The display bound only needs a small prefix, even for very long user input.
  const characters = Array.from(value.slice(0, 482));
  return characters.length > 240 ? characters.slice(0, 239).join('') + '…' : value;
}
