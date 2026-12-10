import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React, { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, Message } from '../web/components';
import { ThreadNameEditor, type ThreadNameResult } from '../web/ThreadNameEditor';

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

interface RenderedNode {
  tag: string;
  classes: Set<string>;
  attrs: Record<string, string>;
  props: Record<string, unknown>;
  children: RenderedNode[];
}

function buildDomTree(node: ReactNode): RenderedNode[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [];
  if (Array.isArray(node)) return node.flatMap((child) => buildDomTree(child));
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  if (element.type === React.Fragment) {
    return buildDomTree(element.props.children as ReactNode);
  }
  if (typeof element.type === 'function') {
    const fn = element.type as (props: Record<string, unknown>) => ReactNode;
    return buildDomTree(fn(element.props));
  }
  const tag = String(element.type);
  const className = typeof element.props.className === 'string' ? element.props.className : '';
  const classes = new Set(className.split(/\s+/).filter(Boolean));
  const attrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(element.props)) {
    if (k === 'children' || k === 'className' || k === 'ref' || typeof v === 'function') continue;
    if (v === undefined || v === null || v === false) continue;
    const attrName = k === 'htmlFor' ? 'for' : k;
    attrs[attrName] = v === true ? 'true' : String(v);
  }
  return [
    {
      tag,
      classes,
      attrs,
      props: element.props,
      children: buildDomTree(element.props.children as ReactNode),
    },
  ];
}

function findNode(
  roots: RenderedNode[],
  predicate: (node: RenderedNode) => boolean,
): RenderedNode | undefined {
  for (const root of roots) {
    if (predicate(root)) return root;
    const nested = findNode(root.children, predicate);
    if (nested) return nested;
  }
  return undefined;
}

function mountThreadNameEditor(initialProps: {
  title: string;
  connected: boolean;
  change?: { threadId: string; name: string; state: 'sending' | 'unknown' };
  rename(name: string): Promise<ThreadNameResult>;
  check(): Promise<ThreadNameResult>;
}) {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const effectDeps: (readonly unknown[] | undefined)[] = [];
  const effectCleanups: ((() => void) | void)[] = [];
  let pendingEffects: { index: number; create: () => (() => void) | void }[] = [];
  let currentProps = initialProps;
  let tree: RenderedNode[] = [];

  const dialogMock = {
    openCount: 0,
    closeCount: 0,
    isOpen: false,
    showModal() {
      this.openCount++;
      this.isOpen = true;
    },
    close() {
      this.closeCount++;
      this.isOpen = false;
    },
  };
  const inputMock = {
    selectCount: 0,
    select() {
      this.selectCount++;
    },
  };
  const triggerMock = {
    focusCount: 0,
    focus() {
      this.focusCount++;
    },
  };

  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  function render(nextProps = currentProps) {
    currentProps = nextProps;
    let stateCursor = 0;
    let refCursor = 0;
    let effectCursor = 0;
    pendingEffects = [];
    const prevDispatcher = internals.H;
    internals.H = {
      useState<S>(initial: S | (() => S)) {
        const idx = stateCursor++;
        if (idx >= states.length) {
          states.push(typeof initial === 'function' ? (initial as () => S)() : initial);
        }
        const setState = (action: S | ((prev: S) => S)) => {
          const prev = states[idx] as S;
          const next = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
          if (!Object.is(prev, next)) {
            states[idx] = next;
            render();
          }
        };
        return [states[idx] as S, setState];
      },
      useRef<T>(initial: T) {
        const idx = refCursor++;
        if (idx >= refs.length) refs.push({ current: initial });
        return refs[idx] as { current: T };
      },
      useId() {
        return 'r-rename';
      },
      useEffect(create: () => (() => void) | void, deps?: readonly unknown[]) {
        const idx = effectCursor++;
        const prev = effectDeps[idx];
        const changed =
          prev === undefined ||
          deps === undefined ||
          prev.length !== deps.length ||
          deps.some((val, i) => !Object.is(val, prev[i]));
        if (changed) {
          effectDeps[idx] = deps;
          pendingEffects.push({ index: idx, create });
        }
      },
    };
    let vnode: ReactElement;
    try {
      vnode = ThreadNameEditor(currentProps) as ReactElement;
    } finally {
      internals.H = prevDispatcher;
    }
    tree = buildDomTree(vnode);
    // Attach simulated DOM elements to component refs (pending=0, dialog=1, input=2, trigger=3)
    const hasDialog = !!findNode(tree, (n) => n.tag === 'dialog');
    refs[1]!.current = hasDialog ? dialogMock : null;
    refs[2]!.current = hasDialog ? inputMock : null;
    refs[3]!.current = triggerMock;
    const toRun = pendingEffects.slice();
    pendingEffects = [];
    for (const eff of toRun) {
      const cleanup = effectCleanups[eff.index];
      if (typeof cleanup === 'function') cleanup();
      effectCleanups[eff.index] = eff.create();
    }
    return vnode;
  }

  const initialVnode = render();
  return {
    getTree: () => tree,
    rerender: (props = currentProps) => render(props),
    toHtml: () => renderToStaticMarkup(initialVnode),
    dialogMock,
    inputMock,
    triggerMock,
  };
}

