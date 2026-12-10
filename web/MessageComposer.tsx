import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import type { ModelOption, SessionSettings, ThreadStatus } from '../shared/protocol';
import { Icon, ModelControls } from './components';
import { remainingDraftText } from './draft-submission';
import { DraftBuffer, readDraft, storeDraft } from './state';

export interface ComposerAttachment {
  id: string;
  url: string;
  name: string;
}

export interface MessageComposerHandle {
  flushDraft(): void;
  consumeSubmitted(threadId: string, submittedText: string): void;
}

interface MessageComposerProps {
  targetId: string;
  threadId: string;
  threadStatus: ThreadStatus;
  activeTurnId?: string;
  canAcceptDirectInput?: boolean;
  models: ModelOption[];
  settings: SessionSettings;
  onChangeSettings: (value: SessionSettings) => void;
  selectedModelLabel: string;
  selectedEffortLabel: string;
  planAvailable: boolean;
  imagesAvailable: boolean;
  attachments: ComposerAttachment[];
  onRemoveAttachment: (id: string) => void;
  onUploadFiles: (files: File[]) => void;
  ready: boolean;
  readOnly: boolean;
  historyOnly: boolean;
  sending: boolean;
  uploading: boolean;
  deliveryOutcomePending: boolean;
  notice: string;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  quotaControl: ReactNode;
}

