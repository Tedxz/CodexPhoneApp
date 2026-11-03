import {
  parseQuestionDismissals,
  questionDismissalsKey,
  setQuestionDismissed,
  type QuestionDismissal,
} from '../shared/async-questions';

type QuestionStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function readQuestionDismissals(
  server: string,
  target: string,
  storage: QuestionStorage = localStorage,
): QuestionDismissal[] {
  return parseQuestionDismissals(storage.getItem(questionDismissalsKey(server, target)) || '[]');
}

/** Commit before changing the UI; a failed write must not claim the preference was saved. */
export function storeQuestionDismissal(
  server: string,
  target: string,
  threadId: string,
  questionId: string,
  dismissed: boolean,
  storage: QuestionStorage = localStorage,
): QuestionDismissal[] {
  const next = setQuestionDismissed(
    readQuestionDismissals(server, target, storage),
    threadId,
    questionId,
    dismissed,
  );
  storage.setItem(questionDismissalsKey(server, target), JSON.stringify(next));
  return next;
}
