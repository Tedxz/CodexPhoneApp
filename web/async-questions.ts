import type { ConversationItem, QuestionAnswer, ThreadSnapshot } from '../shared/protocol';
import { asyncAnswerText, questionsAnswered, unansweredQuestions } from '../shared/async-questions';

export type AsyncAnswerState = 'sending' | 'sent' | 'unknown';
export interface AsyncAnswerSubmission {
  threadId: string;
  itemId: string;
  questionIds: string[];
  state: AsyncAnswerState;
  messageId?: string;
}

/** Only authoritative answer metadata or an explicit unknown-outcome acknowledgement unlocks a card. */
export class AsyncAnswerSubmissions {
  private entries = new Map<string, AsyncAnswerSubmission>();

  get(threadId: string, itemId: string): AsyncAnswerState | undefined {
    return this.entries.get(JSON.stringify([threadId, itemId]))?.state;
  }

  questionIds(threadId: string, itemId: string): string[] {
    return this.entries.get(JSON.stringify([threadId, itemId]))?.questionIds.slice() || [];
  }

  hasSending(threadId: string | null): boolean {
    return [...this.entries.values()].some(
      (entry) => entry.threadId === threadId && entry.state === 'sending',
    );
  }

  hasUnknown(threadId: string | null): boolean {
    return [...this.entries.values()].some(
      (entry) => entry.threadId === threadId && entry.state === 'unknown',
    );
  }

  begin(
    threadId: string,
    itemId: string,
    questionIds: string[],
  ): AsyncAnswerSubmission | undefined {
    const key = JSON.stringify([threadId, itemId]);
    if (!questionIds.length || this.entries.has(key) || this.hasSending(threadId)) return;
    const entry: AsyncAnswerSubmission = {
      threadId,
      itemId,
      questionIds: [...questionIds],
      state: 'sending',
    };
    this.entries.set(key, entry);
    return entry;
  }

  finish(entry: AsyncAnswerSubmission, state?: 'sent' | 'unknown', messageId?: string): boolean {
    const key = JSON.stringify([entry.threadId, entry.itemId]);
    if (this.entries.get(key) !== entry) return false;
    if (state) {
      entry.state = state;
      if (messageId) entry.messageId = messageId;
    } else this.entries.delete(key);
    return true;
  }

  reconcile(threadId: string, items: ConversationItem[]): AsyncAnswerSubmission[] {
    const confirmed: AsyncAnswerSubmission[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.threadId !== threadId) continue;
      if (questionsAnswered(entry.questionIds, items)) {
        this.entries.delete(key);
        confirmed.push(entry);
      } else if (entry.messageId) {
        const message = items.find((item) => item.id === entry.messageId && item.role === 'user');
        if (message?.delivery === 'unknown') entry.state = 'unknown';
        else if (message?.delivery === 'failed') this.entries.delete(key);
      }
    }
    return confirmed;
  }

  confirmUnknown(threadId: string): void {
    for (const [key, entry] of this.entries)
      if (entry.threadId === threadId && entry.state === 'unknown') this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export function prepareAsyncAnswer(
  snapshot: ThreadSnapshot,
  itemId: string,
  answers: QuestionAnswer[],
  ignoredQuestionIds: string[] = [],
): { questionIds: string[]; params: Record<string, unknown> } {
  const item = snapshot.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error('问题已更新，请刷新会话后重试。');
  const questions = unansweredQuestions(item, snapshot.items, ignoredQuestionIds);
  if (!questions.length)
    throw new Error(
      unansweredQuestions(item, snapshot.items).length
        ? '这些问题已忽略，请先恢复回答。'
        : '这些问题已经回答。',
    );
  if (snapshot.thread.status === 'active' && !snapshot.thread.activeTurnId)
    throw new Error('当前任务状态尚未同步，请刷新后再提交回答。');
  return {
    questionIds: questions.map((question) => question.id),
    params: {
      threadId: snapshot.thread.id,
      text: asyncAnswerText(questions, answers),
      imageIds: [],
      ...(snapshot.thread.status === 'active'
        ? { expectedTurnId: snapshot.thread.activeTurnId }
        : {}),
    },
  };
}
