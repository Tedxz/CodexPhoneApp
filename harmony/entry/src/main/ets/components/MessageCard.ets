import { ConversationItem } from '../model/Protocol';
import { activityDetailText } from '../model/ActivityGroups';
import { MarkdownText } from './MarkdownText';
import { messageTime } from '../model/Timeline';
import { messageDeliveryLabel } from '../model/MessageDelivery';
import { ERROR, GREEN, HAIRLINE, INK, MUTED, PALE_GREEN, RADIUS_CONTROL, SURFACE_SUBTLE, itemStatus, toolLabel } from './Theme';

@Component
export struct MessageCard {
  @Prop item: ConversationItem = { id: '', turnId: '', type: '', text: '' };
  @Prop expanded: boolean = false;
  imageSource: (path: string) => string = (path: string): string => '';
  onToggle: (id: string) => void = () => {};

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
              .accessibilityText(`附图 ${index + 1}`)
          } else {
            Text(`图片附件 ${index + 1}`)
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
    } else {
      Column({ space: 12 }) {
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
          Text(activityDetailText(this.item))
            .fontSize(12)
            .fontFamily('monospace')
            .lineHeight(20)
            .fontColor(INK)
            .width('100%')
            .copyOption(CopyOptions.LocalDevice)
        }
      }
      .width('100%')
      .padding({ left: 14, right: 14, top: 6, bottom: 6 })
      .backgroundColor(SURFACE_SUBTLE)
      .border({ width: this.item.type === 'error' ? 1 : 0.5, color: this.item.type === 'error' ? ERROR : HAIRLINE })
      .borderRadius(RADIUS_CONTROL)
    }
  }
}
