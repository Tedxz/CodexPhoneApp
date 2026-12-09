import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
interface Cache {
  put(scope: string, query: string, json: string): void;
  get(scope: string, query: string): string | undefined;
  dump(): string;
  restore(value: string): void;
  clearServer(id: string): void;
}
const exports: Record<string, unknown> = {};
new Function(
  'exports',
  ts.transpileModule(readFileSync('harmony/entry/src/main/ets/model/CatalogCache.ets', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
)(exports);
const CatalogCache = exports.CatalogCache as new () => Cache;
test('native catalog cache persists exact queries and separates server, target and authorization', () => {
  const cache = new CatalogCache();
  const scope = '["server","target","origin","auth"]';
  cache.put(scope, 'workspaces', '{"data":[{"cwd":"/project"}]}');
  cache.put(scope, '["threads","query",null]', '{"data":[]}');
  const restored = new CatalogCache();
  restored.restore(cache.dump());
  assert.equal(restored.get(scope, 'workspaces'), '{"data":[{"cwd":"/project"}]}');
  assert.equal(restored.get('["server","other","origin","auth"]', 'workspaces'), undefined);
  assert.equal(restored.get(scope, '["threads","other",null]'), undefined);
  restored.put('["other","target"]', 'workspaces', '{}');
  restored.clearServer('server');
  assert.equal(restored.get(scope, 'workspaces'), undefined);
  assert.equal(restored.get('["other","target"]', 'workspaces'), '{}');
});
test('native catalog cache is bounded and treats corrupt persistence as a miss', () => {
  const cache = new CatalogCache();
  for (let i = 0; i < 64; i++) cache.put('scope', String(i), '{}');
  cache.get('scope', '0');
  cache.put('scope', '64', '{}');
  assert.equal(cache.get('scope', '1'), undefined);
  assert.equal(cache.get('scope', '0'), '{}');
  cache.restore('broken');
  assert.equal(cache.get('scope', '0'), undefined);
});

const parseThreads = exports.parseCachedThreadPage as (
  value: string,
) => { data: import('../shared/protocol').ThreadSummary[]; nextCursor: string | null } | undefined;
const parseWorkspaces = exports.parseCachedWorkspacePage as (
  value: string,
) => { data: import('../shared/protocol').WorkspaceSummary[] } | undefined;
const row = {
  id: 'thread',
  title: 'Title',
  preview: 'Preview',
  cwd: '/project',
  status: 'idle',
  updatedAt: 1,
};

test('native cached thread metadata rejects every malformed field before reaching UI', () => {
  for (const invalid of [
    null,
    [],
    {},
    { ...row, title: undefined },
    { ...row, title: 4 },
    { ...row, preview: null },
    { ...row, cwd: {} },
    { ...row, id: '' },
    { ...row, status: 'invalid' },
    { ...row, updatedAt: '1' },
    { ...row, updatedAt: -1 },
    { ...row, activeTurnId: 12 },
    { ...row, lastActivityAt: 'yesterday' },
    { ...row, model: [] },
    { ...row, source: false },
    { ...row, isSubagent: 'false' },
    { ...row, canAcceptDirectInput: 1 },
  ]) {
    assert.equal(
      parseThreads(JSON.stringify({ data: [invalid], nextCursor: null })),
      undefined,
      JSON.stringify(invalid),
    );
  }
  for (const invalid of [
    'null',
    '[]',
    '{}',
    '{"data":null,"nextCursor":null}',
    '{"data":[],"nextCursor":{}}',
    'broken',
  ])
    assert.equal(parseThreads(invalid), undefined);
  assert.equal(parseThreads(JSON.stringify({ data: [row, row], nextCursor: null })), undefined);
  const result = parseThreads(
    JSON.stringify({
      data: [{ ...row, metadata: { permissions: 'untrusted' }, pendingRequests: ['stale'] }],
      nextCursor: 'stale-cursor',
    }),
  )!;
  assert.deepEqual(result.data[0], {
    ...row,
    activeTurnId: undefined,
    lastActivityAt: undefined,
    model: undefined,
    source: undefined,
    isSubagent: undefined,
    canAcceptDirectInput: undefined,
  });
  assert.equal(result.nextCursor, null);
});

test('native cached workspace metadata validates visibility membership and count types', () => {
  const workspace = {
    cwd: '/project',
    threadCount: 1,
    activeCount: 0,
    updatedAt: 1,
    visibilityThreads: [{ id: 'thread', status: 'idle', updatedAt: 1 }],
  };
  for (const invalid of [
    null,
    [],
    {},
    { ...workspace, cwd: 12 },
    { ...workspace, threadCount: '1' },
    { ...workspace, threadCount: -1 },
    { ...workspace, activeCount: 2 },
    { ...workspace, activeCount: 0.5 },
    { ...workspace, updatedAt: null },
    { ...workspace, visibilityThreads: {} },
    { ...workspace, visibilityThreads: [] },
    { ...workspace, visibilityThreads: [{ id: 'thread', status: 'idle', updatedAt: 'today' }] },
    {
      ...workspace,
      threadCount: 2,
      visibilityThreads: [workspace.visibilityThreads[0], workspace.visibilityThreads[0]],
    },
  ])
    assert.equal(
      parseWorkspaces(JSON.stringify({ data: [invalid] })),
      undefined,
      JSON.stringify(invalid),
    );
  assert.equal(parseWorkspaces(JSON.stringify({ data: [workspace, workspace] })), undefined);
  const result = parseWorkspaces(
    JSON.stringify({ data: [{ ...workspace, untrustedExtra: 'ignored' }] }),
  )!;
  assert.equal(result.data.length, 1);
  assert.equal('untrustedExtra' in result.data[0], false);
  assert.equal(result.data[0].visibilityThreads!.length, 1);
  for (const invalid of ['null', '[]', '{}', '{"data":null}', 'broken'])
    assert.equal(parseWorkspaces(invalid), undefined);
});
