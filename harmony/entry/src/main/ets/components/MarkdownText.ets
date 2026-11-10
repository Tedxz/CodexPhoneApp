import { common } from '@kit.AbilityKit';
import { MarkdownBlock, MarkdownCell, MarkdownRow, MarkdownRun, parseMarkdown, safeMarkdownUrl } from '../model/LightMarkdown';
import { BORDER, CARD_BACKGROUND, CODE_BACKGROUND, GREEN, HAIRLINE, INK, MUTED, RADIUS_CONTROL } from './Theme';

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
          .onClick(() => { if (part.url) void this.openLink(part.url); })
      }, (part: MarkdownRun, index: number) => `${index}:${part.text}:${part.bold}:${part.italic}:${part.code}:${part.strike}:${part.url}`)
    }.lineHeight(size + 8).width('100%').copyOption(CopyOptions.LocalDevice)
  }

  build() {
    Column({ space: 7 }) {
      ForEach(this.parsed, (entry: MarkdownBlock) => {
        if (entry.kind === 'code') {
          Column({ space: 4 }) {
            if (entry.marker) {
              Text(entry.marker).fontSize(12).fontColor(MUTED).width('100%')
            }
            Scroll() {
              Text(entry.text || ' ')
                .fontSize(13).lineHeight(20).fontFamily('monospace').fontColor(INK)
                .copyOption(CopyOptions.LocalDevice)
            }.scrollable(ScrollDirection.Horizontal).width('100%').scrollBar(BarState.Auto)
          }.width('100%').alignItems(HorizontalAlign.Start).padding(12)
            .backgroundColor(CODE_BACKGROUND).borderRadius(RADIUS_CONTROL)
        } else if (entry.kind === 'table') {
          Scroll() {
            Column() {
              ForEach(entry.rows, (row: MarkdownRow, rowIndex: number) => {
                Row() {
                  ForEach(row.cells, (cell: MarkdownCell, cellIndex: number) => {
                    Column() {
                      this.inlineText(cell.runs, 13, INK, rowIndex === 0)
                    }.width(160).padding(8).alignItems(HorizontalAlign.Start)
                  }, (cell: MarkdownCell, cellIndex: number) => `${cellIndex}`)
                }.alignItems(VerticalAlign.Top).width(entry.rows[0].cells.length * 160)
                  .backgroundColor(rowIndex === 0 ? CODE_BACKGROUND : CARD_BACKGROUND)
                  .border({ width: { bottom: 0.5 }, color: HAIRLINE })
              }, (row: MarkdownRow, rowIndex: number) => `${rowIndex}`)
            }
          }.scrollable(ScrollDirection.Horizontal).width('100%').scrollBar(BarState.Auto)
            .backgroundColor(CARD_BACKGROUND).border({ width: 0.5, color: HAIRLINE }).borderRadius(10).clip(true)
        } else if (entry.kind === 'rule') {
          Divider().color(BORDER).margin({ top: 3, bottom: 3 })
        } else if (entry.kind === 'list') {
          Row({ space: 7 }) {
            Text(entry.marker).fontSize(16).lineHeight(24).fontColor(INK).constraintSize({ minWidth: 14 })
            Column() { this.inlineText(entry.runs) }.layoutWeight(1)
          }.width('100%').alignItems(VerticalAlign.Top).padding({ left: entry.depth * 12 })
        } else if (entry.kind === 'quote') {
          Column() { this.inlineText(entry.runs, 15, MUTED) }
            .width('100%').padding({ left: 10 }).border({ width: { left: 2 }, color: BORDER })
        } else {
          this.inlineText(entry.runs, entry.kind === 'heading' ? entry.level <= 2 ? 19 : 17 : 16, INK, entry.kind === 'heading')
        }
      }, (entry: MarkdownBlock) => `${entry.id}:${entry.kind}:${entry.text}`)
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}
