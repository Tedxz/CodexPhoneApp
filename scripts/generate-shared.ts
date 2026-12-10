import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const check = process.argv.includes('--check');

export const SHARED_MODULES: ReadonlyArray<readonly [string, string]> = [
  ['shared/history-sync.ts', 'harmony/entry/src/main/ets/model/HistorySync.ets'],
  ['shared/history-prefetch.ts', 'harmony/entry/src/main/ets/model/HistoryPrefetch.ets'],
  ['shared/sync.ts', 'harmony/entry/src/main/ets/model/Sync.ets'],
  ['shared/diagnostics.ts', 'harmony/entry/src/main/ets/model/Diagnostics.ets'],
  ['shared/async-questions.ts', 'harmony/entry/src/main/ets/model/AsyncQuestions.ets'],
  ['shared/thread-visibility.ts', 'harmony/entry/src/main/ets/model/ThreadVisibility.ets'],
  ['shared/workspace-visibility.ts', 'harmony/entry/src/main/ets/model/WorkspaceVisibility.ets'],
  ['shared/activity-groups.ts', 'harmony/entry/src/main/ets/model/ActivityGroups.ets'],
  ['shared/session-reminders.ts', 'harmony/entry/src/main/ets/model/SessionReminders.ets'],
  ['shared/reset-credits.ts', 'harmony/entry/src/main/ets/model/ResetCredits.ets'],
  ['shared/workspaces.ts', 'harmony/entry/src/main/ets/model/Workspaces.ets'],
  ['shared/message-delivery.ts', 'harmony/entry/src/main/ets/model/MessageDelivery.ets'],
  ['shared/creation-projects.ts', 'harmony/entry/src/main/ets/model/CreationProjects.ets'],
  ['shared/permission-modes.ts', 'harmony/entry/src/main/ets/model/PermissionModes.ets'],
  ['shared/thread-names.ts', 'harmony/entry/src/main/ets/model/ThreadNames.ets'],
  ['shared/approval-requests.ts', 'harmony/entry/src/main/ets/model/ApprovalRequests.ets'],
];

function kebabToPascal(name: string): string {
  return name
    .replace(/\.(?:[cm]?js|ts)$/, '')
    .split('-')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

const ARKTS_FORBIDDEN_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bObject\.hasOwn\s*\(/, reason: 'Object.hasOwn is not supported in ArkTS' },
  { pattern: /\{\s*\.\.\./, reason: 'Object literal spread is not supported in ArkTS' },
];

export function transformSharedToArkTS(source: string, body: string): string {
  for (const { pattern, reason } of ARKTS_FORBIDDEN_PATTERNS) {
    if (pattern.test(body)) throw new Error(`${source}: ${reason}`);
  }
  const rewritten = body
    .replace(/\bimport\s+type\s+\{/g, 'import {')
    .replace(
      /(from\s+)(['"])\.\/([a-z0-9-]+(?:\.(?:[cm]?js|ts))?)\2/g,
      (_match, prefix: string, quote: string, moduleName: string) =>
        `${prefix}${quote}./${kebabToPascal(moduleName)}${quote}`,
    );
  return `// Generated from ${source}; run npm run generate:shared. Do not edit.\n${rewritten}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [source, destination] of SHARED_MODULES) {
    const body = await readFile(resolve(root, source), 'utf8');
    const generated = transformSharedToArkTS(source, body);
    if (check) {
      const current = await readFile(resolve(root, destination), 'utf8').catch(() => '');
      if (current !== generated) {
        console.error(`${destination} is out of date; run npm run generate:shared.`);
        process.exitCode = 1;
      }
    } else {
      await writeFile(resolve(root, destination), generated);
    }
  }
}
