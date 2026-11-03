import { useEffect, useId, useRef, useState } from 'react';
import type { ConversationItem, InputQuestion, PendingRequest } from '../shared/protocol';
import { unansweredQuestions } from '../shared/async-questions';
import type { AsyncAnswerState } from './async-questions';
import { Icon } from './components';
import { requestStatus, type RequestSubmissionState } from './approval-requests';

export interface PendingAsyncQuestion {
  itemId: string;
  question: InputQuestion;
  state?: AsyncAnswerState;
}

export function pendingAsyncQuestions(
  items: ConversationItem[],
  submissionState: (itemId: string) => AsyncAnswerState | undefined,
  ignoredQuestionIds: string[] = [],
  submittedQuestionIds: (itemId: string) => string[] = () => [],
): PendingAsyncQuestion[] {
  return items.flatMap((item) =>
    unansweredQuestions(
      item,
      items,
      ignoredQuestionIds.filter((id) => !submittedQuestionIds(item.id).includes(id)),
    ).map((question) => ({
      itemId: item.id,
      question,
      state: submissionState(item.id),
    })),
  );
}

export function pendingQuestionStatus(state?: AsyncAnswerState): string {
  return state === 'sending' ? '提交中' : state ? '待确认' : '待回答';
}

export function AsyncQuestionList({
  entries,
  locate,
  dismiss,
}: {
  entries: PendingAsyncQuestion[];
  locate(itemId: string, questionId: string): void;
  dismiss?(itemId: string, questionId: string): void;
}) {
  return (
    <ul className="async-inbox-list">
      {entries.map(({ itemId, question, state }) => (
        <li key={question.id}>
          <button type="button" onClick={() => locate(itemId, question.id)}>
            <span className="async-inbox-question">{question.question}</span>
            <span className="async-inbox-meta">
              <span>{pendingQuestionStatus(state)}</span>
              <span>
                查看原问题 <span aria-hidden="true">→</span>
              </span>
            </span>
          </button>
          {dismiss && (
            <button
              type="button"
              className="async-inbox-dismiss"
              disabled={!!state}
              aria-label={`忽略问题：${question.question}`}
              onClick={() => dismiss(itemId, question.id)}
            >
              忽略该问题
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function AsyncQuestionInbox({
  entries,
  requests = [],
  requestState = () => undefined,
  hasEarlierHistory,
  locate,
  locateRequest = () => {},
  dismiss,
}: {
  entries: PendingAsyncQuestion[];
  requests?: PendingRequest[];
  requestState?(requestId: string): RequestSubmissionState | undefined;
  hasEarlierHistory?: boolean;
  locate(itemId: string, questionId: string): void;
  locateRequest?(requestId: string): void;
  dismiss?(itemId: string, questionId: string): void;
}) {
  const [open, setOpen] = useState(false);
  const dialogId = useId();
  const titleId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const navigating = useRef(false);
  const count = entries.length + requests.length;
  const approvalCount = requests.filter((request) => request.kind !== 'userInput').length;
  const visible = open && count > 0;
  useEffect(() => {
    if (!count) setOpen(false);
  }, [count]);
  useEffect(() => {
    if (!visible) return;
    navigating.current = false;
    const frame = requestAnimationFrame(() => panel.current?.querySelector('button')?.focus());
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
      if (event.key !== 'Tab') return;
      const controls = [...(panel.current?.querySelectorAll<HTMLButtonElement>('button') || [])];
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', keydown);
      if (!navigating.current) trigger.current?.focus({ preventScroll: true });
    };
  }, [visible, count]);
  if (!count) return null;
  return (
    <>
      <aside className="async-question-dock" aria-label="待处理的 Codex 问题与审批">
        <span role="status">
          {requests.length ? `${count} 项待处理` : `${entries.length} 个问题待处理`}
          {!!approvalCount && ` · ${approvalCount} 项审批`}
        </span>
        <button
          ref={trigger}
          type="button"
          aria-expanded={visible}
          aria-controls={visible ? dialogId : undefined}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          {requests.length ? '查看待办' : '查看问题'} <span aria-hidden="true">↑</span>
        </button>
      </aside>
      {visible && (
        <div
          className="modal-backdrop async-inbox-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <section
            ref={panel}
            id={dialogId}
            className="modal async-inbox"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
          >
            <div className="modal-head">
              <h2 id={titleId}>
                {requests.length ? '待处理事项' : '待处理问题'} · {count}
              </h2>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭待处理事项"
                onClick={() => setOpen(false)}
              >
                <Icon name="close" />
              </button>
            </div>
            {!!requests.length && (
              <PendingRequestList
                requests={requests}
                requestState={requestState}
                locate={(requestId) => {
                  navigating.current = true;
                  setOpen(false);
                  locateRequest(requestId);
                }}
              />
            )}
            <AsyncQuestionList
              entries={entries}
              dismiss={dismiss}
              locate={(itemId, questionId) => {
                navigating.current = true;
                setOpen(false);
                locate(itemId, questionId);
              }}
            />
            {hasEarlierHistory && (
              <p className="async-inbox-history">基于已加载消息，较早的问题可加载历史查看。</p>
            )}
          </section>
        </div>
      )}
    </>
  );
}

export function PendingRequestList({
  requests,
  requestState,
  locate,
}: {
  requests: PendingRequest[];
  requestState(requestId: string): RequestSubmissionState | undefined;
  locate(requestId: string): void;
}) {
  return (
    <ul className="async-inbox-list pending-request-list">
      {requests.map((request) => (
        <li key={request.id}>
          <button type="button" onClick={() => locate(request.id)}>
            <span className="async-inbox-question">{request.title}</span>
            <span className="async-inbox-meta">
              <span>{requestStatus(request, requestState(request.id))}</span>
              <span>
                查看详情 <span aria-hidden="true">→</span>
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
