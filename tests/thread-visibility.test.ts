import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { ThreadSummary, WorkspaceSummary } from '../shared/protocol';
import {
  THREAD_INACTIVITY_MS,
  parseThreadVisibility,
  setThreadVisibility,
  threadHiddenReason,
  threadVisibilityKey,
  visibleThreads,
  workspaceHasVisibleThreads,
} from '../shared/thread-visibility';

const now = 1_800_000_000_000;
const thread = (id: string, updatedAt = now): ThreadSummary => ({
  id,
  title: id,
  preview: '',
  cwd: '/workspace',
  status: 'idle',
  updatedAt,
});

const nativeVisibility: Record<string, unknown> = {};
new Function(
  'exports',
  ts.transpileModule(
    readFileSync('harmony/entry/src/main/ets/model/ThreadVisibility.ets', 'utf8'),
    {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    },
  ).outputText,
)(nativeVisibility);

for (const [client, hasVisible] of [
  ['web', workspaceHasVisibleThreads],
  ['Harmony', nativeVisibility.workspaceHasVisibleThreads as typeof workspaceHasVisibleThreads],
] as const) {
  const workspace = (threads: ThreadSummary[]): WorkspaceSummary => ({
    cwd: '/workspace',
    threadCount: threads.length,
    activeCount: 0,
    updatedAt: now,
    visibilityThreads: threads,
  });

  test(`${client}: a path hides only when every member is hidden and search or restore can reveal it`, () => {
    const item = workspace([thread('old', now - THREAD_INACTIVITY_MS), thread('manual')]);
    const overrides = setThreadVisibility([], 'manual', 'hidden');
    assert.equal(hasVisible(item, overrides, false, now), false);
    assert.equal(hasVisible(item, overrides, true, now), true);
    assert.equal(
      hasVisible(item, setThreadVisibility(overrides, 'old', 'visible'), false, now),
      true,
    );
    assert.equal(item.visibilityThreads!.length, 2);
  });

  test(`${client}: hidden first pages cannot conceal a visible member on a later page`, () => {
    const old = Array.from({ length: 40 }, (_, index) =>
      thread(`old-${index}`, now - THREAD_INACTIVITY_MS),
    );
    const item = workspace([...old, thread('last-page')]);
    assert.equal(hasVisible(item, [], false, now), true);
    assert.equal(hasVisible(item, [], false, now + THREAD_INACTIVITY_MS), false);
    const hidden = setThreadVisibility([], 'last-page', 'hidden');
    assert.equal(hasVisible(item, hidden, false, now), false);
  });

  test(`${client}: unknown or incomplete membership is conservative, while complete empty paths hide`, () => {
    const legacy = { cwd: '/workspace', threadCount: 2, activeCount: 0, updatedAt: now };
    assert.equal(hasVisible(legacy, [], false, now), true);
    const old = thread('old', now - THREAD_INACTIVITY_MS);
    assert.equal(hasVisible({ ...legacy, visibilityThreads: [old] }, [], false, now), true);
    assert.equal(hasVisible({ ...legacy, visibilityThreads: [old, old] }, [], false, now), true);
    assert.equal(hasVisible(workspace([]), [], false, now), false);
  });

  test(`${client}: active, unknown and newly revived members reveal an otherwise hidden path`, () => {
    const old = thread('active', now - THREAD_INACTIVITY_MS);
    for (const member of [
      { ...old, status: 'active' as const },
      { ...old, activeTurnId: 'turn' },
      { ...old, lastActivityAt: now },
      { ...old, updatedAt: 0 },
    ]) {
      assert.equal(hasVisible(workspace([member]), [], false, now), true);
      assert.equal(
        hasVisible(workspace([member]), [{ id: 'active', mode: 'hidden' }], false, now),
        false,
      );
    }
  });
}

