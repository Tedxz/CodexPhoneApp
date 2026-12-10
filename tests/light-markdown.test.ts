import assert from 'node:assert/strict';
import test from 'node:test';
import { loadNativeModule } from './helpers/native-module';

interface Run {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  strike: boolean;
  url: string;
}
interface Block {
  id: string;
  kind: string;
  text: string;
  level: number;
  marker: string;
  depth: number;
  runs: Run[];
  rows: { cells: { runs: Run[] }[] }[];
  columnWidths: number[];
  tableWidth: number;
}
interface MarkdownModule {
  parseMarkdown(value: string): Block[];
  markdownBlockKey(entry: Block): string;
  markdownTableLayout(rows: Block['rows']): { columnWidths: number[]; totalWidth: number };
  markdownTableColumnWidths(rows: Block['rows']): number[];
  markdownTableTotalWidth(widths: number[]): number;
  markdownInline(value: string): Run[];
  safeMarkdownUrl(value: string): string;
}

// Run the shipped pure ArkTS parser, rather than a second implementation.
const {
  parseMarkdown,
  markdownBlockKey,
  markdownTableLayout,
  markdownTableColumnWidths,
  markdownTableTotalWidth,
  markdownInline,
  safeMarkdownUrl,
} = loadNativeModule<MarkdownModule>('model/LightMarkdown');
const visible = (runs: Run[]) => runs.map((run) => run.text).join('');

test('native inline Markdown renders emphasis, nested emphasis, strike and literal inline code', () => {
  const runs = markdownInline(
    '正文 **粗体与 *斜体***，*斜体与 **粗体***，***全部*** ~~删除~~ `**原样**`',
  );
  assert.equal(visible(runs), '正文 粗体与 斜体，斜体与 粗体，全部 删除 **原样**');
  assert.ok(runs.some((run) => run.text === '粗体与 ' && run.bold && !run.italic));
  assert.ok(runs.some((run) => run.text === '斜体' && run.bold && run.italic));
  assert.ok(runs.some((run) => run.text === '斜体与 ' && run.italic && !run.bold));
  assert.ok(runs.some((run) => run.text === '粗体' && run.bold && run.italic));
  assert.ok(runs.some((run) => run.text === '全部' && run.bold && run.italic));
  assert.ok(runs.some((run) => run.text === '删除' && run.strike));
  assert.ok(runs.some((run) => run.text === '**原样**' && run.code && !run.bold));
  assert.equal(visible(markdownInline('foo_bar_baz \\*原文\\*')), 'foo_bar_baz *原文*');
  assert.equal(visible(markdownInline('`` a ` b ``')), ' a ` b ');
  assert.equal(visible(markdownInline('`a `` b`')), 'a `` b');
});

test('native Markdown keeps unfinished streamed syntax and unsupported content readable', () => {
  for (const text of [
    '**尚未完成',
    '[链接](https://example.com',
    '`未完成',
    '<b>HTML 原文</b>',
    '![图片](https://example.com/a.png)',
    '[引用][ref]',
  ]) {
    assert.equal(visible(markdownInline(text)), text);
    assert.ok(markdownInline(text).every((run) => !run.url));
  }
  assert.equal(visible(markdownInline('**尚未完成**')), '尚未完成');
  assert.equal(parseMarkdown('前一行\n后一行')[0].text, '前一行\n后一行');
});

test('native Markdown headings, lists, nested task items and quotes retain their content', () => {
  const blocks = parseMarkdown(
    '# C#\n## 二级 ##\n\n- **项目**\n  - [x] 已完成\n1. 第一项\n2) 第二项\n> 引用第一行\n> 引用第二行\n\n---',
  );
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['heading', 'heading', 'list', 'list', 'list', 'list', 'quote', 'rule'],
  );
  assert.equal(blocks[0].text, 'C#');
  assert.equal(blocks[1].text, '二级');
  assert.equal(blocks[1].level, 2);
  assert.equal(blocks[2].marker, '•');
  assert.ok(blocks[2].runs[0].bold);
  assert.equal(blocks[3].marker, '☑');
  assert.equal(blocks[3].depth, 1);
  assert.equal(blocks[4].marker, '1.');
  assert.equal(blocks[5].marker, '2)');
  assert.equal(blocks[6].text, '引用第一行\n引用第二行');
  assert.equal(parseMarkdown('- [ ] 待办')[0].marker, '☐');
});

