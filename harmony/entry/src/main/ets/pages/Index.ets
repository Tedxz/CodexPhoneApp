import { common } from '@kit.AbilityKit';
import { KeyboardAvoidMode, uiMaterial } from '@kit.ArkUI';
import { pasteboard } from '@kit.BasicServicesKit';
import { WorkspaceSection, workspacePathLabel, workspaceSections } from '../model/Workspaces';
import { AppStore, PendingAsyncQuestion, ServerEntry } from '../state/AppStore';
import { Attachment, ConversationItem, Device, ModelOption, PendingRequest, PermissionProfileOption, Project, QuestionAnswer, ThreadSummary,
  WorkspaceSummary } from '../model/Protocol';
import { ServerCard } from '../components/ServerCard';
import { MessageCard } from '../components/MessageCard';
import { TimelineRow } from '../components/TimelineRow';
import { ActivityRow, activityRows } from '../model/ActivityGroups';
import { TimelineRowModel, TimelineRows } from '../model/TimelineRows';
import { activityAnchorTop, activityRowForItem, activityRowRenderKey, messageIndexForActivityRow, messageTime, pendingRequestRow, readingUser,
  restoredActivityRow, userSummary } from '../model/Timeline';
import { approvalOptions, UsageDetailRow, UsageDetailSection } from '../model/SessionUsage';
import { RequestCard } from '../components/RequestCard';
import { SettingsControls } from '../components/SettingsControls';
import { SyncStatusBar } from '../components/SyncStatusBar';
import { BORDER, CARD_BACKGROUND, COMPOSER_BORDER, DANGER_BACKGROUND, ERROR, ERROR_BACKGROUND, FLOATING_SHADOW,
  GREEN, HAIRLINE, INK, MUTED, ON_DANGER, ON_PRIMARY, PAGE_BACKGROUND, PALE_GREEN, PRIMARY_BACKGROUND,
  RADIUS_CARD, RADIUS_CONTROL, RADIUS_FIELD, SUBTLE_SHADOW, WARNING, WARNING_BACKGROUND,
  clientTypeLabel, lastUsedLabel, shortTime, threadStatus, workspaceName } from '../components/Theme';

interface TimelineAnchor {
  rowId: string;
  itemId: string;
  top: number;
  itemTop?: number;
}

interface ComposerAnchor {
  x: number;
  y: number;
  right: number;
  bottom: number;
}

@Entry
@Component
struct Index {
  @State store: AppStore = new AppStore();
  @State controlsOpen: boolean = false;
  @State diagnosticBusy: boolean = false;
  @State revokeId: string = '';
  @State removeServerId: string = '';
  @State expandedTools: string[] = [];
  @State expandedActivityGroups: string[] = [];
  private activityScope: string = '';
  private lastTimelineRows: ActivityRow[] = [];
  private timelineItems: ConversationItem[] | undefined = undefined;
  private cachedTimelineRows: ActivityRow[] = [];
  private timelineModels: TimelineRows = new TimelineRows();
  @State timelineRowModels: TimelineRowModel[] = [];
  private anchorTimer: number = -1;
  private timeline: Scroller = new Scroller();
  @State followLatest: boolean = true;
  @State composerHeight: number = 0;
  @State composerTailHeight: number = 0;
  @State composerCollapsed: boolean = false;
  @State composerAnchor: ComposerAnchor = { x: 0, y: 0, right: 24, bottom: 18 };
  private composerArea: Area | undefined = undefined;
  private sendButtonArea: Area | undefined = undefined;
  private composerFocused: boolean = false;
  private timelineTimer: number = -1;
  private readingTimer: number = -1;
  private firstVisibleMessage: number = 0;
  private lastVisibleMessage: number = 0;
  private timelineGeneration: number = 0;
  @State pinnedUser: ConversationItem | undefined = undefined;
  @State userOriginalOpen: boolean = false;
  @State userOriginalItem: ConversationItem = { id: '', turnId: '', type: '', text: '' };
  @State asyncQuestionsOpen: boolean = false;
  @State asyncQuestionsScope: string = '';
  @State renameOpen: boolean = false;
  @State quotaOpen: boolean = false;
  @State quotaScope: string = '';
  @State permissionChoice: string = '';
  private quotaNavigationTimer: number = -1;
  private questionJumpTimer: number = -1;
  private questionNavigation: boolean = false;
  // Native sheets map their material to the user's system light-sense preference.
  private sheetMaterial: uiMaterial.ImmersiveMaterial = new uiMaterial.ImmersiveMaterial({
    style: uiMaterial.ImmersiveStyle.ULTRA_THICK
  });
  private selectMaterial: uiMaterial.ImmersiveMaterial = new uiMaterial.ImmersiveMaterial({
    style: uiMaterial.ImmersiveStyle.REGULAR, applyShadow: false
  });
  private menuMaterial: uiMaterial.ImmersiveMaterial = new uiMaterial.ImmersiveMaterial({
    style: uiMaterial.ImmersiveStyle.THICK
  });
  private browserMaterial: uiMaterial.ImmersiveMaterial = new uiMaterial.ImmersiveMaterial({
    style: uiMaterial.ImmersiveStyle.THIN
  });

  aboutToAppear(): void {
    // Resize scrollable content instead of translating the page beneath the transparent status bar.
    this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
    this.store.onTimelineChanged = () => {
      this.syncActivityScope();
      const anchor = !this.followLatest && !this.store.loading && !this.store.olderBusy ?
        this.captureTimelineAnchor(this.lastTimelineRows) : undefined;
      this.lastTimelineRows = this.timelineRows();
      this.syncTimelineModels();
      this.scheduleReadingContext();
      if (this.store.screen !== 'chat' || this.store.loading || this.store.olderBusy) return;
      if (!this.followLatest) {
        if (anchor) this.restoreTimelineAnchor(anchor);
        return;
      }
      if (this.timelineTimer >= 0) return;
      const scope = this.store.chatScope;
      const generation = this.timelineGeneration;
      this.timelineTimer = setTimeout(() => {
        this.timelineTimer = -1;
        if (scope === this.store.chatScope && generation === this.timelineGeneration &&
          this.store.screen === 'chat' && this.followLatest) {
          this.timeline.scrollEdge(Edge.Bottom);
          this.scheduleReadingContext();
        }
      }, 80);
    };
    this.store.initialize(this.getUIContext().getHostContext() as common.UIAbilityContext);
  }

  aboutToDisappear(): void {
    clearTimeout(this.timelineTimer);
    clearTimeout(this.readingTimer);
    clearTimeout(this.questionJumpTimer);
    clearTimeout(this.quotaNavigationTimer);
    clearTimeout(this.anchorTimer);
    this.timelineTimer = -1;
    this.readingTimer = -1;
    this.store.onTimelineChanged = () => {};
    this.store.dispose();
  }

  onPageShow(): void {
    this.store.onForeground();
  }

  onBackPress(): boolean {
    if (this.store.screen === 'servers') return false;
    this.store.back();
    return true;
  }

  private overview(): boolean {
    return this.store.mode === 'workspaces' && this.store.workspace === null;
  }

  private workspaceGroups(): WorkspaceSection[] {
    return workspaceSections(this.store.displayedWorkspaces, this.store.workspacePins, this.store.search);
  }

  private visibleWorkspaces(): WorkspaceSummary[] {
    let items: WorkspaceSummary[] = [];
    for (const section of this.workspaceGroups()) items = items.concat(section.items);
    return items;
  }

  private workspaceLabel(cwd: string): string {
    return workspacePathLabel(cwd, this.store.workspaces.map((item: WorkspaceSummary) => item.cwd));
  }

  private workspaceItems(id: string): WorkspaceSummary[] {
    return this.workspaceGroups().find((section: WorkspaceSection) => section.id === id)?.items || [];
  }

  private async saveSessionName(): Promise<void> {
    const scope = this.store.renameScope;
    const saved = await this.store.renameThread();
    if (saved && scope === this.store.chatScope && scope === this.store.renameScope) this.renameOpen = false;
  }

  private async verifySessionName(): Promise<void> {
    const scope = this.store.renameScope;
    const saved = await this.store.refreshRenameOutcome();
    if (saved && scope === this.store.chatScope && scope === this.store.renameScope) this.renameOpen = false;
  }

  @Builder
  renameSessionForm() {
    Column({ space: 16 }) {
      TextInput({ text: this.store.renameName, placeholder: '输入会话名称' })
        .id('session-name-input').fontSize(16).height(48).maxLength(200)
        .accessibilityText('会话名称').enterKeyType(EnterKeyType.Done)
        .enabled(!this.store.renameState)
        .onChange((value: string) => { this.store.renameName = value; this.store.renameError = ''; })
        .onSubmit(() => { void this.saveSessionName(); })
      if (this.store.renameError || this.store.renameNameError) {
        Text(this.store.renameError || this.store.renameNameError).id('session-name-error')
          .fontSize(12).fontColor(ERROR).width('100%')
      }
      if (this.store.renameState === 'unknown' || this.store.renameState === 'checking') {
        Text('修改结果尚未确认，请先刷新核对当前名称。').fontSize(12).fontColor(MUTED).width('100%')
        Button(this.store.renameState === 'checking' ? '正在核对…' : '刷新核对')
          .id('verify-session-name').height(44).fontSize(14).fontColor(GREEN).backgroundColor(PALE_GREEN)
          .enabled(this.store.renameState === 'unknown' && this.store.live)
          .onClick(() => { void this.verifySessionName(); })
      } else if (!this.store.live || !this.store.boot?.connection.connected) {
        Text('连接恢复后即可保存名称。').fontSize(12).fontColor(MUTED).width('100%')
      }
      Row({ space: 12 }) {
        Button('取消').id('cancel-session-name').height(44).layoutWeight(1)
          .fontSize(14).fontColor(MUTED).backgroundColor(Color.Transparent)
          .onClick(() => { this.renameOpen = false; })
        Button(this.store.renameState === 'sending' ? '保存中…' : '保存')
          .id('save-session-name').height(44).layoutWeight(1).fontSize(14)
          .fontColor(ON_PRIMARY).backgroundColor(PRIMARY_BACKGROUND).enabled(this.store.canSaveRename)
          .onClick(() => { void this.saveSessionName(); })
      }.width('100%')
    }.alignItems(HorizontalAlign.Start).width('100%').padding(20)
  }

  private showThreadActions(thread: ThreadSummary): void {
    const server = this.store.activeServerId;
    const target = this.store.activeTargetId;
    const hidden = !!this.store.hiddenReason(thread);
    this.getUIContext().showAlertDialog({
      title: thread.title || '新会话',
      message: hidden ? '恢复后保持显示，除非再次手动隐藏。' : '隐藏后可在“显示隐藏”中恢复。',
      buttons: [
        { value: hidden ? '恢复显示' : '隐藏会话', action: () => {
          if (server !== this.store.activeServerId || target !== this.store.activeTargetId || this.store.screen !== 'threads') return;
          if (hidden) this.store.restoreThread(thread.id);
          else this.store.hideThread(thread.id);
        } },
        { value: '取消', action: () => {} }
      ]
    });
  }

  private showVisibilityRules(): void {
    this.getUIContext().showAlertDialog({
      title: '会话显示规则',
      message: '默认隐藏 3 天无交互的会话，运行中的会话保持显示。搜索会包含隐藏会话。\n\n长按会话可隐藏或恢复；手动恢复的会话会保持显示。',
      primaryButton: { value: '知道了', action: () => {} }
    });
  }

  private showWorkspaceDetails(cwd: string): void {
    const buttons: AlertDialogButtonOptions[] = [
      { value: this.store.workspacePins.includes(cwd) ? '取消置顶' : '置顶路径',
        action: () => this.store.toggleWorkspacePin(cwd) }
    ];
    buttons.push({ value: '复制路径', enabled: !!cwd, action: () => { void this.copyWorkspacePath(cwd); } });
    buttons.push({ value: '关闭', action: () => {} });
    this.getUIContext().showAlertDialog({
      title: '完整工作路径',
      message: cwd || '未记录工作路径',
      buttons
    });
  }

