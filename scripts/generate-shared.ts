import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const check = process.argv.includes('--check');
const modules = [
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
];

for (const [source, destination] of modules) {
  const body = await readFile(resolve(root, source), 'utf8');
  const generated = `// Generated from ${source}; run npm run generate:shared. Do not edit.\n${body.replace("from './protocol'", "from './Protocol'").replace("from './thread-visibility'", "from './ThreadVisibility'")}`;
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
