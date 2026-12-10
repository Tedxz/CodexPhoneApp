// Small native-text Markdown subset. Unsupported syntax remains readable text.
export interface MarkdownRun {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  strike: boolean;
  url: string;
}
export interface MarkdownCell { runs: MarkdownRun[] }
export interface MarkdownRow { cells: MarkdownCell[] }
export interface MarkdownTableLayout {
  columnWidths: number[];
  totalWidth: number;
}
export interface MarkdownBlock {
  id: string;
  kind: string;
  text: string;
  level: number;
  marker: string;
  depth: number;
  runs: MarkdownRun[];
  rows: MarkdownRow[];
  columnWidths: number[];
  tableWidth: number;
}
export function markdownBlockKey(entry: MarkdownBlock): string {
  return `${entry.id}:${entry.kind}:${entry.level}:${entry.depth}:${entry.marker}:${entry.text}`;
}
export function markdownTableColumnWidths(rows: MarkdownRow[]): number[] {
  if (rows.length === 0) return [];
  const firstRow = rows[0];
  const count = firstRow.cells.length;
  const maxUnits: number[] = [];
  for (let col = 0; col < count; col++) maxUnits.push(0);
  for (let r = 0; r < rows.length; r++) {
    const cells = (r === 0 ? firstRow : rows[r]).cells;
    for (let col = 0; col < count && col < cells.length; col++) {
      const runs = cells[col].runs;
      let units = 0;
      for (let i = 0; i < runs.length; i++) {
        const text = runs[i].text;
        for (let k = 0; k < text.length; k++) {
          units += text.charCodeAt(k) > 255 ? 2 : 1;
        }
      }
      if (units > maxUnits[col]) maxUnits[col] = units;
    }
  }
  const widths: number[] = [];
  for (let col = 0; col < count; col++) {
    widths.push(Math.max(84, Math.min(240, maxUnits[col] * 8 + 28)));
  }
  return widths;
}
export function markdownTableTotalWidth(widths: number[]): number {
  let sum = 0;
  for (let i = 0; i < widths.length; i++) sum += widths[i];
  return sum;
}
export function markdownTableLayout(rows: MarkdownRow[]): MarkdownTableLayout {
  const columnWidths = markdownTableColumnWidths(rows);
  return { columnWidths, totalWidth: markdownTableTotalWidth(columnWidths) };
}
const INLINE_LIMIT: number = 16000;
const TOKEN_LIMIT: number = 300;