interface CssRule {
  selector: string;
  declarations: Record<string, string>;
  order: number;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseCssForScheme(cssSources: string[], scheme: 'light' | 'dark'): CssRule[] {
  const rules: CssRule[] = [];
  let order = 0;

  const parseFlatBlocks = (chunk: string) => {
    let i = 0;
    while (i < chunk.length) {
      while (i < chunk.length && /\s/.test(chunk[i]!)) i++;
      if (i >= chunk.length) break;
      const braceStart = chunk.indexOf('{', i);
      if (braceStart < 0) break;
      const header = chunk.slice(i, braceStart).trim();
      let depth = 1;
      let cursor = braceStart + 1;
      while (cursor < chunk.length && depth > 0) {
        if (chunk[cursor] === '{') depth++;
        else if (chunk[cursor] === '}') depth--;
        cursor++;
      }
      const body = chunk.slice(braceStart + 1, cursor - 1);
      i = cursor;
      if (header.startsWith('@media')) {
        const isDarkQuery = /prefers-color-scheme\s*:\s*dark/.test(header);
        const hasOtherConstraint = /max-width|min-width|prefers-reduced-motion/.test(header);
        if (isDarkQuery && !hasOtherConstraint && scheme === 'dark') {
          parseFlatBlocks(body);
        }
        continue;
      }
      if (header.startsWith('@')) continue;
      const declarations: Record<string, string> = {};
      for (const rawDecl of body.split(';')) {
        const colon = rawDecl.indexOf(':');
        if (colon <= 0) continue;
        const prop = rawDecl.slice(0, colon).trim().toLowerCase();
        const val = rawDecl.slice(colon + 1).trim();
        if (prop && val) declarations[prop] = val;
      }
      for (const rawSel of header.split(',')) {
        const sel = rawSel.trim();
        if (sel) rules.push({ selector: sel, declarations, order: order++ });
      }
    }
  };

  for (const src of cssSources) parseFlatBlocks(stripCssComments(src));
  return rules;
}

function resolveCssVariables(rules: CssRule[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (const rule of rules) {
    if (rule.selector === ':root') {
      for (const [k, v] of Object.entries(rule.declarations)) {
        if (k.startsWith('--')) vars.set(k, v);
      }
    }
  }
  return vars;
}

function substituteVars(value: string, vars: Map<string, string>): string {
  let resolved = value;
  for (let pass = 0; pass < 4; pass++) {
    const next = resolved.replace(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g, (_, name: string) => {
      return vars.get(name) ?? '';
    });
    if (next === resolved) break;
    resolved = next;
  }
  return resolved.trim();
}

function matchesSimpleSelector(node: RenderedNode, simple: string, pseudo: string): boolean {
  let selector = simple;
  let rulePseudo = '';
  const pseudoIdx = selector.indexOf('::');
  if (pseudoIdx >= 0) {
    rulePseudo = selector.slice(pseudoIdx);
    selector = selector.slice(0, pseudoIdx);
  }
  if (rulePseudo !== pseudo) return false;
  if (/:hover|:focus|:disabled|:not\(/.test(selector)) return false;
  if (selector === '*') return true;
  if (selector === ':root') return node.tag === ':root';

  let remaining = selector;
  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:=['"]?([^'"\]]+)['"]?)?\]/g;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = attrRegex.exec(selector)) !== null) {
    const [, attrName, attrVal] = attrMatch;
    if (!(attrName! in node.attrs)) return false;
    if (attrVal !== undefined && node.attrs[attrName!] !== attrVal) return false;
  }
  remaining = remaining.replace(attrRegex, '');

  const parts = remaining.split(/(?=\.)/).filter(Boolean);
  for (const part of parts) {
    if (part.startsWith('.')) {
      if (!node.classes.has(part.slice(1))) return false;
    } else if (part !== node.tag) {
      return false;
    }
  }
  return true;
}

