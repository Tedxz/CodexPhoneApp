import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { WorkspaceSummary } from '../shared/protocol';
import * as web from '../web/workspaces';

// Run identical user scenarios against both clients' actual grouping code.
const native: Record<string, unknown> = {};
new Function(
  'exports',
  ts.transpileModule(readFileSync('harmony/entry/src/main/ets/model/Workspaces.ets', 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText,
)(native);

const workspace = (cwd: string, updatedAt = 1, activeCount = 0): WorkspaceSummary => ({
  cwd,
  updatedAt,
  activeCount,
  threadCount: 2,
});

for (const [client, helpers] of [
  ['web', web],
  ['Harmony', native as typeof web],
] as const) {
  test(`${client}: pins are unique, ordered, and do not hide active or historical paths`, () => {
    const items = Array.from({ length: 20 }, (_, index) => workspace(`/repo/${index}`, 20 - index));
    items.push(workspace('/old/running', 0, 1));
    const groups = helpers.workspaceSections(
      items,
      ['/repo/15', '/repo/2', '/repo/15', '/missing'],
      '',
    );
    assert.deepEqual(
      groups.map((group) => [group.id, group.items.length]),
      [
        ['pinned', 2],
        ['recent', 19],
      ],
    );
    assert.deepEqual(
      groups[0].items.map((item) => item.cwd),
      ['/repo/15', '/repo/2'],
    );
    assert.equal(groups[1].items[0].cwd, '/old/running');
    assert.equal(
      new Set(groups.flatMap((group) => group.items.map((item) => item.cwd))).size,
      items.length,
    );
    assert.equal(items[0].cwd, '/repo/0'); // The API input is never mutated.
  });

  test(`${client}: unpinned paths use activity order and search finds every exact path`, () => {
    const items = [workspace('/archive/中文 项目', 1), workspace('/recent', 3), workspace('', 2)];
    assert.deepEqual(
      helpers
        .workspaceSections(items, [], '')
        .map((group) => [group.id, group.items.map((item) => item.cwd)]),
      [['recent', ['/recent', '', '/archive/中文 项目']]],
    );
    assert.deepEqual(
      helpers.workspaceSections(items, [], ' 中文 ')[0].items.map((item) => item.cwd),
      ['/archive/中文 项目'],
    );
    assert.equal(helpers.workspaceSections(items, [], '未记录')[0].items[0].cwd, '');
    assert.equal(helpers.workspaceSections(items, [], 'missing')[0].items.length, 0);
    assert.deepEqual(helpers.workspaceSections([], [], ''), []);
  });

  test(`${client}: abbreviated paths distinguish names without changing exact identities`, () => {
    const paths = ['/work/team/api', '/personal/team/api', '/work/team/api/child'];
    assert.equal(helpers.workspacePathLabel(paths[0], paths), '/work/team/api');
    assert.equal(helpers.workspacePathLabel(paths[1], paths), '/personal/team/api');
    assert.equal(helpers.workspacePathLabel(paths[2], paths), '…/api/child');
    assert.equal(helpers.workspacePathLabel('/work/only/project', []), '…/only/project');
    assert.equal(helpers.workspacePathLabel('', []), '未记录工作路径');
    assert.equal(helpers.workspacePathLabel('/', []), '/');
    assert.equal(helpers.workspacePathLabel('C:\\', []), 'C:\\');
    assert.equal(helpers.workspacePathLabel('/work/team/api/', [paths[0]]), '/work/team/api/');
    assert.equal(helpers.workspacePathLabel('C:\\work\\api', ['D:\\work\\api']), 'C:\\work\\api');
    const grouped = helpers.workspaceSections(
      paths.map((path) => workspace(path)),
      [],
      '',
    );
    assert.equal(grouped[0].items.length, 3);
  });

  test(`${client}: legacy bottom and subtree settings no longer affect ordering`, () => {
    const items = [workspace('/repo', 4, 1), workspace('/repo/child', 3), workspace('/other', 2)];
    const groups = Reflect.apply(helpers.workspaceSections, undefined, [
      items,
      ['/other'],
      '',
      ['/repo'],
      ['/repo'],
    ]) as web.WorkspaceSection[];
    assert.deepEqual(
      groups.map((group) => [group.id, group.items.map((item) => item.cwd)]),
      [
        ['pinned', ['/other']],
        ['recent', ['/repo', '/repo/child']],
      ],
    );
  });

  test(`${client}: malformed preferences are tolerated and machine scopes cannot collide`, () => {
    assert.deepEqual(helpers.parseWorkspacePins('not json'), []);
    assert.deepEqual(helpers.parseWorkspacePins('null'), []);
    assert.deepEqual(helpers.parseWorkspacePins('{}'), []);
    assert.deepEqual(helpers.parseWorkspacePins('["/repo",null,1,"/repo",""]'), ['/repo', '']);
    assert.notEqual(helpers.workspacePinsKey('a', 'b:c'), helpers.workspacePinsKey('a:b', 'c'));
    assert.notEqual(helpers.workspacePinsKey('a', 'local'), helpers.workspacePinsKey('b', 'local'));
  });
}