function run(text: string, bold: boolean = false, italic: boolean = false,
  code: boolean = false, strike: boolean = false, url: string = ''): MarkdownRun {
  return { text, bold, italic, code, strike, url };
}
export function safeMarkdownUrl(value: string): string {
  if (!/^https?:\/\//i.test(value) || /[\s<>"\\\u0000-\u001f\u007f]/.test(value)) return '';
  const authority = value.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
  if (!authority || authority.includes('@') || authority.startsWith(':')) return '';
  return value;
}
function closing(value: string, marker: string, start: number): number {
  let index = value.indexOf(marker, start);
  while (index >= 0) {
    let escapes = 0;
    for (let at = index - 1; at >= 0 && value[at] === '\\'; at--) escapes++;
    if (escapes % 2 === 0) return index;
    index = value.indexOf(marker, index + marker.length);
  }
  return -1;
}
function delimiterEnd(value: string, marker: string, start: number, exact: boolean): number {
  let index = exact ? value.indexOf(marker, start) : closing(value, marker, start);
  while (index >= 0) {
    let count = marker.length;
    while (value[index + count] === marker[0]) count++;
    if (exact ? count === marker.length : marker.length !== 1 || count % 2 === 1) {
      return exact ? index : index + count - marker.length;
    }
    index = exact ? value.indexOf(marker, index + count) : closing(value, marker, index + count);
  }
  return -1;
}
function linkEnd(value: string, start: number): number {
  let depth = 1;
  for (let index = start; index < value.length; index++) {
    if (value[index] === '\\') { index++; continue; }
    if (value[index] === '(') depth++;
    else if (value[index] === ')' && --depth === 0) return index;
    if (depth > 8 || value[index] === '\n') return -1;
  }
  return -1;
}
function inline(value: string, bold: boolean, italic: boolean, strike: boolean, depth: number): MarkdownRun[] {
  if (!value) return [];
  if (depth > 5) return [run(value, bold, italic, false, strike)];
  const result: MarkdownRun[] = [];
  const text = value.slice(0, INLINE_LIMIT);
  let pending = '';
  let index = 0;
  let tokens = 0;
  while (index < text.length && tokens < TOKEN_LIMIT) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length && /[\\`*{}_\[\]()#+\-.!>|~]/.test(text[index + 1])) {
      pending += text[index + 1]; index += 2; continue;
    }
    if (char === '`') {
      let length = 1;
      while (text[index + length] === '`') length++;
      const marker = '`'.repeat(length);
      const end = delimiterEnd(text, marker, index + length, true);
      if (end > index + length) {
        if (pending) { result.push(run(pending, bold, italic, false, strike)); pending = ''; }
        result.push(run(text.slice(index + length, end), false, false, true));
        index = end + length; tokens++; continue;
      }
      pending += marker; index += length; tokens++; continue;
    }
    if (char === '[' || (char === '!' && text[index + 1] === '[')) {
      const labelStart = index + (char === '!' ? 2 : 1);
      const labelEnd = closing(text, '](', labelStart);
      const end = labelEnd >= 0 ? linkEnd(text, labelEnd + 2) : -1;
      if (labelEnd >= labelStart && end >= 0) {
        const destination = text.slice(labelEnd + 2, end).trim();
        const wrapped = /^<([^<>]+)>(?:\s+"[^"]*")?$/.exec(destination);
        const titled = /^(\S+?)(?:\s+"[^"]*")?$/.exec(destination);
        const url = char === '!' ? '' : safeMarkdownUrl(wrapped ? wrapped[1] : titled ? titled[1] : destination);
        if (url) {
          if (pending) { result.push(run(pending, bold, italic, false, strike)); pending = ''; }
          const labelRuns = inline(text.slice(labelStart, labelEnd), bold, italic, strike, depth + 1);
          for (const label of labelRuns) result.push({ text: label.text, bold: label.bold,
            italic: label.italic, code: label.code, strike: label.strike, url });
        } else pending += text.slice(index, end + 1);
        index = end + 1; tokens++; continue;
      }
    }
    if (char === '*' || char === '_' || (char === '~' && text[index + 1] === '~')) {
      const length = char === '~' ? 2 : text[index + 1] === char ? text[index + 2] === char ? 3 : 2 : 1;
      const marker = char.repeat(length);
      const end = delimiterEnd(text, marker, index + length, false);
      const underscoreWord = char === '_' && index > 0 && /[A-Za-z0-9]/.test(text[index - 1]);
      if (!underscoreWord && end > index + length && !/\s/.test(text[index + length]) &&
        !/\s/.test(text[end - 1]) && !(char === '_' && /[A-Za-z0-9]/.test(text[end + length] || ''))) {
        if (pending) { result.push(run(pending, bold, italic, false, strike)); pending = ''; }
        result.push(...inline(text.slice(index + length, end), bold || (char !== '~' && length >= 2),
          italic || (char !== '~' && length !== 2), strike || char === '~', depth + 1));
        index = end + length; tokens++; continue;
      }
      pending += marker; index += length; tokens++; continue;
    }
    pending += char;
    index++;
  }
  pending += text.slice(index) + value.slice(INLINE_LIMIT);
  if (pending) result.push(run(pending, bold, italic, false, strike));
  return result;
}
export function markdownInline(value: string): MarkdownRun[] {
  return inline(value, false, false, false, 0);
}
function block(id: number, kind: string, text: string, level: number = 0,
  marker: string = '', depth: number = 0): MarkdownBlock {
  return { id: id.toString(), kind, text, level, marker, depth,
    runs: kind === 'code' || kind === 'rule' ? [] : markdownInline(text), rows: [],
    columnWidths: [], tableWidth: 0 };
}
function tableCells(value: string): string[] {
  let line = value.trim();
  if (line.startsWith('|')) line = line.slice(1);
  if (line.endsWith('|') && !line.endsWith('\\|')) line = line.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  let code = 0;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '\\' && line[index + 1] === '|') { cell += '|'; index++; continue; }
    if (char === '`') {
      let length = 1;
      while (line[index + length] === '`') length++;
      if (code === length) code = 0;
      else if (!code) code = length;
      cell += '`'.repeat(length); index += length - 1; continue;
    }
    if (char === '|' && !code) { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}
