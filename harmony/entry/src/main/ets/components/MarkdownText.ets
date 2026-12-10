import { common } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import {
  MarkdownBlock,
  markdownBlockKey,
  MarkdownCell,
  MarkdownRow,
  MarkdownRun,
  MarkdownTableLayout,
  markdownTableLayout,
  parseMarkdown,
  safeMarkdownUrl,
} from '../model/LightMarkdown';
import { BORDER, CARD_BACKGROUND, CODE_BACKGROUND, GREEN, HAIRLINE, INK, MUTED, RADIUS_CONTROL } from './Theme';

@Component
struct MarkdownBlockView {
  @Prop entry: MarkdownBlock = {
    id: '', kind: 'paragraph', text: '', level: 0, marker: '', depth: 0,
    runs: [], rows: [], columnWidths: [], tableWidth: 0
  };
  onOpenLink: (value: string) => void = () => {};
  onCopyCode: (value: string) => void = () => {};
  private cachedLayoutKey: string = '';
  private cachedLayout: MarkdownTableLayout = { columnWidths: [], totalWidth: 0 };

  private fallbackTableLayout(): MarkdownTableLayout {
    const key = markdownBlockKey(this.entry);
    if (this.cachedLayoutKey !== key) {
      this.cachedLayout = markdownTableLayout(this.entry.rows);
      this.cachedLayoutKey = key;
    }
    return this.cachedLayout;
  }

  private columnWidthAt(index: number): number {
    const widths = this.entry.columnWidths.length > 0 && this.entry.tableWidth > 0 ?
      this.entry.columnWidths : this.fallbackTableLayout().columnWidths;
    return index < widths.length ? widths[index] : 120;
  }

  private totalTableWidth(): number {
    return this.entry.columnWidths.length > 0 && this.entry.tableWidth > 0 ?
      this.entry.tableWidth : this.fallbackTableLayout().totalWidth;
  }

  @Builder
  private inlineText(runs: MarkdownRun[], size: number = 16, color: ResourceColor = INK, heading: boolean = false) {
    Text() {
      ForEach(runs, (part: MarkdownRun, index: number) => {
        Span(part.text)
          .fontSize(part.code ? size - 1 : size)
          .fontWeight(part.bold ? FontWeight.Bold : heading ? FontWeight.Medium : FontWeight.Normal)
          .fontStyle(part.italic ? FontStyle.Italic : FontStyle.Normal)
          .fontFamily(part.code ? 'monospace' : 'HarmonyOS Sans')
          .fontColor(part.url ? GREEN : color)
          .decoration({ type: part.strike ? TextDecorationType.LineThrough : part.url ? TextDecorationType.Underline : TextDecorationType.None })
          .onClick(() => { if (part.url) this.onOpenLink(part.url); })
      }, (part: MarkdownRun, index: number) => `${index}:${part.text}:${part.bold}:${part.italic}:${part.code}:${part.strike}:${part.url}`)
    }.lineHeight(size + 8).width('100%').copyOption(CopyOptions.LocalDevice)
  }

  build() {
    if (this.entry.kind === 'code') {
      Column({ space: 6 }) {
        Row({ space: 8 }) {
          Text(this.entry.marker || 'code').fontSize(12).fontFamily('monospace').fontColor(MUTED).layoutWeight(1)
          Button('复制')
            .height(28).fontSize(12).fontColor(GREEN).backgroundColor(CARD_BACKGROUND)
            .border({ width: 0.5, color: HAIRLINE }).borderRadius(8)
            .padding({ left: 10, right: 10 })
            .accessibilityText('复制代码块')
            .onClick(() => this.onCopyCode(this.entry.text))
        }.width('100%').alignItems(VerticalAlign.Center)
        Scroll() {
          Text(this.entry.text || ' ')
            .fontSize(13).lineHeight(20).fontFamily('monospace').fontColor(INK)
            .copyOption(CopyOptions.LocalDevice)
        }.scrollable(ScrollDirection.Horizontal).width('100%').scrollBar(BarState.Auto)
      }.width('100%').alignItems(HorizontalAlign.Start).padding(12)
        .backgroundColor(CODE_BACKGROUND).borderRadius(RADIUS_CONTROL)
    } else if (this.entry.kind === 'table') {
      Scroll() {
        Column() {
          ForEach(this.entry.rows, (row: MarkdownRow, rowIndex: number) => {
            Row() {
              ForEach(row.cells, (cell: MarkdownCell, cellIndex: number) => {
                Column() {
                  this.inlineText(cell.runs, 13, INK, rowIndex === 0)
                }.width(this.columnWidthAt(cellIndex)).padding(8).alignItems(HorizontalAlign.Start)
              }, (cell: MarkdownCell, cellIndex: number) => `${cellIndex}`)
            }.alignItems(VerticalAlign.Top).width(this.totalTableWidth())
              .backgroundColor(rowIndex === 0 ? CODE_BACKGROUND : CARD_BACKGROUND)
              .border({ width: { bottom: 0.5 }, color: HAIRLINE })
          }, (row: MarkdownRow, rowIndex: number) => `${rowIndex}`)
        }
      }.scrollable(ScrollDirection.Horizontal).width('100%').scrollBar(BarState.Auto)
        .backgroundColor(CARD_BACKGROUND).border({ width: 0.5, color: HAIRLINE }).borderRadius(10).clip(true)
    } else if (this.entry.kind === 'rule') {
      Divider().color(BORDER).margin({ top: 3, bottom: 3 })
    } else if (this.entry.kind === 'list') {
      Row({ space: 7 }) {
        Text(this.entry.marker).fontSize(16).lineHeight(24).fontColor(INK).constraintSize({ minWidth: 14 })
        Column() { this.inlineText(this.entry.runs) }.layoutWeight(1)
      }.width('100%').alignItems(VerticalAlign.Top).padding({ left: this.entry.depth * 12 })
    } else if (this.entry.kind === 'quote') {
      Column() { this.inlineText(this.entry.runs, 15, MUTED) }
        .width('100%').padding({ left: 10 }).border({ width: { left: 2 }, color: BORDER })
    } else {
      this.inlineText(this.entry.runs, this.entry.kind === 'heading' ? this.entry.level <= 2 ? 19 : 17 : 16, INK, this.entry.kind === 'heading')
    }
  }
}

@Component
export struct MarkdownText {
  @Prop @Watch('rebuild') text: string = '';
  @State private parsed: MarkdownBlock[] = [];

  aboutToAppear(): void { this.rebuild(); }
  private rebuild(): void { this.parsed = parseMarkdown(this.text || '…'); }

  private async openLink(value: string): Promise<void> {
    const uri = safeMarkdownUrl(value);
    if (!uri) return;
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      await context.openLink(uri);
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: '暂时无法打开链接。' });
    }
  }

  private async copyCode(value: string): Promise<void> {
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, value));
      this.getUIContext().getPromptAction().showToast({ message: '已复制代码' });
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: '复制失败，请重试。' });
    }
  }

  build() {
    Column({ space: 7 }) {
      ForEach(this.parsed, (entry: MarkdownBlock) => {
        MarkdownBlockView({
          entry: entry,
          onOpenLink: (value: string) => { void this.openLink(value); },
          onCopyCode: (value: string) => { void this.copyCode(value); }
        })
      }, (entry: MarkdownBlock) => markdownBlockKey(entry))
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}
