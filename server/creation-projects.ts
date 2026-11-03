import { createHash } from 'node:crypto';
import { basename, isAbsolute, normalize, parse, posix, sep } from 'node:path';
import type { Project, WorkspaceSummary } from '../shared/protocol.js';

function workspacePath(value: unknown, kind: 'local' | 'ssh'): string | undefined {
  if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f]/.test(value)) return;
  const paths = kind === 'ssh' ? posix : { isAbsolute, normalize, parse, sep };
  if (!paths.isAbsolute(value)) return;
  let path = paths.normalize(value);
  const root = paths.parse(path).root;
  while (path.length > root.length && path.endsWith(paths.sep)) path = path.slice(0, -1);
  return path;
}

/** Preserve filesystem path semantics: normalizing `symlink/..` may select another directory. */
export function manualWorkspacePath(value: unknown, kind: 'local' | 'ssh'): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return;
  const path = value.trim();
  if (!path || path.length > 4096 || !(kind === 'ssh' ? posix.isAbsolute : isAbsolute)(path))
    return;
  return path;
}

/** Configured projects retain their IDs; discovered IDs identify only a server-observed path. */
export function creationProjects(
  configured: Project[],
  workspaces: WorkspaceSummary[],
  kind: 'local' | 'ssh',
): Project[] {
  const projects = new Map<string, Project>();
  const ids = new Set<string>();
  for (const project of configured) {
    const path = workspacePath(project.path, kind);
    if (!path || projects.has(path) || ids.has(project.id)) continue;
    projects.set(path, { ...project });
    ids.add(project.id);
  }
  for (const workspace of workspaces) {
    const path = workspacePath(workspace.cwd, kind);
    if (!path || projects.has(path)) continue;
    const id = `workspace:${createHash('sha256').update(path).digest('hex').slice(0, 32)}`;
    if (ids.has(id)) continue;
    projects.set(path, {
      id,
      name: (kind === 'ssh' ? posix.basename(path) : basename(path)) || path,
      path,
    });
    ids.add(id);
  }
  return [...projects.values()];
}
