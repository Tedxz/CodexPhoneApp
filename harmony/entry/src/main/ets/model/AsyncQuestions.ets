// Generated from shared/async-questions.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import { ConversationItem, InputQuestion, QuestionAnswer } from './Protocol';

interface AsyncReply {
  questionItemId: string;
  question: string;
  answer: string;
}

export interface QuestionDismissal {
  threadId: string;
  questionId: string;
}

/** Local presentation only: dismissing never answers a question or resolves an approval. */
export function isQuestionDismissed(
  entries: QuestionDismissal[],
  threadId: string,
  questionId: string,
): boolean {
  return entries.some(
    (entry: QuestionDismissal) => entry.threadId === threadId && entry.questionId === questionId,
  );
}

export function setQuestionDismissed(
  entries: QuestionDismissal[],
  threadId: string,
  questionId: string,
  dismissed: boolean,
): QuestionDismissal[] {
  if (!threadId || !questionId) return entries.slice();
  const remaining = entries.filter(
    (entry: QuestionDismissal) => entry.threadId !== threadId || entry.questionId !== questionId,
  );
  return dismissed ? remaining.concat([{ threadId: threadId, questionId: questionId }]) : remaining;
}

export function parseQuestionDismissals(raw: string): QuestionDismissal[] {
  try {
    const values = JSON.parse(raw) as QuestionDismissal[];
    if (!Array.isArray(values)) return [];
    const entries = new Map<string, QuestionDismissal>();
    values.forEach((value: QuestionDismissal) => {
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof value.threadId === 'string' &&
        value.threadId.length > 0 &&
        typeof value.questionId === 'string' &&
        value.questionId.length > 0
      ) {
        entries.set(JSON.stringify([value.threadId, value.questionId]), {
          threadId: value.threadId,
          questionId: value.questionId,
        });
      }
    });
    return Array.from(entries.values());
  } catch {
    return [];
  }
}

export function questionDismissalsKey(server: string, target: string): string {
  return `codex-phone:question-dismissals:v1:${JSON.stringify([server, target])}`;
}

export function questionsAnswered(questionIds: string[], items: ConversationItem[]): boolean {
  if (questionIds.length === 0) return false;
  const answered = new Set<string>();
  for (const item of items) {
    if (item.role !== 'user' || (item.delivery !== undefined && item.delivery !== 'confirmed'))
      continue;
    for (const id of item.answeredQuestionIds || []) answered.add(id);
  }
  return questionIds.every((id: string) => answered.has(id));
}

export function unansweredQuestions(
  item: ConversationItem,
  items: ConversationItem[],
  ignoredQuestionIds: string[] = [],
): InputQuestion[] {
  if (item.role !== 'assistant') return [];
  return (item.questions || []).filter(
    (question: InputQuestion) =>
      !ignoredQuestionIds.includes(question.id) && !questionsAnswered([question.id], items),
  );
}

/** Desktop-compatible reply framing; user text stays JSON data, never executable markup. */
export function asyncAnswerText(questions: InputQuestion[], answers: QuestionAnswer[]): string {
  if (questions.length === 0) throw new Error('这些问题已回答，请同步会话。');
  const values = new Map<string, string>();
  for (const answer of answers) {
    if (
      !questions.some((question: InputQuestion) => question.id === answer.id) ||
      values.has(answer.id)
    )
      throw new Error('回答包含未知或重复的问题，请重新同步。');
    if (
      answer.answers.length !== 1 ||
      !answer.answers[0].trim() ||
      answer.answers[0].length > 20000
    )
      throw new Error('请填写每个问题的回答，每项不超过 20000 字。');
    values.set(answer.id, answer.answers[0].trim());
  }
  if (values.size !== questions.length) throw new Error('请回答所有问题。');
  const replies: AsyncReply[] = questions.map((question: InputQuestion): AsyncReply => {
    return {
      questionItemId: question.id,
      question: question.question,
      answer: values.get(question.id) || '',
    };
  });
  const text = `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`;
  if (text.length > 64000) throw new Error('回答总长度过大，请缩短后再提交。');
  return text;
}
