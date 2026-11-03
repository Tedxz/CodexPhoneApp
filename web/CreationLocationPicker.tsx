import type { Project } from '../shared/protocol';
import { creationPathError, type CreationLocationMode } from './creation-projects';

export function CreationLocationPicker({
  targetName,
  mode,
  onMode,
  path,
  onPath,
  projects,
  projectId,
  onProject,
  loading,
  busy,
  warning,
  error,
  refresh,
}: {
  targetName: string;
  mode: CreationLocationMode;
  onMode(mode: CreationLocationMode): void;
  path: string;
  onPath(path: string): void;
  projects: Project[];
  projectId: string;
  onProject(id: string): void;
  loading: boolean;
  busy: boolean;
  warning: string;
  error: string;
  refresh(): void;
}) {
  const pathError = path ? creationPathError(path) : '';
  return (
    <div className="creation-location">
      <div className="creation-location-modes" role="group" aria-label="工作路径来源">
        <button
          type="button"
          aria-pressed={mode === 'existing'}
          disabled={busy}
          onClick={() => onMode('existing')}
        >
          已有工作区
        </button>
        <button
          type="button"
          aria-pressed={mode === 'path'}
          disabled={busy}
          onClick={() => onMode('path')}
        >
          手动路径
        </button>
      </div>
      {mode === 'path' ? (
        <>
          <label className="form-field">
            {targetName}上的工作路径
            <input
              value={path}
              onChange={(event) => onPath(event.target.value)}
              disabled={busy}
              placeholder="输入目标机器上的绝对路径"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!pathError}
            />
          </label>
          {pathError && (
            <p className="error-banner" role="alert">
              {pathError}
            </p>
          )}
          <p className="notice">使用 {targetName} 上已存在的目录。</p>
        </>
      ) : (
        <>
          <label className="form-field">
            {targetName}上的项目
            <select
              value={projectId}
              onChange={(event) => onProject(event.target.value)}
              disabled={busy || loading}
            >
              <option value="" disabled>
                请选择工作区
              </option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name} · {project.path}
                </option>
              ))}
            </select>
          </label>
          {loading && (
            <p className="notice" role="status">
              正在更新工作区列表…
            </p>
          )}
          {warning && (
            <p className="notice" role="status">
              {warning}
            </p>
          )}
          {error && (
            <p className="error-banner" role="alert">
              {error}
            </p>
          )}
          <button type="button" className="secondary" disabled={busy || loading} onClick={refresh}>
            刷新工作区
          </button>
        </>
      )}
    </div>
  );
}
