import { useEffect, useId, useState } from 'react';

export interface PermissionModeChoice {
  id: string;
  label: string;
  description?: string;
}

export function PermissionModeControls({
  choices,
  current,
  disabledReason,
  state,
  apply,
}: {
  choices: PermissionModeChoice[];
  current?: string;
  disabledReason?: string;
  state?: 'sending' | 'unknown';
  apply(mode: string): void;
}) {
  const [selected, setSelected] = useState(current || '');
  const inputId = useId();
  useEffect(() => setSelected(current || ''), [current]);
  const choice = choices.find((item) => item.id === selected);
  const reason =
    state === 'sending'
      ? '正在提交当前会话的权限设置…'
      : state === 'unknown'
        ? '设置结果尚未确认，请刷新核对；不会自动重复提交。'
        : disabledReason;
  return (
    <div className="permission-mode-controls">
      <label htmlFor={inputId}>当前会话权限模式</label>
      <div className="permission-mode-row">
        <select
          id={inputId}
          value={selected}
          disabled={!!reason || !choices.length}
          onChange={(event) => setSelected(event.target.value)}
        >
          {!current && <option value="">选择权限模式</option>}
          {current && !choices.some((item) => item.id === current) && (
            <option value={current}>当前自定义设置</option>
          )}
          {choices.map((item) => (
            <option value={item.id} key={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="secondary"
          disabled={!!reason || !choice || selected === current}
          onClick={() => {
            if (choice && !reason && selected !== current) apply(selected);
          }}
        >
          {state === 'sending' ? '提交中…' : '应用'}
        </button>
      </div>
      {choice && <p className="usage-caption">{choice.description}</p>}
      <p className="usage-caption" role={reason ? 'status' : undefined}>
        {reason || '仅修改当前会话，服务端确认后生效。'}
      </p>
    </div>
  );
}
