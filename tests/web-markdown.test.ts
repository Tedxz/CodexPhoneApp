import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Message } from '../web/components.js';

test('user and assistant messages render lightweight Markdown with safe links', () => {
  const text = [
    '## 标题',
    '',
    '**重点** 和 *强调*、`const value = 1`',
    '',
    '- 第一项',
    '- [文档](https://example.com/docs)',
    '',
    '> 引用',
    '',
    '```ts',
    'const value = 1;',
    '```',
  ].join('\n');
  for (const role of ['user', 'assistant'] as const) {
    const html = renderToStaticMarkup(
      createElement(Message, {
        item: { id: role, turnId: 'turn', type: 'agentMessage', role, text },
      }),
    );
    assert.match(html, /<h2>标题<\/h2>/);
    assert.match(html, /<strong>重点<\/strong>/);
    assert.match(html, /<em>强调<\/em>/);
    assert.match(html, /<code>const value = 1<\/code>/);
    assert.match(html, /<ul>/);
    assert.match(html, /<blockquote>/);
    assert.match(html, /<pre><code class="language-ts">/);
    assert.match(html, /href="https:\/\/example.com\/docs" target="_blank" rel="noreferrer"/);
  }
});

test('Markdown does not execute HTML, open unsafe links or fetch remote images', () => {
  const html = renderToStaticMarkup(
    createElement(Message, {
      item: {
        id: 'user',
        turnId: 'turn',
        type: 'userMessage',
        role: 'user',
        text: '<script>alert(1)</script>\n\n[危险](javascript:alert)\n\n![示意图](https://example.com/image.png)',
      },
    }),
  );
  assert.doesNotMatch(html, /<script|javascript:|<img|image\.png/);
  assert.match(html, /危险/);
  assert.match(html, /\[图片：示意图\]/);
});