function tableDivider(value: string): boolean {
  const cells = tableCells(value);
  return value.includes('|') && cells.length >= 2 && cells.every((cell: string) => /^:?-{3,}:?$/.test(cell));
}
function special(value: string): boolean {
  return /^\s*$/.test(value) || /^ {0,3}(?:#{1,6}\s|>|[-+*]\s|\d+[.)]\s|`{3,}|~{3,})/.test(value) ||
    /^ {0,3}(?:\*\s*){3,}$/.test(value) || /^ {0,3}(?:-\s*){3,}$/.test(value) || /^ {0,3}(?:_\s*){3,}$/.test(value);
}
export function parseMarkdown(value: string): MarkdownBlock[] {
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const result: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    if (result.length >= 800) {
      result.push(block(index, 'paragraph', lines.slice(index).join('\n'))); break;
    }
    const line = lines[index];
    if (!line.trim()) { index++; continue; }
    const start = index;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const code: string[] = [];
      index++;
      const endPattern = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (index < lines.length && !endPattern.test(lines[index])) code.push(lines[index++]);
      if (index < lines.length) index++;
      const entry = block(start, 'code', code.join('\n'));
      entry.marker = fence[2].trim().slice(0, 32);
      result.push(entry); continue;
    }
    if (/^ {0,3}(?:\*\s*){3,}$/.test(line) || /^ {0,3}(?:-\s*){3,}$/.test(line) || /^ {0,3}(?:_\s*){3,}$/.test(line)) {
      result.push(block(start, 'rule', '')); index++; continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      result.push(block(start, 'heading', heading[2].replace(/\s+#+\s*$/, '').trimEnd(), heading[1].length));
      index++; continue;
    }
    if (line.includes('|') && index + 1 < lines.length && tableDivider(lines[index + 1])) {
      const header = tableCells(line);
      const separator = tableCells(lines[index + 1]);
      if (header.length === separator.length && header.length <= 12) {
        const entry = block(start, 'table', '');
        entry.rows.push({ cells: header.map((cell: string): MarkdownCell => ({ runs: markdownInline(cell) })) });
        index += 2;
        while (index < lines.length && lines[index].trim() && lines[index].includes('|') && entry.rows.length < 200) {
          const row = tableCells(lines[index]);
          if (row.length !== header.length) break;
          entry.rows.push({ cells: row.map((cell: string): MarkdownCell => ({ runs: markdownInline(cell) })) });
          index++;
        }
        entry.text = lines.slice(start, index).join('\n');
        const layout = markdownTableLayout(entry.rows);
        entry.columnWidths = layout.columnWidths;
        entry.tableWidth = layout.totalWidth;
        result.push(entry); continue;
      }
    }
    const list = /^(\s*)([-+*]|\d+[.)])\s+(.+)$/.exec(line);
    if (list) {
      let marker = /\d/.test(list[2]) ? list[2] : '•';
      let content = list[3];
      const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
      if (task) { marker = task[1] === ' ' ? '☐' : '☑'; content = task[2]; }
      result.push(block(start, 'list', content, 0, marker, Math.min(6, Math.floor(list[1].replace(/\t/g, '    ').length / 2))));
      index++; continue;
    }
    if (/^ {0,3}>/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^ {0,3}>/.test(lines[index])) quote.push(lines[index++].replace(/^ {0,3}>\s?/, ''));
      result.push(block(start, 'quote', quote.join('\n'))); continue;
    }
    const paragraph = [line]; index++;
    while (index < lines.length && !special(lines[index]) &&
      !(lines[index].includes('|') && index + 1 < lines.length && tableDivider(lines[index + 1]))) paragraph.push(lines[index++]);
    result.push(block(start, 'paragraph', paragraph.join('\n')));
  }
  return result;
}
