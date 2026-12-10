import { GREEN, MUTED, PALE_GREEN } from './Theme';

@Component
export struct SyncStatusBar {
  @Prop @Watch('resetScope') scope: string = '';
  @Prop @Watch('resetDetails') phase: string = 'live';
  @Prop @Watch('resetActivity') syncing: boolean = false;
  @Prop hasSnapshot: boolean = false;
  @Prop retryable: boolean = false;
  @Prop label: string = '';
  @Prop detail: string = '';
  @Prop confirming: boolean = false;
  @Prop diagnosticBusy: boolean = false;
  @State detailsOpen: boolean = false;
  @State waitingSeconds: number = 0;
  private activityTimer: number = -1;
  private activityStartedAt: number = 0;
  onDiagnostics: () => void = () => {};
  onConfirm: () => void = () => {};
  onRetry: () => void = () => {};

  aboutToAppear(): void { this.resetScope(); }
  aboutToDisappear(): void { clearInterval(this.activityTimer); this.activityTimer = -1; }

  private resetScope(): void { this.resetDetails(); this.resetActivity(); }

  private resetActivity(): void {
    clearInterval(this.activityTimer);
    this.activityTimer = -1;
    this.waitingSeconds = 0;
    this.activityStartedAt = Date.now();
    if (this.syncing) {
      this.activityTimer = setInterval(() => {
        this.waitingSeconds = Math.floor((Date.now() - this.activityStartedAt) / 1000);
      }, 1000);
    }
  }

  private activityLabel(): string {
    if (!this.syncing) return this.label;
    if (this.confirming) return '正在同步 · 操作待确认';
    return this.hasSnapshot ? '正在更新消息' : '正在读取消息';
  }

  private resetDetails(): void {
    this.detailsOpen = this.phase === 'error' || this.phase === 'offline' ||
      this.phase === 'history' || this.phase === 'confirming';
  }

  build() {
    Column({ space: 4 }) {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          if (this.syncing) {
            LoadingProgress().width(16).height(16).color(MUTED).accessibilityLevel('no')
          }
          Text(this.activityLabel()).fontSize(12).fontWeight(FontWeight.Medium)
            .fontColor(this.phase === 'live' ? GREEN : MUTED).layoutWeight(1)
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          if (this.syncing && this.waitingSeconds >= 5) {
            Text(`${this.waitingSeconds} 秒`).fontSize(11).fontColor(MUTED).maxLines(1)
              .accessibilityText(`已等待 ${this.waitingSeconds} 秒`)
          }
          Image($r('app.media.composer_chevron')).width(12).height(12)
            .rotate({ angle: this.detailsOpen ? 0 : 180 }).accessibilityLevel('no')
        }.width('100%')
      }
      .id('toggle-sync-details').height(44).width('100%').padding(0)
      .backgroundColor(Color.Transparent).borderRadius(8)
      .accessibilityText(`${this.activityLabel()}，${this.detailsOpen ? '收起连接详情' : '展开连接详情'}`)
      .onClick(() => this.detailsOpen = !this.detailsOpen)
      if (this.detailsOpen) {
        Text(this.detail).fontSize(11).lineHeight(17).fontColor(MUTED).width('100%')
        Button(this.diagnosticBusy ? '正在导出…' : '复制诊断')
          .id('copy-connection-diagnostics').height(44).fontSize(12).fontColor(GREEN)
          .backgroundColor(Color.Transparent).padding({ left: 0, right: 12 })
          .enabled(!this.diagnosticBusy).onClick(() => this.onDiagnostics())
      }
      if (this.confirming) {
        Button('我已核对').height(44).fontSize(12).fontColor(GREEN).backgroundColor(PALE_GREEN)
          .onClick(() => this.onConfirm())
      }
      if (this.retryable && !this.syncing) {
        Button('重试同步').id('retry-conversation-sync').height(36).fontSize(12).fontColor(GREEN)
          .backgroundColor(Color.Transparent).padding({ left: 0, right: 12 })
          .onClick(() => this.onRetry())
      }
    }.width('100%').padding({ left: 20, right: 20, bottom: this.detailsOpen || this.confirming ? 8 : 0 })
      .alignItems(HorizontalAlign.Start)
  }
}