function specificityOf(selector: string): number {
  const withoutPseudo = selector.replace(/::[a-zA-Z-]+/g, '');
  const classesAndAttrs =
    (withoutPseudo.match(/\.[a-zA-Z0-9_-]+/g)?.length ?? 0) +
    (withoutPseudo.match(/\[[^\]]+\]/g)?.length ?? 0);
  const tags = withoutPseudo
    .replace(/\.[a-zA-Z0-9_-]+/g, ' ')
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/[>+~*]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token && token !== ':root').length;
  return classesAndAttrs * 100 + tags;
}

function matchesChain(ancestorsAndSelf: RenderedNode[], selector: string, pseudo: string): boolean {
  if (/[>+~]/.test(selector)) return false;
  const segments = selector.trim().split(/\s+/);
  const target = ancestorsAndSelf[ancestorsAndSelf.length - 1]!;
  if (!matchesSimpleSelector(target, segments[segments.length - 1]!, pseudo)) return false;
  let ancIdx = ancestorsAndSelf.length - 2;
  for (let s = segments.length - 2; s >= 0; s--) {
    while (ancIdx >= 0 && !matchesSimpleSelector(ancestorsAndSelf[ancIdx]!, segments[s]!, '')) {
      ancIdx--;
    }
    if (ancIdx < 0) return false;
    ancIdx--;
  }
  return true;
}

function computeStyleForPath(
  path: RenderedNode[],
  rules: CssRule[],
  vars: Map<string, string>,
  pseudo = '',
): Record<string, string> {
  const matched: { spec: number; order: number; declarations: Record<string, string> }[] = [];
  for (const rule of rules) {
    if (matchesChain(path, rule.selector, pseudo)) {
      matched.push({
        spec: specificityOf(rule.selector),
        order: rule.order,
        declarations: rule.declarations,
      });
    }
  }
  matched.sort((a, b) => (a.spec !== b.spec ? a.spec - b.spec : a.order - b.order));
  const own: Record<string, string> = {};
  for (const m of matched) {
    for (const [prop, val] of Object.entries(m.declarations)) {
      own[prop] = substituteVars(val, vars);
    }
  }
  if (!pseudo && path.length > 1) {
    const parentStyle = computeStyleForPath(path.slice(0, -1), rules, vars, '');
    if (!own.color || own.color === 'inherit') {
      if (parentStyle.color) own.color = parentStyle.color;
    }
  }
  return own;
}

function effectiveBackground(
  path: RenderedNode[],
  rules: CssRule[],
  vars: Map<string, string>,
): string {
  for (let i = path.length; i >= 1; i--) {
    const st = computeStyleForPath(path.slice(0, i), rules, vars, '');
    const bg = st['background-color'] || st.background;
    if (bg && bg !== 'none' && bg !== 'transparent') return bg;
  }
  return '#ffffff';
}

