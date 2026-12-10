import { useEffect, useId, useState } from 'react';
import type { SyncView } from '../shared/sync';

export function syncNeedsAttention(phase: string): boolean {
  return ['error', 'offline', 'history', 'confirming'].includes(phase);
}

export function CompactSyncStatus({
  view,
  outcomeUnknown,
  exportingDiagnostics,
  confirmOutcome,
  exportDiagnostics,
  syncing = view.phase === 'syncing',
  hasSnapshot = false,
  retry,
}: {
  view: SyncView;
  outcomeUnknown: boolean;
  exportingDiagnostics: boolean;
  confirmOutcome(): void;
  exportDiagnostics(): void;
  syncing?: boolean;
  hasSnapshot?: boolean;
  retry?(): void;
}) {
  const detailsId = useId();
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    setElapsed(0);
    if (!syncing) return;
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [syncing]);
  const label = syncing
    ? outcomeUnknown
      ? '正在同步 · 操作待确认'
      : hasSnapshot
        ? '正在更新消息'
        : '正在读取消息'
    : view.label;
  const [preference, setPreference] = useState<{ phase: string; expanded: boolean } | null>(null);
  const expanded =
    preference?.phase === view.phase ? preference.expanded : syncNeedsAttention(view.phase);
  // A phase transition starts a new disclosure state, including returning to live.
  if (preference && preference.phase !== view.phase) setPreference(null);
  return (
    <section className={`sync-status sync-${view.phase}`} aria-label="会话同步状态">
      <div className="sync-status-summary">
        <button
          type="button"
          className="sync-status-toggle"
          aria-label={`${label}，${expanded ? '收起连接详情' : '展开连接详情'}`}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setPreference({ phase: view.phase, expanded: !expanded })}
        >
          {syncing ? (
            <span className="spinner" aria-hidden="true" />
          ) : (
            <span
              className={`connection-dot ${view.phase === 'live' ? 'online' : syncNeedsAttention(view.phase) ? 'offline' : ''}`}
              aria-hidden="true"
            />
          )}
          <span role="status">{label}</span>
          {syncing && elapsed >= 5 && (
            <span className="sync-elapsed" aria-hidden="true">
              {elapsed} 秒
            </span>
          )}
          <span className="disclosure-chevron" aria-hidden="true">
            ⌄
          </span>
        </button>
        {outcomeUnknown && (
          <button type="button" className="secondary sync-confirm-button" onClick={confirmOutcome}>
            我已核对
          </button>
        )}
        {!syncing && retry && ['error', 'history', 'offline'].includes(view.phase) && (
          <button type="button" className="secondary sync-confirm-button" onClick={retry}>
            重新同步
          </button>
        )}
      </div>
      <div id={detailsId} className="sync-status-details" hidden={!expanded}>
        <p>{view.detail}</p>
        {syncing && hasSnapshot && <p>已显示上次载入的消息，正在检查最新内容。</p>}
        <div className="sync-status-actions">
          <button
            type="button"
            className="secondary"
            disabled={exportingDiagnostics}
            onClick={exportDiagnostics}
          >
            {exportingDiagnostics ? '正在导出…' : '导出连接诊断'}
          </button>
        </div>
      </div>
    </section>
  );
}
