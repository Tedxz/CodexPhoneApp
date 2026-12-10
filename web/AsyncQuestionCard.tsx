import { useId, useState } from 'react';
import type { InputQuestion, QuestionAnswer } from '../shared/protocol';
import type { AsyncAnswerState } from './async-questions';

export function AsyncQuestionCard({
  questions,
  connected,
  state,
  answer,
  itemId,
  ignoredQuestionIds = [],
  dismiss,
}: {
  questions: InputQuestion[];
  connected: boolean;
  state?: AsyncAnswerState;
  answer(answers: QuestionAnswer[]): Promise<void>;
  itemId?: string;
  ignoredQuestionIds?: string[];
  dismiss?(questionId: string, dismissed: boolean): void;
}) {
  const inputId = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const disabled = !connected || !!state;
  const ignored = ignoredQuestionIds;
  const activeQuestions = questions.filter((question) => !ignored.includes(question.id));
  const status = !questions.length
    ? '已回答'
    : state === 'sending'
      ? '正在提交回答…'
      : state === 'sent'
        ? '回答已提交，等待后端确认'
        : state === 'unknown'
          ? '回答结果待确认'
          : !activeQuestions.length
            ? '已忽略'
            : '等待你的回答';
  return (
    <section
      className="pending-card async-question-card"
      aria-label="Codex 的问题"
      data-async-item-id={itemId}
    >
      <div className="eyebrow">CODEX 的问题</div>
      <h3 role="status">{status}</h3>
      {questions.map((question, index) => (
        <div
          className="question"
          key={question.id}
          data-question-id={question.id}
          tabIndex={-1}
          role="group"
          aria-label={question.question}
        >
          {question.header && <span className="question-header">{question.header}</span>}
          <label htmlFor={`${inputId}-${index}`}>{question.question}</label>
          {ignored.includes(question.id) ? (
            <div className="async-question-dismissed">
              <span>已忽略</span>
              {dismiss && (
                <button
                  type="button"
                  className="text-action"
                  disabled={!!state}
                  onClick={() => dismiss(question.id, false)}
                >
                  恢复回答
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="options">
                {question.options?.map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    className={values[question.id] === option.label ? 'selected' : ''}
                    aria-pressed={values[question.id] === option.label}
                    disabled={disabled}
                    onClick={() =>
                      setValues((current) => ({ ...current, [question.id]: option.label }))
                    }
                  >
                    <strong>{option.label}</strong>
                    {option.description && <small>{option.description}</small>}
                  </button>
                ))}
              </div>
              <input
                id={`${inputId}-${index}`}
                type={question.isSecret ? 'password' : 'text'}
                autoComplete="off"
                value={values[question.id] || ''}
                disabled={disabled}
                placeholder="也可以输入你的回答"
                onChange={(event) =>
                  setValues((current) => ({ ...current, [question.id]: event.target.value }))
                }
              />
              {dismiss && (
                <button
                  type="button"
                  className="text-action async-question-ignore"
                  disabled={!!state}
                  onClick={() => dismiss(question.id, true)}
                >
                  忽略该问题
                </button>
              )}
            </>
          )}
        </div>
      ))}
      {state === 'unknown' && !!questions.length && (
        <p>请先刷新并核对回答是否已送达。确认后可点击顶部“我已核对”。</p>
      )}
      {!!activeQuestions.length && (
        <div className="request-actions">
          <button
            type="button"
            className="primary"
            disabled={disabled || activeQuestions.some((question) => !values[question.id]?.trim())}
            onClick={() =>
              void answer(
                activeQuestions.map((question) => ({
                  id: question.id,
                  answers: [values[question.id]],
                })),
              )
            }
          >
            {state === 'sending' ? '正在提交…' : state === 'sent' ? '已提交回答' : '提交回答'}
          </button>
        </div>
      )}
    </section>
  );
}
