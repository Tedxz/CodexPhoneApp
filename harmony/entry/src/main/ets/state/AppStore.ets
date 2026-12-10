import { util } from '@kit.ArkTS';
import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { fileIo } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { image } from '@kit.ImageKit';
import { Attachment, Bootstrap, ConversationItem, Device, EventEnvelope, InputQuestion, ModelOption, PendingRequest, PermissionOptions, PermissionProfileOption, PermissionUpdateReply, Project, QuestionAnswer, RateLimitsSnapshot, SessionSettings, ThreadSnapshot, HistorySyncCursor, ThreadSummary, ThreadVisibilitySummary, ThreadPage, WorkspacePage, WorkspaceSummary, TargetSummary, ConnectionState, Capabilities } from '../model/Protocol';
import { applyDeltaBatch, applyEvent, SnapshotTracker } from '../model/State';
import { SnapshotCache } from '../model/SnapshotCache';
import { CatalogCache, parseCachedThreadPage, parseCachedWorkspacePage } from '../model/CatalogCache';
import { applyHistoryDelta, validHistoryBase, rebaseHistoryWindow, historyCursor, sha256 } from '../model/HistorySync';
import { recentHistoryCandidates, HistoryPrefetchLedger } from '../model/HistoryPrefetch';
import { ConversationCacheStore } from '../transport/ConversationCacheStore';
import { asyncAnswerText, questionsAnswered, unansweredQuestions, QuestionDismissal, parseQuestionDismissals,
  questionDismissalsKey, setQuestionDismissed, isQuestionDismissed } from '../model/AsyncQuestions';
import { parseWorkspacePins, workspacePinsKey } from '../model/Workspaces';
import { MessageDeliveries } from '../model/MessageDelivery';
import { creationPathError } from '../model/CreationProjects';
import { WorkspaceVisibilityTracker } from '../model/WorkspaceVisibility';
import { ThreadVisibilityOverride, parseThreadVisibility, setThreadVisibility, threadHiddenReason, threadVisibilityKey, visibleThreads,
  workspaceHasVisibleThreads } from '../model/ThreadVisibility';
import { ThreadReadCheckpoint, ThreadReadState, threadReadKey, threadActivityAt, parseThreadReadState, markThreadRead, mergeThreadReadStates } from '../model/ThreadReadState';
import { GatewayApi, GatewayError } from '../transport/GatewayApi';
import { NativeLiveClient, LiveHandlers, LiveReadError, LiveCommandError } from '../transport/NativeLiveClient';
import { describeSync, SyncView } from '../model/Sync';
import { diagnosticLog } from '../transport/Diagnostics';
import { sanitizeDiagnosticReport } from '../model/Diagnostics';
import { weeklyQuota, WeeklyQuotaView } from '../model/WeeklyQuota';
import { resetCreditsView, ResetCreditsView } from '../model/ResetCredits';
import { sessionUsage, UsageDetailSection } from '../model/SessionUsage';
import { ServerProfile, SessionVault } from '../transport/SessionVault';
import { parseConnectionInput, safeImagePath } from '../transport/Endpoint';
import { NotificationDestination, SessionNotifications, takeNotificationDestination } from '../transport/SessionNotifications';

interface ThreadCommand { threadId: string }
interface SubscribeCommand extends ThreadCommand { retryWrite?: boolean; history?: HistorySyncCursor; forceRefresh?: boolean }
interface CreateCommand extends SessionSettings { projectId?: string; cwd?: string }
interface SendCommand extends SessionSettings {
  threadId: string;
  text: string;
  imageIds: string[];
  expectedTurnId?: string;
}
interface SendReply { itemId?: string; status?: string }
interface InterruptCommand { threadId: string; turnId: string }
interface AnswerCommand { requestId: string; decision?: string; answers?: Record<string, string[]> }
interface AsyncAnswerSubmission {
  threadKey: string;
  itemId: string;
  questionIds: string[];
  status: string;
  error?: string;
  receiptId?: string;
}

interface RequestSubmission {
  threadKey: string;
  requestId: string;
  status: string;
}

interface PermissionSubmission {
  threadKey: string;
  status: string;
}

interface PermissionCommand { threadId: string; profileId: string }
interface RenameCommand { threadId: string; name: string }
interface RenameReply { thread: ThreadSummary }
interface RenameSubmission { threadKey: string; name: string; status: string }
interface NativeHistoryReply { snapshot: ThreadSnapshot; recovered: boolean }

interface RuntimeHistoryBase { scope: string; encoded: string; bytes: number }

interface ThreadNameUpdate {
  id: string; name: string; revision: number;
  preview?: string; previewAt?: number; previewRevision?: number;
}

export interface PendingAsyncQuestion {
  itemId: string;
  questionId: string;
  question: string;
  state: string;
}

@Observed
export class TargetEntry implements TargetSummary {
  id: string;
  name: string;
  kind: 'local' | 'ssh';
  connection: ConnectionState;
  capabilities: Capabilities;

  constructor(target: TargetSummary) {
    this.id = target.id;
    this.name = target.name;
    this.kind = target.kind;
    this.connection = target.connection;
    this.capabilities = target.capabilities;
  }

  update(target: TargetSummary): void {
    this.name = target.name;
    this.kind = target.kind;
    this.connection = target.connection;
    this.capabilities = target.capabilities;
  }
}

@Observed
export class ServerEntry {
  profile: ServerProfile;
  targets: TargetEntry[] = [];
  legacy: boolean = false;
  loading: boolean = false;
  error: string = '';
  checkedAt: number = 0;
  constructor(profile: ServerProfile) { this.profile = profile; }

  updateTargets(targets: TargetSummary[]): void {
    this.targets = targets.map((target: TargetSummary): TargetEntry => {
      const existing = this.targets.find((entry: TargetEntry) => entry.id === target.id);
      if (!existing) return new TargetEntry(target);
      existing.update(target);
      return existing;
    });
  }
}

export class WorkspaceThreads {
  cwd: string;
  threads: ThreadSummary[] = [];
  cursor: string = '';
  busy: boolean = false;
  error: string = '';
  loadedAt: number = 0;
  loadedPages: number = 0;
  catalogKey: string = '';
  readingCatalogKey: string = '';
  constructor(cwd: string) { this.cwd = cwd; }
}

interface QueuedImageTask {
  api: GatewayApi;
  context: common.UIAbilityContext;
  revision: number;
  path: string;
  key: string;
  pendingKey: string;
  resolve: () => void;
}

@Observed
export class AppStore {
  servers: ServerEntry[] = [];
  serverName: string = '';
  editingServerId: string = '';
  activeServerId: string = '';
  activeTargetId: string = '';
  endpoint: string = '';
  pairToken: string = '';
  deviceName: string = '我的鸿蒙手机';
  checked: boolean = false;
  boot: Bootstrap | undefined = undefined;
  live: boolean = false;
  syncing: boolean = false;
  historyOnly: boolean = false;
  syncFailed: boolean = false;
  lastSyncedAt: number = 0;
  outcomeUnknown: boolean = false;
  creationOutcomeUnknown: boolean = false;
  private syncError: string = '';
  error: string = '';
  notice: string = '';
  notificationsEnabled: boolean = true;
  notificationsAuthorized: boolean = false;
  notificationBusy: boolean = false;
  notificationMessage: string = '';
  private notifications: SessionNotifications = new SessionNotifications();
  private notificationBaselines: Map<string, EventEnvelope[]> = new Map();
  private notificationNavigation: number = 0;
  private notificationLaunch: () => void = () => { void this.openNotification(); };
  busy: boolean = false;
  listBusy: boolean = false;
  loading: boolean = false;
  previewOnly: boolean = false;
  private draftLoading: boolean = false;
  olderBusy: boolean = false;
  sending: boolean = false;
  uploading: boolean = false;
  retryingWrite: boolean = false;
  screen: string = 'servers';
  mode: string = 'workspaces';
  workspace: string | null = null;
  search: string = '';
  threads: ThreadSummary[] = [];
  threadVisibility: ThreadVisibilityOverride[] = [];
  questionDismissals: QuestionDismissal[] = [];
  private threadReadState: ThreadReadState | undefined = undefined;
  private threadReadIndex: Map<string, number> = new Map();
  private threadReadMemory: Map<string, ThreadReadState> = new Map();
  private threadReadWritable: boolean = false;
  showHidden: boolean = false;
  visibilityNow: number = Date.now();
  workspaces: WorkspaceSummary[] = [];
  workspacePins: string[] = [];
  private workspaceVisibility: WorkspaceVisibilityTracker = new WorkspaceVisibilityTracker();
  expandedWorkspaces: string[] = [];
  workspacePages: WorkspaceThreads[] = [];
  private workspaceReads: Map<string, Promise<void>> = new Map();
  private workspaceRefreshPending: Set<string> = new Set();
  nextThreads: string = '';
  snapshot: ThreadSnapshot | undefined = undefined;
  draft: string = '';
  attachments: Attachment[] = [];
  models: ModelOption[] = [];
  rateLimits: RateLimitsSnapshot | undefined = undefined;
  rateLimitsLoading: boolean = false;
  permissionOptions: PermissionOptions | undefined = undefined;
  permissionOptionsLoading: boolean = false;
  private permissionOptionsScope: string = '';
  private permissionOptionsVersion: number = 0;
  private permissionSubmissions: PermissionSubmission[] = [];
  renameScope: string = '';
  renameName: string = '';
  renameError: string = '';
  private renameSubmissions: RenameSubmission[] = [];
  private threadNameRevision: number = 0;
  private threadNameUpdates: ThreadNameUpdate[] = [];
  private readonly permissionUnknownNotice: string = '上次权限变更结果尚未确认，请同步并核对当前权限后再决定是否重试。';
  settings: SessionSettings = {};
  devices: Device[] = [];
  newProject: string = '';
  newWorkspaceMode: string = 'existing';
  newCwd: string = '';
  newSettings: SessionSettings = {};
  newProjectsLoading: boolean = false;
  newProjectsError: string = '';
  private newProjectsVersion: number = 0;
  imageVersion: number = 0;
  previewImagePath: string = '';
  onTimelineChanged: () => void = () => {};
  private pendingDeltas: EventEnvelope[] = [];
  private deltaTimer: number = -1;
  private selectionVersion: number = 0;
  private snapshotVersion: number = 0;
  private snapshotCache: SnapshotCache = new SnapshotCache();
  private historyBases: Map<string, RuntimeHistoryBase> = new Map();
  private historyBaseBytes: number = 0;
  private catalogCache: CatalogCache = new CatalogCache();
  private localCache: ConversationCacheStore | undefined = undefined;
  private historySaveTimer: number = -1;
  private historyPrefetchTimer: number = -1;
  private historyPrefetchGeneration: number = 0;
  private historyPrefetchTask: Promise<void> | undefined = undefined;
  private historyPrefetchUnsupported: GatewayApi | undefined = undefined;
  private historyPrefetchLedger: HistoryPrefetchLedger = new HistoryPrefetchLedger();
  private prefetchedHistory: Set<string> = new Set();
  private historyPrefetchReadingThread: string = '';
  private historyPrefetchLiveVersion: number = 0;
  private snapshotTask: Promise<void> | undefined = undefined;
  private snapshotTaskKey: string = '';
  private syncGeneration: number = 0;
  private overviewTimer: number = -1;
  private overviewTask: Promise<void> | undefined = undefined;
  private catalogVersion: number = 0;
  private formVersion: number = 0;
  private switchVersion: number = 0;
  private foregroundActive: boolean = true;
  private foregroundVersion: number = 0;
  private foregroundRetryTimer: number = -1;
  private foregroundRetryResolve: (() => void) | undefined = undefined;
  private foregroundRecoveryVersion: number = -1;
  private foregroundRecoveryError: Error | undefined = undefined;
  private quotaTimer: number = -1;
  private quotaVersion: number = 0;
  private visibilityTimer: number = -1;

  private context: common.UIAbilityContext | undefined = undefined;
  private drafts: preferences.Preferences | undefined = undefined;
  private browserPreferences: preferences.Preferences | undefined = undefined;
  private pinWriteTask: Promise<void> = Promise.resolve();
  private browserModeVersion: number = 0;
  private vault: SessionVault = new SessionVault();
  private api: GatewayApi | undefined = undefined;
  private identifiedApi: GatewayApi | undefined = undefined;
  private readonly identityWarning: string = '客户端识别暂未完成，已有登录仍可使用；请稍后重新同步。';
  private client: NativeLiveClient | undefined = undefined;
  private tracker: SnapshotTracker = new SnapshotTracker();
  private selected: string = '';
  private listVersion: number = 0;
  private authVersion: number = 0;
  private searchTimer: number = -1;
  private workspaceTimer: number = -1;
  private draftTimer: number = -1;
  private draftWriteTask: Promise<void> = Promise.resolve();
  private refreshTask: Promise<void> | undefined = undefined;
  private refreshAgain: boolean = false;
  private refreshListScope: string = '';
  private attachmentDrafts: Map<string, Attachment[]> = new Map();
  private commandNotices: Map<string, string> = new Map();
  private messageDeliveries: MessageDeliveries = new MessageDeliveries();
  private readonly deliveryUnknownNotice: string = '消息接收结果尚未确认，请先同步并核对会话，避免重复发送。';
  private asyncAnswers: AsyncAnswerSubmission[] = [];
  private requestSubmissions: RequestSubmission[] = [];
  private readonly asyncAnswerNotice: string = '上次回答的结果尚未确认，请同步并核对会话后再决定是否重试。';
  private readonly maxCachedImages: number = 64;
  private readonly maxImageConcurrency: number = 3;
  private imageCache: Map<string, string> = new Map();
  private imagePending: Set<string> = new Set();
  private imageTasks: Map<string, Promise<void>> = new Map();
  private imageQueue: QueuedImageTask[] = [];
  private imageActiveWorkers: number = 0;
  private visibleImageKeys: Set<string> = new Set();
  private prefetchedImageKeys: Set<string> = new Set();
  private previewImageKey: string = '';
  private foreground: () => void = () => this.onForeground();
  private background: () => void = () => {
    this.flushPendingDeltas();
    this.rememberSnapshot();
    void this.localCache?.flush();
    this.foregroundActive = false;
    this.invalidateForegroundReads();
    clearTimeout(this.overviewTimer);
    clearTimeout(this.quotaTimer);
    clearTimeout(this.visibilityTimer);
    void this.flushDraft();
  };

