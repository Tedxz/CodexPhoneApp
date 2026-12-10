import test from 'node:test';
import assert from 'node:assert/strict';
import { transformSharedToArkTS } from '../scripts/generate-shared.js';

test('transformSharedToArkTS rewrites all relative shared imports and strips import type', () => {
  const input = [
    "import type { ThreadSummary } from './protocol';",
    "import { isHidden } from './thread-visibility';",
    "import { historyCursor } from './history-sync.js';",
    'export const value = 1;',
  ].join('\n');
  const output = transformSharedToArkTS('shared/sample.ts', input);
  assert.match(output, /import \{ ThreadSummary \} from '\.\/Protocol';/);
  assert.match(output, /import \{ isHidden \} from '\.\/ThreadVisibility';/);
  assert.match(output, /import \{ historyCursor \} from '\.\/HistorySync';/);
  assert.match(output, /^\/\/ Generated from shared\/sample\.ts;/);
});

test('transformSharedToArkTS rejects ArkTS-incompatible object spread and Object.hasOwn', () => {
  assert.throws(
    () => transformSharedToArkTS('shared/bad.ts', 'export const copy = { ...source };'),
    /ArkTS/,
  );
  assert.throws(
    () => transformSharedToArkTS('shared/bad.ts', 'export const has = Object.hasOwn(obj, "k");'),
    /ArkTS/,
  );
});
