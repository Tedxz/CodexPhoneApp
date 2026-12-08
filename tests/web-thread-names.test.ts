import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ThreadSummary } from '../shared/protocol.js';
import { ThreadNameEditor } from '../web/ThreadNameEditor.js';
import { threadMatchesScope } from '../web/thread-browser.js';
import {
  applyThreadNames,
  renamedThreadTitle,
  ThreadNameChanges,
  ThreadNameTracker,
  threadNameError,
} from '../web/thread-names.js';

const thread = (id: string, title = id): ThreadSummary => ({
  id,
  title,
  preview: 'conversation preview',
  cwd: '/work',
  status: 'active',
  activeTurnId: 'turn',
  updatedAt: 123,
  lastActivityAt: 100,
});

test('session names trim surrounding spaces but reject blank, control characters and oversized values', () => {
  for (const name of ['', '  ', '\t', 'name\n', '\u0000name', 'na\u007fme', '名'.repeat(201)])
    assert.notEqual(threadNameError(name), '', JSON.stringify(name));
  for (const name of ['新会话', ' report v2 ', ` ${'名'.repeat(200)} `, '<script>'])
    assert.equal(threadNameError(name), '');
  const changes = new ThreadNameChanges();
  assert.equal(changes.begin('a', '\rname'), undefined);
  assert.equal(changes.begin('a', '  新名字  ')?.name, '新名字');
});

test('rename requires an authoritative response for the requested thread', () => {
  for (const result of [
    undefined,
    null,
    {},
    [],
    { thread: null },
    { thread: {} },
    { thread: { id: 'b', title: 'name' } },
    { thread: { id: 'a', title: '' } },
    { thread: { id: 'a', title: 123 } },
  ])
    assert.equal(renamedThreadTitle(result, 'a'), undefined);
  assert.equal(
    renamedThreadTitle({ thread: thread('a', 'Canonical Name') }, 'a'),
    'Canonical Name',
  );
});

test('duplicate and uncertain renames are isolated by thread and never silently replayed', () => {
  const changes = new ThreadNameChanges();
  const first = changes.begin('a', 'new a')!;
  const other = changes.begin('b', 'new b')!;
  assert.equal(changes.begin('a', 'duplicate'), undefined);
  assert.equal(changes.checked(first), false);
  assert.equal(changes.finish(first, true), true);
  assert.equal(changes.get('a')?.state, 'unknown');
  assert.equal(changes.get('b')?.state, 'sending');
  assert.equal(changes.begin('a', 'retry'), undefined);
  assert.equal(changes.observe('b', 'new a'), false);
  assert.equal(changes.observe('a', 'old a'), false);
  assert.equal(changes.observe('a', 'new a'), true);
  const next = changes.begin('a', 'next a')!;
  assert.equal(changes.finish(first), false);
  changes.finish(next, true);
  assert.equal(changes.checked(next), true);
  assert.equal(changes.get('a'), undefined);
  changes.clear();
  assert.equal(changes.finish(other, true), false);
});

test('live rename overlays update expanded workspace pages without losing pagination or activity metadata', () => {
  const firstPage = [thread('a', 'old a'), thread('b', 'old b')];
  const overlay = applyThreadNames(firstPage, [{ id: 'a', title: 'new a' }]);
  assert.deepEqual(
    overlay.map((item) => item.id),
    ['a', 'b'],
  );
  assert.deepEqual(overlay[0], { ...firstPage[0], title: 'new a' });
  assert.equal(overlay[1], firstPage[1]);
  assert.equal(firstPage[0]!.title, 'old a');
});

test('delayed list and workspace-page reads cannot undo a rename, while subsequent fresh reads accept desktop changes', () => {
  const names = new ThreadNameTracker();
  const listStarted = names.revision;
  const groupStarted = names.revision;
  names.record(thread('a', 'new a'));
  assert.equal(names.reconcile([thread('a', 'old a')], listStarted)[0]!.title, 'new a');
  assert.equal(names.reconcile([thread('a', 'old a')], groupStarted)[0]!.title, 'new a');
  const oldSearch = { mode: 'all' as const, workspace: null, search: 'old a' };
  assert.equal(
    names
      .reconcile([thread('a', 'old a')], listStarted)
      .filter((item) => threadMatchesScope(item, oldSearch)).length,
    0,
  );
  const freshStarted = names.revision;
  assert.equal(
    names.reconcile([thread('a', 'desktop name')], freshStarted)[0]!.title,
    'desktop name',
  );
  assert.equal(
    applyThreadNames([thread('a', 'old cached')], names.values())[0]!.title,
    'desktop name',
  );
  // An older response arriving after a more recent read is also stale.
  assert.equal(names.reconcile([thread('a', 'new a')], freshStarted)[0]!.title, 'desktop name');
  for (let index = 0; index < 600; index++) names.record(thread(`entry-${index}`));
  assert.equal(names.values().length, 500);
  names.clear();
  assert.equal(names.values().length, 0);
});

test('live last-user previews update cached workspace rows and survive late lists at the same activity time', () => {
  const names = new ThreadNameTracker();
  const old = { ...thread('a'), preview: '', isSubagent: true };
  const started = names.revision;
  names.record({ ...old, preview: 'latest user request' });
  const cached = applyThreadNames([old], names.values())[0];
  assert.equal(cached.preview, 'latest user request');
  assert.equal(cached.updatedAt, old.updatedAt);
  assert.equal(cached.lastActivityAt, old.lastActivityAt);
  assert.equal(cached.isSubagent, true);
  const incoming = names.reconcile([old], started)[0];
  assert.equal(incoming.preview, 'latest user request');
  assert.equal(incoming.updatedAt, old.updatedAt);
  assert.equal(names.reconcile([old], names.revision)[0].preview, 'latest user request');
  // A genuinely newer activity may have no preview yet; do not invent one from an old turn.
  const newer = { ...old, updatedAt: old.updatedAt + 1 };
  assert.equal(names.reconcile([newer], names.revision)[0].preview, '');
  assert.equal(applyThreadNames([newer], names.values())[0].preview, '');
});

test('rename-only updates do not renew preview authority and explicit empty live previews can clear it', () => {
  const names = new ThreadNameTracker();
  const old = thread('a');
  names.record({ ...old, preview: 'previous user request' });
  const started = names.revision;
  names.record({ id: 'a', title: 'renamed' });
  const fresh = names.reconcile([{ ...old, preview: 'new server preview' }], started)[0];
  assert.equal(fresh.title, 'renamed');
  assert.equal(fresh.preview, 'new server preview');
  const late = names.revision;
  names.record({ ...fresh, preview: '' });
  assert.equal(names.reconcile([fresh], late)[0].preview, '');
  assert.equal(applyThreadNames([fresh], names.values())[0].preview, '');
  names.clear();
  assert.equal(applyThreadNames([old], names.values())[0], old);
  assert.equal(names.reconcile([{ ...old, preview: '' }], names.revision)[0].preview, '');
});

test('header exposes a named pencil button, escapes titles, and keeps the editor closed until requested', () => {
  const html = renderToStaticMarkup(
    createElement(ThreadNameEditor, {
      title: '<name>',
      connected: true,
      rename: async () => ({ success: true }),
      check: async () => ({ success: true }),
    }),
  );
  assert.match(html, /&lt;name&gt;/);
  assert.match(html, /aria-label="修改会话名称"/);
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(html, /class="thread-rename-button"/);
  assert.doesNotMatch(html, /<dialog|<input|<name>/);
});
