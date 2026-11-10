import { InputQuestion, PendingRequest, QuestionAnswer, QuestionOption } from '../model/Protocol';
import { BORDER, CARD_BACKGROUND, GREEN, INK, MUTED, ON_PRIMARY, PALE_GREEN, PRIMARY_BACKGROUND,
  REQUEST_BORDER, REQUEST_FIELD } from './Theme';

@Component
export struct RequestCard {
  @Prop request: PendingRequest = { id: '', threadId: '', kind: 'unsupported', title: '', detail: '' };
  @Prop connected: boolean = false;
  @Prop busy: boolean = false;
  @Prop submissionState: string = '';
  @Prop dismissible: boolean = false;
  @Prop dismissalDisabled: boolean = false;
  @State values: Record<string, string> = {};
  onAnswer: (id: string, decision: string, answers: QuestionAnswer[]) => void = () => {};
  onDismissQuestion: (id: string) => void = () => {};

  private updateValue(id: string, value: string): void {
    const next: Record<string, string> = {};
    Object.keys(this.values).forEach((key: string) => { next[key] = this.values[key]; });
    next[id] = value;
    this.values = next;
  }

  private canAnswer(): boolean {
    const questions = this.request.questions || [];
    return questions.length > 0 && questions.every((question: InputQuestion) =>
      !!this.values[question.id]?.trim());
  }

  private submitAnswers(): void {
    const questions = this.request.questions || [];
    const answers: QuestionAnswer[] = questions.map((question: InputQuestion): QuestionAnswer => {
      return { id: question.id, answers: [this.values[question.id].trim()] };
    });
    this.onAnswer(this.request.id, '', answers);
  }

  private decisionLabel(decision: string): string {
    if (this.request.kind === 'guardian' && decision === 'accept') return '批准一次重试';
    if (this.request.kind === 'guardian' && decision === 'decline') return '忽略';
    if (decision === 'accept') return '允许本次';
    if (decision === 'decline') return '拒绝';
    if (this.request.kind === 'elicitation') return '取消';
    return '取消任务';
  }

  @Builder
  questionField(question: InputQuestion) {
    Column({ space: 10 }) {
      Text(question.question)
        .fontSize(15)
        .lineHeight(23)
        .fontColor(INK)
        .width('100%')
      if (this.dismissible) {
        Button('忽略该问题').id(`ignore-question:${this.request.id}:${question.id}`)
          .height(32).fontSize(12).fontColor(MUTED).backgroundColor(Color.Transparent)
          .enabled(!this.dismissalDisabled).onClick(() => this.onDismissQuestion(question.id))
      }
      ForEach(question.options || [], (option: QuestionOption) => {
        Column({ space: 4 }) {
          Text(option.label)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(INK)
            .width('100%')
          if (option.description) {
            Text(option.description)
              .fontSize(12)
              .lineHeight(19)
              .fontColor(MUTED)
              .width('100%')
          }
        }
        .alignItems(HorizontalAlign.Start)
        .padding(12)
        .width('100%')
        .backgroundColor(this.values[question.id] === option.label ? PALE_GREEN : CARD_BACKGROUND)
        .border({ width: 1, color: this.values[question.id] === option.label ? GREEN : BORDER })
        .borderRadius(10)
        .enabled(this.connected && !this.busy && !this.submissionState)
        .onClick(() => this.updateValue(question.id, option.label))
      })
      TextInput({ text: this.values[question.id] || '', placeholder: '也可以输入你的回答' })
        .type(question.isSecret ? InputType.Password : InputType.Normal)
        .height(48)
        .fontSize(14)
        .fontColor(INK)
        .backgroundColor(REQUEST_FIELD)
        .enabled(this.connected && !this.busy && !this.submissionState)
        .onChange((value: string) => this.updateValue(question.id, value))
    }
    .id(`question-field:${this.request.id}:${question.id}`)
    .width('100%')
  }

  build() {
    Column({ space: 14 }) {
      Text(this.request.kind === 'guardian' ? '批准重试申请' : this.request.kind === 'userInput' ? '需要你的回答' : '需要你的批准')
        .fontSize(11)
        .fontWeight(FontWeight.Medium)
        .fontColor(GREEN)
      Text(this.request.title)
        .fontSize(19)
        .fontWeight(FontWeight.Medium)
        .fontColor(INK)
      if (this.request.detail) {
        Text(this.request.detail)
          .fontSize(12)
          .fontFamily('monospace')
          .lineHeight(19)
          .fontColor(MUTED)
          .copyOption(CopyOptions.LocalDevice)
      }
      ForEach(this.request.questions || [], (question: InputQuestion) => {
        this.questionField(question)
      }, (question: InputQuestion) => JSON.stringify(question))
      if (this.request.kind === 'userInput') {
        Button(this.busy ? '正在发送…' : '提交回答')
          .height(48)
          .width('100%')
          .fontSize(15)
          .fontColor(ON_PRIMARY).backgroundColor(PRIMARY_BACKGROUND)
          .enabled(this.connected && !this.busy && !this.submissionState && this.canAnswer())
          .onClick(() => this.submitAnswers())
      } else {
        ForEach(this.request.decisions || [], (decision: string) => {
          Button(this.decisionLabel(decision))
            .height(46)
            .width('100%')
            .fontSize(14)
            .fontColor(decision === 'accept' ? ON_PRIMARY : GREEN)
            .backgroundColor(decision === 'accept' ? PRIMARY_BACKGROUND : PALE_GREEN)
            .enabled(this.connected && !this.busy && !this.submissionState)
            .onClick(() => this.onAnswer(this.request.id, decision, []))
        }, (decision: string) => decision)
        if (!this.request.decisions?.length) {
          Text('请在电脑上的 Codex 中处理此请求。')
            .fontSize(13)
            .fontColor(MUTED)
        }
      }
      if (this.submissionState === 'sending') {
        Text('正在提交…').fontSize(12).fontColor(GREEN)
      } else if (this.submissionState === 'sent') {
        Text(this.request.kind === 'guardian' ? '处理结果已发送，正在同步确认。批准只允许一次重试，不会自动启动任务。' : '处理结果已发送，正在同步确认；请勿重复提交。')
          .fontSize(12).lineHeight(19).fontColor(GREEN)
      } else if (this.submissionState === 'unknown') {
        Text('处理结果待确认。请先同步并核对会话，再点击上方“我已核对”。')
          .fontSize(12).lineHeight(19).fontColor(MUTED)
      } else if (this.submissionState === 'confirming') {
        Text('此请求正在处理或等待确认，请同步后核对结果。')
          .fontSize(12).lineHeight(19).fontColor(MUTED)
      } else if (!this.connected) {
        Text('当前连接不可操作，请恢复实时连接和编辑状态后处理。')
          .fontSize(12).lineHeight(19).fontColor(MUTED)
      } else if (this.request.kind === 'guardian') {
        Text('批准仅允许此次操作重试一次，不会自动启动任务。')
          .fontSize(12).lineHeight(19).fontColor(MUTED)
      }
    }
    .id(`request-card:${this.request.id}`)
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(18)
    .backgroundColor(CARD_BACKGROUND)
    .border({ width: 1, color: REQUEST_BORDER })
    .borderRadius(18)
  }
}
