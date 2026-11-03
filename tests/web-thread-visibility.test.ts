import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ThreadSummary, WorkspaceSummary } from '../shared/protocol.js';
import { threadVisibilityKey, workspaceHasVisibleThreads } from '../shared/thread-visibility.js';
import { ThreadBrowser, ThreadCard } from '../web/ThreadBrowser.js';
import { ThreadPress } from '../web/thread-press.js';
import { workspacePinsKey } from '../web/workspaces.js';
import { WorkspaceVisibilityTracker } from '../web/workspace-visibility.js';

const origin = 'https://phone.example';
const old = Date.now() - 4 * 24 * 60 * 60 * 1000;
const thread = (id: string, updatedAt = old): ThreadSummary => ({
  id,
  title: id,
  updatedAt,
  preview: '',
  cwd: '/work/project',
  status: 'idle',
});

function renderBrowser(
  props: Partial<ComponentProps<typeof ThreadBrowser>>,
  stored: Record<string, string> = {},
): string {
  const descriptors = ['location', 'localStorage'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin } });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => stored[key] || null },
  });
  try {
    return renderToStaticMarkup(
      createElement(ThreadBrowser, {
        targetId: 'local',
        loadWorkspaceThreads: async () => ({ data: [], nextCursor: null }),
        mode: 'all',
        workspace: null,
        workspaces: [],
        threads: [],
        search: '',
        loading: false,
        error: '',
        nextCursor: null,
        selectedId: null,
        connected: true,
        onModeChange() {},
        onWorkspaceChange() {},
        onSearchChange() {},
        onChooseThread() {},
        onLoadMore() {},
        onRetry() {},
        ...props,
      }),
    );
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('Web rendering filters only inactive/manual rows and preserves explicit restore and raw loaded data', () => {
  const rows = [
    thread('recent', Date.now()),
    thread('inactive'),
    { ...thread('active'), status: 'active' as const },
    thread('manual', Date.now()),
    thread('restored'),
    thread('unknown', 0),
  ];
  const before = structuredClone(rows);
  const html = renderBrowser(
    { threads: rows },
    {
      [threadVisibilityKey(origin, 'local')]: JSON.stringify([
        { id: 'manual', mode: 'hidden' },
        { id: 'restored', mode: 'visible' },
      ]),
    },
  );
  for (const id of ['recent', 'active', 'restored', 'unknown'])
    assert.match(html, new RegExp(`${id}：会话显示选项`));
  for (const id of ['inactive', 'manual'])
    assert.doesNotMatch(html, new RegExp(`${id}：会话显示选项`));
  assert.match(html, /默认隐藏 3 天无交互/);
  assert.deepEqual(rows, before);
});

test('an entirely hidden loaded page keeps its pagination and explains how to recover rows', () => {
  const html = renderBrowser({ threads: [thread('inactive')], nextCursor: 'older-page' });
  assert.match(html, /已载入的会话均已隐藏/);
  assert.match(html, /显示隐藏/);
  assert.match(html, /加载更多会话/);
  assert.doesNotMatch(html, /inactive：会话显示选项/);
});

test('thread and folder searches explicitly include hidden rows and label their reasons', () => {
  for (const mode of ['all', 'workspaces'] as const) {
    const html = renderBrowser(
      {
        mode,
        workspace: mode === 'workspaces' ? '/work/project' : null,
        threads: [thread('inactive'), thread('manual')],
        search: 'query',
      },
      { [threadVisibilityKey(origin, 'local')]: '[{"id":"manual","mode":"hidden"}]' },
    );
    assert.match(html, /inactive：会话显示选项/);
    assert.match(html, /manual：会话显示选项/);
    assert.match(html, /已隐藏 · 手动/);
    assert.match(html, /已隐藏 · 3 天无交互/);
    assert.match(html, /aria-pressed="true" disabled="">搜索含隐藏/);
    assert.match(html, /搜索结果包含隐藏会话/);
  }
});

test('workspace overview retains paths and makes total counts including hidden rows explicit', () => {
  const html = renderBrowser({
    mode: 'workspaces',
    search: 'project',
    workspaces: [
      {
        cwd: '/work/project',
        threadCount: 8,
        activeCount: 0,
        updatedAt: old,
      },
    ],
  });
  assert.match(html, /project：路径排序与完整路径/);
  assert.match(html, /8 · 含隐藏/);
  assert.match(html, /搜索结果包含隐藏会话/);
});

test('workspace overview hides fully hidden paths even when pinned and recovers them through search or an explicit restore', () => {
  const workspaces = [
    {
      cwd: '/work/hidden',
      threadCount: 2,
      activeCount: 0,
      updatedAt: Date.now(),
      visibilityThreads: [thread('inactive'), thread('manual', Date.now())],
    },
  ];
  const stored = {
    [workspacePinsKey(origin, 'local')]: JSON.stringify(['/work/hidden']),
    [threadVisibilityKey(origin, 'local')]: '[{"id":"manual","mode":"hidden"}]',
  };
  const props = { mode: 'workspaces' as const, workspaces };
  const hidden = renderBrowser(props, stored);
  assert.doesNotMatch(hidden, /hidden：路径排序与完整路径/);
  assert.match(hidden, /工作路径下的会话均已隐藏/);
  assert.match(renderBrowser({ ...props, search: 'hidden' }, stored), /hidden：路径排序与完整路径/);
  assert.match(
    renderBrowser(props, {
      ...stored,
      [threadVisibilityKey(origin, 'local')]:
        '[{"id":"inactive","mode":"visible"},{"id":"manual","mode":"hidden"}]',
    }),
    /hidden：路径排序与完整路径/,
  );
});

test('workspace visibility uses the complete summary, preserves legacy paths, and responds to fresh activity', () => {
  const base = { cwd: '/work/project', threadCount: 2, activeCount: 0, updatedAt: old };
  const props = { mode: 'workspaces' as const, threads: [thread('old-page')] };
  assert.match(renderBrowser({ ...props, workspaces: [base] }), /project：路径排序与完整路径/);
  assert.match(
    renderBrowser({
      ...props,
      workspaces: [
        { ...base, visibilityThreads: [thread('old-page'), thread('later-page', Date.now())] },
      ],
    }),
    /project：路径排序与完整路径/,
  );
  const allInactive = { ...base, visibilityThreads: [thread('old-page'), thread('later-page')] };
  assert.doesNotMatch(
    renderBrowser({ ...props, workspaces: [allInactive] }),
    /project：路径排序与完整路径/,
  );
  const active = {
    ...allInactive,
    activeCount: 1,
    visibilityThreads: [thread('old-page'), { ...thread('later-page'), status: 'active' as const }],
  };
  assert.match(renderBrowser({ ...props, workspaces: [active] }), /project：路径排序与完整路径/);
});

test('live activity restores a hidden workspace and survives repeated late or shared catalog scans until confirmed', () => {
  const tracker = new WorkspaceVisibilityTracker();
  const stale: WorkspaceSummary[] = [
    {
      cwd: '/work/project',
      threadCount: 1,
      activeCount: 0,
      updatedAt: old,
      visibilityThreads: [thread('old')],
    },
  ];
  assert.equal(workspaceHasVisibleThreads(stale[0], [], false), false);
  const active = { ...thread('old'), status: 'active' as const, activeTurnId: 'turn' };
  tracker.record(active);
  const live = tracker.apply(stale);
  assert.equal(workspaceHasVisibleThreads(live[0], [], false), true);
  for (let read = 0; read < 3; read++) {
    const merged = tracker.reconcile(structuredClone(stale));
    assert.equal(workspaceHasVisibleThreads(merged[0], [], false), true);
    assert.equal(merged[0].activeCount, 1);
    assert.equal(merged[0].threadCount, 1);
  }
  tracker.reconcile(live);
  assert.deepEqual(tracker.reconcile(stale), stale, 'Once confirmed, later catalogs own the state');
  assert.equal(stale[0].visibilityThreads![0].status, 'idle', 'Input snapshots stay unchanged');
});

test('new threads omitted by an in-flight scan stay visible without claiming an unscanned path is complete', () => {
  const tracker = new WorkspaceVisibilityTracker();
  const created = { ...thread('created', Date.now()), cwd: '/new/path' };
  tracker.record(created);
  const stale: WorkspaceSummary[] = [
    {
      cwd: '/old/path',
      threadCount: 1,
      activeCount: 0,
      updatedAt: old,
      visibilityThreads: [thread('old')],
    },
  ];
  const live = tracker.reconcile(stale);
  assert.equal(live.length, 2);
  const added = live.find((item) => item.cwd === created.cwd)!;
  assert.equal(added.visibilityThreads, undefined);
  assert.equal(workspaceHasVisibleThreads(added, [], false), true);
  assert.equal(workspaceHasVisibleThreads(live[0], [], false), false);
  tracker.clear();
  assert.deepEqual(tracker.reconcile(stale), stale, 'Target exit discards its event overlay');
});

test('live summary updates handle moved threads and keep explicit hiding authoritative', () => {
  const tracker = new WorkspaceVisibilityTracker();
  const moved = { ...thread('moved', Date.now()), cwd: '/new/path', status: 'active' as const };
  tracker.record(moved);
  const result = tracker.apply([
    {
      cwd: '/work/project',
      threadCount: 1,
      activeCount: 0,
      updatedAt: old,
      visibilityThreads: [thread('moved')],
    },
    {
      cwd: '/new/path',
      threadCount: 1,
      activeCount: 0,
      updatedAt: old,
      visibilityThreads: [thread('other')],
    },
  ]);
  assert.equal(result[0].threadCount, 0);
  assert.equal(workspaceHasVisibleThreads(result[0], [], false), false);
  assert.equal(result[1].threadCount, 2);
  assert.equal(result[1].activeCount, 1);
  assert.equal(workspaceHasVisibleThreads(result[1], [], false), true);
  assert.equal(
    workspaceHasVisibleThreads(result[1], [{ id: moved.id, mode: 'hidden' }], false),
    false,
  );
  assert.equal(result[1].visibilityThreads!.filter((item) => item.id === moved.id).length, 1);
});

test('unconfirmed deleted paths expire on a successful catalog read and live protection has bounded capacity', () => {
  const tracker = new WorkspaceVisibilityTracker();
  const created = { ...thread('deleted', Date.now()), cwd: '/deleted/path' };
  tracker.record(created, 1_000);
  assert.equal(tracker.reconcile([], 30_999).length, 1);
  assert.equal(tracker.apply([]).length, 1, 'Time alone cannot discard UI after a failed read');
  assert.deepEqual(tracker.reconcile([], 31_000), []);
  for (let index = 0; index <= 500; index++) {
    tracker.record({ ...created, id: String(index), cwd: `/path/${index}` }, 50_000);
  }
  const bounded = tracker.reconcile([], 50_001);
  assert.equal(bounded.length, 500);
  assert.equal(
    bounded.some((workspace) => workspace.cwd === '/path/0'),
    false,
  );
  assert.equal(
    bounded.some((workspace) => workspace.cwd === '/path/500'),
    true,
  );
});

test('old bottom preferences are never read and cannot alter workspace ordering', () => {
  const reads: string[] = [];
  const stored = new Proxy(
    {
      [`codex-phone:workspace-bottom:v1:${JSON.stringify([origin, 'local'])}`]: '["/work/new"]',
      [`codex-phone:workspace-bottom-trees:v1:${JSON.stringify([origin, 'local'])}`]: '["/work"]',
    } as Record<string, string>,
    {
      get(target, key) {
        reads.push(String(key));
        return target[String(key)];
      },
    },
  );
  const html = renderBrowser(
    {
      mode: 'workspaces',
      workspaces: [
        { cwd: '/work/old', threadCount: 1, activeCount: 0, updatedAt: old },
        { cwd: '/work/new', threadCount: 1, activeCount: 0, updatedAt: Date.now() },
      ],
    },
    stored,
  );
  assert.ok(html.indexOf('new：路径排序与完整路径') < html.indexOf('old：路径排序与完整路径'));
  assert.doesNotMatch(html, /置底/);
  assert.equal(
    reads.some((key) => key.includes('workspace-bottom')),
    false,
  );
});

test('Web visibility preferences read only the current server and target namespace', () => {
  const stored = {
    [threadVisibilityKey(origin, 'other-target')]: '[{"id":"recent","mode":"hidden"}]',
    [threadVisibilityKey('https://other.example', 'local')]: '[{"id":"recent","mode":"hidden"}]',
  };
  const rows = [thread('recent', Date.now())];
  assert.match(renderBrowser({ threads: rows }, stored), /recent：会话显示选项/);
  assert.doesNotMatch(
    renderBrowser({ targetId: 'other-target', threads: rows }, stored),
    /recent：会话显示选项/,
  );
});

test('thread cards expose a separate keyboard reachable action button without nested buttons', () => {
  const html = renderToStaticMarkup(
    createElement(ThreadCard, {
      thread: thread('review'),
      selectedId: 'review',
      hiddenReason: 'manual',
      onChoose() {},
      onActions() {},
    }),
  );
  assert.equal((html.match(/<button /g) || []).length, 2);
  assert.match(html, /aria-current="page"/);
  assert.match(html, /aria-haspopup="dialog" aria-label="review：会话显示选项"/);
  assert.doesNotMatch(html, /<button[^>]*>(?:(?!<\/button>)[\s\S])*<button/);
});

function gesture() {
  let pending: (() => void) | undefined;
  let menus = 0;
  const press = new ThreadPress(
    () => menus++,
    (action) => {
      pending = action;
      return () => {
        pending = undefined;
      };
    },
  );
  return {
    press,
    menus: () => menus,
    fire: () => {
      const action = pending;
      pending = undefined;
      action?.();
    },
  };
}

test('short clicks open a thread while a long press consumes its subsequent click exactly once', () => {
  const { press, fire, menus } = gesture();
  press.start(5, 10);
  press.end();
  fire();
  assert.equal(menus(), 0);
  assert.equal(press.consumeClick(), false);
  press.start(5, 10);
  fire();
  press.end();
  assert.equal(menus(), 1);
  assert.equal(press.consumeClick(), true);
  press.start(5, 10);
  press.end();
  assert.equal(press.consumeClick(), false);
});

test('scroll movement, pointer cancellation and context menus cannot accidentally open a thread', () => {
  const { press, fire, menus } = gesture();
  press.start(0, 0);
  press.move(4, 16);
  fire();
  assert.equal(menus(), 0);
  assert.equal(press.consumeClick(), true);
  press.start(0, 0);
  press.cancel();
  fire();
  assert.equal(menus(), 0);
  assert.equal(press.consumeClick(), true);
  press.start(0, 0);
  press.contextMenu();
  fire();
  assert.equal(menus(), 1);
  assert.equal(press.consumeClick(), true);
  // A fresh keyboard activation clears suppression from an earlier pointer gesture.
  press.contextMenu();
  press.reset();
  assert.equal(press.consumeClick(), false);
});
