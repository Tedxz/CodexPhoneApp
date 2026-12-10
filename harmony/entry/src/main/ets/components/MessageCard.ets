import { pasteboard } from '@kit.BasicServicesKit';
import { ConversationItem } from '../model/Protocol';
import { activityDetailText } from '../model/ActivityGroups';
import { MarkdownText } from './MarkdownText';
import { messageTime } from '../model/Timeline';
import { messageDeliveryLabel } from '../model/MessageDelivery';
import {
  CARD_BACKGROUND,
  DIFF_ADDED_BG,
  DIFF_ADDED_TEXT,
  DIFF_REMOVED_BG,
  DIFF_REMOVED_TEXT,
  ERROR,
  GREEN,
  HAIRLINE,
  INK,
  MUTED,
  PALE_GREEN,
  RADIUS_CONTROL,
  SURFACE_SUBTLE,
  itemStatus,
  toolLabel,
} from './Theme';

@Component
export struct MessageCard {
  @Prop item: ConversationItem = { id: '', turnId: '', type: '', text: '' };
  @Prop expanded: boolean = false;
  @State private previewOpen: boolean = false;
  @State private previewUri: string = '';
  imageSource: (path: string) => string = (path: string): string => '';
  onToggle: (id: string) => void = () => {};

  private async copyText(value: string, label: string): Promise<void> {
    if (!value) return;
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, value));
      this.getUIContext().getPromptAction().showToast({ message: label });
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: '复制失败，请重试。' });
    }
  }

  private diffLines(detail: string): string[] {
    const lines = detail.split('\n');
    return lines.length > 400 ? lines.slice(0, 400).concat(['…（已截断，点“复制输出”获取完整内容）']) : lines;
  }

  private diffLineTextColor(line: string): ResourceColor {
    if (line.startsWith('+') && !line.startsWith('+++')) return DIFF_ADDED_TEXT;
    if (line.startsWith('-') && !line.startsWith('---')) return DIFF_REMOVED_TEXT;
    if (line.startsWith('@@')) return GREEN;
    return INK;
  }

  private diffLineBackground(line: string): ResourceColor {
    if (line.startsWith('+') && !line.startsWith('+++')) return DIFF_ADDED_BG;
    if (line.startsWith('-') && !line.startsWith('---')) return DIFF_REMOVED_BG;
    return Color.Transparent;
  }

  @Builder
  private imagePreviewSheet() {
    Column({ space: 12 }) {
      if (this.previewUri) {
        Image(this.previewUri)
          .width('100%')
          .layoutWeight(1)
          .objectFit(ImageFit.Contain)
          .borderRadius(12)
      }
    }
    .width('100%')
    .height('100%')
    .padding(16)
    .justifyContent(FlexAlign.Center)
  }

  build() {
    if (this.item.role) {
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          Text(this.item.role === 'user' ? '你' : 'CODEX')
            .fontSize(12)
            .letterSpacing(1.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.item.role === 'user' ? GREEN : MUTED)
          Blank()
          Text(messageTime(this.item.createdAt))
            .fontSize(12)
            .fontColor(MUTED)
            .maxLines(1)
            .accessibilityText(`消息时间：${messageTime(this.item.createdAt)}`)
        }.width('100%')
        if (messageDeliveryLabel(this.item)) {
          Text(messageDeliveryLabel(this.item))
            .fontSize(12)
            .fontColor(this.item.delivery === 'unknown' || this.item.delivery === 'failed' ? ERROR : MUTED)
            .width('100%')
            .accessibilityText(`消息状态：${messageDeliveryLabel(this.item)}`)
        }
        if (this.item.text || this.item.role === 'assistant') {
          MarkdownText({ text: this.item.text })
        }
        ForEach(this.item.images || [], (path: string, index: number) => {
          if (this.imageSource(path)) {
            Image(this.imageSource(path))
              .width('100%')
              .height(200)
              .objectFit(ImageFit.Contain)
              .borderRadius(12)
              .accessibilityText(`附图 ${index + 1}，点击放大预览`)
              .onClick(() => {
                this.previewUri = this.imageSource(path);
                this.previewOpen = !!this.previewUri;
              })
          } else {
            Text(`图片附件 ${index + 1}（正在加载或暂不可用）`)
              .fontSize(13)
              .fontColor(MUTED)
              .padding(10)
              .backgroundColor(PALE_GREEN)
              .borderRadius(8)
          }
        }, (path: string, index: number) => `${index}:${path}`)
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      .padding({ left: this.item.role === 'user' ? 18 : 4, right: this.item.role === 'user' ? 18 : 4,
        top: this.item.role === 'user' ? 16 : 12, bottom: this.item.role === 'user' ? 16 : 12 })
      .backgroundColor(this.item.role === 'user' ? PALE_GREEN : Color.Transparent)
      .borderRadius(18)
      .bindSheet(this.previewOpen, this.imagePreviewSheet(), {
        height: '85%',
        title: { title: '图片预览' },
        onDisappear: () => {
          this.previewOpen = false;
          this.previewUri = '';
        }
      })
    } else {
      Column({ space: 10 }) {
        Row({ space: 10 }) {
          Text(this.expanded ? '−' : '+')
            .fontSize(20)
            .fontColor(GREEN)
          Text(toolLabel(this.item.type))
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.item.type === 'error' ? ERROR : INK)
            .layoutWeight(1)
          Text(itemStatus(this.item.status || ''))
            .fontSize(12)
            .fontColor(this.item.status === 'failed' ? ERROR : MUTED)
        }
        .width('100%')
        .constraintSize({ minHeight: 44 })
        .onClick(() => this.onToggle(this.item.id))
        .accessibilityText(`${toolLabel(this.item.type)}，点击${this.expanded ? '收起' : '展开'}`)
        if (this.expanded || this.item.type === 'error' || this.item.type === 'turnStatus') {
          if (activityDetailText(this.item)) {
            Row() {
              Blank()
              Button('复制输出')
                .height(28).fontSize(12).fontColor(GREEN).backgroundColor(CARD_BACKGROUND)
                .border({ width: 0.5, color: HAIRLINE }).borderRadius(8)
                .padding({ left: 10, right: 10 })
                .onClick(() => { void this.copyText(activityDetailText(this.item), '已复制输出'); })
            }.width('100%')
          }
          if (this.item.type === 'diff' || this.item.type === 'fileChange') {
            Scroll() {
              Column({ space: 1 }) {
                ForEach(this.diffLines(activityDetailText(this.item)), (line: string, lineIndex: number) => {
                  Text(line || ' ')
                    .fontSize(12)
                    .fontFamily('monospace')
                    .lineHeight(19)
                    .fontColor(this.diffLineTextColor(line))
                    .backgroundColor(this.diffLineBackground(line))
                    .padding({ left: 6, right: 6 })
                    .width('100%')
                    .copyOption(CopyOptions.LocalDevice)
                }, (line: string, lineIndex: number) => `${lineIndex}:${line}`)
              }.alignItems(HorizontalAlign.Start)
            }.scrollable(ScrollDirection.Horizontal).width('100%').scrollBar(BarState.Auto)
          } else {
            Text(activityDetailText(this.item))
              .fontSize(12)
              .fontFamily('monospace')
              .lineHeight(20)
              .fontColor(INK)
              .width('100%')
              .copyOption(CopyOptions.LocalDevice)
          }
        }
      }
      .width('100%')
      .padding({ left: 14, right: 14, top: 6, bottom: 8 })
      .backgroundColor(SURFACE_SUBTLE)
      .border({ width: this.item.type === 'error' ? 1 : 0.5, color: this.item.type === 'error' ? ERROR : HAIRLINE })
      .borderRadius(RADIUS_CONTROL)
    }
  }
}
