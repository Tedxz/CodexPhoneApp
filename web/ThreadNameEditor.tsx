import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Icon } from './components';
import { threadNameError, type ThreadNameChange } from './thread-names';

export interface ThreadNameResult {
  success: boolean;
  error?: string;
  title?: string;
}

export function ThreadNameEditor({
  title,
  connected,
  change,
  rename,
  check,
}: {
  title: string;
  connected: boolean;
  change?: ThreadNameChange;
  rename(name: string): Promise<ThreadNameResult>;
  check(): Promise<ThreadNameResult>;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(title);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const pending = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const busy = change?.state === 'sending' || checking;
  const unknown = change?.state === 'unknown';
  const invalid = threadNameError(name);
  useEffect(() => {
    if (!open) return;
    const element = dialog.current;
    element?.showModal();
    input.current?.select();
    return () => {
      element?.close();
      trigger.current?.focus();
    };
  }, [open]);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!connected || busy || unknown || pending.current || invalid) return;
    if (name.trim() === title) {
      setOpen(false);
      return;
    }
    pending.current = true;
    setError('');
    try {
      const result = await rename(name);
      if (result.success) setOpen(false);
      else setError(result.error || '名称修改失败，请重试。');
    } finally {
      pending.current = false;
    }
  }
  async function refreshName() {
    if (checking || pending.current || !connected) return;
    pending.current = true;
    setChecking(true);
    setError('');
    try {
      const result = await check();
      if (result.success && result.title === name.trim()) setOpen(false);
      else
        setError(
          result.success
            ? `已核对，当前名称为“${result.title}”。如仍需修改，请再次保存。`
            : result.error || '暂时无法核对名称，请稍后重试。',
        );
    } finally {
      pending.current = false;
      setChecking(false);
    }
  }
  return (
    <>
      <div className="conversation-name">
        <strong title={title}>{title || '新会话'}</strong>
        <button
          ref={trigger}
          type="button"
          className="thread-rename-button"
          aria-label="修改会话名称"
          title="修改会话名称"
          aria-haspopup="dialog"
          onClick={() => {
            setName(change?.name || title);
            setError('');
            setOpen(true);
          }}
        >
          <Icon name="pencil" />
        </button>
      </div>
      {open && (
        <dialog
          ref={dialog}
          className="thread-name-dialog"
          aria-labelledby={`${id}-title`}
          onCancel={(event) => {
            event.preventDefault();
            if (!busy && !pending.current) setOpen(false);
          }}
        >
          <form onSubmit={(event) => void save(event)}>
            <h2 id={`${id}-title`}>修改会话名称</h2>
            <label htmlFor={`${id}-input`}>会话名称</label>
            <input
              ref={input}
              id={`${id}-input`}
              value={name}
              autoComplete="off"
              disabled={busy || unknown}
              aria-invalid={!!invalid}
              aria-describedby={`${id}-status`}
              onChange={(event) => {
                setName(event.target.value);
                setError('');
              }}
            />
            <p id={`${id}-status`} role={error || invalid ? 'alert' : 'status'}>
              {unknown
                ? '修改结果尚未确认。请刷新核对当前名称，不会自动重复提交。'
                : error ||
                  invalid ||
                  (!connected ? '连接恢复后可保存名称。' : '名称会同步到其他客户端。')}
            </p>
            {unknown && error && <p role="alert">{error}</p>}
            <div className="thread-name-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                取消
              </button>
              {unknown ? (
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !connected}
                  onClick={() => void refreshName()}
                >
                  {checking ? '核对中…' : '刷新核对'}
                </button>
              ) : (
                <button
                  type="submit"
                  className="primary"
                  disabled={busy || !connected || !!invalid}
                >
                  {busy ? '保存中…' : '保存'}
                </button>
              )}
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}
