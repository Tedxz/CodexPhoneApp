// Generated from shared/async-questions.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import { ConversationItem, InputQuestion, QuestionAnswer } from './Protocol';

interface AsyncReply {
  questionItemId: string;
  question: string;
  answer: string;
}

export function questionsAnswered(questionIds: string[], items: ConversationItem[]): boolean {
  if (questionIds.length === 0) return false;
  const answered = new Set<string>();
  for (const item of items) {
    if (item.role !== 'user') continue;
    for (const id of item.answeredQuestionIds || []) answered.add(id);
  }
  return questionIds.every((id: string) => answered.has(id));
}

export function unansweredQuestions(
  item: ConversationItem,
  items: ConversationItem[],
): InputQuestion[] {
  if (item.role !== 'assistant') return [];
  return (item.questions || []).filter(
    (question: InputQuestion) => !questionsAnswered([question.id], items),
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
