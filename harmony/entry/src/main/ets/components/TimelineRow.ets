import { AppStore } from '../state/AppStore';
import { ConversationItem, InputQuestion, QuestionAnswer } from '../model/Protocol';
import { activitySummary } from '../model/ActivityGroups';
import { TimelineItemModel, TimelineRowModel } from '../model/TimelineRows';
import { MessageCard } from './MessageCard';
import { RequestCard } from './RequestCard';
import { ERROR, GREEN, MUTED } from './Theme';

@Component
struct TimelineQuestionSection {
  @Prop item: ConversationItem = { id: '', turnId: '', type: '', text: '' };
  @ObjectLink store: AppStore;

  build() {
    Column({ space: 10 }) {
      if (this.store.asyncAnswerState(this.item) === 'answered') {
        Text('已回答').fontSize(13).fontColor(GREEN).width('100%').padding(12)
      } else {
        if (this.store.asyncQuestionRequests(this.item).length > 0) {
          RequestCard({ request: this.store.asyncQuestionRequests(this.item)[0],
            connected: this.store.ready && !this.store.readOnly && !this.store.asyncAnswerState(this.item) && !this.store.permissionChangeState && !this.store.deliveryOutcomePending,
            busy: this.store.busy || this.store.sending || this.store.retryingWrite,
            dismissible: true, dismissalDisabled: !!this.store.asyncAnswerState(this.item),
            onDismissQuestion: (questionId: string) => this.store.setAsyncQuestionIgnored(this.item.id, questionId, true),
            onAnswer: (id: string, _decision: string, answers: QuestionAnswer[]) => {
              this.store.answerAsyncQuestions(id, answers);
            } })
        }
        ForEach(this.store.ignoredAsyncQuestions(this.item), (question: InputQuestion) => {
          Row({ space: 10 }) {
            Column({ space: 4 }) {
              Text('已忽略').fontSize(12).fontColor(MUTED)
              Text(question.question).fontSize(13).lineHeight(20).fontColor(MUTED).width('100%')
            }.alignItems(HorizontalAlign.Start).layoutWeight(1)
            Button('恢复').id(`restore-question:${this.item.id}:${question.id}`)
              .height(36).fontSize(12).fontColor(GREEN).backgroundColor(Color.Transparent)
              .enabled(this.store.canIgnoreAsyncQuestion(this.item.id, question.id))
              .onClick(() => this.store.setAsyncQuestionIgnored(this.item.id, question.id, false))
          }.width('100%').padding(12)
        }, (question: InputQuestion) => `${question.id}:${question.question}`)
        if (this.store.asyncAnswerState(this.item) === 'sent') {
          Text('回答已提交，等待后端确认；请勿重复提交。')
            .fontSize(13).fontColor(GREEN).width('100%').padding(12)
        } else if (this.store.asyncAnswerState(this.item) === 'unknown') {
          Text('回答结果待确认。请先同步并核对会话，再点击上方“我已核对”。')
            .fontSize(13).lineHeight(20).fontColor(MUTED).width('100%').padding(12)
        }
      }
    }.width('100%')
  }
}

@Component
struct TimelineItem {
  @ObjectLink model: TimelineItemModel;
  @ObjectLink store: AppStore;
  onToggleTool: (id: string) => void = () => {};

  build() {
    Column({ space: 10 }) {
      MessageCard({ item: this.model.item, imageSource: (path: string): string => this.store.imageUrl(path),
        onPreviewImage: (path: string): void => { void this.store.setPreviewImage(path); },
        onRequestImage: (path: string): void => { void this.store.requestImage(path); },
        expanded: this.model.expanded, onToggle: this.onToggleTool })
      if (this.model.item.questions?.length) {
        TimelineQuestionSection({ item: this.model.item, store: this.store })
      }
    }.id(`timeline-item:${this.model.item.id}`).width('100%')
  }
}

// Each retained list row observes its own model. Changing its text updates props
// without recreating the row, Markdown component, or question form state.
@Component
export struct TimelineRow {
  @ObjectLink model: TimelineRowModel;
  @ObjectLink store: AppStore;
  onToggleTool: (id: string) => void = () => {};
  onToggleActivity: (id: string) => void = () => {};

  private activityStatus(): string {
    const items = this.model.row.items;
    const running = items.filter((item: ConversationItem) => item.status === 'inProgress').length;
    const abnormal = items.filter((item: ConversationItem) => item.type === 'error' || item.status === 'failed' ||
      item.status === 'declined' || item.status === 'interrupted').length;
    return [running ? `${running} 运行中` : '', abnormal ? `${abnormal} 异常` : ''].filter((value: string) => !!value).join(' · ');
  }

  build() {
    if (this.model.row.kind === 'activity') {
      Column({ space: 6 }) {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 7 }) {
            Image($r('app.media.activity_chevron')).width(12).height(12).flexShrink(0)
              .rotate({ angle: this.model.expanded ? 90 : 0 }).accessibilityLevel('no')
            Text(activitySummary(this.model.row.items, false)).fontSize(12).lineHeight(18).fontColor(MUTED)
              .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
            if (this.activityStatus()) {
              Text(this.activityStatus()).fontSize(10).lineHeight(18)
                .fontColor(this.activityStatus().includes('异常') ? ERROR : GREEN).maxLines(1)
            }
            Text(this.model.expanded ? '收起' : '展开').fontSize(12).lineHeight(18).fontColor(GREEN)
          }.width('100%').alignItems(VerticalAlign.Center)
        }.id(`activity-group:${this.model.row.id}`).width('100%').height(40)
          .padding({ left: 12, right: 12, top: 0, bottom: 0 })
          .backgroundColor(Color.Transparent)
          .accessibilityText(`${activitySummary(this.model.row.items)}，点击${this.model.expanded ? '收起' : '展开'}`)
          .onClick(() => this.onToggleActivity(this.model.row.id))
        if (this.model.expanded) {
          ForEach(this.model.items, (item: TimelineItemModel) => {
            TimelineItem({ model: item, store: this.store, onToggleTool: this.onToggleTool })
          }, (item: TimelineItemModel) => item.item.id)
        }
      }.width('100%')
    } else {
      TimelineItem({ model: this.model.items[0], store: this.store, onToggleTool: this.onToggleTool })
    }
  }
}