  private async copyWorkspacePath(cwd: string): Promise<void> {
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, cwd));
      this.getUIContext().getPromptAction().showToast({ message: '已复制完整路径' });
    } catch {
      this.store.notice = '复制失败，请重试';
    }
  }

  private async copyDiagnostics(): Promise<void> {
    if (this.diagnosticBusy) return;
    this.diagnosticBusy = true;
    try {
      const report = await this.store.exportDiagnostics();
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, report));
      this.getUIContext().getPromptAction().showToast({ message: '已复制连接诊断，不含会话正文和凭据' });
    } catch {
      this.store.notice = '诊断复制失败，请重试。';
    } finally { this.diagnosticBusy = false; }
  }

  private openNew(): void {
    void this.store.openNewThread();
  }

  private projectOptions(): SelectOption[] {
    return (this.store.boot?.projects || []).map((project: Project): SelectOption => {
      return { value: `${project.name} · ${project.path}` };
    });
  }

  private projectIndex(): number {
    return (this.store.boot?.projects || []).findIndex((project: Project) => project.id === this.store.newProject);
  }

  private projectPath(): string {
    return this.store.boot?.projects.find((project: Project) => project.id === this.store.newProject)?.path || '';
  }

  private toggleTool(id: string): void {
    this.expandedTools = this.expandedTools.includes(id) ? this.expandedTools.filter((value: string) => value !== id) :
      this.expandedTools.concat([id]);
    this.syncTimelineModels();
  }

  private timelineRows(): ActivityRow[] {
    const items = this.store.snapshot?.items;
    if (items !== this.timelineItems) {
      this.timelineItems = items;
      this.cachedTimelineRows = activityRows(items || [],
        this.activityScope === this.store.chatScope ? this.cachedTimelineRows : []);
    }
    return this.cachedTimelineRows;
  }

  private syncTimelineModels(): void {
    const models = this.timelineModels.update(this.timelineRows(), this.expandedActivityGroups, this.expandedTools);
    if (this.timelineRowModels !== models) this.timelineRowModels = models;
  }

  private syncActivityScope(): void {
    if (this.activityScope === this.store.chatScope) return;
    this.activityScope = this.store.chatScope;
    this.expandedActivityGroups = [];
    this.expandedTools = [];
    this.lastTimelineRows = [];
    this.timelineItems = undefined;
    this.cachedTimelineRows = [];
    this.timelineModels.clear();
    this.timelineRowModels = [];
    this.composerCollapsed = false;
    clearTimeout(this.anchorTimer);
  }

  private activityExpanded(id: string): boolean {
    return this.activityScope === this.store.chatScope && this.expandedActivityGroups.includes(id);
  }

  private toggleActivity(id: string): void {
    this.syncActivityScope();
    const anchor = this.captureTimelineAnchor(this.timelineRows());
    this.questionNavigation = true;
    this.followLatest = false;
    clearTimeout(this.timelineTimer);
    this.timelineTimer = -1;
    this.expandedActivityGroups = this.expandedActivityGroups.includes(id) ?
      this.expandedActivityGroups.filter((value: string) => value !== id) : this.expandedActivityGroups.concat([id]);
    this.syncTimelineModels();
    if (anchor) this.restoreTimelineAnchor(anchor);
    this.scheduleReadingContext();
  }

  private captureTimelineAnchor(rows: ActivityRow[]): TimelineAnchor | undefined {
    const history = this.store.snapshot?.nextCursor ? 1 : 0;
    const index = Math.max(0, this.firstVisibleMessage - history);
    const row = rows[index];
    if (!row) return undefined;
    const anchor: TimelineAnchor = { rowId: row.id, itemId: row.items[0].id, top: 0 };
    try {
      anchor.top = this.timeline.getItemRect(index + history).y;
      if (row.kind === 'activity' && this.activityExpanded(row.id)) {
        const context = this.getUIContext();
        const components = context.getComponentUtils();
        const list = components.getRectangleById('conversation-timeline');
        const pinnedHeight = this.pinnedUser ? components.getRectangleById('reading-user-context').size.height : 0;
        for (const item of row.items) {
          const card = components.getRectangleById(`timeline-item:${item.id}`);
          if (card.size.height > 0 && card.windowOffset.y + card.size.height > list.windowOffset.y + pinnedHeight) {
            anchor.itemId = item.id;
            anchor.itemTop = context.px2vp(card.windowOffset.y - list.windowOffset.y);
            break;
          }
        }
      }
    } catch { /* A replaced List can briefly have no layout information. */ }
    return anchor;
  }

  private restoreTimelineAnchor(anchor: TimelineAnchor): void {
    clearTimeout(this.anchorTimer);
    this.questionNavigation = true;
    this.followLatest = false;
    const generation = this.timelineGeneration;
    const scope = this.store.chatScope;
    this.anchorTimer = setTimeout(() => {
      this.anchorTimer = -1;
      if (!scope || scope !== this.store.chatScope || generation !== this.timelineGeneration || this.store.screen !== 'chat') return;
      const rows = this.timelineRows();
      const index = restoredActivityRow(rows, anchor.rowId, anchor.itemId);
      if (index < 0) return;
      this.questionNavigation = true;
      this.timeline.scrollToIndex(index + (this.store.snapshot?.nextCursor ? 1 : 0), false, ScrollAlign.START);
      let positioned = false;
      if (anchor.itemTop !== undefined && rows[index].kind === 'activity' && this.activityExpanded(rows[index].id)) {
        try {
          const context = this.getUIContext();
          const components = context.getComponentUtils();
          const card = components.getRectangleById(`timeline-item:${anchor.itemId}`);
          const list = components.getRectangleById('conversation-timeline');
          if (card.size.height > 0) {
            this.timeline.scrollBy(0, context.px2vp(card.windowOffset.y - list.windowOffset.y) - anchor.itemTop);
            positioned = true;
          }
        } catch { /* A collapsed group uses its header as the reading anchor. */ }
      }
      if (!positioned) this.timeline.scrollBy(0, -activityAnchorTop(rows[index], anchor.rowId, anchor.top,
        this.activityExpanded(rows[index].id)));
      this.lastTimelineRows = rows;
      this.followLatest = false;
      this.scheduleReadingContext();
    }, 80);
  }

  private jumpToLatest(): void {
    clearTimeout(this.anchorTimer);
    this.questionNavigation = false;
    this.followLatest = true;
    this.setComposerCollapsed(false);
    this.timeline.scrollEdge(Edge.Bottom);
    this.scheduleReadingContext();
  }

  private setComposerCollapsed(collapsed: boolean): void {
    if (this.composerCollapsed === collapsed) return;
    // Keep the text editor mounted while the keyboard or an in-flight action needs it.
    if (collapsed && (this.composerFocused || this.store.sending || this.store.uploading)) return;
    this.getUIContext().animateTo({ duration: 220, curve: Curve.EaseInOut }, () => {
      this.composerCollapsed = collapsed;
    });
  }

  private updateComposerAnchor(): void {
    const composer = this.composerArea;
    const button = this.sendButtonArea;
    if (this.composerCollapsed || !composer || !button) return;
    // Area reports layout coordinates in vp, unaffected by the scale transition.
    const left = Number(button.globalPosition.x) - Number(composer.globalPosition.x);
    const top = Number(button.globalPosition.y) - Number(composer.globalPosition.y);
    const x = left + Number(button.width) / 2;
    const y = top + Number(button.height) / 2;
    const right = Number(composer.width) - left - Number(button.width);
    const bottom = Number(composer.height) - top - Number(button.height);
    if (![x, y, right, bottom].every((value: number) => Number.isFinite(value) && value >= 0) ||
      Number(button.width) <= 0 || Number(button.height) <= 0) return;
    const previous = this.composerAnchor;
    if (Math.abs(previous.x - x) < 0.5 && Math.abs(previous.y - y) < 0.5 &&
      Math.abs(previous.right - right) < 0.5 && Math.abs(previous.bottom - bottom) < 0.5) return;
    this.composerAnchor = { x, y, right, bottom };
  }

  private settleTimelineLayout(): void {
    this.scheduleReadingContext();
    // A resized keyboard or composer only follows the tail when the reader was already there.
    if (!this.followLatest || this.questionNavigation || this.store.screen !== 'chat' || this.timelineTimer >= 0) return;
    const scope = this.store.chatScope;
    const generation = this.timelineGeneration;
    this.timelineTimer = setTimeout(() => {
      this.timelineTimer = -1;
      if (scope === this.store.chatScope && generation === this.timelineGeneration &&
        this.store.screen === 'chat' && this.followLatest && !this.questionNavigation) {
        this.timeline.scrollEdge(Edge.Bottom);
        this.scheduleReadingContext();
      }
    }, 80);
  }

  private scheduleReadingContext(): void {
    if (this.readingTimer >= 0) return;
    const scope = this.store.chatScope;
    const generation = this.timelineGeneration;
    this.readingTimer = setTimeout(() => {
      this.readingTimer = -1;
      if (scope !== this.store.chatScope || generation !== this.timelineGeneration) return;
      this.updateReadingContext();
    }, 16);
  }

  private syncVisibleImages(): void {
    const snapshot = this.store.snapshot;
    if (this.store.screen !== 'chat' || this.store.loading || !snapshot) {
      void this.store.setVisibleImages([]);
      return;
    }
    const rows = this.timelineRows();
    const paths: string[] = [];
    if (rows.length > 0) {
      const historyOffset = snapshot.nextCursor ? 1 : 0;
      const rawStart = Math.max(0, this.firstVisibleMessage - historyOffset);
      const rawEnd = Math.max(rawStart, this.lastVisibleMessage - historyOffset);
      const startRow = Math.max(0, Math.min(rows.length - 1, rawStart) - 1);
      const endRow = Math.min(rows.length - 1, rawEnd + 1);
      for (let i = startRow; i <= endRow; i++) {
        const row = rows[i];
        if (row.kind === 'activity' && !this.activityExpanded(row.id)) continue;
        for (const item of row.items) {
          for (const path of item.images || []) paths.push(path);
        }
      }
    }
    if (this.pinnedUser?.images) {
      for (const path of this.pinnedUser.images) paths.push(path);
    }
    if (this.userOriginalOpen && this.userOriginalItem.images) {
      for (const path of this.userOriginalItem.images) paths.push(path);
    }
    void this.store.setVisibleImages(paths);
  }

  private updateReadingContext(): void {
    if (this.store.screen !== 'chat' || this.store.loading || !this.store.snapshot) {
      this.pinnedUser = undefined;
      void this.store.setVisibleImages([]);
      return;
    }
    try {
      const rect = this.timeline.getItemRect(this.firstVisibleMessage);
      const index = messageIndexForActivityRow(this.timelineRows(),
        this.firstVisibleMessage - (this.store.snapshot.nextCursor ? 1 : 0), this.store.snapshot.items.length);
      const next = readingUser(this.store.snapshot.items, index, rect.y, this.store.snapshot.contextUser);
      if (next !== this.pinnedUser) this.pinnedUser = next;
      if (rect.width > 0 && rect.height > 0 && this.followLatest && !this.questionNavigation &&
        !this.userOriginalOpen && !this.asyncQuestionsOpen && !this.quotaOpen && !this.renameOpen && this.timeline.isAtEnd()) {
        this.store.markCurrentThreadRead(this.store.chatScope);
      }
    } catch {
      // A new thread can replace the list before its first layout pass.
      this.pinnedUser = undefined;
    }
    this.syncVisibleImages();
  }

  private viewPinnedUser(): void {
    const user = this.pinnedUser;
    if (!user) return;
    const index = activityRowForItem(this.timelineRows(), user.id);
    if (index >= 0) {
      clearTimeout(this.anchorTimer);
      clearTimeout(this.timelineTimer);
      this.timelineTimer = -1;
      this.questionNavigation = true;
      this.followLatest = false;
      this.timeline.scrollToIndex(index + (this.store.snapshot?.nextCursor ? 1 : 0), false, ScrollAlign.START);
    } else {
      this.userOriginalItem = user;
      this.userOriginalOpen = true;
      this.scheduleReadingContext();
    }
  }

  private viewAsyncQuestion(question: PendingAsyncQuestion): void {
    const scope = this.asyncQuestionsScope;
    this.asyncQuestionsOpen = false;
    if (!scope || scope !== this.store.chatScope) return;
    const index = activityRowForItem(this.timelineRows(), question.itemId);
    if (index < 0) return;
    clearTimeout(this.anchorTimer);
    clearTimeout(this.timelineTimer);
    this.timelineTimer = -1;
    this.questionNavigation = true;
    this.followLatest = false;
    this.timeline.scrollToIndex(index + (this.store.snapshot?.nextCursor ? 1 : 0), false, ScrollAlign.START);
    clearTimeout(this.questionJumpTimer);
    this.questionJumpTimer = setTimeout(() => {
      this.questionJumpTimer = -1;
      if (scope !== this.store.chatScope) return;
      try {
        const context = this.getUIContext();
        const components = context.getComponentUtils();
        const field = components.getRectangleById(`question-field:${question.itemId}:${question.questionId}`);
        const list = components.getRectangleById('conversation-timeline');
        const pinnedHeight = this.pinnedUser ? components.getRectangleById('reading-user-context').size.height : 0;
        if (field.size.height > 0) {
          this.timeline.scrollBy(0, context.px2vp(field.windowOffset.y - list.windowOffset.y - pinnedHeight) - 8);
        }
      } catch { /* The message remains visible if its answer was accepted while the sheet was closing. */ }
      this.followLatest = false;
      this.scheduleReadingContext();
    }, 80);
  }

  private viewPendingRequest(request: PendingRequest): void {
    const scope = this.asyncQuestionsScope;
    this.asyncQuestionsOpen = false;
    const snapshot = this.store.snapshot;
    if (!scope || scope !== this.store.chatScope || !snapshot) return;
    const requestIndex = this.store.pendingRequests.findIndex((entry: PendingRequest) => entry.id === request.id);
    if (requestIndex < 0) return;
    clearTimeout(this.anchorTimer);
    clearTimeout(this.timelineTimer);
    this.timelineTimer = -1;
    this.questionNavigation = true;
    this.followLatest = false;
    const index = pendingRequestRow(this.timelineRows(), !!snapshot.nextCursor, !!snapshot.warning, requestIndex);
    this.timeline.scrollToIndex(index, false, ScrollAlign.START);
    clearTimeout(this.questionJumpTimer);
    this.questionJumpTimer = setTimeout(() => {
      this.questionJumpTimer = -1;
      if (scope !== this.store.chatScope) return;
      try {
        const context = this.getUIContext();
        const components = context.getComponentUtils();
        const card = components.getRectangleById(`request-card:${request.id}`);
        const list = components.getRectangleById('conversation-timeline');
        const pinnedHeight = this.pinnedUser ? components.getRectangleById('reading-user-context').size.height : 0;
        if (card.size.height > 0) {
          this.timeline.scrollBy(0, context.px2vp(card.windowOffset.y - list.windowOffset.y - pinnedHeight) - 8);
        }
      } catch { /* The request may resolve while the sheet is closing. */ }
      this.followLatest = false;
    }, 80);
  }

  private async loadEarlierMessages(): Promise<void> {
    const snapshot = this.store.snapshot;
    if (!snapshot || this.store.olderBusy) return;
    const generation = this.timelineGeneration;
    const scope = this.store.chatScope;
    const anchor = this.captureTimelineAnchor(this.timelineRows());
    clearTimeout(this.anchorTimer);
    clearTimeout(this.timelineTimer);
    this.timelineTimer = -1;
    this.questionNavigation = true;
    this.followLatest = false;
    await this.store.loadOlder();
    if (scope !== this.store.chatScope || generation !== this.timelineGeneration || this.store.screen !== 'chat') return;
    this.lastTimelineRows = this.timelineRows();
    this.syncTimelineModels();
    if (anchor) this.restoreTimelineAnchor(anchor);
  }

  @Builder
  userOriginal() {
    Scroll() {
      MessageCard({ item: this.userOriginalItem, imageSource: (path: string): string => this.store.imageUrl(path),
        onPreviewImage: (path: string): void => { void this.store.setPreviewImage(path); },
        onRequestImage: (path: string): void => { void this.store.requestImage(path); } })
    }.width('100%').height('100%').padding(16)
  }

  @Builder
  private imagePreviewSheet() {
    Column({ space: 12 }) {
      if (this.store.previewImageUri) {
        Image(this.store.previewImageUri)
          .width('100%')
          .layoutWeight(1)
          .objectFit(ImageFit.Contain)
          .borderRadius(12)
      } else {
        LoadingProgress().width(32).height(32).color(GREEN)
        Text('正在加载预览图片…').fontSize(13).fontColor(MUTED)
      }
    }
    .width('100%')
    .height('100%')
    .padding(16)
    .justifyContent(FlexAlign.Center)
  }

  @Builder
  asyncQuestionList() {
    List({ space: 10 }) {
      ForEach(this.store.pendingRequests, (request: PendingRequest) => {
        ListItem() {
          Button({ type: ButtonType.Normal }) {
            Column({ space: 6 }) {
              Row({ space: 8 }) {
                Text(`${request.kind === 'userInput' ? '问题' : '批准请求'} · ${this.store.requestStateLabel(request.id)}`)
                  .fontSize(12).fontWeight(FontWeight.Medium).fontColor(GREEN).layoutWeight(1)
                Text('查看 ›').fontSize(12).fontColor(GREEN)
              }.width('100%')
              Text(request.title).fontSize(14).lineHeight(21).fontColor(INK).maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
              if (request.detail) {
                Text(request.detail).fontSize(12).lineHeight(18).fontColor(MUTED).maxLines(2)
                  .textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
              }
            }.alignItems(HorizontalAlign.Start).width('100%')
          }.width('100%').padding(14).backgroundColor(CARD_BACKGROUND).borderRadius(12)
            .border({ width: 1, color: BORDER })
            .accessibilityText(`${request.kind === 'userInput' ? '问题' : '批准请求'}，${this.store.requestStateLabel(request.id)}：${request.title}，查看详情`)
            .onClick(() => this.viewPendingRequest(request))
        }
      }, (request: PendingRequest) => `${request.id}:${this.store.requestStateLabel(request.id)}`)
      if (this.store.snapshot?.nextCursor) {
        ListItem() {
          Text('基于已加载消息，较早的问题可加载历史查看。')
            .fontSize(12).lineHeight(18).fontColor(MUTED).width('100%').padding({ bottom: 4 })
        }
      }
      ForEach(this.store.pendingAsyncQuestions, (question: PendingAsyncQuestion) => {
        ListItem() {
          Column({ space: 4 }) {
            Button({ type: ButtonType.Normal }) {
              Column({ space: 6 }) {
                Row({ space: 8 }) {
                  Text(question.state).fontSize(12).fontWeight(FontWeight.Medium).fontColor(GREEN).layoutWeight(1)
                  Text('查看问题 ›').fontSize(12).fontColor(GREEN)
                }.width('100%')
                Text(question.question).fontSize(14).lineHeight(21).fontColor(INK).maxLines(3)
                  .textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
              }.alignItems(HorizontalAlign.Start).width('100%')
            }.width('100%').padding(0).backgroundColor(Color.Transparent)
              .accessibilityText(`${question.state}：${question.question}，查看问题`)
              .onClick(() => this.viewAsyncQuestion(question))
            Button('忽略该问题').id(`inbox-ignore-question:${question.questionId}`)
              .height(32).fontSize(12).fontColor(MUTED).backgroundColor(Color.Transparent)
              .enabled(this.store.canIgnoreAsyncQuestion(question.itemId, question.questionId))
              .onClick(() => this.store.setAsyncQuestionIgnored(question.itemId, question.questionId, true))
          }.alignItems(HorizontalAlign.Start).width('100%').padding(14).backgroundColor(CARD_BACKGROUND).borderRadius(12)
            .border({ width: 1, color: BORDER })
        }
      }, (question: PendingAsyncQuestion) => `${question.itemId}:${question.questionId}:${question.state}:${question.question}`)
    }.width('100%').height('100%').padding(16)
  }

  @Builder
  pendingQuestionBar() {
    Button({ type: ButtonType.Normal }) {
      Row({ space: 8 }) {
        Text(this.store.pendingActionLabel).fontSize(13)
          .fontWeight(FontWeight.Medium).fontColor(GREEN).layoutWeight(1)
        Text('查看 ›').fontSize(12).fontColor(GREEN)
      }.width('100%')
    }.id('pending-async-questions').width('100%').height(44)
      .hitTestBehavior(HitTestMode.BLOCK_HIERARCHY)
      .padding({ left: 14, right: 14 }).backgroundColor(PALE_GREEN).borderRadius(12)
      .accessibilityText(`${this.store.pendingActionLabel}，查看待处理列表`)
      .onClick(() => {
        this.asyncQuestionsScope = this.store.chatScope;
        this.asyncQuestionsOpen = true;
      })
      .bindSheet(this.asyncQuestionsOpen && this.asyncQuestionsScope === this.store.chatScope &&
        this.store.pendingActionCount > 0, this.asyncQuestionList(), {
        height: '60%', title: { title: '待处理的批准与问题' }, systemMaterial: this.sheetMaterial,
        onDisappear: () => { this.asyncQuestionsOpen = false; this.scheduleReadingContext(); }
      })
  }

  @Builder
  pinnedUserBar() {
    Column({ space: 5 }) {
      Row({ space: 8 }) {
        Text('当前提问').fontSize(12).fontWeight(FontWeight.Medium).fontColor(GREEN)
        Text(messageTime(this.pinnedUser?.createdAt)).fontSize(12).fontColor(MUTED).layoutWeight(1)
        Text('查看原文 ›').fontSize(12).fontColor(GREEN)
      }.width('100%')
      Text(this.pinnedUser ? userSummary(this.pinnedUser) : '')
        .fontSize(13).lineHeight(19).fontColor(INK).maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
    }
    .id('reading-user-context')
    .alignItems(HorizontalAlign.Start)
    .width('100%').padding({ left: 14, right: 14, top: 10, bottom: 10 })
    .backgroundColor(PALE_GREEN).border({ width: 0.5, color: HAIRLINE }).borderRadius(RADIUS_CONTROL)
    .accessibilityText(`当前提问：${this.pinnedUser ? userSummary(this.pinnedUser) : ''}，查看原文`)
    .onClick(() => this.viewPinnedUser())
  }

  private composerModel(): string {
    const id = this.store.settings.model || this.store.snapshot?.thread.model || '';
    return this.store.models.find((model: ModelOption) => model.id === id)?.label || id || '沿用电脑';
  }

  private composerEffort(): string {
    return this.store.settings.effort || 'default';
  }

  private openUsageDetails(): void {
    this.quotaScope = this.store.chatScope;
    this.permissionChoice = '';
    this.quotaOpen = true;
    void this.store.refresh();
    void this.store.loadPermissionOptions();
  }

  private permissionProfiles(): PermissionProfileOption[] {
    return this.store.currentPermissionOptions?.profiles || [];
  }

  private permissionSelection(): string {
    return this.permissionChoice || this.store.currentPermissionProfile;
  }

  private permissionSelectOptions(): SelectOption[] {
    const options: SelectOption[] = [{ value: '选择权限模式' }];
    this.permissionProfiles().forEach((profile: PermissionProfileOption) => options.push({ value: profile.label }));
    return options;
  }

  private permissionSelectionLabel(): string {
    return this.permissionProfiles().find((profile: PermissionProfileOption) => profile.id === this.permissionSelection())?.label || '选择权限模式';
  }

  private permissionDescription(): string {
    return this.permissionProfiles().find((profile: PermissionProfileOption) => profile.id === this.permissionSelection())?.description || '';
  }

  private refreshUsageDetails(): void {
    void this.store.refresh();
    void this.store.loadPermissionOptions();
  }

  @Builder
  permissionModeControls() {
    Column({ space: 8 }) {
      Text('切换当前会话权限模式').fontSize(13).fontWeight(FontWeight.Medium).fontColor(INK).width('100%')
      if (this.permissionProfiles().length > 0) {
        Select(this.permissionSelectOptions())
          .id('permission-profile-select').width('100%').height(44).font({ size: 13 })
          .fontColor(INK).backgroundColor(CARD_BACKGROUND)
          .selected(this.permissionProfiles().findIndex((profile: PermissionProfileOption) => profile.id === this.permissionSelection()) + 1)
          .value(this.permissionSelectionLabel()).enabled(!this.store.permissionDisabledReason)
          .onSelect((index: number) => { this.permissionChoice = index > 0 ? this.permissionProfiles()[index - 1].id : ''; })
        if (this.permissionDescription()) {
          Text(this.permissionDescription()).fontSize(12).lineHeight(20).fontColor(MUTED).width('100%')
        }
        Button(this.store.permissionChangeState === 'sending' ? '正在应用…' : '应用到当前会话')
          .id('apply-permission-profile').height(44).width('100%').fontSize(13)
          .fontColor(ON_PRIMARY).backgroundColor(PRIMARY_BACKGROUND)
          .enabled(!this.store.permissionDisabledReason && this.permissionSelection() !== this.store.currentPermissionProfile &&
            this.permissionProfiles().some((profile: PermissionProfileOption) => profile.id === this.permissionSelection()))
          .onClick(() => this.store.setPermissionProfile(this.permissionSelection()))
      }
      if (this.store.permissionDisabledReason) {
        Text(this.store.permissionDisabledReason).fontSize(12).lineHeight(20).fontColor(MUTED).width('100%')
      }
      if (this.store.permissionChangeState === 'unknown') {
        Button('我已核对当前权限').height(40).width('100%').fontSize(12)
          .fontColor(GREEN).backgroundColor(PALE_GREEN)
          .enabled(this.store.ready && !this.store.busy && !this.store.syncing)
          .onClick(() => this.store.confirmPermissionOutcome())
      }
    }.width('100%').alignItems(HorizontalAlign.Start).padding({ top: 10, bottom: 6 })
  }

  private viewApprovalRequests(): void {
    const scope = this.quotaScope;
    this.quotaOpen = false;
    clearTimeout(this.quotaNavigationTimer);
    this.quotaNavigationTimer = setTimeout(() => {
      this.quotaNavigationTimer = -1;
      if (!scope || scope !== this.store.chatScope || this.store.pendingActionCount === 0) return;
      this.asyncQuestionsScope = scope;
      this.asyncQuestionsOpen = true;
    }, 200);
  }

  @Builder
  weeklyQuotaDetails() {
    Scroll() {
      Column({ space: 20 }) {
        Column({ space: 8 }) {
          Text('本周额度').fontSize(16).fontWeight(FontWeight.Medium).fontColor(INK).width('100%')
          Text(this.store.weeklyQuotaView.label).fontSize(24).fontWeight(FontWeight.Medium).fontColor(GREEN).width('100%')
          Text(this.store.weeklyQuotaView.detail).fontSize(12).lineHeight(21).fontColor(MUTED).width('100%')
        }.width('100%').alignItems(HorizontalAlign.Start)
        Column({ space: 10 }) {
          Text('使用限额重置').fontSize(16).fontWeight(FontWeight.Medium).fontColor(INK).width('100%')
          Row({ space: 12 }) {
            Text('剩余重置额度').fontSize(12).lineHeight(20).fontColor(MUTED).width(100)
            Text(this.store.resetCreditsView.remainingLabel).fontSize(12).lineHeight(20).fontColor(INK)
              .layoutWeight(1).textAlign(TextAlign.End)
          }.width('100%').alignItems(VerticalAlign.Top)
          Row({ space: 12 }) {
            Text('到期时间').fontSize(12).lineHeight(20).fontColor(MUTED).width(100)
            Text(this.store.resetCreditsView.expiryLabel).fontSize(12).lineHeight(20).fontColor(INK)
              .layoutWeight(1).textAlign(TextAlign.End).copyOption(CopyOptions.LocalDevice)
          }.width('100%').alignItems(VerticalAlign.Top)
          Text(this.store.resetCreditsView.note).fontSize(12).lineHeight(18).fontColor(MUTED).width('100%')
        }.id('usage-reset-credits').width('100%').alignItems(HorizontalAlign.Start)
          .padding({ top: 16 }).border({ width: { top: 1 }, color: BORDER })
        ForEach(this.store.usageDetails, (section: UsageDetailSection) => {
          Column({ space: 10 }) {
            Text(section.title).fontSize(16).fontWeight(FontWeight.Medium).fontColor(INK).width('100%')
            if (section.id === 'tokens') {
              Text('最近一次 / 会话累计').fontSize(12).fontColor(MUTED).width('100%').textAlign(TextAlign.End)
            }
            ForEach(section.rows, (row: UsageDetailRow) => {
              Row({ space: 12 }) {
                Text(row.label).fontSize(12).lineHeight(20).fontColor(MUTED).width(76)
                Text(row.value).fontSize(12).lineHeight(20).fontColor(INK).layoutWeight(1)
                  .textAlign(TextAlign.End).wordBreak(WordBreak.BREAK_ALL).copyOption(CopyOptions.LocalDevice)
              }.width('100%').alignItems(VerticalAlign.Top)
            }, (row: UsageDetailRow) => `${row.label}:${row.value}`)
            Text(section.note).fontSize(12).lineHeight(18).fontColor(MUTED).width('100%')
            if (section.id === 'permissions') {
              this.permissionModeControls()
              if (this.store.pendingApprovals.length > 0) {
                ForEach(this.store.pendingApprovals, (request: PendingRequest) => {
                  Column({ space: 4 }) {
                    Text(request.title).fontSize(12).lineHeight(19).fontColor(INK).width('100%')
                    Text(`${this.store.requestStateLabel(request.id)} · ${approvalOptions(request)}`)
                      .fontSize(12).lineHeight(18).fontColor(MUTED).width('100%')
                  }.width('100%').alignItems(HorizontalAlign.Start)
                }, (request: PendingRequest) => `${request.id}:${this.store.requestStateLabel(request.id)}`)
                Button(`查看 ${this.store.pendingApprovals.length} 个批准请求 ›`)
                  .id('usage-approval-requests').height(44).width('100%').fontSize(13)
                  .fontColor(GREEN).backgroundColor(PALE_GREEN).onClick(() => this.viewApprovalRequests())
              } else {
                Text('当前没有待处理的批准请求。可用选项会随具体请求显示。')
                  .fontSize(12).lineHeight(20).fontColor(MUTED).width('100%')
              }
            }
          }.id(`usage-${section.id}`).width('100%').alignItems(HorizontalAlign.Start)
            .padding({ top: 16 }).border({ width: { top: 1 }, color: BORDER })
        }, (section: UsageDetailSection) => section.id)
        Button(this.store.rateLimitsLoading || this.store.syncing ? '正在更新…' : '刷新用量与权限')
          .height(44).width('100%').fontSize(14).fontColor(GREEN).backgroundColor(PALE_GREEN)
          .enabled(!this.store.rateLimitsLoading && !this.store.syncing && this.store.live && this.store.boot?.connection.connected === true)
          .onClick(() => this.refreshUsageDetails())
      }.width('100%').alignItems(HorizontalAlign.Start).padding({ left: 20, right: 20, top: 16, bottom: 32 })
    }.id('usage-details').width('100%').height('100%').scrollBar(BarState.Auto)
  }

  @Builder
  brand() {
    Row({ space: 10 }) {
      Image($r('app.media.app_icon'))
        .width(40)
        .height(40)
        .objectFit(ImageFit.Contain)
        .accessibilityLevel('no')
      Text('Codex 随行').fontSize(20).fontWeight(FontWeight.Medium).fontColor(INK)
    }
  }

  @Builder
  banner(message: string, isError: boolean) {
    Row({ space: 10 }) {
      Text(isError ? this.store.error : this.store.notice)
        .fontSize(13)
        .lineHeight(20)
        .fontColor(isError ? ERROR : WARNING)
        .layoutWeight(1)
      Button('×')
        .padding(0)
        .fontSize(20)
        .width(40)
        .height(40)
        .fontColor(isError ? ERROR : WARNING)
        .backgroundColor(Color.Transparent)
        .accessibilityText('关闭提示')
        .onClick(() => {
          if (isError) this.store.error = '';
          else this.store.notice = '';
        })
    }
    .padding({ left: 16, right: 6, top: 4, bottom: 4 })
    .width('100%')
    .background(isError ? ERROR_BACKGROUND : WARNING_BACKGROUND, { ignoresLayoutSafeAreaEdges: [LayoutSafeAreaEdge.TOP] })
  }

  @Styles
  headerButton() {
    .width(44).height(44).padding(0)
    .backgroundColor(CARD_BACKGROUND)
    .border({ width: 0.5, color: HAIRLINE })
  }

  @Builder
  pageHeader(title: string, subtitle: string, showRefresh: boolean = true) {
    Row({ space: 10 }) {
      Button({ type: ButtonType.Circle }) {
        Image($r('app.media.navigation_back')).width(22).height(22).accessibilityLevel('no')
      }
        .id('back-to-threads')
        .headerButton()
        .accessibilityText('返回上一页')
        .onClick(() => this.store.back())
      Column({ space: 4 }) {
        Flex({ direction: FlexDirection.Row, alignItems: ItemAlign.Center }) {
          Text(this.store.screen === 'chat' ? this.store.snapshot?.thread.title || '正在打开会话…' : title)
            .fontSize(18)
            .fontWeight(FontWeight.Medium)
            .fontColor(INK)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .flexShrink(1)
          if (this.store.screen === 'chat' && this.store.snapshot) {
            Button({ type: ButtonType.Normal }) {
              Image($r('app.media.session_pencil')).width(16).height(16).accessibilityLevel('no')
            }.id('rename-session').width(32).height(28).padding(0).flexShrink(0)
              .responseRegion({ x: -6, y: -8, width: 44, height: 44 })
              .backgroundColor(Color.Transparent).accessibilityText('修改会话名称')
              .onClick(() => { this.store.beginRename(); this.renameOpen = true; })
              .bindSheet(this.renameOpen && this.store.renameScope === this.store.chatScope, this.renameSessionForm(), {
                height: '45%', title: { title: '修改会话名称' }, systemMaterial: this.sheetMaterial,
                onDisappear: () => { this.renameOpen = false; this.scheduleReadingContext(); }
              })
          }
        }.width('100%')
        if (this.store.screen === 'chat' || subtitle) {
          Text(this.store.screen === 'chat' ? `${this.store.contextTitle} · ${this.store.snapshot?.thread.cwd || ''}` : subtitle)
            .fontSize(12)
            .fontColor(MUTED)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      if (showRefresh) {
        Button({ type: ButtonType.Circle }) {
          Image($r('app.media.navigation_refresh')).width(22).height(22).accessibilityLevel('no')
        }
          .id('refresh-page')
          .headerButton()
          .enabled(this.store.screen !== 'new' || (!this.store.busy && !this.store.newProjectsLoading))
          .accessibilityText(this.store.screen === 'new' && this.store.newWorkspaceMode === 'existing' ?
            this.store.newProjectsLoading ? '正在刷新工作区' : '刷新连接与工作区' : '刷新状态')
          .onClick(() => {
            void this.store.refreshPage();
            if (this.store.screen === 'new' && this.store.newWorkspaceMode === 'existing') {
              void this.store.refreshNewProjects();
            }
          })
      }
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 12, bottom: 8 })
  }

  @Builder
  serversPage() {
    Row({ space: 10 }) {
      Text('你的机器').fontSize(18).fontWeight(FontWeight.Medium).fontColor(INK)
        .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
      Button({ type: ButtonType.Circle }) {
        Image($r('app.media.machines_more')).width(22).height(22).accessibilityLevel('no')
      }.id('machines-options').headerButton()
        .accessibilityText('机器列表选项')
        .bindMenu([
          { value: '刷新', action: () => { void this.store.refreshOverview(); } },
          { value: this.diagnosticBusy ? '正在导出…' : '复制诊断', enabled: !this.diagnosticBusy,
            action: () => { void this.copyDiagnostics(); } }
        ], { systemMaterial: this.menuMaterial })
      Button({ type: ButtonType.Circle }) {
        Image($r('app.media.add_connection')).width(22).height(22).accessibilityLevel('no')
      }.id('add-server').headerButton().backgroundColor(PRIMARY_BACKGROUND).border({ width: 0 })
        .accessibilityText('添加连接').onClick(() => this.store.editServer())
    }.width('100%').padding({ left: 16, right: 16, top: 12, bottom: 8 })
    List({ space: 20 }) {
      if (this.store.servers.length === 0) {
        ListItem() {
          Column({ space: 14 }) {
            Text('添加连接，查看电脑上的会话。').fontSize(16).lineHeight(25).fontColor(MUTED)
            Button('添加连接').height(44).fontColor(ON_PRIMARY).backgroundColor(PRIMARY_BACKGROUND)
              .onClick(() => this.store.editServer())
          }.width('100%').padding(24).backgroundColor(CARD_BACKGROUND).borderRadius(20)
        }
      }
      ForEach(this.store.servers, (entry: ServerEntry) => {
        ListItem() {
          ServerCard({ entry: entry,
            onManage: (id: string) => this.store.editServer(id),
            onChoose: (serverId: string, targetId: string) => { void this.store.chooseTarget(serverId, targetId); } })
        }
      }, (entry: ServerEntry) => entry.profile.id)
      ListItem() { Row().height(20).width('100%').accessibilityLevel('no') }
    }.layoutWeight(1).width('100%').padding({ left: 20, right: 20 })
      .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.BOTTOM])
      .clipContent(ContentClipMode.SAFE_AREA)
      .scrollBar(BarState.Off)
  }

  @Builder
  pairPage() {
    this.pageHeader(this.store.editingServerId ? '管理连接' : '添加连接', '', false)
    Scroll() {
      Column({ space: 24 }) {
        Column({ space: 12 }) {
          Text('想法继续，\n不必守在电脑前。')
            .fontSize(34)
            .fontWeight(FontWeight.Medium)
            .lineHeight(43)
            .fontColor(INK)
            .width('100%')
          Text('在手机上接续你的 Codex 会话。\n任务留在电脑，进展随时可见。')
            .fontSize(15)
            .lineHeight(25)
            .fontColor(MUTED)
            .width('100%')
        }
        .alignItems(HorizontalAlign.Start)
        Column({ space: 14 }) {
          TextInput({ text: this.store.serverName, placeholder: 'Server 名称，例如：我的 Mac' })
            .id('server-name').height(50).fontSize(14).fontColor(INK).backgroundColor(PAGE_BACKGROUND).maxLength(80)
            .onChange((value: string) => this.store.serverName = value)
          Text('Server 地址').fontSize(12).fontColor(MUTED).width('100%')
          TextInput({ text: this.store.endpoint, placeholder: 'https://你的电脑.ts.net' })
            .id('pair-endpoint')
            .type(InputType.Normal)
            .height(50)
            .fontSize(14)
            .fontColor(INK)
            .backgroundColor(PAGE_BACKGROUND)
            .onChange((value: string) => this.store.endpoint = value)
          Text('设备名称').fontSize(12).fontColor(MUTED).width('100%')
          TextInput({ text: this.store.deviceName, placeholder: '我的 HarmonyOS 手机' })
            .id('pair-device-name')
            .height(50)
            .fontSize(14)
            .fontColor(INK)
            .backgroundColor(PAGE_BACKGROUND)
            .maxLength(80)
            .onChange((value: string) => this.store.deviceName = value)
          Text('一次性配对凭据').fontSize(12).fontColor(MUTED).width('100%')
          TextInput({ text: this.store.pairToken, placeholder: '粘贴电脑生成的凭据或配对链接' })
            .id('pair-credential')
            .type(InputType.Password)
            .height(50)
            .fontSize(14)
            .fontColor(INK)
            .backgroundColor(PAGE_BACKGROUND)
            .onChange((value: string) => this.store.pairToken = value)
          Button(this.store.busy ? '正在连接…' : '配对并保存  ↗')
            .id('pair-submit')
            .width('100%')
            .height(52)
            .fontSize(16)
            .fontColor(ON_PRIMARY).backgroundColor(PRIMARY_BACKGROUND)
            .enabled(!this.store.busy && !!this.store.pairToken.trim() &&
              (!!this.store.endpoint.trim() || this.store.pairToken.trim().startsWith('http')))
            .onClick(() => this.store.pair())
          Button('保存名称与地址').width('100%').height(46).fontSize(14).fontColor(GREEN).backgroundColor(PALE_GREEN)
            .enabled(!this.store.busy && !!this.store.endpoint.trim()).onClick(() => this.store.saveServer())
          Text('修改地址后需要重新配对。每个 Server 的登录分别保存。')
            .fontSize(12).lineHeight(20).fontColor(MUTED).width('100%')
          if (this.store.editingServerId) {
            if (this.removeServerId === this.store.editingServerId) {
              Text('仅从手机移除此 Server，电脑任务继续运行。').fontSize(12).fontColor(ERROR)
              Row({ space: 12 }) {
                Button('取消').fontColor(GREEN).backgroundColor(PALE_GREEN).onClick(() => this.removeServerId = '')
                Button('确认移除').fontColor(ON_DANGER).backgroundColor(DANGER_BACKGROUND).enabled(!this.store.busy).onClick(() => {
                  this.store.removeServer(this.store.editingServerId);
                  this.removeServerId = '';
                })
              }
            } else {
              Button('移除 Server').fontSize(13).fontColor(ERROR).backgroundColor(ERROR_BACKGROUND)
                .onClick(() => this.removeServerId = this.store.editingServerId)
            }
          }
          Text('支持局域网地址或 Tailscale Funnel。\n在电脑项目目录运行 npm run pair 获取凭据。')
            .fontSize(12)
            .lineHeight(20)
            .fontColor(MUTED)
            .width('100%')
        }
        .alignItems(HorizontalAlign.Start)
        .padding(22)
        .width('100%')
        .backgroundColor(CARD_BACKGROUND)
        .borderRadius(24)
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      .padding(24)
    }
    .layoutWeight(1)
    .width('100%')
    .scrollBar(BarState.Off)
  }

  @Builder
  workspaceRow(workspace: WorkspaceSummary) {
    Row({ space: 0 }) {
      Column({ space: 6 }) {
        Row({ space: 8 }) {
          Text('›').fontSize(18).fontColor(MUTED).width(16).height(20).textAlign(TextAlign.Center)
            .rotate({ angle: this.store.expandedWorkspaces.includes(workspace.cwd) ? 90 : 0 })
          Text(workspaceName(workspace.cwd))
            .fontSize(16).fontWeight(FontWeight.Medium).fontColor(INK)
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
          if (workspace.activeCount > 0) {
            Text(`● ${workspace.activeCount} 进行中`).fontSize(12).fontColor(GREEN)
          }
        }.width('100%')
        Row({ space: 8 }) {
          Text(this.workspaceLabel(workspace.cwd))
            .fontSize(12).fontColor(MUTED).maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
          Text(`${workspace.threadCount} 个会话（含隐藏）`).fontSize(12).fontColor(MUTED)
        }.width('100%')
      }
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 4, right: 0, top: 10, bottom: 10 })
      .layoutWeight(1)
      .onClick(() => this.store.toggleWorkspaceExpanded(workspace.cwd))
      .accessibilityText(`${workspaceName(workspace.cwd)}，${workspace.threadCount} 个会话，${this.store.expandedWorkspaces.includes(workspace.cwd) ? '已展开，点击折叠' : '已折叠，点击展开'}`)
      Button({ type: ButtonType.Normal }) {
        Image($r('app.media.workspace_options')).width(18).height(18).objectFit(ImageFit.Contain)
      }
        .width(40).height(40).padding(0)
        .backgroundColor(Color.Transparent)
        .accessibilityText(`${workspaceName(workspace.cwd)}：路径排序与完整路径`)
        .onClick(() => this.showWorkspaceDetails(workspace.cwd))
    }
    .width('100%').backgroundColor(Color.Transparent).alignItems(VerticalAlign.Top)
  }

  private threadRowKey(thread: ThreadSummary): string {
    return `${thread.id}:${thread.updatedAt}:${thread.lastActivityAt ?? ''}:${thread.status}:${thread.activeTurnId ?? ''}:${thread.title}:${thread.preview}:${this.store.hiddenReason(thread)}:${this.store.isThreadUnread(thread)}`;
  }

  private workspaceRowKey(workspace: WorkspaceSummary): string {
    const expanded = this.store.expandedWorkspaces.includes(workspace.cwd);
    const base = `${workspace.cwd}:${this.workspaceLabel(workspace.cwd)}:${workspace.threadCount}:${workspace.activeCount}:${workspace.updatedAt}:${expanded}:${this.store.includeHiddenThreads}`;
    if (!expanded) return base;
    const page = this.store.workspacePage(workspace.cwd);
    const displayed = this.store.displayedWorkspaceThreads(workspace.cwd)
      .map((thread: ThreadSummary) => this.threadRowKey(thread))
      .join(',');
    return `${base}:${page.busy}:${page.error}:${page.cursor}:${page.threads.length}:${displayed}`;
  }

  @Builder
  workspaceSection(id: string) {
    if (this.workspaceItems(id).length > 0) {
      if (id !== 'recent' || this.workspaceItems('pinned').length > 0) {
        ListItem() {
          Row() {
            Text(this.workspaceGroups().find((section: WorkspaceSection) => section.id === id)?.title || '')
              .fontSize(12).fontColor(MUTED)
            Blank()
            Text(`${this.workspaceItems(id).length}`).fontSize(12).fontColor(MUTED)
          }.width('100%').padding({ left: 4, right: 4, top: 8, bottom: 4 })
        }
      }
      ForEach(this.workspaceItems(id), (workspace: WorkspaceSummary) => {
        ListItem() {
          Column({ space: 8 }) {
            this.workspaceRow(workspace)
            if (this.store.expandedWorkspaces.includes(workspace.cwd)) {
              Column({ space: 6 }) {
                ForEach(this.store.displayedWorkspaceThreads(workspace.cwd), (thread: ThreadSummary) => {
                  this.threadRow(thread)
                }, (thread: ThreadSummary) => this.threadRowKey(thread))
                if (this.store.workspacePage(workspace.cwd).busy) {
                  Text('正在加载会话…').fontSize(12).fontColor(MUTED)
                }
                if (!this.store.workspacePage(workspace.cwd).busy && this.store.workspacePage(workspace.cwd).threads.length > 0 &&
                  this.store.displayedWorkspaceThreads(workspace.cwd).length === 0) {
                  Text('已载入的会话均已隐藏。').fontSize(12).fontColor(MUTED)
                  Button('显示隐藏会话').height(36).fontSize(12).fontColor(GREEN).backgroundColor(PALE_GREEN)
                    .onClick(() => { this.store.showHidden = true; })
                }
                if (this.store.workspacePage(workspace.cwd).error) {
                  Text(this.store.workspacePage(workspace.cwd).error).fontSize(12).fontColor(MUTED)
                  Button('重试').fontSize(12).fontColor(GREEN).backgroundColor(PALE_GREEN)
                    .onClick(() => this.store.loadWorkspaceThreads(workspace.cwd, !!this.store.workspacePage(workspace.cwd).cursor))
                } else if (this.store.workspacePage(workspace.cwd).cursor) {
                  Button({ type: ButtonType.Normal }) {
                    Row({ space: 6 }) {
                      Text('加载更多会话').fontSize(12).fontColor(GREEN)
                      Text('›').fontSize(16).fontColor(GREEN).width(12).height(16).textAlign(TextAlign.Center).rotate({ angle: 90 })
                    }
                  }.width('100%').height(38).padding(0).backgroundColor(Color.Transparent)
                    .enabled(!this.store.workspacePage(workspace.cwd).busy)
                    .onClick(() => this.store.loadWorkspaceThreads(workspace.cwd, true))
                } else if (!this.store.workspacePage(workspace.cwd).busy && this.store.workspacePage(workspace.cwd).threads.length === 0) {
                  Text('此工作路径下还没有会话。').fontSize(12).fontColor(MUTED)
                }
              }.width('100%').padding({ bottom: 6 })
            }
          }.width('100%')
        }
      }, (workspace: WorkspaceSummary) => this.workspaceRowKey(workspace))
    }
  }

  @Builder
  threadRow(thread: ThreadSummary) {
    Column({ space: 4 }) {
      Row({ space: 8 }) {
        if (thread.status === 'active' || thread.activeTurnId) {
          LoadingProgress().width(16).height(16).color(GREEN).accessibilityLevel('no')
        }
        Text(thread.title || '新会话')
          .fontSize(16)
          .fontWeight(this.store.isThreadUnread(thread) ? FontWeight.Medium : FontWeight.Regular)
          .fontColor(INK)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        if (this.store.isThreadUnread(thread)) {
          Circle().width(6).height(6).fill(GREEN).accessibilityLevel('no')
        }
        Text(shortTime(thread.lastActivityAt && Number.isFinite(thread.lastActivityAt) && thread.lastActivityAt > 0 ? thread.lastActivityAt : thread.updatedAt))
          .fontSize(12).fontColor(MUTED).maxLines(1)
      }.width('100%')
      if (thread.preview) {
        Text(thread.preview)
          .fontSize(13)
          .lineHeight(20)
          .fontColor(MUTED)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }
      if (this.store.hiddenReason(thread)) {
        Text(this.store.hiddenReason(thread) === 'manual' ? '已隐藏 · 手动' : '已隐藏 · 3 天无交互')
          .fontSize(12).fontColor(MUTED).padding({ top: 2 })
      }
    }
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .constraintSize({ minHeight: 48 })
    .width('100%')
    .backgroundColor(CARD_BACKGROUND)
    .borderRadius(RADIUS_CARD)
    .border({ width: 0.5, color: HAIRLINE })
    .accessibilityText(`${thread.title || '新会话'}，${thread.status === 'active' || thread.activeTurnId ? '运行中' : thread.status === 'systemError' ? '需要关注' : '正常'}${this.store.isThreadUnread(thread) ? '，未读' : ''}${this.store.hiddenReason(thread) ? '，已隐藏' : ''}，轻点打开，长按${this.store.hiddenReason(thread) ? '恢复显示' : '隐藏会话'}`)
    .gesture(
      GestureGroup(GestureMode.Exclusive,
        LongPressGesture({ repeat: false, duration: 600 }).onAction(() => this.showThreadActions(thread)),
        TapGesture().onAction(() => { this.store.chooseThread(thread.id); })
      )
    )
  }

  @Builder
  browserHeader() {
    Row({ space: 10 }) {
      Button({ type: ButtonType.Circle }) {
        Image($r('app.media.navigation_back')).width(22).height(22).accessibilityLevel('no')
      }.id('back-to-servers').headerButton()
        .accessibilityText('返回机器列表').onClick(() => this.store.showServers())
      Text(this.store.targetTitle).fontSize(18).fontWeight(FontWeight.Medium).fontColor(INK)
        .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
      Button({ type: ButtonType.Circle }) {
        Image($r('app.media.browser_settings')).width(22).height(22).accessibilityLevel('no')
      }.id('open-settings').headerButton()
        .accessibilityText('设置').onClick(() => {
          this.store.screen = 'settings';
          this.store.loadDevices();
        })
      Button({ type: ButtonType.Circle }) {
        Image($r('app.media.add_connection')).width(22).height(22).accessibilityLevel('no')
      }.id('new-thread').headerButton().backgroundColor(PRIMARY_BACKGROUND).border({ width: 0 })
        .enabled(this.store.ready).accessibilityText('新建会话').onClick(() => this.openNew())
    }.width('100%').padding({ left: 16, right: 16, top: 12, bottom: 8 })
    if (this.store.mode === 'workspaces' && this.store.workspace !== null) {
      Row({ space: 4 }) {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 6 }) {
            Image($r('app.media.navigation_back')).width(18).height(18).accessibilityLevel('no')
            Text(workspaceName(this.store.workspace || '')).fontSize(14).fontColor(GREEN)
              .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
          }.width('100%')
        }.layoutWeight(1).height(40).padding(0).backgroundColor(Color.Transparent)
          .accessibilityText('返回全部工作路径').onClick(() => this.store.selectWorkspace(null))
        Button({ type: ButtonType.Circle }) {
          Image($r('app.media.machines_more')).width(22).height(22).accessibilityLevel('no')
        }.headerButton()
          .accessibilityText('查看完整工作路径').onClick(() => this.showWorkspaceDetails(this.store.workspace || ''))
      }.width('100%').padding({ left: 20, right: 16 })
    }
    Row({ space: 8 }) {
      TextInput({ text: this.store.search,
        placeholder: this.overview() ? '搜索项目名称或路径' : '搜索会话' })
        .id('thread-search').height(44).layoutWeight(1).fontSize(14).fontColor(INK)
        .backgroundColor(CARD_BACKGROUND).borderRadius(RADIUS_FIELD)
        .border({ width: 0.5, color: HAIRLINE })
        .onChange((value: string) => this.store.setSearch(value))
      Button({ type: ButtonType.Normal }) {
        Row({ space: 4 }) {
          Image($r('app.media.browser_filter')).width(18).height(18).accessibilityLevel('no')
          Text(this.store.includeHiddenThreads ? '含隐藏' : '筛选').fontSize(12).fontColor(GREEN)
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
        }.width('100%').padding({ left: 6, right: 6 }).justifyContent(FlexAlign.Center)
      }.id('thread-visibility-filter').width(80).height(44).padding(0).borderRadius(22)
        .backgroundColor(this.store.includeHiddenThreads ? PALE_GREEN : Color.Transparent)
        .accessibilityText(this.store.search.trim() ? '搜索包含隐藏会话，查看筛选规则' :
          this.store.showHidden ? '已显示隐藏会话，打开筛选' : '打开会话筛选')
        .bindMenu([
          { value: this.store.search.trim() ? '搜索已包含隐藏会话' : this.store.showHidden ? '收起隐藏会话' : '显示隐藏会话',
            enabled: !this.store.search.trim(), action: () => { this.store.showHidden = !this.store.showHidden; } },
          { value: '会话显示规则', action: () => this.showVisibilityRules() }
        ], { systemMaterial: this.menuMaterial })
    }.width('100%').padding({ left: 20, right: 16, bottom: 10 })
  }

  @Builder
  browserTab(mode: string, title: string) {
    Column() {
      Row() {
        Text(title).fontSize(14).fontWeight(this.store.mode === mode ? FontWeight.Medium : FontWeight.Normal)
          .fontColor(this.store.mode === mode ? ON_PRIMARY : GREEN)
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
      }.width('100%').height(36).justifyContent(FlexAlign.Center)
        .backgroundColor(this.store.mode === mode ? PRIMARY_BACKGROUND : Color.Transparent).borderRadius(18)
        .padding({ left: 8, right: 8 })
    }.id(mode === 'all' ? 'browse-all' : 'browse-workspaces')
      // The native floating bar already reserves 4vp above and below its content.
      .width('100%').height(44).padding({ left: 4, right: 4 }).justifyContent(FlexAlign.Center)
      .accessibilityText(`${title}${this.store.mode === mode ? '，已选中' : ''}`)
  }

  @Builder
  threadsPage() {
    this.browserHeader()
    Tabs({ barPosition: BarPosition.End, index: this.store.mode === 'all' ? 0 : 1 }) {
      TabContent() {
        if (this.store.mode === 'all') { this.threadList() }
      }.clip(false).tabBar(this.browserTab('all', '全部会话'))
      TabContent() {
        if (this.store.mode === 'workspaces') { this.threadList() }
      }.clip(false).tabBar(this.browserTab('workspaces', '工作路径'))
    }.id('thread-browser-tabs').layoutWeight(1).width('100%')
      // Two floating tabs otherwise default to a compact 168vp bar.
      .scrollable(false).animationDuration(0).barWidth('90%').barHeight(52).barOverlap(true)
      .barFloatingStyle({ barBottomMargin: 10,
        maskColor: Color.Transparent, maskHeight: 0, systemMaterial: this.browserMaterial })
      // Only List painting extends behind the gesture bar; the floating controls keep their safe-area position.
      .expandSafeArea([], []).clip(false)
      .onTabBarClick((index: number) => this.store.setMode(index === 0 ? 'all' : 'workspaces'))
      .onChange((index: number) => {
        const mode = index === 0 ? 'all' : 'workspaces';
        if (this.store.mode !== mode) this.store.setMode(mode);
      })
  }

  @Builder
  threadList() {
    List({ space: this.overview() ? 6 : 12 }) {
      if (this.store.boot && !this.store.boot.connection.connected && !this.store.error) {
        ListItem() {
          Column({ space: 4 }) {
            Row({ space: 8 }) {
              Text('当前机器暂未连接').fontSize(14).fontColor(ERROR).layoutWeight(1)
              Button('重试').height(44).fontSize(13).fontColor(GREEN).backgroundColor(Color.Transparent)
                .onClick(() => { void this.store.refresh(); })
            }.width('100%')
            Text(this.store.boot.connection.message).fontSize(12).fontColor(MUTED).width('100%')
              .maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
          }.width('100%').padding({ left: 4, right: 4, bottom: 8 })
        }
      }
      if (this.overview()) {
        if (this.store.search.trim()) {
          this.workspaceSection('search')
        } else {
          this.workspaceSection('pinned')
          this.workspaceSection('recent')
        }
      } else {
        ForEach(this.store.displayedThreads, (thread: ThreadSummary) => {
          ListItem() { this.threadRow(thread) }
        }, (thread: ThreadSummary) => this.threadRowKey(thread))
      }
      if (this.store.listBusy) {
        ListItem() {
          Row({ space: 10 }) {
            LoadingProgress().width(24).height(24).color(GREEN)
            Text('正在同步会话…').fontSize(13).fontColor(MUTED)
          }.width('100%').justifyContent(FlexAlign.Center).padding(20)
        }
      } else if (!this.overview() && this.store.threads.length > 0 && this.store.displayedThreads.length === 0) {
        ListItem() {
          Column({ space: 10 }) {
            Text('已载入的会话均已隐藏。').fontSize(14).fontColor(MUTED)
            Button('显示隐藏会话').height(40).fontSize(13).fontColor(GREEN).backgroundColor(PALE_GREEN)
              .onClick(() => { this.store.showHidden = true; })
            if (this.store.nextThreads) {
              Text('可以继续加载更多会话。').fontSize(12).fontColor(MUTED)
            }
          }.width('100%').padding(24)
        }
      } else if (this.store.boot?.connection.connected &&
        (this.overview() ? this.visibleWorkspaces().length === 0 : this.store.threads.length === 0)) {
        ListItem() {
          Text(this.store.search ? '没有匹配的结果' :
            this.overview() && this.store.workspaces.length > 0 ? '这些工作路径下的会话均已隐藏，可搜索路径或在筛选中显示隐藏会话。' : '你的会话将在这里显示。')
            .fontSize(14).fontColor(MUTED).width('100%').padding(30).textAlign(TextAlign.Center)
        }
      }
      if (!this.overview() && this.store.nextThreads) {
        ListItem() {
          Button({ type: ButtonType.Normal }) {
            Row({ space: 6 }) {
              Text('加载更多会话').fontSize(12).fontColor(GREEN)
              Text('›').fontSize(16).fontColor(GREEN).width(12).height(16).textAlign(TextAlign.Center).rotate({ angle: 90 })
            }
          }.width('100%').height(38).padding(0).backgroundColor(Color.Transparent)
            .enabled(!this.store.listBusy).onClick(() => this.store.loadMore())
        }
      }
      ListItem() { Row().height(76).width('100%').accessibilityLevel('no') }
    }
    .height('100%').width('100%')
    .padding({ left: 20, right: 20 })
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.BOTTOM])
    .clipContent(ContentClipMode.SAFE_AREA)
    .scrollBar(BarState.Off)
  }

  @Builder
  collapsedComposer() {
    Row() {
      Button({ type: ButtonType.Circle }) {
        Image($r('app.media.composer_send')).width(21).height(21).accessibilityLevel('no')
      }
      .id('expand-message-composer')
      .width(44).height(44).padding(0).backgroundColor(PRIMARY_BACKGROUND)
      .shadow({ radius: 12, color: FLOATING_SHADOW, offsetX: 0, offsetY: 3 })
      .hitTestBehavior(HitTestMode.BLOCK_HIERARCHY)
      .accessibilityText('展开输入框')
      .onClick(() => this.setComposerCollapsed(false))
      .transition(TransitionEffect.OPACITY)
    }.width('100%').justifyContent(FlexAlign.End)
      // Keep the button at the same center while the input area folds into it.
      .padding({ left: 16, right: this.composerAnchor.right, top: 6, bottom: this.composerAnchor.bottom })
      .hitTestBehavior(HitTestMode.Transparent)
  }

  @Builder
  composer() {
    Column({ space: 10 }) {
      if (this.controlsOpen) {
        Column() {
          SettingsControls({ models: this.store.models, settings: this.store.settings,
            disabled: this.store.readOnly || !this.store.ready || this.store.sending || this.store.snapshot?.thread.status === 'active',
            planAvailable: !!this.store.boot?.capabilities.planMode,
            onModel: (value: string) => this.store.setModel(value),
            onEffort: (value: string) => this.store.setEffort(value),
            onMode: (value: string) => this.store.setSessionMode(value) })
        }.width('100%').padding(10).backgroundColor(CARD_BACKGROUND).borderRadius(RADIUS_CARD)
          .hitTestBehavior(HitTestMode.BLOCK_HIERARCHY)
      }
      if (this.store.attachments.length > 0) {
        Scroll() {
          Row({ space: 10 }) {
            ForEach(this.store.attachments, (attachment: Attachment) => {
              Column({ space: 5 }) {
                Image(attachment.localUri || this.store.imageUrl(attachment.url))
                  .width(64).height(64).objectFit(ImageFit.Cover).borderRadius(10)
                Button('移除')
                  .fontSize(12).fontColor(GREEN).backgroundColor(PALE_GREEN).height(28)
                  .enabled(!this.store.readOnly && !this.store.sending && !this.store.uploading)
                  .onClick(() => this.store.removeAttachment(attachment.id))
              }
            }, (attachment: Attachment) => attachment.id)
          }
        }.scrollable(ScrollDirection.Horizontal).width('100%').padding(8)
          .backgroundColor(CARD_BACKGROUND).borderRadius(RADIUS_CONTROL)
          .hitTestBehavior(HitTestMode.BLOCK_HIERARCHY)
      }
      Column({ space: 0 }) {
        TextArea({ text: this.store.draft,
          placeholder: this.store.previewOnly || this.store.historyOnly ? '可先编写草稿，同步后发送' : this.store.readOnly ? '只读会话，已有草稿会保留' : (this.store.snapshot?.thread.status === 'active' ? '补充要求，继续当前任务…' : '描述任务，或附上一张截图…') })
          .id('message-draft')
          .constraintSize({ minHeight: 48, maxHeight: 150 })
          .padding({ left: 16, right: 16, top: 14, bottom: 8 })
          .fontSize(15)
          .fontColor(INK)
          .backgroundColor(Color.Transparent)
          .borderRadius(0)
          .enabled(this.store.canEditDraft)
          .onFocus(() => { this.composerFocused = true; })
          .onBlur(() => { this.composerFocused = false; })
          .onChange((value: string) => this.store.setDraft(value))
        Row({ space: 4 }) {
          Button({ type: ButtonType.Normal }) {
            if (this.store.uploading) {
              LoadingProgress().width(20).height(20).color(GREEN)
            } else {
              Image($r('app.media.composer_image')).width(20).height(20).accessibilityLevel('no')
            }
          }
          .id('pick-images')
          .width(44).height(44).padding(0).borderRadius(10).backgroundColor(Color.Transparent)
          .accessibilityText(this.store.uploading ? '正在上传图片' : '添加图片')
          .enabled(!this.store.readOnly && this.store.ready && !this.store.uploading && !this.store.sending && !!this.store.boot?.capabilities.images)
          .onClick(() => this.store.pickImages())
          Button({ type: ButtonType.Normal }) {
            Flex({ direction: FlexDirection.Row, alignItems: ItemAlign.Center }) {
              Text(`${this.store.settings.mode === 'plan' ? 'Plan · ' : ''}${this.composerModel()} · ${this.composerEffort()}`)
                .fontSize(12).fontWeight(FontWeight.Medium).fontColor(GREEN)
                .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
              Image($r('app.media.composer_chevron')).width(12).height(12)
                .flexShrink(0).margin({ left: 4 })
                .rotate({ angle: this.controlsOpen ? 0 : 180 }).accessibilityLevel('no')
            }.width('100%')
          }
          .id('toggle-model-controls')
          .layoutWeight(1).height(44).padding({ left: 4, right: 4 }).borderRadius(10)
          .backgroundColor(Color.Transparent)
          .accessibilityText(`模型：${this.composerModel()}，思考强度：${this.composerEffort()}${this.store.settings.mode === 'plan' ? '，规划模式' : ''}，${this.controlsOpen ? '收起设置' : '展开设置'}`)
          .enabled(!this.store.readOnly)
          .onClick(() => this.controlsOpen = !this.controlsOpen)
          Button(this.store.weeklyQuotaView.label, { type: ButtonType.Normal })
            .id('weekly-quota').width(64).height(44).padding(0).borderRadius(10).fontSize(12)
            .fontColor(MUTED).backgroundColor(Color.Transparent)
            .accessibilityText(`周额度 ${this.store.weeklyQuotaView.label}，查看会话用量与权限`)
            .onClick(() => this.openUsageDetails())
            .bindSheet(this.quotaOpen && this.quotaScope === this.store.chatScope, this.weeklyQuotaDetails(), {
              height: '80%', title: { title: '会话用量与权限' }, systemMaterial: this.sheetMaterial,
              onDisappear: () => { this.quotaOpen = false; this.scheduleReadingContext(); }
            })
          if (this.store.snapshot?.thread.status === 'active') {
            Button({ type: ButtonType.Normal }) {
              Image($r('app.media.composer_stop')).width(20).height(20).accessibilityLevel('no')
            }
            .id('interrupt-turn')
            .padding(0).height(44).width(44).borderRadius(10).backgroundColor(ERROR_BACKGROUND)
            .enabled(!this.store.readOnly && this.store.ready && !this.store.sending)
            .accessibilityText('停止当前任务')
            .onClick(() => this.store.interrupt())
          }
          Button({ type: ButtonType.Circle }) {
            if (this.store.sending) {
              LoadingProgress().width(20).height(20).color(ON_PRIMARY)
            } else {
              Image($r('app.media.composer_send')).width(21).height(21).accessibilityLevel('no')
            }
          }
          .id('send-message')
          .onAreaChange((_oldArea: Area, area: Area) => {
            this.sendButtonArea = area;
            this.updateComposerAnchor();
          })
          .padding(0).height(44).width(44).backgroundColor(PRIMARY_BACKGROUND)
          .enabled(!this.store.readOnly && this.store.ready && !this.store.busy && !this.store.sending && !this.store.uploading && !this.store.permissionChangeState && !this.store.deliveryOutcomePending &&
            this.store.snapshot?.thread.canAcceptDirectInput !== false &&
            (!!this.store.draft.trim() || this.store.attachments.length > 0))
          .accessibilityText(this.store.snapshot?.thread.status === 'active' ? '补充当前任务' : '发送消息')
          .onClick(() => this.store.send())
        }
        .width('100%').padding({ left: 6, right: 8, bottom: 8 })
        if (!this.store.readOnly && this.store.snapshot?.thread.canAcceptDirectInput === false) {
          Text('此会话暂不接受远程输入，请在电脑处理。')
            .fontSize(12).fontColor(MUTED).width('100%').padding({ left: 16, right: 16, bottom: 10 })
        }
        if (this.store.permissionChangeState) {
          Text(this.store.permissionChangeState === 'sending' ? '正在更新权限，完成后可发送消息。' : '权限变更结果待确认，请打开用量与权限面板核对后再发送。')
            .fontSize(12).lineHeight(18).fontColor(MUTED).width('100%').padding({ left: 16, right: 16, bottom: 10 })
        }
      }
      // Keep the material on the input card so the surrounding timeline stays clear.
      .width('100%')
      .backgroundBlurStyle(BlurStyle.COMPONENT_THIN, { colorMode: ThemeColorMode.SYSTEM })
      .border({ width: 0.5, color: COMPOSER_BORDER }).borderRadius(RADIUS_FIELD)
      .shadow({ radius: 12, color: FLOATING_SHADOW, offsetX: 0, offsetY: 3 })
      .hitTestBehavior(HitTestMode.BLOCK_HIERARCHY)
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 6, bottom: 10 })
    .hitTestBehavior(HitTestMode.Transparent)
    .onAreaChange((_oldArea: Area, area: Area) => {
      this.composerArea = area;
      this.updateComposerAnchor();
    })
    .transition(TransitionEffect.OPACITY.combine(TransitionEffect.scale({
      x: 0.01, y: 0.01, centerX: this.composerAnchor.x || '100%', centerY: this.composerAnchor.y || '100%'
    })))
  }

  @Builder
  chatPage() {
    this.pageHeader(this.store.snapshot?.thread.title || '正在打开会话…', this.store.snapshot?.thread.cwd || '')
    SyncStatusBar({ scope: this.store.chatScope, phase: this.store.syncView.phase,
      label: this.store.syncView.label, detail: this.store.syncView.detail,
      syncing: this.store.syncing, hasSnapshot: this.store.snapshot !== undefined,
      retryable: this.store.syncFailed || this.store.historyOnly,
      confirming: this.store.outcomeUnknown || this.store.creationOutcomeUnknown, diagnosticBusy: this.diagnosticBusy,
      onDiagnostics: () => { void this.copyDiagnostics(); }, onConfirm: () => this.store.confirmOutcome(),
      onRetry: () => { void this.store.refresh(); } })
    if (this.store.writerReadOnly && !this.store.historyOnly && !this.store.previewOnly) {
      Column({ space: 4 }) {
        Row({ space: 8 }) {
          Text('只读会话').fontSize(13).fontWeight(FontWeight.Medium).fontColor(GREEN).layoutWeight(1)
          Button(this.store.retryingWrite ? '正在尝试…' : '尝试恢复编辑')
            .id('retry-thread-write')
            .height(32).fontSize(12).fontColor(GREEN).backgroundColor(Color.Transparent)
            .enabled(this.store.live && this.store.boot?.connection.connected === true && !this.store.retryingWrite)
            .onClick(() => this.store.tryResumeEditing())
        }.width('100%')
        Text('其他客户端正在使用此会话。可以查看历史，刷新可获取最新内容；草稿和图片会保留。')
          .fontSize(12).lineHeight(18).fontColor(MUTED).width('100%')
      }.width('100%').padding({ left: 20, right: 20, top: 4, bottom: 10 }).backgroundColor(PALE_GREEN)
    }
    Stack({ alignContent: Alignment.BottomEnd }) {
      if (this.store.syncing && !this.store.snapshot) {
        Column({ space: 12 }) {
          LoadingProgress().width(36).height(36).color(GREEN)
          Text('正在同步会话…').fontSize(14).fontColor(MUTED)
        }.height('100%').width('100%').justifyContent(FlexAlign.Center)
      } else if (!this.store.snapshot) {
        Column({ space: 12 }) {
          Text(this.store.syncFailed ? '暂未取得会话消息' : '等待连接恢复')
            .fontSize(16).fontWeight(FontWeight.Medium).fontColor(INK)
          Text('恢复同步后将显示此会话的消息。').fontSize(13).fontColor(MUTED)
        }.height('100%').width('100%').justifyContent(FlexAlign.Center)
      } else {
        List({ space: 14, scroller: this.timeline }) {
          if (this.store.snapshot?.nextCursor) {
            ListItem() {
              Button(this.store.olderBusy ? '正在加载…' : '查看更早的消息')
                .height(44).width('100%').fontSize(13).fontColor(GREEN).backgroundColor(PALE_GREEN)
                .enabled(!this.store.olderBusy && !this.store.previewOnly).onClick(() => this.loadEarlierMessages())
            }
          }
          ForEach(this.timelineRowModels, (model: TimelineRowModel) => {
            ListItem() {
              TimelineRow({ model: model, store: this.store,
                onToggleTool: (id: string) => this.toggleTool(id),
                onToggleActivity: (id: string) => this.toggleActivity(id) })
            }
          }, (model: TimelineRowModel) => activityRowRenderKey(model.row, this.store.imageVersion, this.store.chatScope))
          if (!this.store.snapshot?.items.length) {
            ListItem() {
              Column({ space: 10 }) {
                Text('一切从你的想法开始').fontSize(22).fontWeight(FontWeight.Medium).fontColor(INK)
                Text('描述任务，或附上一张截图。').fontSize(14).fontColor(MUTED)
              }.width('100%').padding({ top: 80, bottom: 80 })
            }
          }
          if (this.store.snapshot?.warning) {
            ListItem() {
              Text(this.store.snapshot?.warning || '').fontSize(12).lineHeight(20).fontColor(MUTED).padding(12)
            }
          }
          ForEach(this.store.pendingRequests, (request: PendingRequest) => {
            ListItem() {
              RequestCard({ request: request, connected: this.store.ready && !this.store.readOnly,
                busy: this.store.busy || this.store.sending || this.store.retryingWrite, submissionState: this.store.requestState(request.id),
                onAnswer: (id: string, decision: string, answers: QuestionAnswer[]) => {
                  this.store.answerRequest(id, decision, answers);
                } }).enabled(!this.store.readOnly)
            }
          }, (request: PendingRequest) => request.id)
          ListItem() {
            Row({ space: 6 }) {
              Text(this.store.snapshot?.thread.status === 'active' ? '●' : '·').fontSize(10).fontColor(GREEN)
              Text(threadStatus(this.store.snapshot?.thread.status || 'idle')).fontSize(12).fontColor(MUTED)
            }.width('100%').padding({ left: 12, right: 8, bottom: this.composerTailHeight + 8 })
          }
        }
        .id('conversation-timeline')
        .height('100%')
        .width('100%')
        // Only the final ListItem reserves room for the floating controls. The viewport stays full height.
        .padding({ left: 16, right: 16 })
        // Extend message painting under the system gesture bar, without moving the floating controls.
        .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.BOTTOM])
        .clipContent(ContentClipMode.SAFE_AREA)
        .scrollBar(BarState.Off)
        .onDidScroll((offset: number, state: ScrollState) => {
          if (state !== ScrollState.Idle) {
            clearTimeout(this.anchorTimer);
            this.questionNavigation = false;
            this.followLatest = this.timeline.isAtEnd();
            if (this.followLatest) this.setComposerCollapsed(false);
            // Fling also includes programmatic scrolling; only a direct drag can collapse the editor.
            else if (state === ScrollState.Scroll && offset < -0.5) this.setComposerCollapsed(true);
          }
          this.scheduleReadingContext();
        })
        .onScrollIndex((start: number, end: number) => {
          this.firstVisibleMessage = start;
          this.lastVisibleMessage = Math.max(start, end);
          this.scheduleReadingContext();
        })
        .onScrollStop(() => {
          if (!this.questionNavigation) {
            this.followLatest = this.timeline.isAtEnd();
            if (this.followLatest) this.setComposerCollapsed(false);
          }
          this.scheduleReadingContext();
        })
        .onAreaChange(() => this.settleTimelineLayout())
        .onReachEnd(() => {
          if (!this.questionNavigation) {
            this.followLatest = true;
            this.setComposerCollapsed(false);
            this.scheduleReadingContext();
          }
        })
        .onAppear(() => {
          this.syncActivityScope();
          this.lastTimelineRows = this.timelineRows();
          this.syncTimelineModels();
          this.timelineGeneration++;
          this.pinnedUser = undefined;
          this.firstVisibleMessage = 0;
          this.lastVisibleMessage = 0;
          clearTimeout(this.timelineTimer);
          this.timelineTimer = setTimeout(() => {
            this.timelineTimer = -1;
            if (this.store.screen === 'chat') this.jumpToLatest();
            this.scheduleReadingContext();
          }, 80);
        })
        .onDisAppear(() => {
          clearTimeout(this.timelineTimer);
          this.timelineTimer = -1;
          this.timelineGeneration++;
          this.expandedActivityGroups = [];
          this.activityScope = '';
          this.lastTimelineRows = [];
          this.timelineModels.clear();
          this.timelineRowModels = [];
          this.timelineItems = undefined;
          this.cachedTimelineRows = [];
          clearTimeout(this.readingTimer);
          this.readingTimer = -1;
          clearTimeout(this.anchorTimer);
          this.pinnedUser = undefined;
          this.userOriginalOpen = false;
          this.asyncQuestionsOpen = false;
          this.asyncQuestionsScope = '';
          this.quotaOpen = false;
          this.quotaScope = '';
          clearTimeout(this.quotaNavigationTimer);
          this.questionNavigation = false;
          this.composerCollapsed = false;
          this.composerFocused = false;
          clearTimeout(this.questionJumpTimer);
          clearTimeout(this.readingTimer);
          void this.store.setVisibleImages([]);
        })
        if (this.pinnedUser) {
          Column() { this.pinnedUserBar() }
            .width('100%').height('100%').padding({ left: 16, right: 16 })
            .justifyContent(FlexAlign.Start).hitTestBehavior(HitTestMode.Transparent)
        }
        if (!this.followLatest) {
          Button({ type: ButtonType.Circle }) {
            Image($r('app.media.composer_latest')).width(20).height(20).accessibilityLevel('no')
          }
          .id('jump-to-latest')
          .width(44).height(44).padding(0).backgroundColor(CARD_BACKGROUND)
          .shadow({ radius: 12, color: SUBTLE_SHADOW, offsetX: 0, offsetY: 2 })
          .border({
            width: this.store.snapshot?.thread.status === 'active' ? 1.5 : 0.5,
            color: this.store.snapshot?.thread.status === 'active' ? GREEN : HAIRLINE
          })
          .margin({
            right: this.composerAnchor.right + (this.composerCollapsed && this.store.pendingActionCount === 0 ? 56 : 0),
            bottom: this.composerCollapsed && this.store.pendingActionCount === 0 ? this.composerAnchor.bottom : this.composerHeight + 12
          })
          .animation({ duration: 220, curve: Curve.EaseInOut })
          .accessibilityText(this.store.snapshot?.thread.status === 'active' ? '正在生成回复，跳到最新消息' : '跳到最新消息')
          .onClick(() => this.jumpToLatest())
        }
      }
      Column() {
        if (this.store.pendingActionCount > 0) {
          Column() { this.pendingQuestionBar() }
            .width('100%').padding({ left: 16, right: 16, top: 4 })
            .hitTestBehavior(HitTestMode.Transparent)
        }
        Stack({ alignContent: Alignment.BottomEnd }) {
          if (this.composerCollapsed) {
            this.collapsedComposer()
          } else {
            this.composer()
          }
        }.width('100%').hitTestBehavior(HitTestMode.Transparent)
      }.id('chat-composer-overlay').width('100%')
        .hitTestBehavior(HitTestMode.Transparent)
        .onAreaChange((_oldArea: Area, area: Area) => {
          const height = Number(area.height);
          if (!Number.isFinite(height) || height <= 0 || Math.abs(height - this.composerHeight) < 0.5) return;
          this.composerHeight = height;
          // Folding must not shorten the list and clamp the reading position back to the end.
          if (!this.composerCollapsed) this.composerTailHeight = height;
          this.settleTimelineLayout();
        })
    }.layoutWeight(1).width('100%').clip(false)
    .bindSheet(this.userOriginalOpen, this.userOriginal(), {
      height: '70%', title: { title: '用户消息' }, systemMaterial: this.sheetMaterial,
      onDisappear: () => { this.userOriginalOpen = false; this.scheduleReadingContext(); }
    })
  }

  @Builder
  newPage() {
    this.pageHeader('新建会话', '选择或输入工作路径。')
    Scroll() {
      Column({ space: 18 }) {
        Text(this.store.newProjectsLoading && this.store.newWorkspaceMode === 'existing' ? '工作区 · 正在加载…' : '工作区')
          .fontSize(13).fontColor(MUTED).width('100%')
        Row({ space: 8 }) {
          Button('已有工作区').id('new-workspace-existing').height(36).layoutWeight(1).fontSize(13)
            .fontColor(this.store.newWorkspaceMode === 'existing' ? ON_PRIMARY : GREEN)
            .backgroundColor(this.store.newWorkspaceMode === 'existing' ? PRIMARY_BACKGROUND : PALE_GREEN)
            .enabled(!this.store.busy).onClick(() => this.store.setNewWorkspaceMode('existing'))
          Button('手动路径').id('new-workspace-manual').height(36).layoutWeight(1).fontSize(13)
            .fontColor(this.store.newWorkspaceMode === 'manual' ? ON_PRIMARY : GREEN)
            .backgroundColor(this.store.newWorkspaceMode === 'manual' ? PRIMARY_BACKGROUND : PALE_GREEN)
            .enabled(!this.store.busy).onClick(() => this.store.setNewWorkspaceMode('manual'))
        }.width('100%')
        if (this.store.newWorkspaceMode === 'manual') {
          TextInput({ text: this.store.newCwd, placeholder: '/path/to/workspace' })
            .id('new-workspace-path').height(52).fontSize(14).fontColor(INK).backgroundColor(CARD_BACKGROUND)
            .enabled(!this.store.busy).onChange((value: string) => { this.store.newCwd = value; })
          Text('路径属于当前所选机器；远程会话请填写远程机器上的路径。')
            .fontSize(12).lineHeight(19).fontColor(MUTED).width('100%')
          if (this.store.newCwdError) {
            Text(this.store.newCwdError).fontSize(12).lineHeight(19).fontColor(MUTED).width('100%')
          }
        } else {
          Select(this.projectOptions())
            .selected(this.projectIndex())
            .value(this.store.boot?.projects[this.projectIndex()]?.name || (this.store.projects.length ? '请选择工作区' : '没有可用工作区'))
            .font({ size: 16 }).fontColor(INK)
            .systemMaterial(this.selectMaterial).menuSystemMaterial(this.menuMaterial)
            .width('100%').height(52).borderRadius(RADIUS_CONTROL)
            .enabled(!this.store.newProjectsLoading && !this.store.busy)
            .onSelect((index: number) => {
              this.store.newProject = this.store.boot?.projects[index]?.id || '';
              if (this.store.newProjectsError === '所选工作区已不可用，请重新选择。') this.store.newProjectsError = '';
            })
          Text(this.projectPath())
            .fontSize(12).fontColor(MUTED).wordBreak(WordBreak.BREAK_ALL).width('100%')
          if (this.store.newProjectsError || this.store.boot?.projectsWarning) {
            Text(this.store.newProjectsError || this.store.boot?.projectsWarning || '')
              .fontSize(12).lineHeight(19).fontColor(MUTED).width('100%')
          }
        }
        SettingsControls({ models: this.store.models, settings: this.store.newSettings,
          disabled: this.store.busy, planAvailable: !!this.store.boot?.capabilities.planMode,
          onModel: (value: string) => {
            this.store.newSettings = { model: value || undefined, mode: this.store.newSettings.mode };
          },
          onEffort: (value: string) => {
            this.store.newSettings = { model: this.store.newSettings.model, effort: value || undefined,
              mode: this.store.newSettings.mode };
          },
          onMode: (value: string) => {
            this.store.newSettings = { model: this.store.newSettings.model, effort: this.store.newSettings.effort,
              mode: value === 'plan' ? 'plan' : 'default' };
          } })
        Text('会话会同步显示在电脑上的 Codex 中。')
          .fontSize(13).lineHeight(21).fontColor(MUTED).width('100%')
        if (this.store.creationOutcomeUnknown) {
          Text('创建结果待确认：请先在会话列表中核对，避免重复创建。')
            .fontSize(13).lineHeight(21).fontColor(MUTED).width('100%')
          Button('我已核对').onClick(() => this.store.confirmCreationOutcome())
        }
        Button(this.store.busy ? '正在创建…' : '创建会话  ↗')
          .id('create-thread')
          .height(52).width('100%').fontSize(16).fontColor(ON_PRIMARY).backgroundColor(PRIMARY_BACKGROUND)
          .enabled(this.store.ready && !this.store.busy && !this.store.creationOutcomeUnknown && this.store.newWorkspaceValid &&
            (this.store.newWorkspaceMode === 'manual' || !this.store.newProjectsLoading))
          .onClick(() => this.store.createThread(this.store.newProject))
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%').padding(24)
    }.layoutWeight(1).width('100%').scrollBar(BarState.Off)
  }

  @Builder
  deviceRow(device: Device) {
    Column({ space: 9 }) {
      Row({ space: 12 }) {
        Text(device.name)
          .fontSize(16).fontColor(INK).maxLines(2).layoutWeight(1)
        if (device.current) {
          Text('当前客户端').fontSize(12).fontColor(GREEN).padding(7).backgroundColor(PALE_GREEN).borderRadius(8)
        }
      }
      Text(clientTypeLabel(device.clientType)).fontSize(12).fontColor(GREEN)
      Text(device.createdAt ? `首次配对 · ${shortTime(device.createdAt)}` : '首次配对时间未知')
        .fontSize(12).fontColor(MUTED)
      Text(lastUsedLabel(device.lastSeenAt)).fontSize(12).fontColor(MUTED)
      if ((device.authorizationCount || 1) > 1) {
        Text(`${device.authorizationCount} 个入口授权`).fontSize(12).fontColor(MUTED)
      }
      if (this.revokeId === device.id) {
        Text(`撤销「${device.name}」所有入口的访问权限？`).fontSize(13).fontColor(ERROR)
        Row({ space: 10 }) {
          Button('取消').height(42).fontSize(13).fontColor(GREEN).backgroundColor(PALE_GREEN)
            .onClick(() => this.revokeId = '')
          Button('确认撤销').height(42).fontSize(13).fontColor(ON_DANGER).backgroundColor(DANGER_BACKGROUND)
            .enabled(!this.store.busy)
            .onClick(() => {
              this.store.revokeDevice(device.id);
              this.revokeId = '';
            })
        }
      } else {
        Button('撤销访问').height(40).fontSize(12).fontColor(ERROR).backgroundColor(ERROR_BACKGROUND)
          .onClick(() => this.revokeId = device.id)
      }
    }
    .alignItems(HorizontalAlign.Start).width('100%').padding(18)
    .backgroundColor(CARD_BACKGROUND).borderRadius(RADIUS_CARD)
  }

  @Builder
  settingsPage() {
    this.pageHeader('连接与客户端', this.store.contextTitle)
    List({ space: 16 }) {
      ListItem() {
        Column({ space: 12 }) {
          Text(this.store.ready ? '● 电脑已连接' : '● 等待连接').fontSize(16).fontColor(GREEN)
          Text(this.store.endpoint).fontSize(13).lineHeight(22).fontColor(INK)
            .wordBreak(WordBreak.BREAK_ALL).copyOption(CopyOptions.LocalDevice)
          Text(this.store.boot?.connection.message || '')
            .fontSize(12).lineHeight(20).fontColor(MUTED)
        }.alignItems(HorizontalAlign.Start).width('100%').padding(20)
          .backgroundColor(CARD_BACKGROUND).borderRadius(RADIUS_CARD)
      }
      ListItem() {
        Column({ space: 12 }) {
          Text('通知提醒').fontSize(16).fontWeight(FontWeight.Medium).fontColor(INK)
          Text(this.store.notificationStatus).id('notification-status').fontSize(13).fontColor(GREEN)
          Text('回复完成、需要回答问题或批准时发出系统通知。声音和振动遵循系统通知、静音与免打扰设置。')
            .fontSize(12).lineHeight(20).fontColor(MUTED)
          Text('仅提醒当前连接机器的新事件。App 被系统暂停、关闭或断线后，暂不能保证实时通知。')
            .fontSize(12).lineHeight(20).fontColor(MUTED)
          if (this.store.notificationMessage) {
            Text(this.store.notificationMessage).id('notification-message').fontSize(12).lineHeight(20).fontColor(MUTED)
          }
          Row({ space: 10 }) {
            if (!this.store.notificationsEnabled || !this.store.notificationsAuthorized) {
              Button('开启提醒').id('enable-notifications').height(44).layoutWeight(1)
                .fontSize(13).fontColor(GREEN).backgroundColor(PALE_GREEN).enabled(!this.store.notificationBusy)
                .onClick(() => { void this.store.enableNotifications(); })
            } else {
              Button('关闭提醒').id('disable-notifications').height(44).layoutWeight(1)
                .fontSize(13).fontColor(MUTED).backgroundColor(Color.Transparent).enabled(!this.store.notificationBusy)
                .onClick(() => { void this.store.disableNotifications(); })
            }
            Button('声音与系统设置').id('system-notification-settings').height(44).layoutWeight(1)
              .fontSize(13).fontColor(GREEN).backgroundColor(PALE_GREEN).enabled(!this.store.notificationBusy)
              .onClick(() => { void this.store.openNotificationSettings(); })
          }.width('100%')
          Button('发送测试通知').id('test-notification').height(44).width('100%')
            .fontSize(13).fontColor(GREEN).backgroundColor(PALE_GREEN)
            .enabled(this.store.canTestNotification && !this.store.notificationBusy)
            .onClick(() => { void this.store.testNotification(); })
          if (!this.store.canTestNotification && this.store.notificationsAuthorized && this.store.notificationsEnabled) {
            Text('打开一个会话后可发送测试通知。').fontSize(12).fontColor(MUTED)
          }
        }.alignItems(HorizontalAlign.Start).width('100%').padding(20).backgroundColor(CARD_BACKGROUND).borderRadius(RADIUS_CARD)
      }
      ListItem() {
        Column({ space: 8 }) {
          Text('已授权客户端').fontSize(14).fontColor(INK)
          Text('同一次安装的 App 在局域网与 Funnel 下显示为一个客户端；浏览器单独显示。')
            .fontSize(12).lineHeight(20).fontColor(MUTED)
          Text('旧版授权会在对应客户端下次访问时识别。无法确认来源的记录会保留，不按名称合并。')
            .fontSize(12).lineHeight(20).fontColor(MUTED)
        }.alignItems(HorizontalAlign.Start).width('100%').padding({ top: 8 })
      }
      ForEach(this.store.devices, (device: Device) => {
        ListItem() { this.deviceRow(device) }
      }, (device: Device) => device.id)
      ListItem() {
        Column({ space: 10 }) {
          Text('退出将撤销此客户端在当前网关的全部入口授权，包括局域网与 Funnel。')
            .fontSize(12).lineHeight(20).fontColor(MUTED)
          Button('退出当前客户端')
            .width('100%').height(50).fontSize(15).fontColor(ERROR).backgroundColor(ERROR_BACKGROUND)
            .enabled(!this.store.busy).onClick(() => this.store.logout())
        }.alignItems(HorizontalAlign.Start).width('100%')
      }
      ListItem() {
        Text('Codex 随行 · HarmonyOS\n会话和任务在你的电脑上运行。')
          .width('100%').textAlign(TextAlign.Center).fontSize(12).lineHeight(22).fontColor(MUTED).padding(16)
      }
    }.layoutWeight(1).width('100%').padding({ left: 20, right: 20, bottom: 20 }).scrollBar(BarState.Off)
  }

  build() {
    Column() {
      if (this.store.error) {
        this.banner(this.store.error, true)
      }
      if (this.store.notice) {
        this.banner(this.store.notice, false)
      }
      if (!this.store.checked) {
        Column({ space: 16 }) {
          this.brand()
          LoadingProgress().width(36).height(36).color(GREEN)
          Text('正在连接你的工作空间…').fontSize(14).fontColor(MUTED)
        }.width('100%').layoutWeight(1).justifyContent(FlexAlign.Center)
      } else if (this.store.screen === 'pair') {
        this.pairPage()
      } else if (this.store.screen === 'servers' || !this.store.activeServerId) {
        this.serversPage()
      } else if (this.store.screen === 'chat') {
        this.chatPage()
      } else if (this.store.screen === 'new') {
        this.newPage()
      } else if (this.store.screen === 'settings') {
        this.settingsPage()
      } else {
        this.threadsPage()
      }
    }
    .width('100%')
    .height('100%')
    .background(PAGE_BACKGROUND)
    .bindSheet(!!this.store.previewImagePath, this.imagePreviewSheet(), {
      height: '85%', title: { title: '图片预览' }, systemMaterial: this.sheetMaterial,
      onDisappear: () => { void this.store.setPreviewImage(''); }
    })
  }
}
