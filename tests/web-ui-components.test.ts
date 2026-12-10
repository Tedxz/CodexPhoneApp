import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, Message } from '../web/components';

test('Web Markdown renders code block language header with copy button and inline image placeholder without notice banner class', () => {
  const html = renderToStaticMarkup(
    createElement(Markdown, {
      text: '示例 ![架构图](https://example.com/a.png)\n\n```ts\nconst answer = 42;\n```',
    }),
  );
  assert.match(html, /class="markdown-image-placeholder"/);
  assert.doesNotMatch(html, /class="notice"/);
  assert.match(html, /class="code-block"/);
  assert.match(html, /class="code-block-lang">ts</);
  assert.match(html, /class="copy-code-button"[^>]*aria-label="复制代码"/);
});

test('Web Message renders structured diff classes, tool copy button, and in-app lightbox image trigger', () => {
  const diffHtml = renderToStaticMarkup(
    createElement(Message, {
      item: {
        id: 'diff-1',
        turnId: 'turn-1',
        type: 'diff',
        text: '@@ -1,2 +1,2 @@\n-old line\n+new line',
        status: 'completed',
      },
    }),
  );
  assert.match(diffHtml, /class="diff-pre"/);
  assert.match(diffHtml, /class="diff-line hunk"/);
  assert.match(diffHtml, /class="diff-line removed"/);
  assert.match(diffHtml, /class="diff-line added"/);
  assert.match(diffHtml, /aria-label="复制输出"/);

  const imageHtml = renderToStaticMarkup(
    createElement(Message, {
      item: {
        id: 'msg-img',
        turnId: 'turn-1',
        type: 'userMessage',
        role: 'user',
        text: '看截图',
        images: ['/api/v1/uploads/img-1'],
      },
      targetId: 'local',
    }),
  );
  assert.match(imageHtml, /class="image-thumb-button"/);
  assert.match(imageHtml, /aria-label="放大查看附图 1"/);
});