  get ready(): boolean { return this.live && this.boot?.connection.connected === true && (this.screen !== 'chat' || (!this.draftLoading && !this.previewOnly && !this.syncing && !this.syncFailed && !this.historyOnly)); }
  isThreadUnread(thread: ThreadSummary): boolean {
    if (!this.threadReadState) return false;
    return threadActivityAt(thread) > (this.threadReadIndex.get(thread.id) ?? this.threadReadState.baselineAt);
  }
  markCurrentThreadRead(scope: string): void {
    if (!scope || scope !== this.chatScope || this.screen !== 'chat' || !this.foregroundActive ||
      this.previewOnly || this.loading || this.syncing || this.syncFailed || !this.threadReadState ||
      !this.snapshot || this.snapshot.thread.id !== this.selected) return;
    const next = markThreadRead(this.threadReadState, this.snapshot.thread);
    if (next === this.threadReadState) return;
    this.threadReadState = next;
    this.threadReadIndex.set(this.snapshot.thread.id, threadActivityAt(this.snapshot.thread));
    const key = threadReadKey(this.activeServerId, this.activeTargetId);
    this.threadReadMemory.set(key, next);
    if (this.threadReadWritable) this.saveThreadReadState(key, next);
  }
  private saveThreadReadState(key: string, state: ThreadReadState): void {
    const value = JSON.stringify(state);
    this.pinWriteTask = this.pinWriteTask.then(async () => {
      if (!this.browserPreferences) return;
      await this.browserPreferences.put(key, value);
      await this.browserPreferences.flush();
    }).catch(() => {
      // Reading is still acknowledged for this process; optional badge storage
      // must not replace a send/approval result with a global warning.
    });
  }
  get notificationStatus(): string {
    if (!this.notificationsEnabled) return '提醒已关闭';
    return this.notificationsAuthorized ? '系统通知已允许' : '尚未允许系统通知';
  }
  get canTestNotification(): boolean { return !!this.selected && this.notificationsEnabled && this.notificationsAuthorized; }
  private updateNotificationState(): void {
    this.notificationsEnabled = this.notifications.enabled;
    this.notificationsAuthorized = this.notifications.authorized;
    this.notificationMessage = this.notifications.message;
  }
  async enableNotifications(): Promise<void> {
    if (this.notificationBusy) return;
    this.notificationBusy = true;
    try { await this.notifications.enable(); }
    finally { this.notificationBusy = false; this.updateNotificationState(); }
  }
  async disableNotifications(): Promise<void> {
    if (this.notificationBusy) return;
    this.notificationBusy = true;
    try { await this.notifications.disable(); }
    finally { this.notificationBusy = false; this.updateNotificationState(); }
  }
  async openNotificationSettings(): Promise<void> {
    if (this.notificationBusy) return;
    this.notificationBusy = true;
    try { await this.notifications.openSettings(); }
    finally { this.notificationBusy = false; this.updateNotificationState(); }
  }
  async testNotification(): Promise<void> {
    if (this.notificationBusy || !this.canTestNotification) return;
    this.notificationBusy = true;
    try { await this.notifications.test({ serverId: this.activeServerId, targetId: this.activeTargetId, threadId: this.selected }); }
    finally { this.notificationBusy = false; this.updateNotificationState(); }
  }
  private notificationScope(): string { return JSON.stringify([this.activeServerId, this.activeTargetId]); }
  private isNotificationThreadVisible(destination: NotificationDestination): boolean {
    return this.foregroundActive && this.screen === 'chat' && this.activeServerId === destination.serverId &&
      this.activeTargetId === destination.targetId && this.selected === destination.threadId &&
      this.snapshot?.thread.id === destination.threadId;
  }
  private clearVisibleThreadNotifications(): void {
    const destination: NotificationDestination = { serverId: this.activeServerId, targetId: this.activeTargetId, threadId: this.selected };
    if (destination.serverId && destination.targetId && destination.threadId && this.isNotificationThreadVisible(destination)) {
      void this.notifications.clearThread(destination);
    }
  }
  private clearSubagentNotifications(thread: ThreadSummary): void {
    if ((thread.isSubagent === true || thread.source === 'subAgent') && this.activeServerId && this.activeTargetId && thread.id) {
      void this.notifications.clearThread({ serverId: this.activeServerId, targetId: this.activeTargetId, threadId: thread.id });
    }
  }
  private seedNotifications(snapshot: ThreadSnapshot): void {
    this.clearSubagentNotifications(snapshot.thread);
    this.notifications.seed(this.notificationScope(), snapshot);
    const buffered = this.notificationBaselines.get(snapshot.thread.id) || [];
    this.notificationBaselines.delete(snapshot.thread.id);
    for (const envelope of buffered) this.notifyEvent(envelope, true);
  }
  private discardNotificationBaseline(id: string): void {
    const buffered = this.notificationBaselines.get(id) || [];
    this.notificationBaselines.delete(id);
    for (const envelope of buffered) this.notifyEvent(envelope, true, false);
  }
  private notifyEvent(envelope: EventEnvelope, replay: boolean = false, allowed: boolean = true): void {
    const event = envelope.event;
    const threadId = event.threadId || event.request?.threadId || event.thread?.id || '';
    if (!threadId || !this.activeServerId || !this.activeTargetId) return;
    if (event.type === 'thread.changed' && event.thread) this.clearSubagentNotifications(event.thread);
    // Resume may re-send old pending requests before the first snapshot arrives.
    // Seed those from history, while true completion events still alert immediately.
    const buffered = this.notificationBaselines.get(threadId);
    if (!replay && buffered && this.notifications.enabled && this.notifications.authorized &&
      (event.type === 'request.pending' || (event.type === 'item.updated' && !!event.item?.questions?.length))) {
      this.notificationBaselines.set(threadId, buffered.concat([envelope]).slice(-100));
      return;
    }
    const thread = this.snapshot?.thread.id === threadId ? this.snapshot.thread : this.threads.find((entry: ThreadSummary) => entry.id === threadId);
    const revision = this.authVersion;
    const destination: NotificationDestination = { serverId: this.activeServerId, targetId: this.activeTargetId, threadId: threadId };
    const ignored = event.type === 'item.updated' && !!event.item?.questions?.length && event.item.questions.every((question: InputQuestion) =>
      isQuestionDismissed(this.questionDismissals, threadId, question.id));
    const viewed = this.isNotificationThreadVisible(destination);
    this.notifications.observe(this.notificationScope(), envelope, destination, thread?.title || '',
      () => revision === this.authVersion && !ignored && allowed && !viewed && !this.isNotificationThreadVisible(destination), replay);
  }
  private async openNotification(): Promise<void> {
    if (!this.checked) return;
    const destination = takeNotificationDestination();
    if (!destination) return;
    const version = ++this.notificationNavigation;
    const entry = this.servers.find((server: ServerEntry) => server.profile.id === destination.serverId);
    if (!entry || !entry.profile.cookie) { this.notice = '通知对应的连接已移除或登录已失效。'; return; }
    if (this.activeServerId !== destination.serverId || this.activeTargetId !== destination.targetId || !this.boot) {
      if (!entry.targets.some((target: TargetSummary) => target.id === destination.targetId)) await this.probeServer(entry, this.catalogVersion);
      if (version !== this.notificationNavigation) return;
      if (!entry.targets.some((target: TargetSummary) => target.id === destination.targetId)) {
        this.notice = '通知对应的机器暂时无法访问，请在连接列表中检查。';
        return;
      }
      await this.chooseTarget(destination.serverId, destination.targetId, destination.threadId, version);
      return;
    }
    if (version !== this.notificationNavigation || this.activeServerId !== destination.serverId || this.activeTargetId !== destination.targetId) return;
    await this.chooseThread(destination.threadId);
  }
  get includeHiddenThreads(): boolean { return this.showHidden || !!this.search.trim(); }
  get displayedThreads(): ThreadSummary[] {
    return visibleThreads(this.threads, this.threadVisibility, this.includeHiddenThreads, this.visibilityNow);
  }
  get displayedWorkspaces(): WorkspaceSummary[] {
    return this.workspaces.filter((workspace: WorkspaceSummary) =>
      workspaceHasVisibleThreads(workspace, this.threadVisibility, this.includeHiddenThreads, this.visibilityNow));
  }
  displayedWorkspaceThreads(cwd: string): ThreadSummary[] {
    return visibleThreads(this.workspacePage(cwd).threads, this.threadVisibility, this.includeHiddenThreads, this.visibilityNow);
  }
  hiddenReason(thread: ThreadSummary): string {
    return threadHiddenReason(thread, this.threadVisibility, this.visibilityNow);
  }
  hideThread(id: string): void { this.changeThreadVisibility(id, 'hidden'); }
  restoreThread(id: string): void { this.changeThreadVisibility(id, 'visible'); }
  private changeThreadVisibility(id: string, mode: 'hidden' | 'visible'): void {
    if (!id || !this.activeServerId || !this.activeTargetId) return;
    this.threadVisibility = setThreadVisibility(this.threadVisibility, id, mode);
    this.stopHistoryPrefetch();
    this.scheduleHistoryPrefetch();
    const key = threadVisibilityKey(this.activeServerId, this.activeTargetId);
    const value = JSON.stringify(this.threadVisibility);
    const revision = this.authVersion;
    this.pinWriteTask = this.pinWriteTask.then(async () => {
      if (!this.browserPreferences) throw new Error('本地存储尚未准备好');
      await this.browserPreferences.put(key, value);
      await this.browserPreferences.flush();
    }).catch(() => {
      if (revision === this.authVersion) this.notice = '隐藏设置已在本次浏览中生效，但未能保存到设备。';
    });
  }
  private startVisibilityClock(): void {
    clearTimeout(this.visibilityTimer);
    this.visibilityNow = Date.now();
    if (this.foregroundActive) this.visibilityTimer = setTimeout(() => this.startVisibilityClock(), 60000);
  }
  get readOnly(): boolean { return this.draftLoading || this.previewOnly || this.snapshot?.readOnly === true || this.historyOnly; }
  get canEditDraft(): boolean { return !this.draftLoading && !!this.selected && (this.previewOnly || this.historyOnly || !this.writerReadOnly); }
  get writerReadOnly(): boolean { return this.snapshot?.readOnly === true; }
  get chatScope(): string {
    return this.screen === 'chat' && this.selected ? `${this.draftKey(this.selected)}|${this.selectionVersion}` : '';
  }
  get renameState(): string {
    return this.renameSubmissions.find((entry: RenameSubmission) => entry.threadKey === this.draftKey(this.selected))?.status || '';
  }
  get renameNameError(): string {
    if (/[\u0000-\u001f\u007f]/.test(this.renameName)) return '会话名称不能包含换行或控制字符。';
    const name = this.renameName.trim();
    if (!name) return '请输入会话名称。';
    if (name.length > 200) return '会话名称最多 200 个字符。';
    return '';
  }
  get canSaveRename(): boolean {
    return !!this.renameScope && this.renameScope === this.chatScope && !this.renameNameError &&
      !this.renameState && !this.previewOnly && this.live && this.boot?.connection.connected === true &&
      this.snapshot?.thread.id === this.selected;
  }
  beginRename(): void {
    if (!this.chatScope || !this.snapshot || this.snapshot.thread.id !== this.selected) return;
    const submission = this.renameSubmissions.find((entry: RenameSubmission) => entry.threadKey === this.draftKey(this.selected));
    this.renameScope = this.chatScope;
    this.renameName = submission?.name || this.snapshot.thread.title;
    this.renameError = '';
  }
  private threadWithName(thread: ThreadSummary, name: string, preview: string = thread.preview): ThreadSummary {
    return { id: thread.id, title: name, preview: preview, cwd: thread.cwd,
      status: thread.status, activeTurnId: thread.activeTurnId, updatedAt: thread.updatedAt,
      lastActivityAt: thread.lastActivityAt, model: thread.model, source: thread.source,
      isSubagent: thread.isSubagent, canAcceptDirectInput: thread.canAcceptDirectInput };
  }
  private rememberThreadName(id: string, name: string, preview?: string, updatedAt?: number): void {
    const previous = this.threadNameUpdates.find((entry: ThreadNameUpdate) => entry.id === id);
    const revision = ++this.threadNameRevision;
    const update: ThreadNameUpdate = { id: id, name: name, revision: revision,
      preview: preview === undefined ? previous?.preview : preview,
      previewAt: preview === undefined ? previous?.previewAt : updatedAt,
      previewRevision: preview === undefined ? previous?.previewRevision : revision };
    this.threadNameUpdates = this.threadNameUpdates.filter((entry: ThreadNameUpdate) => entry.id !== id).concat([update]).slice(-500);
  }
  private rememberThreadPreview(thread: ThreadSummary): void {
    const previous = this.threadNameUpdates.find((entry: ThreadNameUpdate) => entry.id === thread.id);
    if (!previous) return;
    const update: ThreadNameUpdate = { id: thread.id, name: previous.name,
      revision: previous.revision, preview: thread.preview, previewAt: thread.updatedAt,
      previewRevision: ++this.threadNameRevision };
    // Ordinary HTTP rows must not evict the existing live rename protection.
    this.threadNameUpdates = this.threadNameUpdates.map((entry: ThreadNameUpdate) =>
      entry.id === thread.id ? update : entry);
  }
  private mergeThreadNames(incoming: ThreadSummary[], current: ThreadSummary[], startedAt: number): ThreadSummary[] {
    // Only updates observed after this HTTP read started can supersede its title.
    // Later fresh reads remain authoritative; the bounded record is cleared on target changes.
    const updates = this.threadNameUpdates.filter((entry: ThreadNameUpdate) => entry.revision > startedAt);
    const merged = incoming.map((thread: ThreadSummary): ThreadSummary => {
      const update = updates.find((entry: ThreadNameUpdate) => entry.id === thread.id);
      const latest = this.threadNameUpdates.find((entry: ThreadNameUpdate) => entry.id === thread.id);
      // A background preview event may have the same activity time as this list.
      // An unfilled HTTP row cannot clear it; a later activity or explicit event can.
      if (latest?.preview !== undefined && ((latest.previewRevision ?? 0) > startedAt ||
        (!thread.preview && thread.updatedAt <= (latest.previewAt ?? 0)))) {
        const name = update?.name ?? thread.title;
        return name === thread.title && latest.preview === thread.preview ? thread :
          this.threadWithName(thread, name, latest.preview);
      }
      this.rememberThreadPreview(thread);
      return update ? this.threadWithName(thread, update.name) : thread;
    });
    for (const thread of current) {
      if (updates.some((entry: ThreadNameUpdate) => entry.id === thread.id) &&
        !merged.some((entry: ThreadSummary) => entry.id === thread.id)) merged.push(thread);
    }
    return merged.sort((a: ThreadSummary, b: ThreadSummary) => b.updatedAt - a.updatedAt);
  }
  private applyRenamedTitle(id: string, name: string): void {
    this.rememberThreadName(id, name);
    this.threads = this.threads.map((thread: ThreadSummary): ThreadSummary =>
      thread.id === id ? this.threadWithName(thread, name) : thread).filter((thread: ThreadSummary) => this.matches(thread));
    for (const page of this.workspacePages) {
      page.threads = page.threads.map((thread: ThreadSummary): ThreadSummary =>
        thread.id === id ? this.threadWithName(thread, name) : thread);
    }
    this.workspacePages = this.workspacePages.slice();
    if (this.snapshot?.thread.id === id) {
      this.snapshot = applyEvent(this.snapshot, { type: 'thread.changed', thread: this.threadWithName(this.snapshot.thread, name) });
    }
  }
  async renameThread(): Promise<boolean> {
    const client = this.client;
    if (!client || !this.canSaveRename) return false;
    const threadId = this.selected;
    const name = this.renameName.trim();
    if (name === this.snapshot?.thread.title) return true;
    const revision = this.authVersion;
    const scope = this.renameScope;
    const submission: RenameSubmission = { threadKey: this.draftKey(threadId), name: name, status: 'sending' };
    this.renameSubmissions = this.renameSubmissions.concat([submission]);
    this.renameError = '';
    try {
      const params: RenameCommand = { threadId: threadId, name: name };
      const response = await client.command('thread.rename', JSON.stringify(params));
      let result: RenameReply;
      try { result = JSON.parse(response) as RenameReply; }
      catch { throw new LiveCommandError('名称修改结果尚未确认，请刷新核对。'); }
      if (!result || result.thread?.id !== threadId || typeof result.thread.title !== 'string' ||
        !result.thread.title.trim() || result.thread.title.length > 200 || /[\u0000-\u001f\u007f]/.test(result.thread.title)) {
        throw new LiveCommandError('名称修改结果尚未确认，请刷新核对。');
      }
      this.renameSubmissions = this.renameSubmissions.filter((entry: RenameSubmission) => entry !== submission);
      if (revision !== this.authVersion) return false;
      this.applyRenamedTitle(threadId, result.thread.title);
      return scope === this.chatScope && scope === this.renameScope;
    } catch (caught) {
      if (caught instanceof LiveCommandError) {
        submission.status = 'unknown';
        this.renameSubmissions = this.renameSubmissions.slice();
      } else this.renameSubmissions = this.renameSubmissions.filter((entry: RenameSubmission) => entry !== submission);
      if (revision === this.authVersion && scope === this.chatScope && scope === this.renameScope) {
        this.renameError = (caught as Error).message || '名称修改失败，请重试。';
        if (caught instanceof GatewayError && caught.status === 401) await this.fail(caught as Error);
      }
      return false;
    }
  }
  async refreshRenameOutcome(): Promise<boolean> {
    const api = this.api;
    const scope = this.renameScope;
    const revision = this.authVersion;
    const threadId = this.selected;
    const submission = this.renameSubmissions.find((entry: RenameSubmission) => entry.threadKey === this.draftKey(threadId));
    if (!api || !scope || scope !== this.chatScope || submission?.status !== 'unknown') return false;
    submission.status = 'checking';
    this.renameSubmissions = this.renameSubmissions.slice();
    this.renameError = '';
    try {
      // A metadata read does not resume a thread or replay an uncertain write.
      const current = await api.snapshot(threadId);
      if (current.thread.id !== threadId) throw new Error('返回的会话不匹配，请稍后重试。');
      if (revision !== this.authVersion || scope !== this.chatScope || scope !== this.renameScope) return false;
      const reconciled = this.tracker.reconcile(this.snapshot, current);
      this.applyRenamedTitle(threadId, reconciled.thread.title);
      this.renameSubmissions = this.renameSubmissions.filter((entry: RenameSubmission) => entry !== submission);
      if (reconciled.thread.title === submission.name && this.renameName.trim() === submission.name) return true;
      this.renameError = `当前名称为“${reconciled.thread.title}”，请核对后重新保存。`;
      return false;
    } catch (caught) {
      if (revision === this.authVersion && scope === this.chatScope && scope === this.renameScope) {
        this.renameError = (caught as Error).message || '名称核对失败，请重试。';
        if (caught instanceof GatewayError && caught.status === 401) await this.fail(caught as Error);
      }
      return false;
    } finally {
      if (submission.status === 'checking') submission.status = 'unknown';
      this.renameSubmissions = this.renameSubmissions.slice();
    }
  }
  get ignoredQuestionIds(): string[] {
    return this.questionDismissals.filter((entry: QuestionDismissal) => entry.threadId === this.selected)
      .map((entry: QuestionDismissal) => entry.questionId);
  }
  canIgnoreAsyncQuestion(itemId: string, questionId: string): boolean {
    const current = this.snapshot;
    if (this.screen !== 'chat' || !current || current.thread.id !== this.selected) return false;
    const item = current.items.find((entry: ConversationItem) => entry.id === itemId);
    return !!item && !this.asyncAnswerState(item) &&
      unansweredQuestions(item, current.items).some((question: InputQuestion) => question.id === questionId);
  }
  setAsyncQuestionIgnored(itemId: string, questionId: string, ignored: boolean): void {
    if (!this.activeServerId || !this.activeTargetId || !this.canIgnoreAsyncQuestion(itemId, questionId)) return;
    this.questionDismissals = setQuestionDismissed(this.questionDismissals, this.selected, questionId, ignored);
    const key = questionDismissalsKey(this.activeServerId, this.activeTargetId);
    const value = JSON.stringify(this.questionDismissals);
    const revision = this.authVersion;
    this.pinWriteTask = this.pinWriteTask.then(async () => {
      if (!this.browserPreferences) throw new Error('本地存储尚未准备好');
      await this.browserPreferences.put(key, value);
      await this.browserPreferences.flush();
    }).catch(() => {
      if (revision === this.authVersion) this.notice = '问题忽略设置已在本次浏览中生效，但未能保存到设备。';
    });
    this.onTimelineChanged();
  }
  ignoredAsyncQuestions(item: ConversationItem): InputQuestion[] {
    return unansweredQuestions(item, this.snapshot?.items || []).filter((question: InputQuestion) =>
      isQuestionDismissed(this.questionDismissals, this.selected, question.id));
  }
  get pendingAsyncQuestions(): PendingAsyncQuestion[] {
    const current = this.snapshot;
    if (this.screen !== 'chat' || !current || current.thread.id !== this.selected) return [];
    const pending: PendingAsyncQuestion[] = [];
    for (const item of current.items) {
      if (!item.questions?.length) continue;
      const state = this.asyncAnswerState(item);
      for (const question of unansweredQuestions(item, current.items, this.ignoredQuestionIds)) {
        pending.push({ itemId: item.id, questionId: question.id, question: question.question,
          state: state === 'sending' ? '提交中' : state === 'sent' || state === 'unknown' ? '待确认' : '待回答' });
      }
    }
    return pending;
  }
  get pendingRequests(): PendingRequest[] {
    const current = this.snapshot;
    return this.screen === 'chat' && current?.thread.id === this.selected ? current.pendingRequests : [];
  }
  get pendingApprovals(): PendingRequest[] {
    return this.pendingRequests.filter((request: PendingRequest) => request.kind !== 'userInput');
  }
  get usageDetails(): UsageDetailSection[] {
    const metadata = this.screen === 'chat' && this.snapshot?.thread.id === this.selected ? this.snapshot.metadata : undefined;
    return sessionUsage(metadata, this.live && this.boot?.connection.connected === true, Date.now(), this.currentPermissionOptions?.profiles || []);
  }
  get currentPermissionOptions(): PermissionOptions | undefined {
    return this.chatScope && this.permissionOptionsScope === this.chatScope ? this.permissionOptions : undefined;
  }
  get currentPermissionProfile(): string {
    return this.screen === 'chat' && this.snapshot?.thread.id === this.selected ?
      this.snapshot.metadata?.permissions?.permissionProfile?.id || '' : '';
  }
  get permissionChangeState(): string {
    const key = this.draftKey(this.selected);
    return this.permissionSubmissions.find((entry: PermissionSubmission) => entry.threadKey === key)?.status || '';
  }
  get permissionDisabledReason(): string {
    if (this.screen !== 'chat' || !this.snapshot || this.snapshot.thread.id !== this.selected) return '请先打开并同步会话。';
    if (this.permissionChangeState === 'unknown') return '上次权限变更结果待确认，请刷新核对当前权限后点击“我已核对”。';
    if (this.permissionChangeState === 'sending') return '正在应用权限模式…';
    if (this.outcomeUnknown) return '上次操作结果待确认，请先同步并核对会话。';
    if (this.readOnly) return '只读会话无法切换权限模式。';
    if (!this.ready) return '请等待实时连接和会话同步恢复。';
    if (this.snapshot.thread.status !== 'idle') return '任务结束并恢复空闲后，才能切换权限模式。';
    if (this.busy || this.sending || this.retryingWrite) return '请等待当前操作完成。';
    if (this.permissionOptionsLoading) return '正在读取可用权限模式…';
    const options = this.currentPermissionOptions;
    if (!options) return '尚未读取可用权限模式。';
    if (options.status !== 'ready' || !options.profiles.length) return options.message || '当前后端未提供可切换的权限模式。';
    return '';
  }
  async loadPermissionOptions(): Promise<void> {
    const api = this.api;
    const scope = this.chatScope;
    const id = this.selected;
    if (!api || !scope) return;
    const revision = this.authVersion;
    const version = ++this.permissionOptionsVersion;
    if (this.permissionOptionsScope !== scope) this.permissionOptions = undefined;
    this.permissionOptionsScope = scope;
    this.permissionOptionsLoading = true;
    try {
      const options = await api.permissionOptions(id);
      if (revision === this.authVersion && version === this.permissionOptionsVersion && scope === this.chatScope && api === this.api) this.permissionOptions = options;
    } catch {
      if (revision === this.authVersion && version === this.permissionOptionsVersion && scope === this.chatScope && api === this.api) {
        this.permissionOptions = { status: 'unavailable', profiles: [], message: '无法读取可用权限模式，请稍后刷新。' };
      }
    } finally {
      if (revision === this.authVersion && version === this.permissionOptionsVersion && scope === this.chatScope && api === this.api) this.permissionOptionsLoading = false;
    }
  }
  async setPermissionProfile(profileId: string): Promise<void> {
    const client = this.client;
    const options = this.currentPermissionOptions;
    if (!client || this.permissionDisabledReason || !profileId || profileId === this.currentPermissionProfile ||
      !options?.profiles.some((profile: PermissionProfileOption) => profile.id === profileId)) return;
    const threadId = this.selected;
    const revision = this.authVersion;
    const selection = this.selectionVersion;
    const submission: PermissionSubmission = { threadKey: this.draftKey(threadId), status: 'sending' };
    this.permissionSubmissions = this.permissionSubmissions.concat([submission]);
    this.busy = true;
    this.error = '';
    try {
      const params: PermissionCommand = { threadId: threadId, profileId: profileId };
      const response = await client.command('thread.permissions.update', JSON.stringify(params));
      let result: PermissionUpdateReply;
      try { result = JSON.parse(response) as PermissionUpdateReply; }
      catch { throw new LiveCommandError('权限变更响应无效，结果尚未确认，请刷新后核对。'); }
      if (!result || result.metadata?.permissions?.permissionProfile?.id !== profileId) {
        throw new LiveCommandError('权限变更结果尚未确认，请刷新后核对。');
      }
      this.permissionSubmissions = this.permissionSubmissions.filter((entry: PermissionSubmission) => entry !== submission);
      if (revision !== this.authVersion || selection !== this.selectionVersion || this.selected !== threadId || !this.snapshot) return;
      const current = this.snapshot.metadata;
      const confirmed = result.metadata;
      if (current?.tokenUsage && (!confirmed.tokenUsage || current.tokenUsage.updatedAt > confirmed.tokenUsage.updatedAt)) confirmed.tokenUsage = current.tokenUsage;
      if (current?.permissions && (!confirmed.permissions || current.permissions.updatedAt > confirmed.permissions.updatedAt)) confirmed.permissions = current.permissions;
      this.snapshot = applyEvent(this.snapshot, { type: 'thread.metadata.updated', threadId: threadId, metadata: confirmed });
      void this.loadPermissionOptions();
    } catch (caught) {
      if (caught instanceof LiveCommandError) {
        submission.status = 'unknown';
        this.permissionSubmissions = this.permissionSubmissions.slice();
        this.commandNotices.set(submission.threadKey, this.permissionUnknownNotice);
        if (revision === this.authVersion && selection === this.selectionVersion && this.selected === threadId) {
          this.outcomeUnknown = true;
          this.notice = this.commandNotices.get(submission.threadKey) || '';
        }
      } else this.permissionSubmissions = this.permissionSubmissions.filter((entry: PermissionSubmission) => entry !== submission);
      if (revision === this.authVersion && selection === this.selectionVersion && this.selected === threadId) await this.fail(caught as Error);
    } finally { if (revision === this.authVersion) this.busy = false; }
  }
  confirmPermissionOutcome(): void {
    const key = this.draftKey(this.selected);
    this.permissionSubmissions = this.permissionSubmissions.filter((entry: PermissionSubmission) => entry.threadKey !== key || entry.status !== 'unknown');
    if (this.commandNotices.get(key) === this.permissionUnknownNotice) this.commandNotices.delete(key);
    this.outcomeUnknown = this.commandNotices.has(key) ||
      this.asyncAnswers.some((entry: AsyncAnswerSubmission) => entry.threadKey === key && entry.status === 'unknown') ||
      this.requestSubmissions.some((entry: RequestSubmission) => entry.threadKey === key && entry.status === 'unknown');
    if (this.notice === this.permissionUnknownNotice) this.notice = '';
    this.error = '';
  }
  get pendingActionCount(): number { return this.pendingAsyncQuestions.length + this.pendingRequests.length; }
  get pendingActionLabel(): string {
    const approvals = this.pendingRequests.filter((request: PendingRequest) => request.kind !== 'userInput').length;
    const questions = this.pendingAsyncQuestions.length + this.pendingRequests.length - approvals;
    const parts: string[] = [];
    if (approvals) parts.push(`${approvals} 个批准请求`);
    if (questions) parts.push(`${questions} 个问题`);
    return `${parts.join(' · ')}待处理`;
  }
  get weeklyQuotaView(): WeeklyQuotaView {
    const model = this.settings.model || this.snapshot?.thread.model ||
      this.models.find((entry: ModelOption) => !!entry.isDefault)?.id || '';
    return weeklyQuota(this.rateLimits, model, this.live && this.boot?.connection.connected === true);
  }
  get resetCreditsView(): ResetCreditsView {
    return resetCreditsView(this.rateLimits, this.live && this.boot?.connection.connected === true);
  }
  async refreshRateLimits(): Promise<void> {
    const api = this.api;
    if (!api || this.rateLimitsLoading || !this.foregroundActive) return;
    clearTimeout(this.quotaTimer);
    const revision = this.authVersion;
    const version = this.quotaVersion;
    this.rateLimitsLoading = true;
    try {
      const limits = await api.rateLimits();
      if (revision === this.authVersion && version === this.quotaVersion) this.rateLimits = limits;
    } catch (caught) {
      if (revision === this.authVersion && version === this.quotaVersion) {
        this.rateLimits = { status: 'unavailable', buckets: [], message: '暂时无法读取周额度，请稍后刷新。' };
      }
    } finally {
      if (revision === this.authVersion) {
        this.rateLimitsLoading = false;
        if (this.foregroundActive) this.quotaTimer = setTimeout(() => {
          this.quotaTimer = -1;
          void this.refreshRateLimits();
        }, 60000);
      }
    }
  }
  get syncView(): SyncView {
    return describeSync({ live: this.live, backendConnected: this.boot?.connection.connected === true,
      syncing: this.syncing, hasSnapshot: this.snapshot !== undefined, historyOnly: this.historyOnly || this.previewOnly,
      writerReadOnly: this.writerReadOnly, syncFailed: this.syncFailed, outcomeUnknown: this.outcomeUnknown || this.creationOutcomeUnknown,
      lastSyncedAt: this.lastSyncedAt || undefined });
  }
  private deliveryThreadKey(threadId: string): string {
    return JSON.stringify([this.authVersion, this.draftKey(threadId)]);
  }
  get deliveryOutcomePending(): boolean {
    if (!this.selected) return false;
    return this.messageDeliveries.hasUnknown(this.deliveryThreadKey(this.selected));
  }
  private reconcileDeliveryOutcomes(): void {
    const current = this.snapshot;
    if (!current || this.screen !== 'chat' || current.thread.id !== this.selected || this.previewOnly || this.historyOnly || current.cache) return;
    const threadKey = this.deliveryThreadKey(this.selected);
    this.messageDeliveries.reconcile(threadKey, current.items);
    const commandKey = this.draftKey(this.selected);
    if (this.deliveryOutcomePending) {
      this.commandNotices.set(commandKey, this.deliveryUnknownNotice);
      this.outcomeUnknown = true;
      this.notice = this.deliveryUnknownNotice;
    } else if (this.commandNotices.get(commandKey) === this.deliveryUnknownNotice) {
      this.commandNotices.delete(commandKey);
      this.outcomeUnknown = this.asyncAnswers.some((entry: AsyncAnswerSubmission) => entry.threadKey === commandKey && entry.status === 'unknown') ||
        this.requestSubmissions.some((entry: RequestSubmission) => entry.threadKey === commandKey && entry.status === 'unknown') ||
        this.permissionSubmissions.some((entry: PermissionSubmission) => entry.threadKey === commandKey && entry.status === 'unknown');
      if (this.notice === this.deliveryUnknownNotice) this.notice = '';
    }
  }
  confirmOutcome(): void {
    if (this.selected) {
      this.messageDeliveries.confirmUnknown(this.deliveryThreadKey(this.selected));
      const key = this.draftKey(this.selected);
      this.commandNotices.delete(key);
      this.asyncAnswers = this.asyncAnswers.filter((entry: AsyncAnswerSubmission) => entry.threadKey !== key || entry.status !== 'unknown');
      this.requestSubmissions = this.requestSubmissions.filter((entry: RequestSubmission) => entry.threadKey !== key || entry.status !== 'unknown');
      this.permissionSubmissions = this.permissionSubmissions.filter((entry: PermissionSubmission) => entry.threadKey !== key || entry.status !== 'unknown');
    }
    this.outcomeUnknown = false;
    this.creationOutcomeUnknown = false;
    this.error = '';
    this.notice = '';
  }
  confirmCreationOutcome(): void {
    this.creationOutcomeUnknown = false;
    this.error = '';
  }
  async exportDiagnostics(): Promise<string> {
    const clientReport = diagnosticLog.export('harmony');
    const api = this.api;
    let gateway = 'null';
    try { if (api) gateway = sanitizeDiagnosticReport(await api.diagnostics(), 'gateway'); }
    catch { /* The client report remains available while the gateway is offline. */ }
    return `{"version":1,"client":${clientReport},"gateway":${gateway}}`;
  }
  get hasSavedConnection(): boolean { return !!this.api?.cookie; }
  get projects(): Project[] { return this.boot?.projects || []; }
  get targetTitle(): string {
    const server = this.servers.find((item: ServerEntry) => item.profile.id === this.activeServerId);
    return server?.targets.find((item: TargetSummary) => item.id === this.activeTargetId)?.name || this.activeTargetId || '本机';
  }
  get contextTitle(): string {
    const server = this.servers.find((item: ServerEntry) => item.profile.id === this.activeServerId);
    const target = server?.targets.find((item: TargetSummary) => item.id === this.activeTargetId);
    return `${server?.profile.name || this.api?.origin || ''} · ${target?.name || this.activeTargetId || '本机'}`;
  }

