import { isValidElement, memo, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { activityDetailText } from '../shared/activity-groups';
import { messageDeliveryLabel } from '../shared/message-delivery';
import type {
  ConversationItem,
  ModelOption,
  PendingRequest,
  RequestAnswer,
  SessionSettings,
} from '../shared/protocol';
import { safeImageUrl, describeError } from './state';
import { formatMessageTime, validMessageTime } from './message-time';
import type { RequestSubmissionState } from './approval-requests';

export function Icon({
  name,
}: {
  name:
    | 'plus'
    | 'arrow'
    | 'back'
    | 'settings'
    | 'image'
    | 'stop'
    | 'close'
    | 'refresh'
    | 'send'
    | 'pencil';
}) {
  const paths = {
    plus: 'M12 5v14M5 12h14',
    arrow: 'm7 17 10-10M7 7h10v10',
    back: 'm14 6-6 6 6 6',
    settings: 'M4 7h16M4 17h16M8 4v6M16 14v6',
    image: 'M4 4h16v16H4zM4 16l5-5 4 4 3-3 4 4M15 8h.01',
    stop: 'M6 6h12v12H6z',
    close: 'm6 6 12 12M6 18 18 6',
    refresh: 'M20 8a8 8 0 1 0 0 8M20 3v5h-5',
    send: 'm21 3-6.5 18-4-7.5L3 9.5 21 3ZM10.5 13.5 21 3',
    pencil: 'm16 3 5 5M4 20l5-1L21 7a2.1 2.1 0 0 0-5-3L4 16l-1 5Z',
  };
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
function extractCodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractCodeText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractCodeText(node.props.children);
  return '';
}

function CopyButton({ text, label = '复制代码' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const copy = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1800);
      },
      () => {},
    );
  };
  return (
    <button
      type="button"
      className="copy-code-button"
      aria-label={label}
      data-copied={copied ? 'true' : undefined}
      onClick={copy}
    >
      {copied ? '已复制' : '复制'}
    </button>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  let language = '';
  if (isValidElement<{ className?: string }>(children)) {
    const match = /language-([a-zA-Z0-9_+#.-]+)/.exec(children.props.className || '');
    if (match) language = match[1];
  }
  const raw = extractCodeText(children).replace(/\n$/, '');
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span className="code-block-lang">{language || 'code'}</span>
        <CopyButton text={raw} />
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function DiffOutput({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <pre className="diff-pre">
      {lines.map((line, index) => {
        const cls = line.startsWith('@@')
          ? 'diff-line hunk'
          : line.startsWith('+') && !line.startsWith('+++')
            ? 'diff-line added'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'diff-line removed'
              : 'diff-line';
        return (
          <span className={cls} key={index}>
            {line}
            {index < lines.length - 1 ? '\n' : ''}
          </span>
        );
      })}
    </pre>
  );
}

function MessageImage({
  url,
  alt,
  onPreview,
}: {
  url: string;
  alt: string;
  onPreview: (image: { url: string; alt: string }) => void;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className="image-fallback" role="img" aria-label={`${alt}（加载失败）`}>
        {alt}暂不可用
      </span>
    );
  }
  return (
    <button
      type="button"
      className="image-thumb-button"
      aria-label={`放大查看${alt}`}
      onClick={() => onPreview({ url, alt })}
    >
      <img src={url} alt={alt} loading="lazy" onError={() => setFailed(true)} />
    </button>
  );
}

function ImageLightbox({
  image,
  onClose,
}: {
  image: { url: string; alt: string };
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="image-lightbox"
      aria-label={image.alt}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="image-lightbox-bar">
        <span>{image.alt}</span>
        <div className="image-lightbox-actions">
          <a href={image.url} target="_blank" rel="noreferrer">
            新窗口打开
          </a>
          <button type="button" className="icon-button" aria-label="关闭预览" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </div>
      <img src={image.url} alt={image.alt} />
    </dialog>
  );
}

const MARKDOWN_PLUGINS = [remarkGfm];
const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="markdown-image-placeholder">[图片：{alt || '附件'}]</span>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};
const ITEM_LABELS: Record<string, string> = {
  commandExecution: '命令执行',
  fileChange: '文件变更',
  reasoning: '思考摘要',
  plan: '执行计划',
  diff: '变更汇总',
  mcpToolCall: '工具调用',
  dynamicToolCall: '工具调用',
  error: '执行异常',
  turnStatus: '任务状态',
  contextCompaction: '上下文整理',
};
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={MARKDOWN_PLUGINS} skipHtml components={MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
export const Message = memo(function Message({
  item,
  targetId = 'local',
}: {
  item: ConversationItem;
  targetId?: string;
}) {
  const [previewImage, setPreviewImage] = useState<{ url: string; alt: string } | null>(null);
  const deliveryLabel = messageDeliveryLabel(item);
  if (!item.role) {
    const detail = activityDetailText(item);
    const isDiff = item.type === 'diff' || item.type === 'fileChange';
    return (
      <details className="tool-card" open={item.type === 'error' || item.type === 'turnStatus'}>
        <summary>
          {ITEM_LABELS[item.type] || item.type}
          <span className="tool-card-meta">
            <span>{item.status === 'inProgress' ? '进行中' : item.status || ''}</span>
            {detail && <CopyButton text={detail} label="复制输出" />}
          </span>
        </summary>
        {isDiff ? <DiffOutput text={detail} /> : <pre>{detail}</pre>}
      </details>
    );
  }
  return (
    <article className={`message ${item.role}`} data-message-id={item.id} tabIndex={-1}>
      <div className="message-meta">
        <span>{item.role === 'user' ? '你' : 'CODEX'}</span>
        <MessageTime createdAt={item.createdAt} />
      </div>
      <div className="message-body">
        {(item.text || item.role === 'assistant') && <Markdown text={item.text || '…'} />}
        {!!item.images?.length && (
          <div className="image-grid">
            {item.images.map(
              (url, i) =>
                safeImageUrl(url, targetId) && (
                  <MessageImage
                    key={`${i}:${url}`}
                    url={url}
                    alt={`附图 ${i + 1}`}
                    onPreview={setPreviewImage}
                  />
                ),
            )}
          </div>
        )}
      </div>
      {deliveryLabel && (
        <p className={`message-delivery ${item.delivery}`} role="status">
          {deliveryLabel}
        </p>
      )}
      {previewImage && <ImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />}
    </article>
  );
});
export function MessageTime({ createdAt }: { createdAt?: number }) {
  const date = validMessageTime(createdAt) ? new Date(createdAt) : undefined;
  return (
    <time
      className="message-time"
      dateTime={date?.toISOString()}
      title={date?.toLocaleString('zh-CN', { hour12: false }) || '未提供消息时间'}
    >
      {formatMessageTime(createdAt)}
    </time>
  );
}
export function PromptDialog({
  item,
  targetId,
  onClose,
}: {
  item: ConversationItem;
  targetId: string;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="prompt-dialog"
      aria-labelledby="prompt-dialog-title"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section>
        <div className="prompt-dialog-head">
          <h2 id="prompt-dialog-title">完整提问</h2>
          <button className="icon-button" aria-label="关闭完整提问" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        <Message item={item} targetId={targetId} />
      </section>
    </dialog>
  );
}
export function ModelControls({
  models,
  value,
  onChange,
  disabled,
  planAvailable,
}: {
  models: ModelOption[];
  value: SessionSettings;
  onChange(value: SessionSettings): void;
  disabled?: boolean;
  planAvailable: boolean;
}) {
  const model = models.find((m) => m.id === value.model) || models.find((m) => m.isDefault);
  return (
    <div className="settings-row">
      <label>
        模型
        <select
          aria-label="模型"
          disabled={disabled}
          value={value.model || ''}
          onChange={(e) =>
            onChange({ ...value, model: e.target.value || undefined, effort: undefined })
          }
        >
          <option value="">沿用电脑设置</option>
          {value.model && !models.some((m) => m.id === value.model) && (
            <option value={value.model}>{value.model}</option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        推理强度
        <select
          aria-label="推理强度"
          disabled={disabled}
          value={value.effort || ''}
          onChange={(e) => onChange({ ...value, effort: e.target.value || undefined })}
        >
          <option value="">default</option>
          {value.effort && !model?.efforts.includes(value.effort) && (
            <option value={value.effort}>{value.effort}</option>
          )}
          {model?.efforts.map((e) => (
            <option value={e} key={e}>
              {e}
            </option>
          ))}
        </select>
      </label>
      <label>
        模式
        <select
          aria-label="模式"
          disabled={disabled || !planAvailable}
          value={value.mode || 'default'}
          onChange={(e) => onChange({ ...value, mode: e.target.value as 'default' | 'plan' })}
        >
          <option value="default">执行</option>
          <option value="plan">Plan · 规划</option>
        </select>
      </label>
    </div>
  );
}
export function RequestCard({
  request,
  connected,
  state,
  answer,
}: {
  request: PendingRequest;
  connected: boolean;
  state?: RequestSubmissionState;
  answer(id: string, input: RequestAnswer): Promise<void>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = busy || !!state || !!request.responding || !connected;
  async function submit(input: RequestAnswer) {
    if (locked) return;
    setBusy(true);
    setError('');
    try {
      await answer(request.id, input);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="pending-card" data-request-id={request.id} tabIndex={-1}>
      <div className="eyebrow">
        {request.kind === 'userInput' ? '需要你的回答' : '需要你的批准'}
      </div>
      <h3>{request.title}</h3>
      {request.detail && <pre>{request.detail}</pre>}
      {request.questions?.map((q) => (
        <div className="question" key={q.id}>
          <label htmlFor={`q-${request.id}-${q.id}`}>{q.question}</label>
          <div className="options">
            {q.options?.map((option) => (
              <button
                type="button"
                className={values[q.id] === option.label ? 'selected' : ''}
                aria-pressed={values[q.id] === option.label}
                key={option.label}
                onClick={() => setValues({ ...values, [q.id]: option.label })}
                disabled={locked}
              >
                <strong>{option.label}</strong>
                {option.description && <small>{option.description}</small>}
              </button>
            ))}
          </div>
          <input
            id={`q-${request.id}-${q.id}`}
            type={q.isSecret ? 'password' : 'text'}
            value={values[q.id] || ''}
            onChange={(e) => setValues({ ...values, [q.id]: e.target.value })}
            placeholder="也可以输入你的回答"
            autoComplete="off"
            disabled={locked}
          />
        </div>
      ))}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      {(state || request.responding) && (
        <p className="notice" role="status">
          {state === 'sending'
            ? '正在提交…'
            : state === 'sent'
              ? '已提交，等待电脑确认，无需重复操作。'
              : '提交结果尚未确认，请刷新核对后再操作。'}
        </p>
      )}
      {request.kind !== 'userInput' && !request.decisions?.length && (
        <p className="notice">当前请求暂不支持在手机处理，请在电脑查看。</p>
      )}
      <div className="request-actions">
        {request.kind === 'userInput' ? (
          <button
            className="primary"
            disabled={locked || request.questions?.some((q) => !values[q.id]?.trim())}
            onClick={() =>
              void submit({
                answers: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, [v]])),
              })
            }
          >
            {busy ? '正在发送…' : '提交回答'}
          </button>
        ) : (
          request.decisions?.map((decision) => (
            <button
              className={decision === 'accept' ? 'primary' : 'secondary'}
              key={decision}
              disabled={locked}
              onClick={() => void submit({ decision: decision as RequestAnswer['decision'] })}
            >
              {decision === 'accept'
                ? request.kind === 'guardian'
                  ? '批准一次重试'
                  : '允许本次'
                : decision === 'decline'
                  ? request.kind === 'guardian'
                    ? '忽略'
                    : '拒绝'
                  : request.kind === 'elicitation'
                    ? '取消'
                    : '取消任务'}
            </button>
          ))
        )}
      </div>
    </section>
  );
}
