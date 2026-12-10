import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationItem } from '../shared/protocol.js';
import { ActivityTimeline } from '../web/ActivityGroup.js';
import { Message } from '../web/components.js';
import { AsyncQuestionCard } from '../web/AsyncQuestionCard.js';
import { captureTimelineAnchor, restoreTimelineAnchor } from '../web/timeline-anchor.js';
import { activityRows } from '../shared/activity-groups.js';

const item = (id: string, type: string, role?: 'user' | 'assistant'): ConversationItem => ({
  id,
  type,
  role,
  turnId: 'turn',
  text: `${id} content`,
});

const renderTimeline = (items: ConversationItem[]) =>
  renderToStaticMarkup(
    createElement(ActivityTimeline, {
      items,
      onInspect() {},
      onLayout() {},
      renderItem: (entry) =>
        createElement(
          Fragment,
          null,
          createElement(Message, { item: entry }),
          entry.questions?.length
            ? createElement(AsyncQuestionCard, {
                itemId: entry.id,
                questions: entry.questions,
                connected: true,
                async answer() {},
              })
            : null,
        ),
    }),
  );

test('Web renders empty reasoning and tool details according to their explicit status', () => {
  for (const text of ['', ' \n\t ']) {
    for (const status of [
      'inProgress',
      'completed',
      'failed',
      'interrupted',
      undefined,
      'unknown',
    ]) {
      const reasoning = renderToStaticMarkup(
        createElement(Message, { item: { ...item('reason', 'reasoning'), text, status } }),
      );
      assert.ok(
        reasoning.includes(
          `<pre>${status === 'inProgress' ? '正在思考，等待摘要…' : '未提供思考摘要'}</pre>`,
        ),
      );
      const tool = renderToStaticMarkup(
        createElement(Message, { item: { ...item('agent', 'collabAgentToolCall'), text, status } }),
      );
      assert.ok(
        tool.includes(`<pre>${status === 'inProgress' ? '正在处理…' : '未提供详细内容'}</pre>`),
      );
      if (status !== 'inProgress') {
        assert.doesNotMatch(reasoning + tool, /正在处理|正在思考/);
      }
    }
  }
});

test('Web keeps supplied reasoning text and whitespace while escaping markup in details', () => {
  const html = renderToStaticMarkup(
    createElement(Message, {
      item: { ...item('reason', 'reasoning'), text: '  实际摘要\n<步骤>\t ', status: 'completed' },
    }),
  );
  assert.ok(html.includes('<pre>  实际摘要\n&lt;步骤&gt;\t </pre>'));
  assert.doesNotMatch(html, /未提供思考摘要|正在思考|正在处理/);
});