  async initialize(context: common.UIAbilityContext): Promise<void> {
    if (this.context) return;
    this.context = context;
    context.eventHub.on('codex:foreground', this.foreground);
    context.eventHub.on('codex:background', this.background);
    context.eventHub.on('codex:notification', this.notificationLaunch);
    this.notifications.onChange = () => this.updateNotificationState();
    try {
      void this.cleanupOrphanedImageCache(context.cacheDir);
      await this.notifications.initialize(context);
      this.localCache = new ConversationCacheStore(context.filesDir, this.snapshotCache, this.catalogCache);
      await this.localCache.restore();
      this.drafts = await preferences.getPreferences(context, 'codex_phone_drafts');
      try { this.browserPreferences = await preferences.getPreferences(context, 'codex_phone_browser'); }
      catch { this.notice = '无法读取路径排序设置，会话仍可正常使用。'; }
      this.servers = (await this.vault.list()).map((profile: ServerProfile) => new ServerEntry(profile));
      this.screen = this.servers.length > 0 ? 'servers' : 'pair';
      this.checked = true;
      await this.refreshOverview();
      await this.openNotification();
    } catch (caught) { await this.fail(caught as Error); }
    finally { this.checked = true; }
  }

  dispose(): void {
    this.invalidateForegroundReads();
    this.flushPendingDeltas();
    this.rememberSnapshot();
    void this.localCache?.flush();
    clearTimeout(this.historySaveTimer);
    this.historySaveTimer = -1;
    this.workspaceReads.clear();
    this.workspaceRefreshPending.clear();
    this.workspaceVisibility.clear();
    void this.flushDraft();
    this.context?.eventHub.off('codex:foreground', this.foreground);
    this.context?.eventHub.off('codex:background', this.background);
    this.context?.eventHub.off('codex:notification', this.notificationLaunch);
    this.notifications.onChange = () => {};
    this.notificationNavigation++;
    this.client?.close();
    this.foregroundActive = false;
    this.catalogVersion++;
    clearTimeout(this.overviewTimer);
    clearTimeout(this.quotaTimer);
    clearTimeout(this.visibilityTimer);
    clearTimeout(this.searchTimer);
    clearTimeout(this.workspaceTimer);
    this.listVersion++;
    this.authVersion++;
  }

  onForeground(): void {
    const resumed = !this.foregroundActive;
    this.foregroundActive = true;
    this.clearVisibleThreadNotifications();
    void this.notifications.refreshPermission();
    void this.openNotification();
    this.startVisibilityClock();
    if (this.screen === 'servers') {
      if (this.checked) void this.refreshOverview();
      return;
    }
    // Ability and page lifecycle callbacks can both announce the same resume.
    if (!resumed || !this.api || this.screen === 'pair') return;
    void this.resumeForeground(this.api, this.authVersion, this.foregroundVersion);
  }

  private invalidateForegroundReads(): void {
    this.stopHistoryPrefetch();
    this.foregroundVersion++;
    this.foregroundRecoveryVersion = -1;
    this.foregroundRecoveryError = undefined;
    this.syncGeneration++;
    this.listVersion++;
    this.listBusy = false;
    this.refreshTask = undefined;
    this.refreshAgain = false;
    this.refreshListScope = '';
    clearTimeout(this.searchTimer);
    clearTimeout(this.workspaceTimer);
    this.workspaceTimer = -1;
    clearTimeout(this.foregroundRetryTimer);
    this.foregroundRetryTimer = -1;
    const resolve = this.foregroundRetryResolve;
    this.foregroundRetryResolve = undefined;
    resolve?.();
  }

