import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PermissionModeChanges,
  permissionChangeConfirmed,
  permissionProfileLabel,
} from '../web/permission-modes.js';
import { PermissionModeControls } from '../web/PermissionModeControls.js';
import { SessionUsageDetails } from '../web/WeeklyQuota.js';
import type { ThreadSnapshot } from '../shared/protocol.js';

const choices = [
  { id: 'read-only', label: '只读', description: '只读取文件。' },
  { id: 'workspace-write', label: '工作区可写', description: '可修改工作区。' },
];

test('permission update success requires an explicit matching effective profile in the response', () => {
  for (const response of [
    undefined,
    null,
    {},
    [],
    { metadata: {} },
    { metadata: null },
    { metadata: { permissions: {} } },
    { metadata: { permissions: { permissionProfile: null } } },
    { metadata: { permissions: { permissionProfile: { id: ':read-only' } } } },
  ])
    assert.equal(permissionChangeConfirmed(response, ':workspace'), false);
  assert.equal(
    permissionChangeConfirmed(
      { metadata: { permissions: { permissionProfile: { id: ':workspace' } } } },
      ':workspace',
    ),
    true,
  );
});

test('permission profile display uses supplied labels or localized builtins while preserving custom identifiers', () => {
  assert.equal(permissionProfileLabel(':workspace'), '工作区读写');
  assert.equal(permissionProfileLabel(':read-only'), '只读');
  assert.equal(permissionProfileLabel(':danger-full-access'), '完全访问');
  assert.equal(permissionProfileLabel('company-profile'), 'company-profile');
  assert.equal(
    permissionProfileLabel('company-profile', [{ id: 'company-profile', label: '团队策略' }]),
    '团队策略',
  );
});

test('permission changes cannot be duplicated or silently retried after timeout, and remain isolated by thread', () => {
  const changes = new PermissionModeChanges();
  const first = changes.begin('thread-a', 'workspace-write')!;
  assert.equal(changes.begin('thread-a', 'read-only'), undefined);
  const other = changes.begin('thread-b', 'read-only')!;
  changes.finish(first, true);
  assert.equal(changes.get('thread-a'), 'unknown');
  assert.equal(changes.get('thread-b'), 'sending');
  assert.equal(changes.begin('thread-a', 'workspace-write'), undefined);
  changes.confirmUnknown('thread-b');
  assert.equal(changes.get('thread-a'), 'unknown');
  changes.confirmUnknown('thread-a');
  const replacement = changes.begin('thread-a', 'read-only')!;
  assert.equal(changes.finish(first), false);
  assert.equal(changes.get('thread-a'), 'sending');
  changes.finish(other);
  changes.finish(replacement);
  assert.equal(changes.get('thread-a'), undefined);
  const revoked = changes.begin('thread-a', 'workspace-write')!;
  changes.clear();
  assert.equal(changes.finish(revoked, true), false);
});

test('permission selector offers only server options, keeps custom/unknown state explicit, and locks during writes or uncertainty', () => {
  const render = (current?: string, state?: 'sending' | 'unknown', disabledReason?: string) =>
    renderToStaticMarkup(
      createElement(PermissionModeControls, {
        choices,
        current,
        state,
        disabledReason,
        apply() {},
      }),
    );
  const custom = render('managed-profile');
  assert.match(custom, /当前自定义设置/);
  assert.doesNotMatch(custom, /full-access|完全访问/);
  assert.match(render(), /选择权限模式/);
  assert.match(render('read-only'), /仅修改当前会话/);
  for (const [state, reason] of [
    ['sending', '正在提交'],
    ['unknown', '设置结果尚未确认'],
  ] as const) {
    const html = render('read-only', state);
    assert.ok(html.includes(reason));
    assert.equal((html.match(/disabled=""/g) || []).length, 2);
  }
  const disabled = render('read-only', undefined, '当前会话只读');
  assert.equal((disabled.match(/disabled=""/g) || []).length, 2);
});

test('usage panel explains why active, readonly, offline or unsupported threads cannot change permission modes', () => {
  const base: ThreadSnapshot = {
    thread: {
      id: 'thread',
      title: 'test',
      cwd: '/project',
      preview: '',
      status: 'idle',
      updatedAt: 1,
    },
    items: [],
    pendingRequests: [],
    nextCursor: null,
  };
  for (const [snapshot, connected, expected] of [
    [{ ...base, thread: { ...base.thread, status: 'active' as const } }, true, '任务正在运行'],
    [{ ...base, readOnly: true }, true, '当前会话只读'],
    [base, false, '连接恢复后'],
  ] as const) {
    const html = renderToStaticMarkup(
      createElement(SessionUsageDetails, {
        snapshot,
        connected,
        permissionOptions: { status: 'ready', profiles: choices },
        applyPermissions() {},
      }),
    );
    assert.ok(html.includes(expected));
    assert.match(html, /<select[^>]+disabled/);
  }
  const unsupported = renderToStaticMarkup(
    createElement(SessionUsageDetails, {
      snapshot: base,
      connected: true,
      permissionOptions: { status: 'unavailable', profiles: [], message: '后端不支持切换' },
      applyPermissions() {},
    }),
  );
  assert.match(unsupported, /后端不支持切换/);
  assert.match(unsupported, /<select[^>]+disabled/);
});
