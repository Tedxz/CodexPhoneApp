import test from 'node:test';
import assert from 'node:assert/strict';
import type { WorkspaceSummary } from '../shared/protocol.js';
import { creationProjects, manualWorkspacePath } from '../server/creation-projects.js';

const workspace = (cwd: string): WorkspaceSummary => ({
  cwd,
  threadCount: 1,
  activeCount: 0,
  updatedAt: 1,
});

test('creation choices merge configured and observed workspaces without replacing configured IDs or labels', () => {
  const configured = [{ id: 'chosen', name: 'My project', path: '/work/one' }];
  const result = creationProjects(
    configured,
    [workspace('/work/one/'), workspace('/work/two'), workspace('/work/two/.')],
    'local',
  );
  assert.deepEqual(result[0], configured[0]);
  assert.equal(result.length, 2);
  assert.equal(result[1].path, '/work/two');
  assert.equal(result[1].name, 'two');
  assert.notEqual(result[1].id, configured[0].id);
  assert.deepEqual(configured, [{ id: 'chosen', name: 'My project', path: '/work/one' }]);
});

test('same-named workspaces have stable independent IDs across discovery order and target path style', () => {
  const a = creationProjects([], [workspace('/mnt/a/repo'), workspace('/mnt/b/repo')], 'ssh');
  const b = creationProjects([], [workspace('/mnt/b/repo'), workspace('/mnt/a/repo/')], 'ssh');
  assert.equal(a.length, 2);
  assert.equal(a[0].name, a[1].name);
  assert.notEqual(a[0].id, a[1].id);
  assert.equal(a[0].id, b[1].id);
  assert.equal(a[1].id, b[0].id);
});

test('unknown, empty, relative and control-character workspace paths cannot become creation choices', () => {
  const result = creationProjects(
    [],
    ['', 'relative', '~/repo', '/repo\0bad', '/repo\nother', 'C:\\repo', '/valid'].map(workspace),
    'ssh',
  );
  assert.deepEqual(
    result.map((project) => project.path),
    ['/valid'],
  );
  assert.equal(creationProjects([], [workspace('/')], 'ssh')[0].name, '/');
});

test('manual paths require target-native absolute paths and preserve literal filesystem semantics', () => {
  assert.equal(
    manualWorkspacePath('  /work/a b/$(echo x);`echo y`  ', 'ssh'),
    '/work/a b/$(echo x);`echo y`',
  );
  assert.equal(manualWorkspacePath('/work/link/../repo/', 'ssh'), '/work/link/../repo/');
  assert.equal(manualWorkspacePath('/', 'local'), '/');
  assert.equal(manualWorkspacePath('/' + 'x'.repeat(4095), 'ssh')?.length, 4096);
  for (const value of [
    undefined,
    null,
    3,
    '',
    '   ',
    './repo',
    '../repo',
    '~/repo',
    'C:\\repo',
    '\\\\host\\repo',
    '/' + 'x'.repeat(4096),
  ])
    assert.equal(manualWorkspacePath(value, 'ssh'), undefined);
  for (const code of [...Array.from({ length: 32 }, (_, i) => i), 127]) {
    assert.equal(manualWorkspacePath(`/work/${String.fromCharCode(code)}repo`, 'local'), undefined);
    assert.equal(manualWorkspacePath(`${String.fromCharCode(code)}/work/repo`, 'ssh'), undefined);
  }
});