  private async resumeForeground(api: GatewayApi, revision: number, version: number): Promise<void> {
    const current = (): boolean => this.foregroundActive && version === this.foregroundVersion &&
      revision === this.authVersion && api === this.api && this.screen !== 'servers' && this.screen !== 'pair';
    // A socket retained by NetworkKit can be stale even when no close event was
    // delivered in the background. Retire it; pending writes remain uncertain.
    const previous = this.client;
    this.client = undefined;
    this.live = false;
    previous?.close();
    if (this.error === this.syncError) this.error = '';
    this.syncError = '';
    this.syncFailed = false;
    this.foregroundRecoveryVersion = version;
    if (this.screen === 'chat') this.syncing = true;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!current()) return;
      this.foregroundRecoveryError = undefined;
      try {
        // Allow Wi-Fi/VPN to resume before starting catalogs and subscriptions.
        const boot = await api.bootstrap(5000, false);
        if (!current()) return;
        this.boot = { device: boot.device, capabilities: boot.capabilities, connection: boot.connection,
          projects: this.boot?.projects || boot.projects,
          projectsWarning: this.boot ? this.boot.projectsWarning : boot.projectsWarning };
        const client = this.client as NativeLiveClient | undefined;
        if (client) client.connect();
        else this.connectLive(api, revision);
        await this.refresh(this.boot);
        // A socket opening during the history fallback can queue its fresh
        // snapshot. Finish that pass before deciding whether recovery failed.
        while (current() && this.refreshTask) await this.refreshTask;
        if (!current()) return;
        const recoveryError = this.foregroundRecoveryError as Error | undefined;
        if (recoveryError) throw recoveryError;
        this.foregroundRecoveryVersion = -1;
        return;
      } catch (caught) {
        const error = caught as Error;
        if (revision === this.authVersion && api === this.api && error instanceof GatewayError && error.status === 401) {
          await this.fail(error as Error);
          return;
        }
        if (!current()) return;
        if (!(error instanceof GatewayError) || error.status !== 0 || attempt === 2) {
          this.foregroundRecoveryVersion = -1;
          this.foregroundRecoveryError = undefined;
          this.syncing = false;
          this.syncFailed = true;
          this.syncError = error.message;
          await this.fail(error as Error);
          return;
        }
        await new Promise<void>((resolve) => {
          this.foregroundRetryResolve = resolve;
          this.foregroundRetryTimer = setTimeout(() => {
            this.foregroundRetryTimer = -1;
            this.foregroundRetryResolve = undefined;
            resolve();
          }, (attempt + 1) * 500);
        });
      }
    }
  }

  private deferForegroundNetworkFailure(error: Error): boolean {
    if (!this.foregroundActive || this.foregroundRecoveryVersion !== this.foregroundVersion ||
      !(error instanceof GatewayError) || error.status !== 0) return false;
    this.foregroundRecoveryError = error as Error;
    this.syncFailed = false;
    if (this.screen === 'chat') this.syncing = true;
    return true;
  }

  editServer(id: string = ''): void {
    clearTimeout(this.overviewTimer);
    this.formVersion++;
    const profile = this.servers.find((item: ServerEntry) => item.profile.id === id)?.profile;
    this.editingServerId = id;
    this.serverName = profile?.name || '';
    this.endpoint = profile?.origin || '';
    this.deviceName = profile?.deviceName || this.deviceName;
    this.pairToken = '';
    this.error = '';
    this.screen = 'pair';
  }

  async saveServer(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const form = this.formVersion;
    try {
      const origin = parseConnectionInput(this.endpoint).origin;
      const previous = this.servers.find((entry: ServerEntry) => entry.profile.id === this.editingServerId)?.profile;
      if (this.servers.some((entry: ServerEntry) => entry.profile.origin === origin && entry.profile.id !== this.editingServerId)) {
        throw new Error('这个 Server 地址已经保存，请编辑已有连接。');
      }
      const sameOrigin = previous?.origin === origin;
      if (previous && !sameOrigin) throw new Error('更换地址请填写新地址的配对凭据，并点击“配对并保存”；配对成功前保留原连接。');
      const profile = new ServerProfile(sameOrigin ? previous!.id : util.generateRandomUUID(true), origin,
        sameOrigin ? previous!.cookie : '', this.deviceName, this.serverName, sameOrigin ? previous!.lastTargetId : 'local');
      await this.vault.saveProfile(profile);
      if (form !== this.formVersion) return;
      await this.replaceProfile(profile, previous);
      await this.showServers();
    } catch (caught) { if (form === this.formVersion) this.error = (caught as Error).message; }
    finally { if (form === this.formVersion) this.busy = false; }
  }

  private async replaceProfile(profile: ServerProfile, previous?: ServerProfile): Promise<void> {
    if (previous && previous.id !== profile.id) await this.vault.remove(previous.id);
    this.catalogVersion++;
    const existing = this.servers.find((entry: ServerEntry) => entry.profile.id === profile.id);
    if (existing) {
      existing.profile = profile;
      existing.error = '';
      this.servers = this.servers.slice();
    } else {
      this.servers = this.servers.filter((entry: ServerEntry) => entry.profile.id !== previous?.id).concat([new ServerEntry(profile)]);
    }
  }

  async removeServer(id: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.vault.remove(id);
      this.catalogVersion++;
      this.servers = this.servers.filter((entry: ServerEntry) => entry.profile.id !== id);
      if (this.activeServerId === id) await this.leaveContext();
      await this.clearServerCache(id);
      this.screen = 'servers';
    } catch (caught) { this.error = (caught as Error).message; }
    finally { this.busy = false; }
  }

  async pair(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.notice = '';
    const form = this.formVersion;
    try {
      const input = parseConnectionInput(this.pairToken.trim().startsWith('http') ? this.pairToken.trim() : this.endpoint);
      const token = input.token || this.pairToken.trim();
      const name = this.serverName;
      const deviceName = this.deviceName;
      const previous = this.servers.find((entry: ServerEntry) => entry.profile.id === this.editingServerId)?.profile;
      const duplicate = this.servers.find((entry: ServerEntry) => entry.profile.origin === input.origin && entry.profile.id !== previous?.id);
      if (duplicate && previous) throw new Error('这个 Server 地址已经保存，请编辑已有连接。');
      const saved = await this.vault.loadOrigin(input.origin);
      const api = new GatewayApi(input.origin, saved?.cookie || '');
      const clientKey = await this.vault.clientKey();
      if (form !== this.formVersion) return;
      const device = await api.pair(token, deviceName, clientKey);
      if (form !== this.formVersion) return;
      const existing = previous?.origin === input.origin ? previous : duplicate?.profile;
      const profile = new ServerProfile(existing?.id || util.generateRandomUUID(true), api.origin, api.cookie,
        device.name, name || existing?.name || api.origin, existing?.lastTargetId || 'local');
      await this.vault.saveProfile(profile);
      if (form !== this.formVersion) return;
      this.endpoint = api.origin;
      this.pairToken = '';
      await this.replaceProfile(profile, previous);
      await this.showServers();
      await this.clearServerCache(profile.id);
      if (previous && previous.id !== profile.id) await this.clearServerCache(previous.id);
    } catch (caught) { if (form === this.formVersion) this.error = (caught as Error).message; }
    finally { if (form === this.formVersion) this.busy = false; }
  }

  async refreshOverview(): Promise<void> {
    if (!this.foregroundActive || this.screen !== 'servers') return;
    if (this.overviewTask) return this.overviewTask;
    clearTimeout(this.overviewTimer);
    const version = this.catalogVersion;
    const entries = this.servers.slice();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < entries.length && this.foregroundActive && this.screen === 'servers' && version === this.catalogVersion) {
        const entry = entries[next++];
        await this.probeServer(entry, version);
      }
    };
    const task = Promise.all([worker(), worker(), worker(), worker()]).then(() => {});
    this.overviewTask = task;
    try { await task; }
    finally {
      if (this.overviewTask === task) {
        this.overviewTask = undefined;
        if (this.foregroundActive && this.screen === 'servers') this.overviewTimer = setTimeout(() => { void this.refreshOverview(); }, version === this.catalogVersion ? 10000 : 0);
      }
    }
  }

  private async probeServer(entry: ServerEntry, version: number): Promise<void> {
    if (!entry.profile.cookie) { entry.error = '需要配对'; return; }
    entry.loading = true;
    const api = new GatewayApi(entry.profile.origin, entry.profile.cookie);
    try {
      let targets: TargetSummary[];
      let legacy = false;
      try { targets = (await api.targets()).data; }
      catch (caught) {
        if (!(caught instanceof GatewayError) || caught.status !== 404) throw caught as Error;
        const boot = await api.bootstrap(5000, false);
        targets = [{ id: 'local', name: '本机', kind: 'local', connection: boot.connection, capabilities: boot.capabilities }];
        legacy = true;
      }
      if (!Array.isArray(targets)) throw new Error('Server 机器列表格式无效。');
      if (version !== this.catalogVersion || !this.servers.includes(entry)) return;
      entry.updateTargets(targets);
      entry.legacy = legacy;
      entry.error = '';
      entry.checkedAt = Date.now();
    } catch (caught) {
      if (version !== this.catalogVersion || !this.servers.includes(entry)) return;
      entry.error = (caught as Error).message;
      if (caught instanceof GatewayError && caught.status === 401) {
        const profile = entry.profile;
        await this.clearServerCache(profile.id);
        try { await this.vault.clear(profile.origin, api.cookie); }
        catch (failure) { entry.error = (failure as Error).message; return; }
        if (version !== this.catalogVersion || !this.servers.includes(entry)) return;
        entry.profile = new ServerProfile(profile.id, profile.origin, '', profile.deviceName, profile.name, profile.lastTargetId, profile.updatedAt);
        entry.error = '登录已失效，请重新配对';
      }
    } finally {
      if (version === this.catalogVersion && this.servers.includes(entry)) { entry.loading = false; }
    }
  }

  async chooseTarget(serverId: string, targetId: string, initialThreadId: string = '', notificationVersion: number = 0): Promise<void> {
    const switching = ++this.switchVersion;
    clearTimeout(this.overviewTimer);
    const entry = this.servers.find((item: ServerEntry) => item.profile.id === serverId);
    if (!entry || !entry.targets.some((target: TargetSummary) => target.id === targetId)) return;
    if (!entry.profile.cookie) { this.editServer(serverId); return; }
    await this.leaveContext();
    if (switching !== this.switchVersion || !this.servers.includes(entry)) return;
    this.activeServerId = serverId;
    this.activeTargetId = targetId;
    this.endpoint = entry.profile.origin;
    this.screen = 'threads';
    const modeVersion = this.browserModeVersion;
    const readKey = threadReadKey(serverId, targetId);
    const firstReadAt = Date.now();
    const api = new GatewayApi(entry.profile.origin, entry.profile.cookie, targetId, entry.legacy);
    const revision = this.authVersion;
    try {
      let rawPins: preferences.ValueType = '[]';
      let rawVisibility: preferences.ValueType = '[]';
      let rawDismissals: preferences.ValueType = '[]';
      let rawMode: preferences.ValueType = 'workspaces';
      let rawReadState: preferences.ValueType = '';
      let readStateLoaded = false;
      try {
        await this.pinWriteTask;
        const prefs = this.browserPreferences;
        if (prefs) {
          let readFailed = false;
          const readPreference = async (key: string, fallback: string): Promise<preferences.ValueType> => {
            try { return await prefs.get(key, fallback); }
            catch { readFailed = true; return fallback; }
          };
          const saved: preferences.ValueType[] = await Promise.all([
            readPreference(workspacePinsKey(serverId, targetId), '[]'),
            readPreference(threadVisibilityKey(serverId, targetId), '[]'),
            readPreference(questionDismissalsKey(serverId, targetId), '[]'),
            readPreference(this.browserModeKey(serverId, targetId), 'workspaces'),
            prefs.get(readKey, '').then((value: preferences.ValueType): preferences.ValueType => {
              readStateLoaded = true;
              return value;
            }).catch((): preferences.ValueType => { readFailed = true; return ''; })
          ]);
          rawPins = saved[0];
          rawVisibility = saved[1];
          rawDismissals = saved[2];
          rawMode = saved[3];
          rawReadState = saved[4];
          if (readFailed && switching === this.switchVersion) this.notice = '无法读取部分列表偏好设置，会话仍可正常使用。';
        }
      } catch {
        if (switching === this.switchVersion) this.notice = '无法读取列表偏好设置，会话仍可正常使用。';
      }
      if (switching !== this.switchVersion) return;
      if (modeVersion === this.browserModeVersion) this.mode = rawMode === 'all' ? 'all' : 'workspaces';
      this.workspacePins = parseWorkspacePins(typeof rawPins === 'string' ? rawPins : '[]');
      this.threadVisibility = parseThreadVisibility(typeof rawVisibility === 'string' ? rawVisibility : '[]');
      this.questionDismissals = parseQuestionDismissals(typeof rawDismissals === 'string' ? rawDismissals : '[]');
      const cachedReadState = this.threadReadMemory.get(readKey);
      const storedReadState = readStateLoaded && typeof rawReadState === 'string' ?
        (rawReadState === '' ? { baselineAt: firstReadAt, read: [] } as ThreadReadState : parseThreadReadState(rawReadState)) : undefined;
      this.threadReadState = storedReadState ?
        (cachedReadState ? mergeThreadReadStates(storedReadState, cachedReadState) : storedReadState) : cachedReadState;
      this.threadReadWritable = storedReadState !== undefined;
      this.threadReadIndex = new Map();
      this.threadReadState?.read.forEach((checkpoint: ThreadReadCheckpoint) => this.threadReadIndex.set(checkpoint.id, checkpoint.activityAt));
      if (this.threadReadState) {
        this.threadReadMemory.set(readKey, this.threadReadState);
        if (this.threadReadWritable && JSON.stringify(this.threadReadState) !== rawReadState)
          this.saveThreadReadState(readKey, this.threadReadState);
      }
      if (initialThreadId && notificationVersion !== this.notificationNavigation) return;
      this.api = api;
      this.restoreListCache();
      await this.activate(api, initialThreadId, notificationVersion);
      if (this.api === api && switching === this.switchVersion) {
        const profile = entry.profile;
        const updated = new ServerProfile(profile.id, profile.origin, profile.cookie, profile.deviceName, profile.name, targetId);
        try { await this.vault.saveProfile(updated); }
        catch (caught) { if (this.api === api) this.notice = (caught as Error).message; }
        if (this.api === api && this.servers.includes(entry)) entry.profile = updated;
      }
    }
    catch (caught) { if (this.api === api && revision + 1 === this.authVersion) await this.fail(caught as Error); }
  }

  async showServers(): Promise<void> {
    const switching = ++this.switchVersion;
    this.formVersion++;
    await this.leaveContext();
    if (switching !== this.switchVersion) return;
    this.screen = 'servers';
    this.busy = false;
    void this.refreshOverview();
  }

  back(): void {
    if (this.screen === 'servers') return;
    if (this.screen === 'pair' || (this.screen === 'threads' && this.workspace === null)) { void this.showServers(); return; }
    if (this.screen === 'threads') { this.selectWorkspace(null); return; }
    this.backToThreads();
  }

  private async activate(api: GatewayApi, initialThreadId: string = '', notificationVersion: number = 0): Promise<void> {
    this.stopHistoryPrefetch();
    this.startVisibilityClock();
    this.authVersion++;
    this.client?.close();
    this.api = api;
    const revision = this.authVersion;
    const boot = await api.bootstrap(60000, false);
    if (revision !== this.authVersion) return;
    await this.identifyClient(api, boot, revision);
    if (revision !== this.authVersion) return;
    if (initialThreadId && notificationVersion !== this.notificationNavigation) return;
    this.boot = boot;
    this.deviceName = boot.device.name;
    this.newProject = boot.projects[0]?.id || '';
    if (this.screen !== 'chat') this.screen = 'threads';
    this.tracker.reset();
    this.connectLive(api, revision);
    if (initialThreadId) {
      // A notification already identifies its conversation. Do not wait for
      // unrelated directories or model options before opening that conversation.
      void this.refreshRateLimits();
      void this.loadModels(api, revision);
      await this.chooseThread(initialThreadId);
      return;
    }
    if (this.screen === 'chat' && this.selected) {
      void this.refreshRateLimits();
      void this.loadModels(api, revision);
      if (boot.connection.connected) await this.syncSnapshot();
      return;
    }
    if (boot.connection.connected) await this.refresh(boot);
  }

  private async loadModels(api: GatewayApi, revision: number): Promise<void> {
    const foreground = this.foregroundVersion;
    const screen = this.screen;
    const selection = this.selectionVersion;
    try {
      const models = await api.models();
      if (revision === this.authVersion && api === this.api && foreground === this.foregroundVersion) this.models = models.data;
    } catch (caught) {
      if (revision !== this.authVersion || api !== this.api) return;
      const unauthorized = caught instanceof GatewayError && caught.status === 401;
      // Optional model metadata must not turn a healthy conversation into a global error.
      if (unauthorized || (foreground === this.foregroundVersion && this.foregroundActive &&
        screen !== 'chat' && screen === this.screen && selection === this.selectionVersion))
        await this.fail(caught as Error);
    }
  }

  private async identifyClient(api: GatewayApi, boot: Bootstrap, revision: number): Promise<void> {
    if (this.identifiedApi === api) return;
    try {
      const clientKey = await this.vault.clientKey();
      if (revision !== this.authVersion) return;
      const device = await api.identify(clientKey);
      if (revision !== this.authVersion) return;
      boot.device = device;
      this.identifiedApi = api;
      this.notice = this.notice.replace(this.identityWarning, '').trim();
    } catch (caught) {
      if (revision !== this.authVersion) return;
      if (caught instanceof GatewayError && caught.status === 404) {
        this.identifiedApi = api;
        return;
      }
      // Bootstrap has already authenticated this cookie. An identity migration
      // error must not erase it or turn a working legacy login into a logout.
      if (!this.notice.includes(this.identityWarning)) {
        this.notice = [this.notice, this.identityWarning].filter((value: string) => !!value).join('\n');
      }
    }
  }

  private connectLive(api: GatewayApi, revision: number): void {
    let initialResync = true;
    const handlers: LiveHandlers = {
      status: (connected: boolean) => {
        if (revision !== this.authVersion) return;
        if (this.live !== connected) this.syncGeneration++;
        this.live = connected;
        if (!connected) this.stopHistoryPrefetch();
        if (this.screen === 'chat' && this.selected) this.syncing = connected;
      },
      event: (envelope: EventEnvelope) => { if (revision === this.authVersion) this.receive(envelope); },
      resync: () => {
        if (revision !== this.authVersion) return;
        this.syncGeneration++;
        const initial = initialResync;
        initialResync = false;
        // The first socket open can share the list already being loaded. A later
        // reconnect or a chat resync must still queue its own recovery pass.
        if (initial && this.sharingListRefresh()) return;
        void this.refresh();
      },
      unauthorized: () => { if (revision === this.authVersion) void this.expired(); }
    };
    this.client = new NativeLiveClient(api, handlers);
    this.client.connect();
  }

  private listScope(): string {
    return JSON.stringify([this.authVersion, this.mode, this.workspace, this.search.trim().slice(0, 200)]);
  }

  private sharingListRefresh(): boolean {
    return this.screen === 'threads' && this.listBusy && !!this.refreshTask && this.refreshListScope === this.listScope();
  }

  async refresh(authenticatedBoot?: Bootstrap): Promise<void> {
    if (!this.foregroundActive) return;
    if (!this.api || this.screen === 'servers') { await this.refreshOverview(); return; }
    if (this.refreshTask) { this.refreshAgain = true; return this.refreshTask; }
    const revision = this.authVersion;
    this.refreshListScope = this.screen === 'threads' ? this.listScope() : '';
    const task = this.refreshNow(revision, authenticatedBoot);
    this.refreshTask = task;
    try { await task; }
    finally {
      if (this.refreshTask === task) {
        this.refreshTask = undefined;
        this.refreshListScope = '';
        if (this.refreshAgain && revision === this.authVersion) {
          this.refreshAgain = false;
          void this.refresh();
        }
      }
    }
  }

  private async refreshNow(revision: number, authenticatedBoot?: Bootstrap): Promise<void> {
    const api = this.api;
    if (!api) return;
    const selection = this.selectionVersion;
    const foreground = this.foregroundVersion;
    let expectedSnapshotVersion = this.snapshotVersion;
    if (this.screen === 'chat' && this.selected) this.syncing = true;
    try {
      // An authenticated live connection can refresh the conversation directly.
      // A directory/bootstrap round trip must not delay already connected chat.
      if (this.screen === 'chat' && this.selected && this.live && this.boot?.connection.connected && this.client) {
        expectedSnapshotVersion = this.snapshotVersion + (this.snapshotTask ? 0 : 1);
        await this.syncSnapshot();
        return;
      }
      let boot = authenticatedBoot;
      if (!boot) {
        boot = await api.bootstrap(60000, false);
        if (revision !== this.authVersion || selection !== this.selectionVersion || foreground !== this.foregroundVersion) return;
        await this.identifyClient(api, boot, revision);
        if (revision !== this.authVersion || selection !== this.selectionVersion || foreground !== this.foregroundVersion) return;
        // Lightweight bootstrap must not replace a full creation catalog,
        // including one that completed while this request was in flight.
        this.boot = { device: boot.device, capabilities: boot.capabilities, connection: boot.connection,
          projects: this.boot?.projects || boot.projects,
          projectsWarning: this.boot ? this.boot.projectsWarning : boot.projectsWarning };
        boot = this.boot;
      }
      void this.refreshRateLimits();
      if (!this.client) this.connectLive(api, revision);
      else this.client.connect();
      diagnosticLog.record({ at: Date.now(), layer: 'backend', action: 'status', outcome: boot.connection.connected ? 'connected' : 'disconnected' });
      if (!boot.connection.connected) { this.listBusy = false; this.syncing = false; return; }
      if (this.screen === 'chat' && this.selected) {
        expectedSnapshotVersion = this.snapshotVersion + 1;
        await this.syncSnapshot();
      }
      if (revision !== this.authVersion || foreground !== this.foregroundVersion) return;
      // Chat recovery must not wait for unrelated directory/model requests.
      // Those catalogs are refreshed on target entry and when returning to the list.
      if (this.screen === 'chat') return;
      await this.loadList(undefined, true);
      if (revision !== this.authVersion || selection !== this.selectionVersion || foreground !== this.foregroundVersion) return;
      const models = await api.models();
      if (revision !== this.authVersion || foreground !== this.foregroundVersion) return;
      this.models = models.data;
    } catch (caught) {
      if (revision === this.authVersion && api === this.api && caught instanceof GatewayError && caught.status === 401) {
        await this.fail(caught as Error);
        return;
      }
      if (revision === this.authVersion && selection === this.selectionVersion && foreground === this.foregroundVersion &&
        this.foregroundActive && expectedSnapshotVersion === this.snapshotVersion) {
        if (this.deferForegroundNetworkFailure(caught as Error)) return;
        if (this.screen === 'chat') { this.syncFailed = true; this.syncing = false; }
        this.syncError = (caught as Error).message;
        await this.fail(caught as Error);
      }
    }
  }

  private receive(envelope: EventEnvelope): void {
    const incomingEvent = envelope.event;
    // Catalog previews and the resync emitted by a completed backend history
    // read do not prove that local message content is newer than that read.
    const changedThread = (incomingEvent.type === 'item.updated' || incomingEvent.type === 'item.delta' ||
      incomingEvent.type === 'turn.completed') ? incomingEvent.threadId : '';
    if (changedThread && changedThread === this.historyPrefetchReadingThread) this.historyPrefetchLiveVersion++;
    // Final items, questions and approvals must observe all preceding text.
    if (envelope.event.type !== 'item.delta') this.flushPendingDeltas();
    this.tracker.record(envelope);
    this.notifyEvent(envelope);
    const event = envelope.event;
    if (event.type === 'rateLimits.updated' && event.rateLimits) {
      this.quotaVersion++;
      this.rateLimits = event.rateLimits;
    }
    if (event.type === 'connection' && event.connection && this.boot) {
      const wasConnected = this.boot.connection.connected;
      if (wasConnected !== event.connection.connected) this.syncGeneration++;
      diagnosticLog.record({ at: Date.now(), layer: 'backend', action: 'status', outcome: event.connection.connected ? 'connected' : 'disconnected' });
      this.boot = { device: this.boot.device, projects: this.boot.projects, projectsWarning: this.boot.projectsWarning,
        capabilities: this.boot.capabilities, connection: event.connection };
      if (!event.connection.connected) { this.listVersion++; this.listBusy = false; this.stopHistoryPrefetch(); }
      else if (!wasConnected || !this.sharingListRefresh()) void this.refresh();
    }
    if (event.type === 'thread.changed' && event.thread) {
      const thread = event.thread;
      this.rememberThreadName(thread.id, thread.title, thread.preview, thread.updatedAt);
      this.visibilityNow = Date.now();
      const knownWorkspace = this.workspaces.find((workspace: WorkspaceSummary) => workspace.cwd === thread.cwd);
      const completeMembership = !!knownWorkspace?.visibilityThreads && knownWorkspace.visibilityThreads.length === knownWorkspace.threadCount;
      this.workspaceVisibility.record(thread);
      this.workspaces = this.workspaceVisibility.apply(this.workspaces);
      this.threads = [thread, ...this.threads.filter((item: ThreadSummary) => item.id !== thread.id)]
        .filter((item: ThreadSummary) => this.matches(item)).sort((a: ThreadSummary, b: ThreadSummary) => b.updatedAt - a.updatedAt);
      for (const page of this.workspacePages) {
        const previous = page.threads.filter((item: ThreadSummary) => item.id !== thread.id);
        page.threads = (thread.cwd === page.cwd ? [thread, ...previous] : previous)
          .sort((a: ThreadSummary, b: ThreadSummary) => b.updatedAt - a.updatedAt);
      }
      this.workspacePages = this.workspacePages.slice();
      this.scheduleHistoryPrefetch();
      if (this.foregroundActive && this.screen === 'threads' && this.mode === 'workspaces' && this.workspace === null && !completeMembership && this.workspaceTimer < 0) {
        this.workspaceTimer = setTimeout(() => {
          this.workspaceTimer = -1;
          if (this.screen === 'threads' && this.mode === 'workspaces' && this.workspace === null && !this.listBusy) void this.loadList();
        }, 1500);
      }
    }
    if (event.type === 'resync') {
      if (event.threadId && (this.screen !== 'chat' || event.threadId !== this.selected)) return;
      this.syncGeneration++; void this.refresh(); return;
    }
    // Preview content carries no authority. Live events are buffered by tracker
    // above and replayed against the final snapshot, never onto an old cache.
    if (this.previewOnly) return;
    const cursor = this.snapshot?.eventCursor;
    if (!cursor || cursor.epoch !== envelope.epoch || envelope.seq > cursor.seq) {
      if (event.type === 'item.delta' && event.threadId === this.snapshot?.thread.id) {
        this.pendingDeltas.push(envelope);
        if (this.deltaTimer < 0) this.deltaTimer = setTimeout(() => this.flushPendingDeltas(), 32);
        return;
      }
      const before = this.snapshot;
      const next = applyEvent(before, event);
      if (next === before) {
        // The normal idle thread.changed can arrive before this completion.
        if (event.type === 'turn.completed' && event.threadId === before?.thread.id) this.rememberSnapshot();
        return;
      }
      this.snapshot = next;
      this.reconcileAsyncAnswers();
      this.reconcileDeliveryOutcomes();
      this.reconcileRequestSubmissions();
      if (next?.items !== before?.items || next?.pendingRequests !== before?.pendingRequests ||
        (event.type === 'thread.changed' && next && before && next.thread.id === this.selected &&
          threadActivityAt(next.thread) > threadActivityAt(before.thread))) this.onTimelineChanged();
      if (event.type === 'item.updated') void this.cacheImages();
      if (event.type === 'turn.completed') this.rememberSnapshot();
      else this.scheduleHistorySave();
    }
  }

  private flushPendingDeltas(): void {
    clearTimeout(this.deltaTimer);
    this.deltaTimer = -1;
    const pending = this.pendingDeltas;
    this.pendingDeltas = [];
    if (!pending.length || this.previewOnly) return;
    const before = this.snapshot;
    const next = applyDeltaBatch(before, pending);
    if (next === before) return;
    this.snapshot = next;
    this.reconcileAsyncAnswers();
    this.reconcileRequestSubmissions();
    this.onTimelineChanged();
    this.scheduleHistorySave();
  }

  private matches(thread: ThreadSummary): boolean {
    if (this.mode === 'workspaces' && this.workspace !== null && thread.cwd !== this.workspace) return false;
    if (this.mode === 'workspaces' && this.workspace === null) return true;
    return thread.title.toLowerCase().includes(this.search.trim().slice(0, 200).toLowerCase());
  }

  setMode(mode: string): void {
    const nextMode = mode === 'all' ? 'all' : 'workspaces';
    this.saveBrowserMode(nextMode);
    if (this.mode === nextMode && this.workspace === null) return;
    this.mode = nextMode;
    this.workspace = null;
    this.search = '';
    this.invalidateList(false);
  }
  private browserModeKey(serverId: string, targetId: string): string {
    return `codex-phone:browser-mode:v1:${JSON.stringify([serverId, targetId])}`;
  }
  private saveBrowserMode(mode: string): void {
    this.browserModeVersion++;
    if (!this.activeServerId || !this.activeTargetId) return;
    const key = this.browserModeKey(this.activeServerId, this.activeTargetId);
    const switching = this.switchVersion;
    this.pinWriteTask = this.pinWriteTask.then(async () => {
      if (!this.browserPreferences) throw new Error('本地存储尚未准备好');
      await this.browserPreferences.put(key, mode);
      await this.browserPreferences.flush();
    }).catch(() => {
      if (switching === this.switchVersion) this.notice = '列表切换已生效，但未能保存到设备。';
    });
  }
  toggleWorkspacePin(cwd: string): void {
    this.workspacePins = this.workspacePins.includes(cwd)
      ? this.workspacePins.filter((path: string) => path !== cwd) : this.workspacePins.concat([cwd]);
    this.saveWorkspaceOrder();
  }
  private saveWorkspaceOrder(): void {
    const key = workspacePinsKey(this.activeServerId, this.activeTargetId);
    const value = JSON.stringify(this.workspacePins);
    const revision = this.authVersion;
    this.pinWriteTask = this.pinWriteTask.then(async () => {
      if (!this.browserPreferences) throw new Error('本地存储尚未准备好');
      await this.browserPreferences.put(key, value);
      await this.browserPreferences.flush();
    }).catch(() => {
      if (revision === this.authVersion) this.notice = '排序已在本次浏览中生效，但未能保存到设备。';
    });
  }
  workspacePage(cwd: string): WorkspaceThreads {
    return this.workspacePages.find((page: WorkspaceThreads) => page.cwd === cwd) || new WorkspaceThreads(cwd);
  }
  toggleWorkspaceExpanded(cwd: string): void {
    if (this.expandedWorkspaces.includes(cwd)) {
      this.expandedWorkspaces = this.expandedWorkspaces.filter((path: string) => path !== cwd);
      this.workspacePages = this.workspacePages.filter((page: WorkspaceThreads) => page.cwd !== cwd);
      this.workspaceReads.delete(cwd);
      this.workspaceRefreshPending.delete(cwd);
    } else {
      this.expandedWorkspaces = this.expandedWorkspaces.concat([cwd]);
      void this.loadWorkspaceThreads(cwd);
    }
  }
  private workspaceCatalogKey(cwd: string): string {
    const workspace = this.workspaces.find((item: WorkspaceSummary) => item.cwd === cwd);
    return workspace ? JSON.stringify(workspace) : '';
  }
  private refreshExpandedWorkspaces(force: boolean): void {
    const now = Date.now();
    for (const cwd of this.expandedWorkspaces) {
      const page = this.workspacePage(cwd);
      const catalogKey = this.workspaceCatalogKey(cwd);
      if (this.workspaceReads.has(cwd)) {
        if (force || page.readingCatalogKey !== catalogKey) this.workspaceRefreshPending.add(cwd);
        continue;
      }
      if (force || !page.loadedAt || !!page.error || now - page.loadedAt >= 30000 ||
        page.catalogKey !== catalogKey) void this.loadWorkspaceThreads(cwd);
    }
  }
  loadWorkspaceThreads(cwd: string, more: boolean = false): Promise<void> {
    const api = this.api;
    if (!api || !this.expandedWorkspaces.includes(cwd)) return Promise.resolve();
    const current = this.workspaceReads.get(cwd);
    if (current) return current;
    const previous = this.workspacePage(cwd);
    if (more && !previous.cursor) return Promise.resolve();
    const task = this.readWorkspaceThreads(api, cwd, previous, more).finally(() => {
      if (this.workspaceReads.get(cwd) === task) {
        this.workspaceReads.delete(cwd);
        if (this.workspaceRefreshPending.delete(cwd) && api === this.api && this.expandedWorkspaces.includes(cwd))
          void this.loadWorkspaceThreads(cwd);
      }
    });
    this.workspaceReads.set(cwd, task);
    return task;
  }
  private async readWorkspaceThreads(api: GatewayApi, cwd: string, previous: WorkspaceThreads, more: boolean): Promise<void> {
    const page = new WorkspaceThreads(cwd);
    page.threads = previous.threads;
    page.cursor = previous.cursor;
    page.loadedAt = previous.loadedAt;
    page.loadedPages = previous.loadedPages;
    page.catalogKey = previous.catalogKey;
    page.busy = true;
    if (!previous.loadedAt && !more) {
      const cached = this.cachedThreadPage('', cwd);
      if (cached) page.threads = cached.data;
    }
    this.workspacePages = this.workspacePages.filter((item: WorkspaceThreads) => item.cwd !== cwd).concat([page]);
    const revision = this.authVersion;
    const nameRevision = this.threadNameRevision;
    const catalogKey = this.workspaceCatalogKey(cwd);
    page.readingCatalogKey = catalogKey;
    const startedAt = Date.now();
    const isCurrent = (): boolean => revision === this.authVersion && api === this.api && this.workspacePage(cwd) === page;
    let complete = false;
    try {
      let listing = api.threads('', cwd, more ? previous.cursor : undefined);
      if (!more && !previous.loadedAt) {
        void api.threads('', cwd, undefined, true).then((preview: ThreadPage) => {
          if (complete || !isCurrent() || preview.data.length === 0) return;
          const incoming = this.mergeThreadNames(preview.data, page.threads, nameRevision)
            .filter((thread: ThreadSummary) => thread.cwd === cwd && !page.threads.some((item: ThreadSummary) => item.id === thread.id));
          page.threads = page.threads.concat(incoming);
          this.workspacePages = this.workspacePages.slice();
          diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'preview', outcome: 'success', operation: 'threads', durationMs: Date.now() - startedAt });
        }).catch((caught: Error) => {
          if (isCurrent() && caught instanceof GatewayError && caught.status === 401) void this.expired();
        });
      }
      // Keep the current prefix and cursor visible until every previously
      // loaded page has been refreshed, so directory updates do not collapse it.
      const pagesToRead = more ? 1 : Math.max(1, previous.loadedPages);
      const incoming: ThreadSummary[] = [];
      const cursors: Set<string> = new Set();
      let cursor = '';
      let pagesRead = 0;
      while (pagesRead < pagesToRead) {
        const result = await listing;
        if (!isCurrent()) return;
        pagesRead++;
        for (const thread of result.data) {
          if (thread.cwd === cwd && !incoming.some((item: ThreadSummary) => item.id === thread.id)) incoming.push(thread);
        }
        cursor = result.nextCursor || '';
        if (!cursor || pagesRead >= pagesToRead) break;
        if (cursors.has(cursor)) throw new Error('会话分页游标重复，请重新刷新。');
        cursors.add(cursor);
        listing = api.threads('', cwd, cursor);
      }
      complete = true;
      const merged = this.mergeThreadNames(incoming, page.threads, nameRevision);
      page.threads = more ? page.threads.concat(merged.filter((item: ThreadSummary) => !page.threads.some((old: ThreadSummary) => old.id === item.id))) : merged;
      page.cursor = cursor;
      page.loadedAt = Date.now();
      page.loadedPages = (more ? previous.loadedPages : 0) + pagesRead;
      page.catalogKey = catalogKey;
      this.rememberCatalog(this.threadQuery('', cwd), JSON.stringify({ data: page.threads, nextCursor: page.cursor || null } as ThreadPage));
      this.scheduleHistoryPrefetch();
    } catch (caught) {
      complete = true;
      if (!isCurrent()) return;
      if (caught instanceof GatewayError && caught.status === 401) { await this.expired(); return; }
      page.error = (caught as Error).message || '加载会话失败，请重试';
    } finally {
      complete = true;
      if (isCurrent()) {
        page.busy = false;
        this.workspacePages = this.workspacePages.slice();
      }
    }
  }
  selectWorkspace(cwd: string | null): void {
    if (this.mode !== 'workspaces') this.saveBrowserMode('workspaces');
    this.mode = 'workspaces';
    this.workspace = cwd;
    this.search = '';
    this.invalidateList(false);
  }
  setSearch(value: string): void {
    this.search = value;
    if (this.mode === 'workspaces' && this.workspace === null) return;
    this.invalidateList();
  }
  private invalidateList(debounce: boolean = true): void {
    this.stopHistoryPrefetch();
    this.listVersion++;
    this.threads = [];
    this.nextThreads = '';
    this.error = '';
    this.restoreListCache();
    clearTimeout(this.searchTimer);
    if (this.screen !== 'threads' || !this.boot?.connection.connected) { this.listBusy = false; return; }
    this.listBusy = true;
    if (debounce) this.searchTimer = setTimeout(() => { void this.loadList(); }, 250);
    else void this.loadList();
  }
  async loadMore(): Promise<void> {
    if (this.nextThreads && !this.listBusy) await this.loadList(this.nextThreads);
  }
  private async loadList(cursor?: string, refreshExpanded: boolean = false): Promise<void> {
    if (this.screen !== 'threads' || !this.foregroundActive) { this.listBusy = false; return; }
    const api = this.api;
    if (!api || !this.boot?.connection.connected) { this.listBusy = false; return; }
    const revision = this.authVersion;
    const startedAt = Date.now();
    const version = ++this.listVersion;
    const nameRevision = this.threadNameRevision;
    const isCurrent = (): boolean => version === this.listVersion && api === this.api && this.screen === 'threads';
    let complete = false;
    const previewFailure = (caught: Error): void => {
      if (revision === this.authVersion && api === this.api && caught instanceof GatewayError && caught.status === 401)
        void this.expired();
    };
    this.visibilityNow = Date.now();
    this.listBusy = true;
    if (!cursor) this.nextThreads = '';
    try {
      if (this.mode === 'workspaces' && this.workspace === null) {
        const listing = api.workspaces();
        if (!cursor) {
          void api.workspaces(true).then((preview: WorkspacePage) => {
            if (complete || !isCurrent() || preview.data.length === 0) return;
            const merged = preview.data.concat(this.workspaces.filter((workspace: WorkspaceSummary) =>
              !preview.data.some((item: WorkspaceSummary) => item.cwd === workspace.cwd)));
            // An index is a preview, so it cannot confirm or expire live changes.
            this.workspaces = this.workspaceVisibility.apply(merged);
            diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'preview', outcome: 'success',
              operation: 'workspaces', durationMs: Date.now() - startedAt });
          }).catch(previewFailure);
        }
        const result = await listing;
        complete = true;
        if (isCurrent()) {
          this.workspaces = this.workspaceVisibility.reconcile(result.data);
          this.rememberCatalog('workspaces', JSON.stringify(result));
          this.refreshExpandedWorkspaces(refreshExpanded);
        }
      } else {
        const cwd = this.mode === 'workspaces' && this.workspace !== null ? this.workspace : undefined;
        const search = this.search.trim().slice(0, 200);
        const listing = api.threads(search, cwd, cursor);
        if (!cursor) {
          void api.threads(search, cwd, undefined, true).then((preview: ThreadPage) => {
            if (complete || !isCurrent() || preview.data.length === 0) return;
            const incoming = this.mergeThreadNames(preview.data, this.threads, nameRevision)
              .filter((thread: ThreadSummary) => this.matches(thread));
            if (incoming.length === 0) return;
            const current = this.threads.filter((thread: ThreadSummary) => this.matches(thread));
            this.threads = current.concat(incoming.filter((thread: ThreadSummary) =>
              !current.some((item: ThreadSummary) => item.id === thread.id)));
            diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'preview', outcome: 'success',
              operation: 'threads', durationMs: Date.now() - startedAt });
          }).catch(previewFailure);
        }
        const result = await listing;
        complete = true;
        if (!isCurrent()) return;
        const incoming = this.mergeThreadNames(result.data, this.threads, nameRevision).filter((thread: ThreadSummary) => this.matches(thread));
        this.threads = cursor ? [...this.threads, ...incoming.filter((item: ThreadSummary) => !this.threads.some((old: ThreadSummary) => old.id === item.id))] : incoming;
        this.nextThreads = result.nextCursor || '';
        this.rememberCatalog(this.threadQuery(search, cwd), JSON.stringify({ data: this.threads, nextCursor: this.nextThreads || null } as ThreadPage));
      }
      if (isCurrent()) {
        this.foregroundRecoveryError = undefined;
        if (this.error === this.syncError) this.error = '';
        this.syncError = '';
        this.syncFailed = false;
        this.scheduleHistoryPrefetch();
      }
    } catch (caught) {
      complete = true;
      if (caught instanceof GatewayError && caught.status === 401) {
        if (revision === this.authVersion && api === this.api) await this.fail(caught as Error);
      } else if (isCurrent()) {
        if (this.deferForegroundNetworkFailure(caught as Error)) return;
        this.syncError = (caught as Error).message;
        await this.fail(caught as Error);
      }
    } finally {
      complete = true;
      if (isCurrent()) this.listBusy = false;
    }
  }

  private historyPrefetchCandidates(): ThreadVisibilitySummary[] {
    let threads: ThreadVisibilitySummary[] = this.threads;
    if (this.mode === 'workspaces' && this.workspace === null) {
      threads = [];
      for (const workspace of this.workspaces) {
        if (workspace.visibilityThreads) threads = threads.concat(workspace.visibilityThreads);
        else {
          const page = this.workspacePages.find((entry: WorkspaceThreads) => entry.cwd === workspace.cwd);
          if (page) threads = threads.concat(page.threads);
        }
      }
    }
    return recentHistoryCandidates(threads, this.threadVisibility, Date.now());
  }

  private canPrefetchHistory(): boolean {
    return this.foregroundActive && this.screen === 'threads' && !this.listBusy && !this.syncing && !this.snapshotTask &&
      !!this.api && this.historyPrefetchUnsupported !== this.api && this.live &&
      this.boot?.connection.connected === true;
  }

  private stopHistoryPrefetch(): void {
    this.historyPrefetchGeneration++;
    clearTimeout(this.historyPrefetchTimer);
    this.historyPrefetchTimer = -1;
    // Leave an in-flight read alone; it can never delay the selected conversation
    // or regain permission to write a cache after navigation invalidated it.
  }

  private scheduleHistoryPrefetch(delayMs: number = 500): void {
    clearTimeout(this.historyPrefetchTimer);
    this.historyPrefetchTimer = -1;
    if (!this.foregroundActive || this.screen !== 'threads' || !this.api ||
      this.historyPrefetchUnsupported === this.api || !this.boot?.connection.connected) return;
    this.historyPrefetchTimer = setTimeout(() => {
      this.historyPrefetchTimer = -1;
      this.startHistoryPrefetch();
    }, delayMs);
  }

  private startHistoryPrefetch(): void {
    if (this.historyPrefetchTask || !this.canPrefetchHistory()) return;
    const generation = this.historyPrefetchGeneration;
    const task = this.prefetchRecentHistory(generation).finally(() => {
      if (this.historyPrefetchTask !== task) return;
      this.historyPrefetchTask = undefined;
      this.scheduleHistoryPrefetch(generation === this.historyPrefetchGeneration ? 30000 : 500);
    });
    this.historyPrefetchTask = task;
  }

  private async prefetchRecentHistory(generation: number): Promise<void> {
    const api = this.api;
    if (!api) return;
    const revision = this.authVersion;
    const foreground = this.foregroundVersion;
    const scope = this.snapshotScope();
    const current = (): boolean => generation === this.historyPrefetchGeneration &&
      revision === this.authVersion && foreground === this.foregroundVersion && api === this.api &&
      scope === this.snapshotScope() && this.canPrefetchHistory();
    for (const candidate of this.historyPrefetchCandidates()) {
      if (!current()) return;
      if (!this.historyPrefetchCandidates().some((thread: ThreadVisibilitySummary) => thread.id === candidate.id) ||
        !this.historyPrefetchLedger.shouldRead(scope, candidate)) continue;
      this.historyPrefetchLedger.mark(scope, candidate);
      const base = this.snapshotCache.get(scope, candidate.id);
      const cacheVersion = this.snapshotCache.revision(scope, candidate.id);
      this.historyPrefetchReadingThread = candidate.id;
      const liveVersion = this.historyPrefetchLiveVersion;
      try {
        const hint = base && validHistoryBase(base) ? base.history : undefined;
        let reply = await api.historyPrefetch(candidate.id, hint);
        if (!current()) return;
        let complete = applyHistoryDelta(base, reply);
        if (!complete && reply.delta) {
          // A damaged delta retries only this read, without a hint or control request.
          reply = await api.historyPrefetch(candidate.id);
          if (!current()) return;
          complete = applyHistoryDelta(undefined, reply);
        }
        if (!complete || complete.thread.id !== candidate.id || complete.readOnly !== true ||
          !complete.history || !validHistoryBase(complete) || complete.items.length > 80 ||
          !complete.cache || !Number.isFinite(complete.cache.savedAt) || complete.cache.savedAt < 0) {
          this.historyPrefetchLedger.markFailure(scope, candidate);
          continue;
        }
        // Live updates of the retained last-opened conversation always win over
        // a background read that began before those updates were saved.
        if (this.snapshotCache.revision(scope, candidate.id) !== cacheVersion ||
          this.historyPrefetchLiveVersion !== liveVersion) continue;
        this.snapshotCache.put(scope, complete, complete.cache.savedAt);
        if (!this.snapshotCache.revision(scope, candidate.id)) {
          this.historyPrefetchLedger.markUncacheable(scope, candidate);
          continue;
        }
        this.prefetchedHistory.add(JSON.stringify([scope, candidate.id]));
        this.removeHistoryBase(JSON.stringify([scope, candidate.id]));
        this.localCache?.schedule();
      } catch (caught) {
        if (!current()) return;
        this.historyPrefetchLedger.markFailure(scope, candidate);
        if (caught instanceof GatewayError && caught.status === 401) { await this.expired(); return; }
        if (caught instanceof GatewayError && (caught.status === 404 || caught.status === 405)) {
          this.historyPrefetchUnsupported = api;
          return;
        }
        // Optional prefetch failures never replace the list, a draft, or a send receipt.
      } finally {
        if (this.historyPrefetchReadingThread === candidate.id) this.historyPrefetchReadingThread = '';
      }
    }
  }

  async chooseThread(id: string): Promise<void> {
    this.stopHistoryPrefetch();
    this.flushPendingDeltas();
    // Leave catalog requests behind; their late failures and deadlines do not belong to the chat.
    this.listVersion++;
    this.listBusy = false;
    clearTimeout(this.searchTimer);
    clearTimeout(this.workspaceTimer);
    this.workspaceTimer = -1;
    this.refreshTask = undefined;
    this.refreshAgain = false;
    this.refreshListScope = '';
    const selection = ++this.selectionVersion;
    const revision = this.authVersion;
    const saving = this.flushDraft();
    this.rememberSnapshot();
    if (this.selected) this.attachmentDrafts.set(this.draftKey(this.selected), this.attachments);
    if (this.selected !== id) this.resetThreadImageViewport();
    this.selected = id;
    this.notificationBaselines.set(id, []);
    const cacheScope = this.snapshotScope();
    this.snapshot = undefined;
    this.previewOnly = true;
    this.draftLoading = true;
    this.permissionOptions = undefined;
    this.permissionOptionsLoading = false;
    this.permissionOptionsScope = '';
    this.permissionOptionsVersion++;
    this.syncing = true;
    this.syncFailed = false;
    this.historyOnly = false;
    this.lastSyncedAt = 0;
    this.syncError = '';
    this.retryingWrite = false;
    this.loading = true;
    this.screen = 'chat';
    this.error = '';
    this.notice = this.commandNotices.get(this.draftKey(id)) || '';
    this.outcomeUnknown = !!this.notice;
    this.draft = '';
    this.settings = {};
    this.attachments = this.attachmentDrafts.get(this.draftKey(id)) || [];
    // Paint the selected chat and its progress indicator before parsing and
    // validating a large persisted history on the UI thread.
    if (this.snapshotCache.hasLargeEntry(cacheScope, id)) {
      await new Promise<void>((resolve) => { setTimeout(() => resolve(), 0); });
      if (this.selected !== id || selection !== this.selectionVersion || revision !== this.authVersion) return;
    }
    this.snapshot = this.snapshotCache.get(cacheScope, id);
    this.loading = !this.snapshot;
    this.settings = this.snapshot?.settings || {};
    if (this.snapshot) {
      this.clearVisibleThreadNotifications();
      this.onTimelineChanged();
      void this.cacheImages();
      diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'preview', outcome: 'success', operation: 'snapshot', durationMs: 0 });
    }
    try {
      // Message reads must not wait for local draft I/O. Drafts still finish
      // restoring before editing is enabled, so a late read cannot erase typing.
      const restoring = (async (): Promise<void> => {
        await saving;
        if (this.selected === id && selection === this.selectionVersion && revision === this.authVersion) {
          await this.restoreThreadDraft(id, revision, selection);
          if (this.selected === id && selection === this.selectionVersion && revision === this.authVersion) this.draftLoading = false;
        }
      })();
      const results = await Promise.allSettled([restoring, this.syncSnapshot()]);
      if (this.selected !== id || selection !== this.selectionVersion || revision !== this.authVersion) return;
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason as Error;
      }
      this.settings = this.snapshot?.settings || {};
    } catch (caught) { if (selection === this.selectionVersion && revision === this.authVersion) await this.fail(caught as Error); }
    finally {
      if (selection === this.selectionVersion && revision === this.authVersion) {
        this.loading = !this.snapshot && !this.syncFailed && this.live && this.boot?.connection.connected === true;
        this.draftLoading = false;
      }
    }
  }
  private async restoreThreadDraft(id: string, revision: number, selection: number): Promise<void> {
      let draft = await this.drafts?.get(this.draftKey(id), '');
      if (!draft && this.activeTargetId === 'local') {
        const legacyKey = `${this.api?.origin || ''}|${id}`;
        draft = await this.drafts?.get(legacyKey, '');
        if (draft && selection === this.selectionVersion && revision === this.authVersion) {
          await this.drafts?.put(this.draftKey(id), draft);
          await this.drafts?.delete(legacyKey);
          await this.drafts?.flush();
        }
      }
      if (this.selected !== id || selection !== this.selectionVersion || revision !== this.authVersion) return;
      this.draft = typeof draft === 'string' ? draft : '';
  }
  private snapshotScope(): string {
    const api = this.api;
    return api?.cookie ? JSON.stringify([this.activeServerId, this.activeTargetId, api.origin, sha256(api.cookie)]) : '';
  }
  private rememberSnapshot(): void {
    if (this.snapshot && !this.previewOnly && !this.snapshot.cache) {
      const scope = this.snapshotScope();
      // A retained chat can be older than content prefetched while on the list.
      // Only a fresh authoritative read may replace that newer display cache.
      if (this.prefetchedHistory.has(JSON.stringify([scope, this.snapshot.thread.id]))) return;
      this.snapshotCache.put(scope, this.snapshot);
      this.localCache?.schedule();
    }
  }
  private removeHistoryBase(key: string): void {
    const entry = this.historyBases.get(key);
    if (entry) { this.historyBaseBytes -= entry.bytes; this.historyBases.delete(key); }
  }
  private currentHistoryBase(threadId: string): ThreadSnapshot | undefined {
    const scope = this.snapshotScope();
    const key = JSON.stringify([scope, threadId]);
    const cached = this.historyBases.get(key);
    if (!cached) return this.snapshotCache.get(scope, threadId);
    this.historyBases.delete(key); this.historyBases.set(key, cached);
    try { return JSON.parse(cached.encoded) as ThreadSnapshot; }
    catch { this.removeHistoryBase(key); return this.snapshotCache.get(scope, threadId); }
  }
  private saveHistoryBase(snapshot: ThreadSnapshot): void {
    if (snapshot.cache || snapshot.delta) return;
    const scope = this.snapshotScope();
    if (!scope) return;
    const key = JSON.stringify([scope, snapshot.thread.id]);
    this.removeHistoryBase(key);
    const base: ThreadSnapshot = { thread: snapshot.thread, items: snapshot.items,
      contextUser: snapshot.contextUser, nextCursor: snapshot.nextCursor, readOnly: true,
      pendingRequests: [], eventCursor: snapshot.eventCursor, history: snapshot.history || historyCursor(snapshot.items) };
    const encoded = JSON.stringify(base);
    const bytes = encoded.length * 2;
    if (bytes > 4 * 1024 * 1024) return;
    while (this.historyBases.size >= 10 || this.historyBaseBytes + bytes > 16 * 1024 * 1024) {
      const first = Array.from(this.historyBases.keys())[0];
      if (!first) return;
      this.removeHistoryBase(first);
    }
    this.historyBases.set(key, { scope: scope, encoded: encoded, bytes: bytes });
    this.historyBaseBytes += bytes;
  }
  private scheduleHistorySave(): void {
    if (this.historySaveTimer >= 0) return;
    this.historySaveTimer = setTimeout(() => { this.historySaveTimer = -1; this.rememberSnapshot(); }, 5000);
  }
  private async clearServerCache(serverId: string): Promise<void> {
    for (const key of Array.from(this.historyBases.keys())) {
      const entry = this.historyBases.get(key);
      if (!entry) continue;
      try { if ((JSON.parse(entry.scope) as string[])[0] === serverId) this.removeHistoryBase(key); } catch {}
    }
    this.snapshotCache.clearServer(serverId);
    this.catalogCache.clearServer(serverId);
    await this.localCache?.flush();
  }
  private threadQuery(search: string, cwd?: string): string { return JSON.stringify(['threads', search, cwd === undefined ? null : cwd]); }
  private rememberCatalog(query: string, encoded: string): void {
    this.catalogCache.put(this.snapshotScope(), query, encoded);
    this.localCache?.schedule();
  }
  private cachedThreadPage(search: string, cwd?: string): ThreadPage | undefined {
    const encoded = this.catalogCache.get(this.snapshotScope(), this.threadQuery(search, cwd));
    if (!encoded) return undefined;
    return parseCachedThreadPage(encoded);
  }
  private restoreListCache(): void {
    if (this.mode === 'workspaces' && this.workspace === null) {
      const encoded = this.catalogCache.get(this.snapshotScope(), 'workspaces');
      if (!encoded) return;
      const page = parseCachedWorkspacePage(encoded);
      if (page) this.workspaces = this.workspaceVisibility.apply(page.data);
    } else {
      const cached = this.cachedThreadPage(this.search.trim().slice(0, 200), this.mode === 'workspaces' && this.workspace !== null ? this.workspace : undefined);
      if (cached) this.threads = cached.data.filter((thread: ThreadSummary) => this.matches(thread));
    }
  }
  private confirmedSnapshot(incoming: ThreadSnapshot, preview?: ThreadSnapshot): ThreadSnapshot {
    const previewCursor = preview?.eventCursor;
    const finalCursor = incoming.eventCursor;
    if (!preview || preview.cache || !previewCursor || !finalCursor || previewCursor.epoch !== finalCursor.epoch || previewCursor.seq <= finalCursor.seq) return incoming;
    return { thread: preview.thread, items: preview.items, contextUser: preview.contextUser,
      nextCursor: preview.nextCursor, settings: preview.settings, warning: preview.warning,
      eventCursor: previewCursor, metadata: preview.metadata, history: preview.history, readOnly: incoming.readOnly,
      pendingRequests: incoming.readOnly ? [] : preview.pendingRequests };
  }
  backToThreads(): void {
    this.flushPendingDeltas();
    this.rememberSnapshot();
    this.resetThreadImageViewport();
    this.trimImageCache();
    this.screen = 'threads';
    void this.refresh();
  }
  private syncSnapshot(cursor?: string, retryWrite: boolean = false, forceRefresh: boolean = false): Promise<void> {
    if (retryWrite || forceRefresh) this.syncGeneration++;
    if (cursor || retryWrite || forceRefresh) return this.readSnapshot(cursor, retryWrite, forceRefresh);
    const key = `${this.authVersion}:${this.selectionVersion}:${this.syncGeneration}:${this.selected}`;
    if (this.snapshotTask && this.snapshotTaskKey === key) return this.snapshotTask;
    const task = this.readSnapshot().finally(() => {
      if (this.snapshotTask === task) { this.snapshotTask = undefined; this.snapshotTaskKey = ''; }
    });
    this.snapshotTask = task;
    this.snapshotTaskKey = key;
    return task;
  }
  private async readSnapshot(cursor?: string, retryWrite: boolean = false, forceRefresh: boolean = false): Promise<void> {
    const id = this.selected;
    if (!id) return;
    if (!this.client || !this.api) {
      const message = this.api ? '实时连接尚未就绪，请恢复连接后重试同步。' : '请先连接服务器，再同步会话。';
      if (!cursor) {
        this.discardNotificationBaseline(id);
        this.syncing = false;
        this.loading = false;
        this.syncFailed = true;
        this.syncError = message;
      }
      throw new LiveReadError(message);
    }
    if (!cursor && this.retryingWrite && !retryWrite) return;
    const revision = this.authVersion;
    const selection = this.selectionVersion;
    const version = cursor ? this.snapshotVersion : ++this.snapshotVersion;
    const syncGeneration = this.syncGeneration;
    const client = this.client;
    const api = this.api!;
    const startedAt = Date.now();
    const historyBase = this.currentHistoryBase(id);
    const isCurrent = (): boolean => this.selected === id && revision === this.authVersion && selection === this.selectionVersion && syncGeneration === this.syncGeneration && client === this.client && (cursor !== undefined || version === this.snapshotVersion);
    let finished = false;
    let previewTimer: number = -1;
    let historyRequest: Promise<ThreadSnapshot> | undefined = undefined;
    let preview: ThreadSnapshot | undefined = undefined;
    const history = (): Promise<ThreadSnapshot> => {
      if (!historyRequest) historyRequest = api.snapshot(id, undefined, true);
      return historyRequest;
    };
    // Slow attachment/resume must not hold the entire message screen hostage.
    // This request only reads persisted history and never acquires a writer.
    if (!cursor && !retryWrite && (!this.snapshot || this.previewOnly)) {
      previewTimer = setTimeout(() => {
        if (finished || !isCurrent()) return;
        void history().then((value: ThreadSnapshot) => {
          if (finished || !isCurrent() || value.thread.id !== id) return;
          preview = value;
          this.flushPendingDeltas();
          const displayed = this.tracker.reconcile(undefined, value);
          displayed.pendingRequests = [];
          displayed.metadata = undefined;
          displayed.warning = undefined;
          displayed.readOnly = true;
          this.snapshot = displayed;
          this.previewOnly = true;
          this.loading = false;
          this.clearVisibleThreadNotifications();
          this.onTimelineChanged();
          void this.cacheImages();
          diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'preview', outcome: 'success', operation: 'snapshot', durationMs: Date.now() - startedAt });
        }).catch((caught: Error) => {
          if (!finished && isCurrent() && caught instanceof GatewayError && caught.status === 401) void this.expired();
          // A speculative preview failure never replaces the authoritative result.
        });
      }, 400);
    }
    if (!cursor) { this.syncing = true; this.syncFailed = false; }
    diagnosticLog.record({ at: startedAt, layer: 'sync', action: 'snapshot', outcome: 'start', operation: 'snapshot' });
    let incoming: ThreadSnapshot | undefined;
    let historyOnly = false;
    let recovered = false;
    try {
      try {
        if (cursor) incoming = await api.snapshot(id, cursor);
        else {
          const reply = await this.subscribeSnapshot(id, revision, selection, retryWrite, forceRefresh, historyBase);
          incoming = reply?.snapshot;
          recovered = reply?.recovered === true;
        }
      } catch (caught) {
        if (cursor || retryWrite || !(caught instanceof LiveReadError)) throw caught as Error;
        if (!isCurrent()) return;
        diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'fallback', outcome: 'readonly', operation: 'snapshot' });
        incoming = await history();
        historyOnly = true;
      }
      if (!incoming) return;
      if (!isCurrent()) return;
      if (incoming.thread.id !== id) throw new Error('会话响应不匹配，请重新同步。');
      incoming = this.confirmedSnapshot(incoming, preview);
      if (incoming.cache) historyOnly = true;
      if (!cursor) this.saveHistoryBase(incoming);
      const firstSnapshot = this.snapshot?.thread.id !== id;
      const wasPreview = this.previewOnly;
      this.flushPendingDeltas();
      const retained = wasPreview || forceRefresh || recovered ? undefined : !cursor && incoming.history ? rebaseHistoryWindow(this.snapshot, historyBase, incoming) : this.snapshot;
      this.snapshot = this.tracker.reconcile(retained, incoming, cursor !== undefined);
      if (wasPreview) this.settings = this.snapshot.settings || {};
      if (!cursor) {
        if (!incoming.cache) this.prefetchedHistory.delete(JSON.stringify([this.snapshotScope(), id]));
        this.previewOnly = false; this.loading = false; this.historyOnly = historyOnly; this.rememberSnapshot();
      }
      this.seedNotifications(incoming);
      if (firstSnapshot || wasPreview) this.clearVisibleThreadNotifications();
      this.reconcileAsyncAnswers();
      this.reconcileRequestSubmissions();
      if (!cursor) {
        this.historyOnly = historyOnly;
        this.reconcileDeliveryOutcomes();
        this.lastSyncedAt = incoming.cache?.savedAt ?? Date.now();
        this.syncFailed = false;
        this.foregroundRecoveryError = undefined;
        if (this.error === this.syncError) this.error = '';
        this.syncError = '';
        this.onTimelineChanged();
      }
      diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'snapshot', outcome: 'success', operation: 'snapshot', durationMs: Date.now() - startedAt });
      void this.cacheImages();
    } catch (caught) {
      if (!isCurrent()) {
        diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'snapshot', outcome: 'stale', operation: 'snapshot' });
        return;
      }
      if (!cursor) {
        this.discardNotificationBaseline(id);
        this.syncFailed = true;
        this.syncError = (caught as Error).message;
      }
      diagnosticLog.record({ at: Date.now(), layer: 'sync', action: 'snapshot', outcome: 'failure', operation: 'snapshot', durationMs: Date.now() - startedAt });
      throw caught as Error;
    } finally {
      finished = true;
      clearTimeout(previewTimer);
      if (!cursor && isCurrent()) this.syncing = false;
      if (!cursor && this.screen === 'threads') this.scheduleHistoryPrefetch();
    }
  }

  private async subscribeSnapshot(id: string, revision: number, selection: number, retryWrite: boolean = false, forceRefresh: boolean = false, savedBase?: ThreadSnapshot): Promise<NativeHistoryReply | undefined> {
    const client = this.client;
    if (!client) return undefined;
    const base = savedBase;
    const params: SubscribeCommand = { threadId: id, retryWrite: retryWrite || undefined,
      forceRefresh: forceRefresh || undefined, history: !forceRefresh && base && validHistoryBase(base) ? base.history : undefined };
    for (let attempt = 0; attempt < 3; attempt++) {
      if (revision !== this.authVersion || selection !== this.selectionVersion || id !== this.selected || client !== this.client) return undefined;
      try {
        let reply = JSON.parse(await client.command('thread.subscribe', JSON.stringify(params))) as ThreadSnapshot;
        if (revision !== this.authVersion || selection !== this.selectionVersion || id !== this.selected || client !== this.client) return undefined;
        let expanded = applyHistoryDelta(base, reply);
        let recovered = false;
        if (!expanded) {
          if (retryWrite) throw new Error('接管响应校验失败，请刷新核对状态后再操作。');
          // Only a normal read is retried, never control recovery or a second full refresh.
          params.history = undefined;
          params.forceRefresh = undefined;
          recovered = true;
          reply = JSON.parse(await client.command('thread.subscribe', JSON.stringify(params))) as ThreadSnapshot;
          if (revision !== this.authVersion || selection !== this.selectionVersion || id !== this.selected || client !== this.client) return undefined;
          expanded = applyHistoryDelta(undefined, reply);
        }
        if (!expanded) throw new LiveReadError('增量校验失败，请重新同步会话。');
        return { snapshot: expanded, recovered: recovered };
      } catch (caught) {
        if (revision !== this.authVersion || selection !== this.selectionVersion || id !== this.selected || client !== this.client) return undefined;
        const error = caught as Error;
        // A fresh Codex rollout can exist before its first metadata record is
        // flushed. Retry this read only; never replay a turn/send operation.
        const freshRollout = /^failed to read thread: thread-store internal error: failed to read session metadata [^\r\n]+: rollout at [^\r\n]+ is empty$/.test(error.message);
        if (!freshRollout || retryWrite) throw error;
        if (attempt === 2) throw new Error('会话历史暂未准备好，请稍后重新同步。');
        await new Promise<void>((resolve) => { setTimeout(() => resolve(), (attempt + 1) * 500); });
      }
    }
    return undefined;
  }
  async refreshPage(): Promise<void> {
    if (this.screen !== 'chat' || !this.selected) { await this.refresh(); return; }
    const revision = this.authVersion;
    const selection = this.selectionVersion;
    try { await this.syncSnapshot(undefined, false, true); }
    catch (caught) { if (revision === this.authVersion && selection === this.selectionVersion) await this.fail(caught as Error); }
  }
  async tryResumeEditing(): Promise<void> {
    if (this.previewOnly || !this.writerReadOnly || !this.live || !this.boot?.connection.connected || !this.client || this.retryingWrite) return;
    const revision = this.authVersion;
    const selection = this.selectionVersion;
    this.retryingWrite = true;
    this.error = '';
    try { await this.syncSnapshot(undefined, true); }
    catch (caught) { if (revision === this.authVersion && selection === this.selectionVersion) await this.fail(caught as Error); }
    finally { if (revision === this.authVersion && selection === this.selectionVersion) this.retryingWrite = false; }
  }
  async loadOlder(): Promise<void> {
    if (this.previewOnly) return;
    const cursor = this.snapshot?.nextCursor;
    if (!cursor || this.olderBusy) return;
    const revision = this.authVersion;
    this.olderBusy = true;
    try { await this.syncSnapshot(cursor); }
    catch (caught) { if (revision === this.authVersion) await this.fail(caught as Error); }
    finally { if (revision === this.authVersion) this.olderBusy = false; }
  }

  setDraft(value: string): void {
    if (!this.canEditDraft) return;
    this.draft = value;
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => { void this.flushDraft(); }, 400);
  }
  private draftKey(id: string): string { return `${this.activeServerId || this.api?.origin || ''}|${this.activeTargetId || 'local'}|${id}`; }
  private async flushDraft(): Promise<void> {
    clearTimeout(this.draftTimer);
    if (this.draftLoading) return this.draftWriteTask;
    const id = this.selected;
    const drafts = this.drafts;
    if (!id || !drafts) return this.draftWriteTask;
    const key = this.draftKey(id);
    const text = this.draft;
    const revision = this.authVersion;
    this.draftWriteTask = this.draftWriteTask.then(async () => {
      await drafts.put(key, text);
      await drafts.flush();
    }).catch(() => { if (revision === this.authVersion) this.notice = '草稿暂未保存到手机，请保持当前页面。'; });
    await this.draftWriteTask;
  }

  setModel(value: string): void {
    if (this.readOnly) return;
    this.settings = { model: value || undefined, effort: undefined, mode: this.settings.mode };
  }
  setEffort(value: string): void {
    if (this.readOnly) return;
    this.settings = { model: this.settings.model, effort: value || undefined, mode: this.settings.mode };
  }
  setSessionMode(value: string): void {
    if (this.readOnly) return;
    this.settings = { model: this.settings.model, effort: this.settings.effort, mode: value === 'plan' ? 'plan' : 'default' };
  }

  async openNewThread(): Promise<void> {
    this.screen = 'new';
    if (this.newWorkspaceMode === 'existing') {
      this.newProject = this.projects.find((project: Project) => project.path === this.workspace)?.id ||
        this.newProject || this.projects[0]?.id || '';
    }
    await this.refreshNewProjects(true);
  }

  setNewWorkspaceMode(mode: string): void {
    if (this.busy) return;
    this.newWorkspaceMode = mode === 'manual' ? 'manual' : 'existing';
  }

  get newCwdError(): string {
    return creationPathError(this.newCwd);
  }

  get newWorkspaceValid(): boolean {
    return this.newWorkspaceMode === 'manual' ? !this.newCwdError :
      this.projects.some((project: Project) => project.id === this.newProject);
  }

  async refreshNewProjects(preferWorkspace: boolean = false): Promise<void> {
    const api = this.api;
    if (!api || this.screen !== 'new') return;
    const revision = this.authVersion;
    const version = ++this.newProjectsVersion;
    this.newProjectsLoading = true;
    this.newProjectsError = '';
    try {
      const boot = await api.bootstrap();
      if (revision !== this.authVersion || version !== this.newProjectsVersion || api !== this.api || this.screen !== 'new') return;
      if (!Array.isArray(boot.projects)) throw new Error('工作区列表格式无效');
      if (this.boot) this.boot = { device: this.boot.device, capabilities: this.boot.capabilities,
        connection: this.boot.connection, projects: boot.projects, projectsWarning: boot.projectsWarning };
      if (this.newWorkspaceMode === 'manual') return;
      const preferred = preferWorkspace ? boot.projects.find((project: Project) => project.path === this.workspace)?.id : '';
      if (preferred) {
        this.newProject = preferred;
      } else if (this.newProject && !boot.projects.some((project: Project) => project.id === this.newProject)) {
        this.newProject = '';
        this.newProjectsError = '所选工作区已不可用，请重新选择。';
      } else if (preferWorkspace && !this.newProject) {
        this.newProject = boot.projects[0]?.id || '';
      }
    } catch (caught) {
      if (revision === this.authVersion && version === this.newProjectsVersion && api === this.api && this.screen === 'new') {
        this.newProjectsError = '工作区列表刷新失败，当前显示上次已加载的选项。请刷新后再选择。';
        if (caught instanceof GatewayError && caught.status === 401) await this.fail(caught as Error);
      }
    } finally {
      if (revision === this.authVersion && version === this.newProjectsVersion) this.newProjectsLoading = false;
    }
  }

  async createThread(projectId: string): Promise<void> {
    if (!this.client || !this.ready || this.busy || this.creationOutcomeUnknown ||
      (this.newWorkspaceMode === 'existing' && this.newProjectsLoading)) return;
    if (this.newWorkspaceMode === 'manual' && this.newCwdError) { this.error = this.newCwdError; return; }
    if (this.newWorkspaceMode === 'existing' && !this.projects.some((project: Project) => project.id === projectId)) {
      this.error = '所选工作区已不可用，请刷新工作区列表后重新选择。';
      return;
    }
    this.busy = true;
    this.notice = '';
    this.error = '';
    const revision = this.authVersion;
    try {
      const command: CreateCommand = this.newWorkspaceMode === 'manual' ?
        { cwd: this.newCwd.trim(), model: this.newSettings.model, effort: this.newSettings.effort, mode: this.newSettings.mode } :
        { projectId: projectId, model: this.newSettings.model, effort: this.newSettings.effort, mode: this.newSettings.mode };
      const incoming = JSON.parse(await this.client.command('thread.create', JSON.stringify(command))) as ThreadSnapshot;
      if (revision !== this.authVersion) return;
      await this.flushDraft();
      if (revision !== this.authVersion) return;
      if (this.selected) this.attachmentDrafts.set(this.draftKey(this.selected), this.attachments);
      this.resetThreadImageViewport();
      this.selected = incoming.thread.id;
      this.snapshot = this.tracker.reconcile(undefined, incoming);
      this.seedNotifications(incoming);
      this.lastSyncedAt = Date.now();
      this.historyOnly = false;
      this.syncFailed = false;
      this.syncing = false;
      this.outcomeUnknown = false;
      this.draft = '';
      this.attachments = [];
      this.settings = incoming.settings || this.newSettings;
      this.search = '';
      if (this.mode === 'workspaces') this.workspace = incoming.thread.cwd;
      this.invalidateList();
      this.threads = [incoming.thread];
      this.screen = 'chat';
      this.clearVisibleThreadNotifications();
    } catch (caught) {
      if (revision === this.authVersion) {
        if (caught instanceof LiveCommandError) this.creationOutcomeUnknown = true;
        await this.fail(caught as Error);
      }
    }
    finally { if (revision === this.authVersion) this.busy = false; }
  }

  async send(): Promise<void> {
    const current = this.snapshot;
    if (!current || this.readOnly || !this.client || !this.ready || this.busy || this.sending || this.uploading || this.retryingWrite || this.permissionChangeState || this.deliveryOutcomePending) return;
    if (!this.draft.trim() && this.attachments.length === 0) return;
    const id = current.thread.id;
    const revision = this.authVersion;
    const draftKey = this.draftKey(id);
    const active = current.thread.status === 'active';
    const params: SendCommand = {
      threadId: id, text: this.draft, imageIds: this.attachments.map((attachment: Attachment) => attachment.id),
      expectedTurnId: active ? current.thread.activeTurnId : undefined,
      model: active ? undefined : this.settings.model,
      effort: active ? undefined : this.settings.effort,
      mode: active ? undefined : this.settings.mode
    };
    this.sending = true;
    this.outcomeUnknown = false;
    this.error = '';
    let acknowledged = false;
    this.commandNotices.set(draftKey, '上次发送的结果尚未确认，请先同步会话，避免重复发送。');
    try {
      await this.client.command('turn.send', JSON.stringify(params));
      acknowledged = true;
      if (this.commandNotices.get(draftKey) !== this.deliveryUnknownNotice) this.commandNotices.delete(draftKey);
      if (revision !== this.authVersion) {
        const saved = await this.drafts?.get(draftKey, '');
        if (saved === params.text) { await this.drafts?.delete(draftKey); await this.drafts?.flush(); }
        this.attachmentDrafts.delete(draftKey);
        return;
      }
      this.attachmentDrafts.delete(this.draftKey(id));
      if (this.selected === id) {
        if (this.draft === params.text) this.draft = '';
        this.attachments = this.attachments.filter((item: Attachment) => !params.imageIds.includes(item.id));
        await this.flushDraft();
        if (revision !== this.authVersion || this.selected !== id) return;
        const synchronization = this.syncSnapshot();
        this.sending = false;
        await synchronization;
      } else {
        const saved = await this.drafts?.get(this.draftKey(id), '');
        if (saved === params.text) {
          await this.drafts?.delete(this.draftKey(id));
          await this.drafts?.flush();
        }
      }
    } catch (caught) {
      if (revision !== this.authVersion) return;
      if (acknowledged) {
        this.error = '';
        if (!this.deliveryOutcomePending) this.notice = '消息已提交，会话暂未同步完成。请重新同步查看结果，不要重复发送。';
      } else {
        if (!(caught instanceof LiveCommandError)) this.commandNotices.delete(draftKey);
        if (this.selected === id) {
          this.outcomeUnknown = caught instanceof LiveCommandError;
          if (this.outcomeUnknown) this.notice = this.commandNotices.get(draftKey) || '';
          await this.fail(caught as Error);
        }
      }
    }
    finally { if (revision === this.authVersion) this.sending = false; }
  }

  private async commandFailure(threadId: string, error: Error): Promise<void> {
    if (error instanceof LiveCommandError) {
      this.commandNotices.set(this.draftKey(threadId), '上次操作的结果尚未确认，请同步并核对会话后再决定是否重试。');
      if (this.selected === threadId) {
        this.outcomeUnknown = true;
        this.notice = this.commandNotices.get(this.draftKey(threadId)) || '';
      }
    }
    if (this.selected === threadId) await this.fail(error);
  }

  async interrupt(): Promise<void> {
    const thread = this.snapshot?.thread;
    const client = this.client;
    if (this.readOnly || !thread?.activeTurnId || !client || !this.ready || this.busy || this.retryingWrite) return;
    const revision = this.authVersion;
    this.busy = true;
    try {
      const params: InterruptCommand = { threadId: thread.id, turnId: thread.activeTurnId };
      await client.command('turn.interrupt', JSON.stringify(params));
      if (revision === this.authVersion && this.selected === thread.id) await this.syncSnapshot();
    } catch (caught) { if (revision === this.authVersion) await this.commandFailure(thread.id, caught as Error); }
    finally { if (revision === this.authVersion) this.busy = false; }
  }

  async answerRequest(id: string, decision: string, answers: QuestionAnswer[]): Promise<void> {
    const client = this.client;
    const request = this.pendingRequests.find((entry: PendingRequest) => entry.id === id);
    if (this.readOnly || !client || !this.ready || this.busy || this.sending || this.retryingWrite || !request || this.requestState(id)) return;
    if (request.kind !== 'userInput' && !request.decisions?.includes(decision)) return;
    const revision = this.authVersion;
    const threadId = this.selected;
    const submission: RequestSubmission = { threadKey: this.draftKey(threadId), requestId: id, status: 'sending' };
    this.requestSubmissions = this.requestSubmissions.concat([submission]);
    this.busy = true;
    try {
      const values: Record<string, string[]> = {};
      answers.forEach((answer: QuestionAnswer) => { values[answer.id] = answer.answers; });
      const params: AnswerCommand = { requestId: id, decision: decision || undefined, answers: answers.length > 0 ? values : undefined };
      await client.command('request.respond', JSON.stringify(params));
      submission.status = 'sent';
      this.requestSubmissions = this.requestSubmissions.slice();
      if (revision === this.authVersion && this.selected === threadId) await this.syncSnapshot();
    } catch (caught) {
      if (submission.status !== 'sent') {
        if (caught instanceof LiveCommandError) submission.status = 'unknown';
        else this.requestSubmissions = this.requestSubmissions.filter((entry: RequestSubmission) => entry !== submission);
      }
      this.requestSubmissions = this.requestSubmissions.slice();
      if (revision === this.authVersion) await this.commandFailure(threadId, caught as Error);
    }
    finally { if (revision === this.authVersion) this.busy = false; }
  }

  requestState(id: string): string {
    const key = this.draftKey(this.selected);
    return this.requestSubmissions.find((entry: RequestSubmission) => entry.threadKey === key && entry.requestId === id)?.status ||
      (this.pendingRequests.find((request: PendingRequest) => request.id === id)?.responding ? 'confirming' : '');
  }

  requestStateLabel(id: string): string {
    const state = this.requestState(id);
    return state === 'sending' ? '提交中' : state ? '待确认' : '待处理';
  }

  private reconcileRequestSubmissions(): void {
    const current = this.snapshot;
    if (!current || current.thread.id !== this.selected) return;
    const key = this.draftKey(this.selected);
    this.requestSubmissions = this.requestSubmissions.filter((entry: RequestSubmission) =>
      entry.threadKey !== key || entry.status !== 'sent' ||
      current.pendingRequests.some((request: PendingRequest) => request.id === entry.requestId));
  }

  asyncQuestionRequests(item: ConversationItem): PendingRequest[] {
    const questions = unansweredQuestions(item, this.snapshot?.items || [], this.ignoredQuestionIds);
    if (questions.length === 0) return [];
    return [{ id: item.id, threadId: this.selected, kind: 'userInput', title: '回答 Codex 的问题', detail: '', questions: questions }];
  }

  asyncAnswerState(item: ConversationItem): string {
    if (!item.questions?.length) return '';
    if (unansweredQuestions(item, this.snapshot?.items || []).length === 0) return 'answered';
    const key = this.draftKey(this.selected);
    return this.asyncAnswers.find((entry: AsyncAnswerSubmission) => entry.threadKey === key && entry.itemId === item.id)?.status || '';
  }

  private reconcileAsyncAnswers(): void {
    const current = this.snapshot;
    if (!current || current.thread.id !== this.selected || this.previewOnly || this.historyOnly || current.cache) return;
    const key = this.draftKey(this.selected);
    const released: AsyncAnswerSubmission[] = [];
    let failed = false;
    for (const entry of this.asyncAnswers) {
      if (entry.threadKey !== key || !entry.receiptId) continue;
      const receipt = current.items.find((item: ConversationItem) => item.id === entry.receiptId && item.role === 'user');
      if (receipt?.delivery === 'unknown') {
        if (this.messageDeliveries.wasAcknowledged(this.deliveryThreadKey(this.selected), receipt.id)) released.push(entry);
        else entry.status = 'unknown';
      }
      if (receipt?.delivery === 'failed') { released.push(entry); failed = true; }
    }
    if (released.length) this.asyncAnswers = this.asyncAnswers.filter((entry: AsyncAnswerSubmission) => !released.includes(entry));
    if (failed) this.error = '回答发送失败，请核对会话后重新提交。';
    const confirmed = this.asyncAnswers.filter((entry: AsyncAnswerSubmission) => entry.threadKey === key && questionsAnswered(entry.questionIds, current.items));
    if (confirmed.some((entry: AsyncAnswerSubmission) => entry.error === this.error)) this.error = '';
    this.asyncAnswers = this.asyncAnswers.filter((entry: AsyncAnswerSubmission) => entry.threadKey !== key || !questionsAnswered(entry.questionIds, current.items));
    if (!this.asyncAnswers.some((entry: AsyncAnswerSubmission) => entry.threadKey === key && entry.status === 'unknown') && this.commandNotices.get(key) === this.asyncAnswerNotice) {
      this.commandNotices.delete(key);
      if (this.notice === this.asyncAnswerNotice) {
        this.outcomeUnknown = false;
        this.notice = '';
      }
    }
  }

  private updateAsyncAnswer(entry: AsyncAnswerSubmission, status: string): boolean {
    if (!this.asyncAnswers.includes(entry)) return false;
    if (!status) this.asyncAnswers = this.asyncAnswers.filter((candidate: AsyncAnswerSubmission) => candidate !== entry);
    else {
      entry.status = status;
      this.asyncAnswers = this.asyncAnswers.slice();
    }
    return true;
  }

  async answerAsyncQuestions(itemId: string, answers: QuestionAnswer[]): Promise<void> {
    const current = this.snapshot;
    const client = this.client;
    if (!current || this.readOnly || !client || !this.ready || this.busy || this.sending || this.uploading || this.retryingWrite || this.permissionChangeState || this.deliveryOutcomePending) return;
    const item = current.items.find((candidate: ConversationItem) => candidate.id === itemId);
    if (!item || !item.questions?.length || this.asyncAnswerState(item)) return;
    if (current.thread.status === 'active' && !current.thread.activeTurnId) {
      this.error = '当前任务状态尚未同步，请刷新后再提交回答。';
      return;
    }
    const questions = unansweredQuestions(item, current.items, this.ignoredQuestionIds);
    let text: string;
    try { text = asyncAnswerText(questions, answers); }
    catch (caught) { await this.fail(caught as Error); return; }
    const id = current.thread.id;
    const revision = this.authVersion;
    const selection = this.selectionVersion;
    const key = this.draftKey(id);
    const entry: AsyncAnswerSubmission = { threadKey: key, itemId: item.id,
      questionIds: questions.map((question: InputQuestion) => question.id), status: 'sending' };
    const params: SendCommand = { threadId: id, text: text, imageIds: [],
      expectedTurnId: current.thread.status === 'active' ? current.thread.activeTurnId : undefined };
    this.asyncAnswers = this.asyncAnswers.concat([entry]);
    this.busy = true;
    this.error = '';
    let acknowledged = false;
    try {
      const reply = JSON.parse(await client.command('turn.send', JSON.stringify(params))) as SendReply;
      if (typeof reply?.itemId === 'string') entry.receiptId = reply.itemId;
      acknowledged = true;
      this.updateAsyncAnswer(entry, 'sent');
      if (revision !== this.authVersion || selection !== this.selectionVersion || this.selected !== id) return;
      // Delivery events can arrive before this RPC supplies their receipt ID.
      this.reconcileAsyncAnswers();
      this.reconcileDeliveryOutcomes();
      const synchronization = this.syncSnapshot();
      this.busy = false;
      await synchronization;
    } catch (caught) {
      if (acknowledged) {
        if (revision === this.authVersion && selection === this.selectionVersion && this.selected === id) {
          if (!this.deliveryOutcomePending) this.notice = '回答已提交，会话暂未同步完成。请重新同步查看结果，不要重复提交。';
        }
      } else {
        const uncertain = caught instanceof LiveCommandError;
        if (uncertain) entry.error = (caught as Error).message;
        const retained = this.updateAsyncAnswer(entry, uncertain ? 'unknown' : '');
        if (uncertain && retained) this.commandNotices.set(key, this.asyncAnswerNotice);
        if (revision !== this.authVersion || selection !== this.selectionVersion || this.selected !== id) return;
        if (uncertain && retained) {
          this.outcomeUnknown = true;
          this.notice = this.asyncAnswerNotice;
        }
        if (retained) await this.fail(caught as Error);
      }
    } finally { if (revision === this.authVersion) this.busy = false; }
  }

  async pickImages(): Promise<void> {
    const api = this.api;
    const id = this.selected;
    const revision = this.authVersion;
    if (this.readOnly || !api || !id || this.uploading || !this.ready || this.retryingWrite) return;
    if (this.attachments.length >= 8) { this.error = '每条消息最多添加 8 张图片。'; return; }
    this.uploading = true;
    try {
      const picker = new photoAccessHelper.PhotoViewPicker();
      const selection = await picker.select({ MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE, maxSelectNumber: 8 - this.attachments.length });
      let attachments = this.attachments.slice();
      for (const uri of selection.photoUris) {
        if (this.readOnly || this.selected !== id || revision !== this.authVersion) break;
        let file: fileIo.File | undefined = undefined;
        let bytes = new ArrayBuffer(0);
        try {
          file = await fileIo.open(uri, fileIo.OpenMode.READ_ONLY);
          const info = await fileIo.stat(file.fd);
          const size = info.size;
          if (size <= 0 || size > 10 * 1024 * 1024) throw new Error('请选择 10 MiB 以内的图片。');
          bytes = new ArrayBuffer(size);
          const read = await fileIo.read(file.fd, bytes);
          if (read !== size) throw new Error('图片未读取完整，请重新选择。');
        } finally {
          if (file) {
            try { await fileIo.close(file); } catch {}
          }
        }
        const header = new Uint8Array(bytes);
        let mime = header[0] === 0x89 && header[1] === 0x50 ? 'image/png' : header[0] === 0xff && header[1] === 0xd8 ? 'image/jpeg' : header[0] === 0x52 && header[8] === 0x57 ? 'image/webp' : '';
        if (!mime) {
          const source = image.createImageSource(bytes);
          const packer = image.createImagePacker();
          try { bytes = await packer.packToData(source, { format: 'image/jpeg', quality: 90 }); mime = 'image/jpeg'; }
          finally { await packer.release(); await source.release(); }
        }
        if (this.readOnly || this.selected !== id || revision !== this.authVersion) break;
        const uploaded = await api.upload(bytes, mime);
        if (this.readOnly || this.selected !== id || revision !== this.authVersion) break;
        const attachment: Attachment = { id: uploaded.id, url: uploaded.url, name: `图片 ${attachments.length + 1}`, localUri: uri };
        attachments = [...attachments, attachment];
        this.attachments = attachments;
      }
    } catch (caught) { if (revision === this.authVersion) await this.fail(caught as Error); }
    finally { if (revision === this.authVersion) this.uploading = false; }
  }
  removeAttachment(id: string): void {
    if (!this.readOnly) this.attachments = this.attachments.filter((item: Attachment) => item.id !== id);
  }
  get previewImageUri(): string {
    return this.previewImagePath ? this.imageUrl(this.previewImagePath) : '';
  }
  imageUrl(path: string): string { return this.imageCache.get(this.draftKey(path)) || ''; }
  imageHeaders(): Record<string, string> { return {}; }
  private resetThreadImageViewport(): void {
    this.visibleImageKeys.clear();
    this.prefetchedImageKeys.clear();
    this.previewImageKey = '';
    this.previewImagePath = '';
  }
  private touchCachedImage(key: string): void {
    const uri = this.imageCache.get(key);
    if (!uri) return;
    this.imageCache.delete(key);
    this.imageCache.set(key, uri);
  }
  private isProtectedImageKey(key: string): boolean {
    return (!!this.previewImageKey && key === this.previewImageKey) || this.visibleImageKeys.has(key);
  }
  async setVisibleImages(paths: string[]): Promise<void> {
    const nextVisible = new Set<string>();
    const maxVisibleProtected = Math.max(0, this.maxCachedImages - (this.previewImageKey ? 1 : 0));
    const missing: string[] = [];
    let changed = false;
    for (const path of paths) {
      if (!safeImagePath(path)) continue;
      const key = this.draftKey(path);
      if (nextVisible.has(key)) continue;
      if (nextVisible.size < maxVisibleProtected) {
        nextVisible.add(key);
        if (!this.visibleImageKeys.has(key)) changed = true;
      }
      if (this.imageCache.has(key)) {
        this.touchCachedImage(key);
      } else {
        missing.push(path);
      }
    }
    if (!changed && nextVisible.size !== this.visibleImageKeys.size) changed = true;
    this.visibleImageKeys = nextVisible;
    if (changed) this.trimImageCache();
    if (missing.length > 0) {
      await this.enqueueImages(missing, true);
    }
  }
  async setPreviewImage(path: string): Promise<void> {
    if (!path || !safeImagePath(path)) {
      const hadPreview = !!this.previewImageKey || !!this.previewImagePath;
      this.previewImagePath = '';
      this.previewImageKey = '';
      if (hadPreview) this.trimImageCache();
      return;
    }
    const key = this.draftKey(path);
    this.previewImagePath = path;
    this.previewImageKey = key;
    if (this.imageCache.has(key)) {
      this.touchCachedImage(key);
      return;
    }
    await this.enqueueImages([path], true);
  }
  async requestImage(path: string): Promise<void> {
    if (!safeImagePath(path)) return;
    const key = this.draftKey(path);
    if (this.imageCache.has(key)) {
      this.touchCachedImage(key);
      return;
    }
    await this.enqueueImages([path], true);
  }
  private async cleanupOrphanedImageCache(cacheDir: string): Promise<void> {
    try {
      const names = await fileIo.listFile(cacheDir);
      for (const name of names) {
        if (!name.startsWith('codex-image-')) continue;
        const uri = `file://${cacheDir}/${name}`;
        let active = false;
        this.imageCache.forEach((cachedUri: string) => {
          if (cachedUri === uri) active = true;
        });
        if (!active) {
          try { await fileIo.unlink(`${cacheDir}/${name}`); } catch {}
        }
      }
    } catch { /* Startup temp cache cleanup is best-effort. */ }
  }
  private evictCachedImage(key: string): void {
    const uri = this.imageCache.get(key);
    this.imageCache.delete(key);
    if (uri && uri.startsWith('file://')) {
      void fileIo.unlink(uri.slice('file://'.length)).catch(() => {});
    }
  }
  private trimImageCache(maxEntries: number = this.maxCachedImages): void {
    if (this.imageCache.size <= maxEntries) return;
    const keys = Array.from(this.imageCache.keys());
    for (const candidate of keys) {
      if (this.imageCache.size <= maxEntries) break;
      if (this.isProtectedImageKey(candidate)) continue;
      this.evictCachedImage(candidate);
    }
    if (this.imageCache.size > maxEntries) {
      const remaining = Array.from(this.imageCache.keys());
      for (const candidate of remaining) {
        if (this.imageCache.size <= maxEntries) break;
        if (this.previewImageKey && candidate === this.previewImageKey) continue;
        this.evictCachedImage(candidate);
      }
    }
  }
  private async enqueueImages(paths: string[], priority: boolean): Promise<void> {
    const api = this.api;
    const context = this.context;
    if (!api || !context) return;
    const revision = this.authVersion;
    const waits: Promise<void>[] = [];
    const inserted: QueuedImageTask[] = [];
    const seen = new Set<string>();
    for (const path of paths) {
      if (!safeImagePath(path)) continue;
      const key = this.draftKey(path);
      if (seen.has(key)) continue;
      seen.add(key);
      if (this.imageCache.has(key)) {
        if (priority) this.touchCachedImage(key);
        continue;
      }
      const pendingKey = `${revision}|${key}`;
      const existing = this.imageTasks.get(pendingKey);
      if (existing) {
        if (priority) {
          const queuedIndex = this.imageQueue.findIndex((entry: QueuedImageTask) => entry.pendingKey === pendingKey);
          if (queuedIndex > 0) {
            const promoted = this.imageQueue.splice(queuedIndex, 1)[0];
            this.imageQueue.unshift(promoted);
          }
        }
        waits.push(existing);
        continue;
      }
      let finish: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        finish = resolve;
      });
      this.imagePending.add(pendingKey);
      this.imageTasks.set(pendingKey, promise);
      inserted.push({
        api: api,
        context: context,
        revision: revision,
        path: path,
        key: key,
        pendingKey: pendingKey,
        resolve: finish
      });
      waits.push(promise);
    }
    if (inserted.length > 0) {
      if (priority) {
        this.imageQueue = inserted.concat(this.imageQueue);
      } else {
        for (const task of inserted) this.imageQueue.push(task);
      }
      this.pumpImageQueue();
    }
    if (waits.length > 0) {
      await Promise.all(waits);
    }
  }
  private pumpImageQueue(): void {
    while (this.imageActiveWorkers < this.maxImageConcurrency && this.imageQueue.length > 0) {
      const next = this.imageQueue.shift();
      if (!next) break;
      this.imageActiveWorkers++;
      void this.runImageTask(next);
    }
  }
  private async runImageTask(task: QueuedImageTask): Promise<void> {
    try {
      if (task.revision !== this.authVersion || this.api !== task.api || this.draftKey(task.path) !== task.key) return;
      if (this.imageCache.has(task.key)) return;
      const bytes = await task.api.image(task.path);
      if (task.revision !== this.authVersion || this.api !== task.api || this.draftKey(task.path) !== task.key) return;
      const filePath = `${task.context.cacheDir}/codex-image-${util.generateRandomUUID(true)}`;
      let file: fileIo.File | undefined = undefined;
      try {
        file = await fileIo.open(filePath, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
        await fileIo.write(file.fd, bytes);
      } finally {
        if (file) {
          try { await fileIo.close(file); } catch {}
        }
      }
      if (task.revision !== this.authVersion || this.api !== task.api || this.draftKey(task.path) !== task.key) {
        void fileIo.unlink(filePath).catch(() => {});
        return;
      }
      const nextUri = `file://${filePath}`;
      const previousUri = this.imageCache.get(task.key);
      if (previousUri && previousUri !== nextUri && previousUri.startsWith('file://')) {
        void fileIo.unlink(previousUri.slice('file://'.length)).catch(() => {});
      }
      this.imageCache.delete(task.key);
      this.imageCache.set(task.key, nextUri);
      this.trimImageCache();
      this.imageVersion++;
    } catch { /* The message remains readable if an image cannot be retrieved. */ }
    finally {
      this.imagePending.delete(task.pendingKey);
      this.imageTasks.delete(task.pendingKey);
      this.imageActiveWorkers = Math.max(0, this.imageActiveWorkers - 1);
      task.resolve();
      this.pumpImageQueue();
    }
  }
  private async cacheImages(): Promise<void> {
    const api = this.api;
    const context = this.context;
    if (!api || !context) return;
    const revision = this.authVersion;
    const items = this.snapshot?.items || [];
    const contextUser = this.snapshot?.contextUser;
    const orderedPaths: string[] = [];
    const orderedKeys: string[] = [];
    const seen = new Set<string>();
    for (const item of contextUser ? [contextUser].concat(items) : items) {
      for (const path of item.images || []) {
        if (!safeImagePath(path)) continue;
        const key = this.draftKey(path);
        if (seen.has(key)) continue;
        seen.add(key);
        orderedPaths.push(path);
        orderedKeys.push(key);
      }
    }
    const priorityPaths: string[] = [];
    const selectedKeys = new Set<string>();
    if (this.previewImagePath && safeImagePath(this.previewImagePath)) {
      const previewKey = this.draftKey(this.previewImagePath);
      if (!this.imageCache.has(previewKey)) priorityPaths.push(this.previewImagePath);
      selectedKeys.add(previewKey);
    }
    for (let i = 0; i < orderedPaths.length; i++) {
      const key = orderedKeys[i];
      if (this.visibleImageKeys.has(key)) {
        if (!this.imageCache.has(key)) priorityPaths.push(orderedPaths[i]);
        selectedKeys.add(key);
      }
    }
    let residentCount = selectedKeys.size;
    for (let i = 0; i < orderedKeys.length; i++) {
      const key = orderedKeys[i];
      if (selectedKeys.has(key)) continue;
      const pendingKey = `${revision}|${key}`;
      if (this.imageCache.has(key) || this.imagePending.has(pendingKey)) {
        residentCount++;
      }
    }
    let budget = Math.max(0, this.maxCachedImages - residentCount);
    const tailStart = Math.max(0, orderedPaths.length - this.maxCachedImages);
    const backgroundReversed: string[] = [];
    const protectedCap = Math.max(0, this.maxCachedImages - selectedKeys.size);
    let freshTailAdded = 0;
    for (let i = orderedPaths.length - 1; i >= tailStart; i--) {
      const path = orderedPaths[i];
      const key = orderedKeys[i];
      const pendingKey = `${revision}|${key}`;
      const isFresh = !this.prefetchedImageKeys.has(key);
      if (selectedKeys.has(key) || this.imageCache.has(key) || this.imagePending.has(pendingKey)) continue;
      if (budget > 0) {
        backgroundReversed.push(path);
        budget--;
      } else if (isFresh && i >= orderedPaths.length - protectedCap && freshTailAdded < protectedCap) {
        backgroundReversed.push(path);
        freshTailAdded++;
      }
    }
    for (const key of orderedKeys) {
      this.prefetchedImageKeys.add(key);
    }
    const backgroundPaths = backgroundReversed.reverse();
    const tasks: Promise<void>[] = [];
    if (priorityPaths.length > 0) tasks.push(this.enqueueImages(priorityPaths, true));
    if (backgroundPaths.length > 0) tasks.push(this.enqueueImages(backgroundPaths, false));
    if (tasks.length > 0) await Promise.all(tasks);
  }

  async loadDevices(): Promise<void> {
    const api = this.api;
    if (!api) return;
    const revision = this.authVersion;
    const screen = this.screen;
    const selection = this.selectionVersion;
    const foreground = this.foregroundVersion;
    try {
      const result = await api.devices();
      if (revision === this.authVersion && foreground === this.foregroundVersion) this.devices = result.data;
    } catch (caught) {
      if (revision !== this.authVersion || api !== this.api) return;
      if ((caught instanceof GatewayError && caught.status === 401) ||
        (foreground === this.foregroundVersion && this.foregroundActive &&
          screen === this.screen && selection === this.selectionVersion)) await this.fail(caught as Error);
    }
  }
  async revokeDevice(id: string): Promise<void> {
    const api = this.api;
    if (!api || this.busy) return;
    const revision = this.authVersion;
    this.busy = true;
    try {
      await api.revoke(id);
      if (revision !== this.authVersion) return;
      if (id === this.boot?.device.id) await this.forget();
      else await this.loadDevices();
    } catch (caught) { if (revision === this.authVersion) await this.fail(caught as Error); }
    finally { if (revision === this.authVersion) this.busy = false; }
  }
  async logout(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.client?.close();
    this.live = false;
    let warning = '';
    const revision = this.authVersion;
    try { await this.api?.logout(); }
    catch { warning = '已清除本机登录。网关暂不可达，请在电脑上核对客户端是否已撤销。'; }
    if (revision !== this.authVersion) return;
    try { await this.forget(); this.notice = warning; }
    catch (caught) { this.error = (caught as Error).message; }
    finally { this.busy = false; }
  }
  private async expired(): Promise<void> {
    const expected = this.authVersion + 1;
    try { await this.forget(); if (this.authVersion === expected) this.error = '客户端登录已失效，请重新配对。'; }
    catch (caught) { if (this.authVersion === expected) this.error = (caught as Error).message; }
  }
  private async forget(): Promise<void> {
    const serverId = this.activeServerId;
    this.switchVersion++;
    const origin = this.api?.origin;
    const cookie = this.api?.cookie;
    await this.leaveContext();
    await this.clearServerCache(serverId);
    const revision = this.authVersion;
    if (origin) {
      await this.vault.clear(origin, cookie);
      this.servers = this.servers.map((entry: ServerEntry) => {
        if (entry.profile.origin !== origin || entry.profile.cookie !== cookie) return entry;
        const profile = entry.profile;
        entry.profile = new ServerProfile(profile.id, profile.origin, '', profile.deviceName, profile.name, profile.lastTargetId, profile.updatedAt);
        entry.error = '需要配对';
        return entry;
      });
    }
    if (revision === this.authVersion) this.screen = 'servers';
  }

  private async leaveContext(): Promise<void> {
    this.invalidateForegroundReads();
    this.historyPrefetchUnsupported = undefined;
    this.historyPrefetchLedger.clear();
    this.flushPendingDeltas();
    this.rememberSnapshot();
    this.prefetchedHistory.clear();
    clearTimeout(this.historySaveTimer);
    this.historySaveTimer = -1;
    const draftSaved = this.flushDraft();
    if (this.selected) this.attachmentDrafts.set(this.draftKey(this.selected), this.attachments);
    this.authVersion++;
    this.messageDeliveries.clear();
    this.listVersion++;
    this.selectionVersion++;
    this.client?.close();
    this.client = undefined;
    this.api = undefined;
    this.identifiedApi = undefined;
    this.boot = undefined;
    this.live = false;
    this.syncing = false;
    this.historyOnly = false;
    this.syncFailed = false;
    this.lastSyncedAt = 0;
    this.outcomeUnknown = false;
    this.creationOutcomeUnknown = false;
    this.syncError = '';
    diagnosticLog.clear();
    this.selected = '';
    this.snapshot = undefined;
    this.previewOnly = false;
    this.draftLoading = false;
    this.snapshotTask = undefined;
    this.snapshotTaskKey = '';
    this.permissionOptions = undefined;
    this.permissionOptionsLoading = false;
    this.permissionOptionsScope = '';
    this.permissionOptionsVersion++;
    this.threads = [];
    this.threadVisibility = [];
    this.threadReadState = undefined;
    this.threadReadIndex.clear();
    this.threadReadWritable = false;
    this.threadNameUpdates = [];
    this.renameScope = '';
    this.renameName = '';
    this.renameError = '';
    this.notificationBaselines.clear();
    this.threadNameRevision++;
    this.questionDismissals = [];
    this.showHidden = false;
    this.workspaces = [];
    this.workspaceVisibility.clear();
    this.workspacePins = [];
    this.expandedWorkspaces = [];
    this.workspacePages = [];
    this.workspaceReads.clear();
    this.workspaceRefreshPending.clear();
    this.devices = [];
    this.nextThreads = '';
    this.draft = '';
    this.attachments = [];

    this.mode = 'workspaces';
    this.workspace = null;
    this.search = '';
    this.screen = 'servers';
    this.activeServerId = '';
    this.activeTargetId = '';
    this.models = [];
    this.rateLimits = undefined;
    this.rateLimitsLoading = false;
    this.quotaVersion++;
    clearTimeout(this.quotaTimer);
    clearTimeout(this.visibilityTimer);
    this.settings = {};
    this.newSettings = {};
    this.newProject = '';
    this.newWorkspaceMode = 'existing';
    this.newCwd = '';
    this.newProjectsLoading = false;
    this.newProjectsError = '';
    this.newProjectsVersion++;
    this.error = '';
    this.notice = '';
    this.listBusy = false;
    this.loading = false;
    this.busy = false;
    this.olderBusy = false;
    this.sending = false;
    this.uploading = false;
    this.retryingWrite = false;
    this.refreshTask = undefined;
    this.refreshAgain = false;
    this.refreshListScope = '';
    this.tracker.reset();
    clearTimeout(this.searchTimer);
    clearTimeout(this.workspaceTimer);
    clearTimeout(this.draftTimer);
    this.workspaceTimer = -1;
    const canceledQueue = this.imageQueue.splice(0, this.imageQueue.length);
    for (const queuedTask of canceledQueue) {
      this.imagePending.delete(queuedTask.pendingKey);
      this.imageTasks.delete(queuedTask.pendingKey);
      queuedTask.resolve();
    }
    this.resetThreadImageViewport();
    for (const uri of this.imageCache.values()) {
      void fileIo.unlink(uri.slice('file://'.length)).catch(() => {});
    }
    this.imageCache.clear();
    this.imagePending.clear();
    this.imageTasks.clear();
    this.imageVersion++;
    await draftSaved;
  }
  private async fail(error: Error): Promise<void> {
    if (error instanceof GatewayError && error.status === 401 && this.api?.cookie) { await this.expired(); return; }
    this.error = error.message || '操作失败，请重试。';
  }
}