test('native fenced code preserves spacing and syntax, including unfinished streams', () => {
  const text = '```ts\n  const x = "**literal**";\n\n[link](javascript:alert(1))\n```\n后续';
  const blocks = parseMarkdown(text);
  assert.equal(blocks[0].kind, 'code');
  assert.equal(blocks[0].marker, 'ts');
  assert.equal(blocks[0].text, '  const x = "**literal**";\n\n[link](javascript:alert(1))');
  assert.deepEqual(blocks[0].runs, []);
  assert.equal(blocks[1].text, '后续');
  assert.equal(parseMarkdown('```sh\n  printf "$HOME"\n')[0].text, '  printf "$HOME"\n');
  assert.equal(parseMarkdown('````\na\n```\nb\n````')[0].text, 'a\n```\nb');
  assert.equal(parseMarkdown('~~~\n```\n~~~')[0].text, '```');
});

test('native Markdown links only expose http(s) destinations and never render image or HTML requests', () => {
  const runs = markdownInline(
    '[**文档**](https://example.com/a_(b)?x=1 "标题") [主页](<http://example.com>)',
  );
  assert.equal(visible(runs), '文档 主页');
  assert.equal(runs[0].url, 'https://example.com/a_(b)?x=1');
  assert.ok(runs[0].bold);
  assert.equal(runs[2].url, 'http://example.com');
  for (const destination of [
    'javascript:alert(1)',
    'data:text/html,test',
    'file:///private/key',
    '//example.com',
    'https://user:password@example.com',
    'https://example.com\\evil',
    'https://example.com/\u0000',
  ]) {
    assert.equal(safeMarkdownUrl(destination), '', destination);
    const text = `[链接](${destination})`;
    assert.equal(visible(markdownInline(text)), text);
    assert.ok(markdownInline(text).every((run) => !run.url));
  }
  for (const value of ['https://', 'https://?x=1', 'https://:80', 'https://example.com/a b'])
    assert.equal(safeMarkdownUrl(value), '');
  assert.equal(safeMarkdownUrl('HTTPS://example.com/path#part'), 'HTTPS://example.com/path#part');
  assert.equal(safeMarkdownUrl('http://[::1]:8080/path'), 'http://[::1]:8080/path');
});

test('native tables parse inline content and literal pipes while retaining raw text for stream refresh', () => {
  const text = '| 名称 | 值 |\n| :--- | ---: |\n| **粗体** | `a|b` |\n| 转义\\|竖线 | 2 |';
  const table = parseMarkdown(text)[0];
  assert.equal(table.kind, 'table');
  assert.equal(table.text, text);
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[0].cells.length, 2);
  assert.ok(table.rows[1].cells[0].runs[0].bold);
  assert.equal(visible(table.rows[1].cells[1].runs), 'a|b');
  assert.ok(table.rows[1].cells[1].runs[0].code);
  assert.equal(visible(table.rows[2].cells[0].runs), '转义|竖线');
  const malformed = parseMarkdown('a|b\n---|---\nc|d|e\n最后');
  assert.equal(malformed[0].rows.length, 1);
  assert.equal(malformed[1].text, 'c|d|e\n最后');
  assert.equal(parseMarkdown('| a | b |\n| -- | -- |')[0].kind, 'paragraph');
  assert.notEqual(parseMarkdown(text)[0].text, parseMarkdown(text + '\n| 新行 | 3 |')[0].text);
});

test('native parser bounds expensive inline work without dropping large responses', () => {
  const large = '内容'.repeat(14000) + '**尾部未格式化**';
  assert.equal(visible(markdownInline(large)), large);
  const manyDelimiters = '**x** '.repeat(1000);
  const runs = markdownInline(manyDelimiters);
  assert.equal(runs.filter((run) => run.bold).length, 300);
  assert.ok(visible(runs).endsWith('**x** '));
  const blocks = parseMarkdown(Array.from({ length: 1000 }, (_, i) => `第${i}行`).join('\n\n'));
  assert.ok(blocks.length <= 801);
  assert.ok(blocks[blocks.length - 1].text.endsWith('第999行'));
});

