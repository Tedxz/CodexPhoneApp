import type { FormEvent } from 'react';
import type { ModelOption, Project, SessionSettings } from '../shared/protocol';
import { Icon, ModelControls } from './components';
import { creationPathError, type CreationLocationMode } from './creation-projects';
import { CreationLocationPicker } from './CreationLocationPicker';

interface NewThreadModalProps {
  targetName: string;
  mode: CreationLocationMode;
  onMode: (mode: CreationLocationMode) => void;
  path: string;
  onPath: (path: string) => void;
  projects: Project[];
  projectId: string;
  onProject: (id: string) => void;
  projectsLoading: boolean;
  projectsWarning: string;
  projectsError: string;
  onRefreshProjects: () => void;
  models: ModelOption[];
  settings: SessionSettings;
  onSettingsChange: (value: SessionSettings) => void;
  planAvailable: boolean;
  creating: boolean;
  creationOutcomeUnknown: boolean;
  onAcknowledgeUnknown: () => void;
  transportReady: boolean;
  error: string;
  onCancel: () => void;
  onSubmit: (event: FormEvent) => void;
}

export function NewThreadModal({
  targetName,
  mode,
  onMode,
  path,
  onPath,
  projects,
  projectId,
  onProject,
  projectsLoading,
  projectsWarning,
  projectsError,
  onRefreshProjects,
  models,
  settings,
  onSettingsChange,
  planAvailable,
  creating,
  creationOutcomeUnknown,
  onAcknowledgeUnknown,
  transportReady,
  error,
  onCancel,
  onSubmit,
}: NewThreadModalProps) {
  return (
    <form onSubmit={onSubmit}>
      <CreationLocationPicker
        targetName={targetName}
        mode={mode}
        onMode={onMode}
        path={path}
        onPath={onPath}
        projects={projects}
        projectId={projectId}
        onProject={onProject}
        loading={projectsLoading}
        busy={creating}
        warning={projectsWarning}
        error={projectsError}
        refresh={onRefreshProjects}
      />
      <ModelControls
        models={models}
        value={settings}
        onChange={onSettingsChange}
        planAvailable={planAvailable}
        disabled={creating}
      />
      <p className="notice">在所选项目中开始新会话，权限沿用电脑设置。</p>
      {creationOutcomeUnknown && (
        <div className="read-only-banner" role="status">
          <div>
            <strong>创建结果待确认</strong>
            <p>请先在会话列表中核对，避免重复创建。</p>
          </div>
          <button type="button" className="secondary" onClick={onAcknowledgeUnknown}>
            我已核对
          </button>
        </div>
      )}
      {error && <p className="error-banner">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="secondary" disabled={creating} onClick={onCancel}>
          取消
        </button>
        <button
          className="primary"
          disabled={
            creating ||
            (mode === 'existing' && projectsLoading) ||
            creationOutcomeUnknown ||
            !transportReady ||
            (mode === 'path'
              ? !!creationPathError(path)
              : !projects.some((project) => project.id === projectId))
          }
        >
          {creating ? '正在创建…' : '创建会话'}
          <Icon name="arrow" />
        </button>
      </div>
    </form>
  );
}
