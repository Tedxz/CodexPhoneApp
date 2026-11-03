import { useId, useState } from 'react';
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
}: {
  view: SyncView;
  outcomeUnknown: boolean;
  exportingDiagnostics: boolean;
  confirmOutcome(): void;
  exportDiagnostics(): void;
}) {
  const detailsId = useId();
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
          aria-label={`${view.label}，${expanded ? '收起连接详情' : '展开连接详情'}`}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setPreference({ phase: view.phase, expanded: !expanded })}
        >
          <span
            className={`connection-dot ${view.phase === 'live' ? 'online' : syncNeedsAttention(view.phase) ? 'offline' : ''}`}
          />
          <span role="status">{view.label}</span>
          <span className="disclosure-chevron" aria-hidden="true">
            ⌄
          </span>
        </button>
        {outcomeUnknown && (
          <button type="button" className="secondary sync-confirm-button" onClick={confirmOutcome}>
            我已核对
          </button>
        )}
      </div>
      <div id={detailsId} className="sync-status-details" hidden={!expanded}>
        <p>{view.detail}</p>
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