test('Harmony Markdown streaming block keys update on every content/marker mutation while keeping finished blocks stable', async () => {
  const { readFileSync } = await import('node:fs');
  const step1 = parseMarkdown('第一段已完成\n\n正在输出 Hello');
  const step2 = parseMarkdown('第一段已完成\n\n正在输出 Hello world');
  assert.equal(markdownBlockKey(step1[0]), markdownBlockKey(step2[0]));
  assert.notEqual(markdownBlockKey(step1[1]), markdownBlockKey(step2[1]));

  // Heading level, task marker, list depth, code language and table rows must all invalidate the block key.
  assert.notEqual(
    markdownBlockKey(parseMarkdown('# 标题')[0]),
    markdownBlockKey(parseMarkdown('## 标题')[0]),
  );
  assert.notEqual(
    markdownBlockKey(parseMarkdown('- [ ] 任务')[0]),
    markdownBlockKey(parseMarkdown('- [x] 任务')[0]),
  );
  assert.notEqual(
    markdownBlockKey(parseMarkdown('```\ncode')[0]),
    markdownBlockKey(parseMarkdown('```ts\ncode')[0]),
  );

  // Guard ArkTS component contracts that real signed hvigor builds enforce.
  const markdownComponent = readFileSync(
    'harmony/entry/src/main/ets/components/MarkdownText.ets',
    'utf8',
  );
  assert.match(markdownComponent, /markdownBlockKey\(entry\)/);

  const indexPage = readFileSync('harmony/entry/src/main/ets/pages/Index.ets', 'utf8');
  assert.doesNotMatch(indexPage, /\bworkspace\.name\b/);

  const timelineRow = readFileSync('harmony/entry/src/main/ets/components/TimelineRow.ets', 'utf8');
  assert.equal((timelineRow.match(/@ObjectLink\s+store:\s*AppStore;/g) ?? []).length, 3);

  // Verify adaptive table column widths scale between short and long columns cleanly.
  const table = parseMarkdown(
    '| ID | 路径说明 |\n| --- | --- |\n| 1 | /very/long/workspace/path/to/project/module.ts |',
  )[0];
  const widths = markdownTableColumnWidths(table.rows);
  assert.equal(widths.length, 2);
  assert.equal(widths[0], 84);
  assert.equal(widths[1], 240);
  assert.equal(markdownTableTotalWidth(widths), 324);

  // Verify light and dark Harmony color resources keep 100% key parity.
  const baseColors = JSON.parse(
    readFileSync('harmony/entry/src/main/resources/base/element/color.json', 'utf8'),
  ) as { color: { name: string }[] };
  const darkColors = JSON.parse(
    readFileSync('harmony/entry/src/main/resources/dark/element/color.json', 'utf8'),
  ) as { color: { name: string }[] };
  assert.deepEqual(
    baseColors.color.map((c) => c.name).sort(),
    darkColors.color.map((c) => c.name).sort(),
  );
});

