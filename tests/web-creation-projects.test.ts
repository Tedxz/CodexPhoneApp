import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  creationLocation,
  creationPathError,
  selectCreationProject,
} from '../web/creation-projects.js';
import { CreationLocationPicker } from '../web/CreationLocationPicker.js';

const projects = [
  { id: 'configured', name: 'App', path: '/configured/App' },
  { id: 'history', name: 'App', path: '/history/App' },
  { id: 'training', name: 'Training', path: '/training' },
];

test('new dialogs prefer the current workspace and distinguish identical project names by path and ID', () => {
  assert.equal(selectCreationProject(projects, 'configured', '/history/App', true), 'history');
  assert.equal(selectCreationProject(projects, 'training', null, true), 'training');
  assert.equal(selectCreationProject(projects, '', null, true), 'configured');
  assert.equal(selectCreationProject([], '', '/training', true), '');
});

test('project refresh retains valid choices and requires explicit re-selection when the selected workspace is no longer offered', () => {
  assert.equal(selectCreationProject(projects, 'history', '/configured/App'), 'history');
  assert.equal(selectCreationProject(projects.slice(0, 1), 'history', '/configured/App'), '');
  assert.equal(selectCreationProject(projects, 'unknown', '/configured/App'), '');
  assert.equal(selectCreationProject(projects, '', '/configured/App'), '');
  assert.equal(selectCreationProject(projects.slice(0, 1), 'history', '/history/App', true), '');
  assert.equal(selectCreationProject(projects.slice(0, 1), 'missing', null, true), '');
});

test('opening with a missing previous selection cannot turn a cleared choice into the default after a second catalog read', () => {
  const initialSelection = 'history';
  const degraded = projects.slice(0, 1);
  const openingChoice = selectCreationProject(degraded, initialSelection, '/history/App', true);
  assert.equal(openingChoice, '');
  assert.equal(
    selectCreationProject(degraded, openingChoice, '/history/App', true, initialSelection),
    '',
  );
  assert.equal(
    selectCreationProject(projects, openingChoice, '/history/App', true, initialSelection),
    'history',
  );
  assert.equal(
    selectCreationProject(projects, openingChoice, null, true, initialSelection),
    'history',
  );
  assert.equal(selectCreationProject(projects, '', null, true, ''), 'configured');
});

test('manual absolute paths produce only cwd, preserve internal spaces and cannot fall back to a configured project', () => {
  assert.deepEqual(creationLocation('path', projects, 'configured', '  /work/New Project  '), {
    cwd: '/work/New Project',
  });
  assert.deepEqual(creationLocation('existing', projects, 'history', '/different/manual'), {
    projectId: 'history',
  });
  for (const path of ['/mnt/workspace/project', 'C:\\work\\project', '\\\\server\\share\\project'])
    assert.equal(creationPathError(path), '');
  for (const path of [
    '',
    'relative/path',
    '~/project',
    'C:relative',
    '\\relative',
    '/work\nproject',
    '/work\u0000project',
    '/work\u007fproject',
    '/' + 'x'.repeat(4096),
  ])
    assert.notEqual(creationPathError(path), '', JSON.stringify(path));
  assert.throws(() => creationLocation('path', projects, 'configured', '../project'), /绝对/);
  assert.throws(() => creationLocation('existing', projects, 'missing', '/manual'), /请选择/);
});

test('manual path fields remain editable during choice refresh and show the target machine without replacing the draft', () => {
  const render = (mode: 'path' | 'existing') =>
    renderToStaticMarkup(
      createElement(CreationLocationPicker, {
        targetName: 'Remote',
        mode,
        onMode() {},
        path: '/mnt/workspace/Typed Path',
        onPath() {},
        projects,
        projectId: 'history',
        onProject() {},
        loading: true,
        busy: false,
        warning: 'catalog warning',
        error: 'catalog error',
        refresh() {},
      }),
    );
  const manual = render('path');
  assert.match(manual, /Remote上的工作路径/);
  assert.match(manual, /value="\/mnt\/workspace\/Typed Path"/);
  assert.doesNotMatch(manual, /disabled|<select|catalog warning|catalog error/);
  const existing = render('existing');
  assert.match(existing, /<select disabled=""/);
  assert.match(existing, /catalog warning/);
  assert.match(existing, /catalog error/);
  assert.match(existing, /App · \/history\/App/);
  assert.doesNotMatch(existing, /<input/);
});

test('manual path length checks trimmed text but rejects control characters in the original input', () => {
  const boundary = '/' + 'x'.repeat(4095);
  assert.equal(creationPathError(`  ${boundary}  `), '');
  assert.deepEqual(creationLocation('path', projects, 'configured', `  ${boundary}  `), {
    cwd: boundary,
  });
  assert.match(creationPathError(`  ${boundary}x  `), /4096/);
  assert.match(creationPathError(`\t${boundary}`), /控制字符/);
  assert.equal(creationPathError('\\\\server/share/project'), '');
  assert.notEqual(creationPathError('\\\\server/'), '');
});