export const MessageComposer = memo(
  forwardRef<MessageComposerHandle, MessageComposerProps>(function MessageComposer(
    {
      targetId,
      threadId,
      threadStatus,
      activeTurnId,
      canAcceptDirectInput,
      models,
      settings,
      onChangeSettings,
      selectedModelLabel,
      selectedEffortLabel,
      planAvailable,
      imagesAvailable,
      attachments,
      onRemoveAttachment,
      onUploadFiles,
      ready,
      readOnly,
      historyOnly,
      sending,
      uploading,
      deliveryOutcomePending,
      notice,
      onSend,
      onInterrupt,
      quotaControl,
    },
    ref,
  ) {
    const [draft, setDraft] = useState(() => readDraft(threadId, targetId));
    const [modelControlsOpen, setModelControlsOpen] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const activeScopeRef = useRef({ threadId, targetId });
    const draftBuffer = useRef<DraftBuffer | null>(null);
    if (!draftBuffer.current) draftBuffer.current = new DraftBuffer();

    const flushDraft = () => {
      draftBuffer.current?.flush();
    };

    useEffect(() => {
      if (
        activeScopeRef.current.threadId !== threadId ||
        activeScopeRef.current.targetId !== targetId
      ) {
        draftBuffer.current?.flush();
        activeScopeRef.current = { threadId, targetId };
        const next = readDraft(threadId, targetId);
        draftRef.current = next;
        setDraft(next);
      }
      setModelControlsOpen(false);
    }, [threadId, targetId]);

    useEffect(() => {
      if (!ready || readOnly || threadStatus === 'active' || sending) setModelControlsOpen(false);
    }, [ready, readOnly, threadStatus, sending]);

    useEffect(() => () => draftBuffer.current?.flush(), []);

    useImperativeHandle(
      ref,
      () => ({
        flushDraft,
        consumeSubmitted(submittedThreadId: string, submittedText: string) {
          draftBuffer.current?.clearIfMatch(submittedThreadId, targetId);
          if (
            activeScopeRef.current.threadId !== submittedThreadId ||
            activeScopeRef.current.targetId !== targetId
          )
            return;
          setDraft((current) => {
            const next = remainingDraftText(current, submittedText);
            draftRef.current = next;
            storeDraft(submittedThreadId, next, targetId);
            return next;
          });
        },
      }),
      [targetId],
    );

    const handleSubmit = (event: FormEvent) => {
      event.preventDefault();
      draftBuffer.current?.flush();
      onSend(draftRef.current);
    };

    return (
      <form className="composer" onSubmit={handleSubmit}>
        {modelControlsOpen && (
          <div className="composer-model-panel" id="composer-model-settings">
            <ModelControls
              models={models}
              value={settings}
              onChange={onChangeSettings}
              disabled={!ready || readOnly || threadStatus === 'active' || sending}
              planAvailable={planAvailable}
            />
          </div>
        )}
        {!!attachments.length && (
          <div className="attachment-list">
            {attachments.map((image) => (
              <div className="attachment" key={image.id}>
                <img src={image.url} alt={image.name} />
                <span>{image.name}</span>
                <button
                  type="button"
                  aria-label={`移除 ${image.name}`}
                  disabled={readOnly || sending || uploading}
                  onClick={() => onRemoveAttachment(image.id)}
                >
                  <Icon name="close" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="composer-row">
          <textarea
            aria-label="发送给 Codex 的消息"
            value={draft}
            placeholder={
              historyOnly
                ? '正在读取历史，实时同步恢复后可发送'
                : readOnly
                  ? '只读模式，恢复编辑后可发送消息'
                  : threadStatus === 'active'
                    ? '追加一条指令…'
                    : '描述你想做的事…'
            }
            maxLength={64000}
            rows={3}
            disabled={readOnly || sending}
            onChange={(e) => {
              if (readOnly) return;
              const value = e.target.value;
              draftRef.current = value;
              setDraft(value);
              draftBuffer.current?.schedule(threadId, targetId, value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="composer-tools">
            <div className="composer-preferences">
              <button
                type="button"
                className="composer-model-button"
                aria-label={`模型与思考强度：${selectedModelLabel} · ${selectedEffortLabel}${settings.mode === 'plan' ? ' · Plan' : ''}`}
                aria-expanded={modelControlsOpen}
                aria-controls="composer-model-settings"
                title={`${selectedModelLabel} · ${selectedEffortLabel}`}
                disabled={!ready || readOnly || threadStatus === 'active' || sending}
                onClick={() => setModelControlsOpen((open) => !open)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setModelControlsOpen(false);
                }}
              >
                <span className="composer-model-name">{selectedModelLabel}</span>
                <span className="composer-effort">{selectedEffortLabel}</span>
                {settings.mode === 'plan' && <span className="composer-plan">Plan</span>}
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="m5 6.5 3 3 3-3" />
                </svg>
              </button>
              {quotaControl}
            </div>
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              hidden
              disabled={readOnly}
              onChange={(e) => {
                const picked = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = '';
                if (picked.length) onUploadFiles(picked);
              }}
            />
            <button
              type="button"
              className="icon-button composer-image-button"
              aria-label="添加图片"
              title={uploading ? '正在上传图片…' : '添加图片'}
              disabled={
                !ready ||
                readOnly ||
                !imagesAvailable ||
                uploading ||
                sending ||
                attachments.length >= 8
              }
              onClick={() => fileInput.current?.click()}
            >
              {uploading ? <span className="spinner" /> : <Icon name="image" />}
            </button>
            <div className="input-actions">
              {activeTurnId && (
                <button
                  type="button"
                  className="secondary composer-stop-button"
                  aria-label="停止"
                  title="停止当前任务"
                  disabled={!ready || readOnly}
                  onClick={onInterrupt}
                >
                  <Icon name="stop" />
                </button>
              )}
              <button
                className="send-button primary"
                aria-label="发送消息"
                title={threadStatus === 'active' ? '追加到当前任务' : '发送消息'}
                disabled={
                  !ready ||
                  deliveryOutcomePending ||
                  readOnly ||
                  sending ||
                  uploading ||
                  (!draft.trim() && !attachments.length) ||
                  canAcceptDirectInput === false
                }
              >
                {sending ? <span className="spinner" /> : <Icon name="send" />}
              </button>
            </div>
          </div>
        </div>
        <div className="composer-caption" role="status">
          {readOnly
            ? notice || '草稿与图片已保留。只读时无法发送、停止任务或处理确认。'
            : canAcceptDirectInput === false
              ? '此会话暂不接受远程输入，请在电脑处理。'
              : deliveryOutcomePending
                ? '请先核对待确认消息并点击“我已核对”，再发送新的内容。'
                : notice || '任务在你的电脑上运行。关闭页面不会停止任务。'}
        </div>
      </form>
    );
  }),
);