test('automatic hiding uses a rolling 72-hour boundary and preserves unknown, future and active times', () => {
  assert.equal(threadHiddenReason(thread('recent', now - THREAD_INACTIVITY_MS + 1), [], now), '');
  assert.equal(
    threadHiddenReason(thread('boundary', now - THREAD_INACTIVITY_MS), [], now),
    'inactive',
  );
  for (const timestamp of [0, -1, NaN, Infinity, now + 1]) {
    assert.equal(threadHiddenReason(thread('unknown', timestamp), [], now), '');
  }
  const old = thread('active', now - 10 * THREAD_INACTIVITY_MS);
  assert.equal(threadHiddenReason({ ...old, status: 'active' }, [], now), '');
  assert.equal(threadHiddenReason({ ...old, activeTurnId: 'running' }, [], now), '');
});

test('manual hiding survives new activity while explicit restore overrides inactivity', () => {
  const old = thread('a', now - 10 * THREAD_INACTIVITY_MS);
  const hidden = setThreadVisibility([], old.id, 'hidden');
  assert.equal(threadHiddenReason(thread('a'), hidden, now), 'manual');
  assert.equal(threadHiddenReason({ ...old, status: 'active' }, hidden, now), 'manual');
  const restored = setThreadVisibility(hidden, old.id, 'visible');
  assert.equal(threadHiddenReason(old, restored, now), '');
  assert.equal(restored.length, 1);
  assert.equal(
    threadHiddenReason(old, setThreadVisibility(restored, old.id, 'hidden'), now),
    'manual',
  );
  assert.equal(threadHiddenReason(thread('other', old.updatedAt), restored, now), 'inactive');
});

test('last activity takes precedence over management updates with a legacy fallback', () => {
  assert.equal(
    threadHiddenReason(
      { ...thread('renamed'), lastActivityAt: now - THREAD_INACTIVITY_MS },
      [],
      now,
    ),
    'inactive',
  );
  assert.equal(
    threadHiddenReason(
      { ...thread('recent', now - THREAD_INACTIVITY_MS), lastActivityAt: now },
      [],
      now,
    ),
    '',
  );
  assert.equal(
    threadHiddenReason(thread('legacy', now - THREAD_INACTIVITY_MS), [], now),
    'inactive',
  );
  for (const value of [NaN, 0, -1, Infinity]) {
    assert.equal(threadHiddenReason({ ...thread('invalid'), lastActivityAt: value }, [], now), '');
  }
});

test('display filtering preserves raw pages and can reveal every hidden conversation for search or recovery', () => {
  const raw = [thread('recent'), thread('old', now - THREAD_INACTIVITY_MS), thread('manual')];
  const overrides = setThreadVisibility([], 'manual', 'hidden');
  assert.deepEqual(
    visibleThreads(raw, overrides, false, now).map((entry) => entry.id),
    ['recent'],
  );
  assert.deepEqual(visibleThreads(raw, overrides, true, now), raw);
  assert.equal(raw.length, 3);
  assert.equal(visibleThreads(raw.slice(1), overrides, false, now).length, 0);
  assert.equal(visibleThreads(raw.slice(1), overrides, true, now).length, 2);
});

test('stored preferences validate records, keep the last valid override and isolate every server and target', () => {
  for (const raw of ['null', '{}', 'false', 'broken'])
    assert.deepEqual(parseThreadVisibility(raw), []);
  assert.deepEqual(
    parseThreadVisibility(
      JSON.stringify([
        null,
        1,
        [],
        { id: 'x', mode: 'other' },
        { id: '', mode: 'hidden' },
        { id: 'a', mode: 'hidden', extra: 'discard' },
        { id: 'a', mode: 'visible' },
        { id: 'b', mode: 'hidden' },
      ]),
    ),
    [
      { id: 'a', mode: 'visible' },
      { id: 'b', mode: 'hidden' },
    ],
  );
  const keys = [
    threadVisibilityKey('one', 'local'),
    threadVisibilityKey('one', 'dsw'),
    threadVisibilityKey('two', 'local'),
    threadVisibilityKey('one:local', 'dsw'),
    threadVisibilityKey('one', 'local:dsw'),
  ];
  assert.equal(new Set(keys).size, keys.length);
});