test('Web completed activities start collapsed as one summary while retaining original card content', () => {
  const html = renderTimeline([
    item('prompt', 'userMessage', 'user'),
    item('command', 'commandExecution'),
    { ...item('error', 'error'), text: 'original error detail' },
    item('reply', 'agentMessage', 'assistant'),
  ]);
  assert.equal((html.match(/class="activity-group"/g) || []).length, 1);
  assert.match(html, /<details class="activity-group">/);
  assert.match(html, /data-timeline-anchor="activity:reply" aria-expanded="false"/);
  assert.match(html, /2 项活动 · 1 命令 · 1 状态 · 1 异常/);
  assert.match(html, /activity-group-action">展开/);
  assert.match(html, /命令执行/);
  assert.match(html, /original error detail/);
  assert.match(html, /data-message-id="prompt"/);
  assert.match(html, /data-message-id="reply"/);
  assert.ok(html.indexOf('data-message-id="prompt"') < html.indexOf('class="activity-group"'));
  assert.ok(html.indexOf('data-message-id="reply"') > html.lastIndexOf('</details>'));
});

test('Web pending input stays visible between folded activities on new and legacy gateways', () => {
  for (const pending of [
    {
      ...item('pending', 'userMessage', 'user'),
      delivery: 'submitted' as const,
      status: 'submitted',
    },
    { ...item('pending', 'turnStatus'), status: 'pending', text: '消息待确认\n\n用户的完整消息' },
  ]) {
    const html = renderTimeline([
      item('before', 'reasoning'),
      pending,
      item('after', 'commandExecution'),
    ]);
    assert.equal((html.match(/class="activity-group"/g) || []).length, 2);
    const firstEnd = html.indexOf('</div></details>');
    const pendingStart = html.indexOf('data-timeline-anchor="item:pending"');
    assert.ok(pendingStart > firstEnd);
    assert.ok(pendingStart < html.lastIndexOf('<details class="activity-group">'));
    if (pending.role) assert.match(html, /已提交，等待后端确认/);
    else assert.match(html, /<details class="tool-card" open=""/);
  }
});

test('Web folds trailing activities while leaving asynchronous question controls outside groups', () => {
  const question = {
    ...item('question', 'dynamicToolCall'),
    questions: [
      {
        id: 'color',
        question: '请选择颜色',
        options: [{ label: '紫色' }],
      },
    ],
  };
  const html = renderTimeline([
    item('past', 'reasoning'),
    question,
    item('tail', 'commandExecution'),
  ]);
  assert.equal((html.match(/class="activity-group"/g) || []).length, 2);
  const groupEnd = html.indexOf('</div></details>');
  assert.ok(groupEnd > 0);
  assert.ok(html.indexOf('data-async-item-id="question"') > groupEnd);
  assert.ok(
    html.indexOf('data-async-item-id="question"') <
      html.lastIndexOf('<details class="activity-group">'),
  );
  assert.match(html, /data-timeline-anchor="activity:tail:tail" aria-expanded="false"/);
  assert.ok(
    html.indexOf('data-timeline-anchor="item:tail"') >
      html.lastIndexOf('<details class="activity-group">'),
  );
  assert.match(html, /data-question-id="color"/);
  assert.match(html, /紫色/);
  assert.match(html, /提交回答/);
  const emptyQuestion = renderTimeline([{ ...item('empty', 'plan'), questions: [] }]);
  assert.doesNotMatch(emptyQuestion, /class="activity-group"/);
});

test('Web reasoning and agent calls at the live tail start collapsed and retain running status', () => {
  const html = renderTimeline([
    item('prompt', 'userMessage', 'user'),
    { ...item('thinking', 'reasoning'), status: 'completed' },
    { ...item('agent', 'collabAgentToolCall'), status: 'inProgress' },
  ]);
  assert.equal((html.match(/class="activity-group"/g) || []).length, 1);
  assert.match(html, /<details class="activity-group">/);
  assert.match(html, /data-timeline-anchor="activity:tail:thinking" aria-expanded="false"/);
  assert.match(html, /2 项活动 · 1 思考 · 1 子代理 · 1 运行中/);
  assert.match(html, /thinking content/);
  assert.match(html, /agent content/);
});

test('Web summary preserves running and abnormal status even with many activity categories', () => {
  const html = renderTimeline([
    item('command', 'commandExecution'),
    item('reason', 'reasoning'),
    item('file', 'fileChange'),
    { ...item('tool', 'mcpToolCall'), status: 'inProgress' },
    { ...item('custom', 'customExtension'), status: 'declined' },
    item('next', 'userMessage', 'user'),
  ]);
  assert.match(html, /5 项活动 · 1 命令 · 1 思考 · 1 文件 · 另 2 项 · 1 运行中 · 1 异常/);
  assert.match(html, /customExtension/);
  assert.match(html, /custom content/);
});

interface PositionedRow {
  key: string;
  top: number;
  height: number;
  group?: string;
}
function viewport(rows: PositionedRow[], scrollTop = 200, scrollHeight = 1_000) {
  const bounds = (top: number, height: number) =>
    ({ top, bottom: top + height, height }) as DOMRect;
  const nodes = rows.map((row) => ({
    dataset: { timelineAnchor: row.key },
    getBoundingClientRect: () =>
      bounds(row.height ? row.top - container.scrollTop + 30 : 0, row.height),
    closest: () =>
      row.group
        ? {
            querySelector: (): unknown =>
              nodes.find((node) => node.dataset.timelineAnchor === row.group),
          }
        : null,
  }));
  const container = {
    scrollTop,
    scrollHeight,
    getBoundingClientRect: () => bounds(30, 400),
    querySelectorAll: () => nodes,
  } as unknown as HTMLElement;
  return container;
}

test('history prepending and an expanded group growing above the viewport preserve the visible item offset', () => {
  const rows = [
    { key: 'activity:reply', top: 20, height: 44 },
    { key: 'item:command', top: 80, height: 260 },
    { key: 'item:reply', top: 380, height: 150 },
  ];
  const container = viewport(rows);
  const anchor = captureTimelineAnchor(container);
  assert.equal(anchor.key, 'item:command');
  assert.equal(anchor.offset, -120);
  for (const row of rows) row.top += 300;
  Object.defineProperty(container, 'scrollHeight', { value: 1_300 });
  restoreTimelineAnchor(container, anchor);
  assert.equal(container.scrollTop, 500);
  assert.equal(captureTimelineAnchor(container).offset, -120);
});

test('collapsing an inspected tail item anchors to its visible group summary', () => {
  const rows: PositionedRow[] = [{ key: 'item:tail', top: 100, height: 300 }];
  const before = viewport(rows);
  const anchor = captureTimelineAnchor(before);
  const after = viewport([
    { key: 'activity:reply', top: 100, height: 44 },
    { key: 'item:tail', top: 0, height: 0, group: 'activity:reply' },
    { key: 'item:reply', top: 162, height: 300 },
  ]);
  restoreTimelineAnchor(after, anchor);
  assert.equal(after.scrollTop, 100);
  assert.equal(captureTimelineAnchor(after).key, 'activity:reply');
});

test('a folded live tail preserves its summary anchor when the answer arrives', () => {
  const tool = item('tail', 'reasoning');
  const beforeRows = activityRows([tool]);
  const before = viewport([{ key: beforeRows[0].id, top: 200, height: 44 }]);
  const anchor = captureTimelineAnchor(before);
  const afterRows = activityRows([tool, item('reply', 'agentMessage', 'assistant')], beforeRows);
  const after = viewport([
    { key: afterRows[0].id, top: 200, height: 44 },
    { key: 'item:reply', top: 264, height: 300 },
  ]);
  assert.equal(afterRows[0].id, beforeRows[0].id);
  restoreTimelineAnchor(after, anchor);
  assert.equal(after.scrollTop, 200);
  assert.equal(captureTimelineAnchor(after).key, beforeRows[0].id);
});

test('closed group descendants cannot become reading anchors and missing rows retain height-delta fallback', () => {
  const container = viewport([
    { key: 'activity:reply', top: 200, height: 44 },
    { key: 'item:hidden', top: 0, height: 0, group: 'activity:reply' },
    { key: 'item:reply', top: 270, height: 200 },
  ]);
  const anchor = captureTimelineAnchor(container);
  assert.equal(anchor.key, 'activity:reply');
  const unavailable = viewport([], 200, 1_400);
  restoreTimelineAnchor(unavailable, anchor);
  assert.equal(unavailable.scrollTop, 600);
});