function parseColorRgba(raw: string): [number, number, number, number] {
  const value = raw.trim().toLowerCase();
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0]! + hex[0]!, 16),
        parseInt(hex[1]! + hex[1]!, 16),
        parseInt(hex[2]! + hex[2]!, 16),
        1,
      ];
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        1,
      ];
    }
    if (hex.length === 8) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        parseInt(hex.slice(6, 8), 16) / 255,
      ];
    }
  }
  const rgbaMatch = value.match(
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/,
  );
  if (rgbaMatch) {
    return [
      Number(rgbaMatch[1]),
      Number(rgbaMatch[2]),
      Number(rgbaMatch[3]),
      rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1,
    ];
  }
  throw new Error(`Unsupported CSS color token: ${raw}`);
}

function relativeLuminance([r, g, b]: [number, number, number, number]): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fgRaw: string, bgRaw: string): number {
  const l1 = relativeLuminance(parseColorRgba(fgRaw));
  const l2 = relativeLuminance(parseColorRgba(bgRaw));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test('ThreadNameEditor dialog styles match .thread-name-dialog with >= 4.5:1 contrast in light and dark mode while preserving submit, cancel, focus, and Escape behaviors', async () => {
  const tokensCss = readFileSync('web/styles/tokens.css', 'utf8');
  const stylesCss = readFileSync('web/styles.css', 'utf8');
  assert.doesNotMatch(stylesCss, /\.rename-dialog\b/);

  const submittedNames: string[] = [];
  const mounted = mountThreadNameEditor({
    title: '初始会话',
    connected: true,
    rename: async (nextName: string) => {
      submittedNames.push(nextName);
      return { success: true, title: nextName.trim() };
    },
    check: async () => ({ success: true, title: '初始会话' }),
  });

  // Closed initially; click pencil trigger to open modal dialog.
  assert.equal(
    findNode(mounted.getTree(), (n) => n.tag === 'dialog'),
    undefined,
  );
  const triggerBtn = findNode(mounted.getTree(), (n) => n.classes.has('thread-rename-button'))!;
  (triggerBtn.props.onClick as () => void)();

  assert.equal(mounted.dialogMock.openCount, 1);
  assert.equal(mounted.dialogMock.isOpen, true);
  assert.equal(mounted.inputMock.selectCount, 1);

  const buildPaths = () => {
    const rootNode: RenderedNode = {
      tag: ':root',
      classes: new Set(),
      attrs: {},
      props: {},
      children: mounted.getTree(),
    };
    const dialogNode = findNode(mounted.getTree(), (n) => n.tag === 'dialog')!;
    assert.ok(dialogNode.classes.has('thread-name-dialog'));
    const formNode = findNode([dialogNode], (n) => n.tag === 'form')!;
    const h2Node = findNode([formNode], (n) => n.tag === 'h2')!;
    const labelNode = findNode([formNode], (n) => n.tag === 'label')!;
    const inputNode = findNode([formNode], (n) => n.tag === 'input')!;
    const statusNode = findNode([formNode], (n) => n.tag === 'p')!;
    const actionsNode = findNode([formNode], (n) => n.classes.has('thread-name-actions'))!;
    const cancelBtn = findNode([actionsNode], (n) => n.classes.has('secondary'))!;
    const saveBtn = findNode([actionsNode], (n) => n.classes.has('primary'))!;
    return {
      dialog: [rootNode, dialogNode],
      h2: [rootNode, dialogNode, formNode, h2Node],
      label: [rootNode, dialogNode, formNode, labelNode],
      input: [rootNode, dialogNode, formNode, inputNode],
      status: [rootNode, dialogNode, formNode, statusNode],
      cancel: [rootNode, dialogNode, formNode, actionsNode, cancelBtn],
      save: [rootNode, dialogNode, formNode, actionsNode, saveBtn],
      dialogNode,
      formNode,
      inputNode,
      cancelBtn,
    };
  };

  for (const scheme of ['light', 'dark'] as const) {
    const rules = parseCssForScheme([tokensCss, stylesCss], scheme);
    const vars = resolveCssVariables(rules);
    const paths = buildPaths();

    const dialogStyle = computeStyleForPath(paths.dialog, rules, vars);
    const dialogBg = effectiveBackground(paths.dialog, rules, vars);
    if (scheme === 'dark') {
      assert.notEqual(
        dialogBg.toLowerCase(),
        '#fdfdf8',
        'dark mode must override light #fdfdf8 background',
      );
    }
    assert.ok(contrastRatio(dialogStyle.color!, dialogBg) >= 4.5);

    const backdropStyle = computeStyleForPath(paths.dialog, rules, vars, '::backdrop');
    const [, , , backdropAlpha] = parseColorRgba(backdropStyle.background!);
    assert.ok(backdropAlpha >= 0.35 && backdropAlpha <= 0.9);

    for (const [label, nodePath] of [
      ['h2', paths.h2],
      ['label', paths.label],
      ['input', paths.input],
      ['helper status', paths.status],
      ['secondary button', paths.cancel],
      ['primary button', paths.save],
    ] as const) {
      const style = computeStyleForPath([...nodePath], rules, vars);
      const bg = effectiveBackground([...nodePath], rules, vars);
      const ratio = contrastRatio(style.color!, bg);
      assert.ok(
        ratio >= 4.5,
        `${scheme} mode ${label} contrast ${ratio.toFixed(2)}:1 (${style.color} on ${bg}) must be >= 4.5:1`,
      );
    }
  }

  // Trigger validation alert (blank name) and verify alert text contrast >= 4.5:1 in both modes.
  let currentPaths = buildPaths();
  (currentPaths.inputNode.props.onChange as (ev: { target: { value: string } }) => void)({
    target: { value: '   ' },
  });
  currentPaths = buildPaths();
  assert.equal(currentPaths.status[currentPaths.status.length - 1]!.attrs.role, 'alert');
  assert.equal(currentPaths.inputNode.attrs['aria-invalid'], 'true');
  for (const scheme of ['light', 'dark'] as const) {
    const rules = parseCssForScheme([tokensCss, stylesCss], scheme);
    const vars = resolveCssVariables(rules);
    const alertStyle = computeStyleForPath(currentPaths.status, rules, vars);
    const alertBg = effectiveBackground(currentPaths.status, rules, vars);
    assert.ok(
      contrastRatio(alertStyle.color!, alertBg) >= 4.5,
      `${scheme} alert contrast must be >= 4.5:1`,
    );
  }

  // Escape (native dialog onCancel) closes dialog and restores focus to trigger button.
  let defaultPrevented = false;
  (currentPaths.dialogNode.props.onCancel as (ev: { preventDefault(): void }) => void)({
    preventDefault() {
      defaultPrevented = true;
    },
  });
  assert.equal(defaultPrevented, true);
  assert.equal(
    findNode(mounted.getTree(), (n) => n.tag === 'dialog'),
    undefined,
  );
  assert.equal(mounted.dialogMock.isOpen, false);
  assert.equal(mounted.triggerMock.focusCount, 1);

  // Reopen, test Cancel button closes dialog and restores focus.
  const reopenBtn1 = findNode(mounted.getTree(), (n) => n.classes.has('thread-rename-button'))!;
  (reopenBtn1.props.onClick as () => void)();
  currentPaths = buildPaths();
  (currentPaths.cancelBtn.props.onClick as () => void)();
  assert.equal(
    findNode(mounted.getTree(), (n) => n.tag === 'dialog'),
    undefined,
  );
  assert.equal(mounted.triggerMock.focusCount, 2);

  // Reopen, type valid new title, submit form, verify rename() is called and dialog closes.
  const reopenBtn2 = findNode(mounted.getTree(), (n) => n.classes.has('thread-rename-button'))!;
  (reopenBtn2.props.onClick as () => void)();
  currentPaths = buildPaths();
  (currentPaths.inputNode.props.onChange as (ev: { target: { value: string } }) => void)({
    target: { value: '修复后的新名称' },
  });
  currentPaths = buildPaths();
  let formPrevented = false;
  (currentPaths.formNode.props.onSubmit as (ev: { preventDefault(): void }) => void)({
    preventDefault() {
      formPrevented = true;
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(formPrevented, true);
  assert.deepEqual(submittedNames, ['修复后的新名称']);
  assert.equal(
    findNode(mounted.getTree(), (n) => n.tag === 'dialog'),
    undefined,
  );
});