test('Harmony 200x12 Markdown table precomputes identical column/total widths once per content version and invalidates on stream updates', async () => {
  const { readFileSync } = await import('node:fs');
  const colCount = 12;
  const bodyRows = 199; // 1 header + 199 body rows = 200 rows total
  const headerCells = Array.from({ length: colCount }, (_, col) => `C${col + 1}`);
  const alignCells = Array.from({ length: colCount }, (_, col) =>
    col % 2 === 0 ? ':---' : '---:',
  );
  const lines: string[] = [`| ${headerCells.join(' | ')} |`, `| ${alignCells.join(' | ')} |`];
  for (let r = 0; r < bodyRows; r++) {
    const rowCells = Array.from({ length: colCount }, (_, col) => {
      if (col === 0) return `${r + 1}`; // hits 84 min bound
      if (col === 1) return `中文指标说明第${r}行`; // CJK double-width characters
      if (col === 2) return `/mnt/workspace/project/module_${r}/very/long/file/path/index.ets`; // hits 240 max bound
      return `val_${r}_${col}_${'x'.repeat((col % 5) * 3)}`;
    });
    lines.push(`| ${rowCells.join(' | ')} |`);
  }
  const markdown = lines.join('\n');
  const block = parseMarkdown(markdown)[0];
  assert.equal(block.kind, 'table');
  assert.equal(block.rows.length, 200);
  assert.equal(block.rows[0].cells.length, 12);

  // Precomputed widths must match the reference column/total width functions identically.
  const expectedWidths = markdownTableColumnWidths(block.rows);
  const expectedTotal = markdownTableTotalWidth(expectedWidths);
  assert.equal(expectedWidths[0], 84);
  assert.equal(expectedWidths[2], 240);
  assert.deepEqual(block.columnWidths, expectedWidths);
  assert.equal(block.tableWidth, expectedTotal);

  // Instrument block.rows to verify rendering 200 rows x 12 cells + 200 row widths performs 0 extra full-table scans.
  let rowReads = 0;
  const instrumentedRows = new Proxy(block.rows, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) rowReads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  const instrumentedBlock: Block = { ...block, rows: instrumentedRows };

  // Mirror MarkdownBlockView's tableLayout() / columnWidthAt() / totalTableWidth() behavior across all 2600 lookups.
  let cachedKey = '';
  let cachedLayout = { columnWidths: [] as number[], totalWidth: 0 };
  const tableLayout = (entry: Block) => {
    if (entry.columnWidths.length > 0 && entry.tableWidth > 0) {
      return { columnWidths: entry.columnWidths, totalWidth: entry.tableWidth };
    }
    const key = markdownBlockKey(entry);
    if (cachedKey !== key) {
      cachedKey = key;
      cachedLayout = markdownTableLayout(entry.rows);
    }
    return cachedLayout;
  };

  for (let r = 0; r < 200; r++) {
    const total = tableLayout(instrumentedBlock).totalWidth;
    assert.equal(total, expectedTotal);
    for (let c = 0; c < 12; c++) {
      const w = tableLayout(instrumentedBlock).columnWidths[c] ?? 132;
      assert.equal(w, expectedWidths[c]);
    }
  }
  assert.equal(rowReads, 0, 'Precomputed table block must not rescan rows during cell rendering');

  // Even when a caller omits precomputed fields, content-keyed fallback scans rows once (200 reads), never 2600x200.
  const unprecomputed: Block = { ...instrumentedBlock, columnWidths: [], tableWidth: 0 };
  for (let r = 0; r < 200; r++) {
    assert.equal(tableLayout(unprecomputed).totalWidth, expectedTotal);
    for (let c = 0; c < 12; c++) {
      assert.equal(tableLayout(unprecomputed).columnWidths[c], expectedWidths[c]);
    }
  }
  assert.equal(rowReads, 200, 'Fallback layout cache must scan the 200 rows at most once');

  // Streaming growth on the same table block id ('0:table') must invalidate and update widths.
  const streamStart = parseMarkdown('| 列A | 列B |\n| --- | --- |\n| 1 | 短')[0];
  const streamGrown = parseMarkdown(
    '| 列A | 列B |\n| --- | --- |\n| 1 | 流式新增的一段非常长的中文说明内容使列宽显著增长 |',
  )[0];
  assert.equal(streamStart.id, streamGrown.id);
  assert.notEqual(markdownBlockKey(streamStart), markdownBlockKey(streamGrown));
  assert.ok(streamGrown.columnWidths[1] > streamStart.columnWidths[1]);
  assert.ok(streamGrown.tableWidth > streamStart.tableWidth);

  const componentSource = readFileSync(
    'harmony/entry/src/main/ets/components/MarkdownText.ets',
    'utf8',
  );
  assert.doesNotMatch(componentSource, /markdownTableColumnWidths\(this\.entry\.rows\)/);
  assert.match(componentSource, /markdownTableLayout\(this\.entry\.rows\)/);
});
