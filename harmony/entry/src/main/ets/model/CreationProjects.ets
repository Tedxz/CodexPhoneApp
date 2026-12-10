// Generated from shared/creation-projects.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import { Project } from './Protocol';

export type CreationLocationMode = 'existing' | 'path';

export interface CreationLocation {
  projectId?: string;
  cwd?: string;
}

export function creationPathError(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) return '工作路径不能包含控制字符。';
  const path = value.trim();
  if (path.length > 4096) return '工作路径不能超过 4096 个字符。';
  if (!path) return '请输入目标机器上的工作路径。';
  if (!(
    path.startsWith('/') ||
    /^[a-z]:[\\/]/i.test(path) ||
    /^\\\\[^\\/]+[\\/][^\\/]+/.test(path)
  )) {
    return '请输入绝对工作路径，例如 /Users/name/project 或 /mnt/workspace/project。';
  }
  return '';
}

/** The two input modes are mutually exclusive even if both UI drafts have values. */
export function creationLocation(
  mode: CreationLocationMode,
  projects: Project[],
  projectId: string,
  cwd: string,
): CreationLocation {
  if (mode === 'path') {
    const error = creationPathError(cwd);
    if (error) throw new Error(error);
    return { cwd: cwd.trim() };
  }
  if (!projects.some((project: Project) => project.id === projectId)) {
    throw new Error('请选择当前列表中的工作区，或输入工作路径。');
  }
  return { projectId: projectId };
}

/** A new dialog prefers its current workspace; refresh never silently replaces a selection. */
export function selectCreationProject(
  projects: Project[],
  selectedId: string,
  preferredPath?: string | null,
  opening: boolean = false,
  initialSelectionId: string = selectedId,
): string {
  const preferred = opening
    ? projects.find((project: Project) => project.path === preferredPath)
    : undefined;
  if (preferred) return preferred.id;
  if (projects.some((project: Project) => project.id === selectedId)) return selectedId;
  if (opening && projects.some((project: Project) => project.id === initialSelectionId)) {
    return initialSelectionId;
  }
  return opening && !selectedId && !initialSelectionId ? projects[0]?.id || '' : '';
}
