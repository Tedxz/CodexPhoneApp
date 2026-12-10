import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type SetStateAction,
} from 'react';
import type {
  Bootstrap,
  ConversationItem,
  Device,
  ModelOption,
  PermissionOptions,
  Project,
  RateLimitsSnapshot,
  RequestAnswer,
  QuestionAnswer,
  SessionSettings,
  TargetSummary,
  ThreadSnapshot,
  ThreadSummary,
  ThreadVisibilitySummary,
  WorkspaceSummary,
} from '../shared/protocol';
import { api, ApiError, LiveClient, LiveCommandError } from './api';
import { describeSync } from '../shared/sync';
import { validHistoryBase, rebaseHistoryWindow } from '../shared/history-sync';
import {
  browserCacheStorage,
  PersistentWorkspaceCache,
  type CachedCatalog,
} from './persistent-cache';
import { sanitizeDiagnosticReport } from '../shared/diagnostics';
import { diagnostics } from './diagnostics';
import { readLatestSnapshot, SnapshotReads } from './sync';
import { readIncrementalHistory } from './history-read';
import { HistoryContentVersions, HistoryPrefetcher } from './history-prefetch';
import { remainingDraftAttachments, remainingDraftText } from './draft-submission';
import { MessageDeliveries } from './message-delivery';
import {
  SnapshotPreviewCache,
  snapshotPreview,
  snapshotAheadOf,
  compatiblePreview,
  confirmedSnapshot,
} from './snapshot-preview';
import {
  questionDismissalsKey,
  unansweredQuestions,
  type QuestionDismissal,
} from '../shared/async-questions';
import { readQuestionDismissals, storeQuestionDismissal } from './question-dismissals';
import {
  creationLocation,
  creationPathError,
  selectCreationProject,
  type CreationLocationMode,
} from './creation-projects';
import { CreationLocationPicker } from './CreationLocationPicker';
import { AsyncQuestionCard } from './AsyncQuestionCard';
import { AsyncQuestionInbox, pendingAsyncQuestions } from './AsyncQuestionInbox';
import { CompactSyncStatus } from './CompactSyncStatus';
import { RequestSubmissions, type RequestSubmission } from './approval-requests';
import { WeeklyQuota, mergeRateLimitRead } from './WeeklyQuota';
import { PermissionModeChanges, permissionChangeConfirmed } from './permission-modes';
import { ThreadNameEditor, type ThreadNameResult } from './ThreadNameEditor';
import { BrowserSessionNotifications } from './session-notifications';
import { NotificationSettings } from './NotificationSettings';
import {
  ThreadNameChanges,
  ThreadNameTracker,
  renamedThreadTitle,
  threadNameError,
  type ThreadName,
} from './thread-names';
import {
  AsyncAnswerSubmissions,
  prepareAsyncAnswer,
  type AsyncAnswerSubmission,
} from './async-questions';
import {
  applyEvent,
  describeError,
  readDraft,
  storeDraft,
  SnapshotTracker,
  safeImageUrl,
} from './state';
import {
  loadTargetDirectory,
  readSelectedTarget,
  storeSelectedTarget,
  StaleTargetRequest,
  TargetRequestScope,
  targetPath,
  type TargetDirectory,
} from './targets';
import { Icon, Message, MessageTime, ModelControls, PromptDialog, RequestCard } from './components';
import { ThreadBrowser } from './ThreadBrowser';
import { ActivityTimeline } from './ActivityGroup';
import {
  captureTimelineAnchor,
  restoreTimelineAnchor,
  type TimelineAnchor,
} from './timeline-anchor';
import { threadMatchesScope, updateVisibleThreads } from './thread-browser';
import { WorkspaceVisibilityTracker } from './workspace-visibility';
import {
  browserIdentityPayload,
  clientTypeLabel,
  identifyBrowserSession,
  readBrowserIdentity,
} from './device-client';

const pairingFromUrl = new URLSearchParams(location.hash.slice(1)).get('pair') || '';
if (pairingFromUrl) history.replaceState(null, '', location.pathname + location.search);
interface Attachment {
  id: string;
  url: string;
  name: string;
}
interface BrowserQuery {
  mode: 'all' | 'workspaces';
  workspace: string | null;
  search: string;
}
const initialBrowserQuery: BrowserQuery = { mode: 'all', workspace: null, search: '' };
const catalogQueryKey = (query: BrowserQuery) =>
  JSON.stringify([query.mode, query.workspace, query.search.trim().slice(0, 200)]);
const cachedOwnerKey = 'codex-phone:history-owner:v1';
const timeLabel = (time: number) =>
  time
    ? new Intl.DateTimeFormat('zh-CN', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(time)
    : '';
export function App() {
  const [directory, setDirectory] = useState<TargetDirectory | null>(null);
  const [targetId, setTargetId] = useState(readSelectedTarget);
  const [directoryError, setDirectoryError] = useState('');
  const requestVersion = useRef(0);
  const attachmentStore = useRef(new Map<string, Map<string, Attachment[]>>());
  const refreshDirectory = useCallback(async () => {
    const version = ++requestVersion.current;
    try {
      const next = await loadTargetDirectory();
      if (version !== requestVersion.current) return;
      setDirectory(next);
      setDirectoryError('');
    } catch (error) {
      if (version !== requestVersion.current) return;
      if (error instanceof ApiError && error.status === 401) {
        // No machine request is made before login. Discovery runs again after pairing.
        setDirectory((current) => current || { targets: [], legacy: true });
      } else setDirectoryError(describeError(error));
    }
  }, []);
  useEffect(() => {
    void refreshDirectory();
    const visible = () => {
      if (document.visibilityState === 'visible') void refreshDirectory();
    };
    const timer = setInterval(visible, 10000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      requestVersion.current++;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refreshDirectory]);
  const chooseTarget = (id: string) => {
    storeSelectedTarget(id);
    setTargetId(id);
  };
  const selectedTarget = directory?.targets.find((target) => target.id === targetId);
  if (!directory || (directory.targets.length > 0 && !selectedTarget))
    return (
      <main className="pair-shell">
        <section className="pair-card">
          <h2>{directory ? '机器配置已变更' : '连接你的机器'}</h2>
          <p role="status">
            {directoryError ||
              (directory
                ? '上次使用的机器已不在当前网关配置中，请选择另一台机器。'
                : '正在读取机器列表…')}
          </p>
          {directory && (
            <TargetPicker targets={directory.targets} targetId="" onChange={chooseTarget} />
          )}
          <button className="secondary" onClick={() => void refreshDirectory()}>
            重新读取机器列表
          </button>
        </section>
      </main>
    );
  const currentId = directory.targets.length ? targetId : 'local';
  if (!attachmentStore.current.has(currentId)) attachmentStore.current.set(currentId, new Map());
  return (
    <TargetWorkspace
      key={`${directory.legacy ? 'legacy' : 'targets'}:${currentId}`}
      targetId={currentId}
      legacy={directory.legacy}
      targets={directory.targets}
      directoryError={directoryError}
      onChooseTarget={chooseTarget}
      onRefreshTargets={refreshDirectory}
      attachmentsByThread={attachmentStore.current.get(currentId)!}
    />
  );
}

function TargetPicker({
  targets,
  targetId,
  onChange,
}: {
  targets: TargetSummary[];
  targetId: string;
  onChange(id: string): void;
}) {
  const target = targets.find((item) => item.id === targetId);
  return (
    <label className="target-picker">
      <span>Codex 机器</span>
      <select
        aria-label="选择 Codex 机器"
        value={targetId}
        onChange={(event) => onChange(event.target.value)}
      >
        {!targetId && (
          <option value="" disabled>
            选择一台机器
          </option>
        )}
        {targets.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name} · {item.kind === 'ssh' ? 'SSH' : '本机'} ·{' '}
            {item.connection.connected ? '已连接' : item.connection.message}
          </option>
        ))}
      </select>
      {target && (
        <small title={target.connection.message}>
          <span
            className={`connection-dot ${target.connection.connected ? 'connected' : 'offline'}`}
          />{' '}
          {target.connection.message}
        </small>
      )}
    </label>
  );
}

function TargetWorkspace({
  targetId,
  legacy,
  targets,
  directoryError,
  onChooseTarget,
  onRefreshTargets,
  attachmentsByThread,
}: {
  targetId: string;
  legacy: boolean;
  targets: TargetSummary[];
  directoryError: string;
  onChooseTarget(id: string): void;
  onRefreshTargets(): Promise<void>;
  attachmentsByThread: Map<string, Attachment[]>;
}) {
  const [targetScope] = useState(() => new TargetRequestScope(targetId, legacy));
  const threadNameTracker = useRef(new ThreadNameTracker());
  const [threadNames, setThreadNames] = useState<ThreadName[]>([]);
  const targetApi = useCallback(
    <T,>(path: string, options?: RequestInit) => targetScope.fetch<T>(path, options),
    [targetScope],
  );
  const loadWorkspaceThreads = useCallback(
    (
      cwd: string,
      cursor?: string,
      preview?: (page: { data: ThreadSummary[]; nextCursor: string | null }) => void,
    ) => {
      const key = catalogQueryKey({ mode: 'workspaces', workspace: cwd, search: '' });
      if (!cursor) {
        const saved = durableCache.current?.catalog(key);
        if (saved?.threads) preview?.({ data: saved.threads, nextCursor: null });
      }
      const nameRevision = threadNameTracker.current.revision;
      const params = new URLSearchParams({ cwd });
      if (cursor) params.set('cursor', cursor);
      return targetApi<{ data: ThreadSummary[]; nextCursor: string | null }>(
        `/threads?${params}`,
      ).then((result) => {
        const data = threadNameTracker.current.reconcile(result.data, nameRevision);
        setThreadNames(threadNameTracker.current.values());
        if (!cursor)
          durableCache.current?.putCatalog(key, { threads: data, nextCursor: result.nextCursor });
        setLoadedWorkspaceThreads((previous) =>
          [
            ...previous.filter(
              (thread) =>
                thread.cwd !== cwd || (!!cursor && !data.some((item) => item.id === thread.id)),
            ),
            ...data,
          ].slice(-500),
        );
        return { ...result, data };
      });
    },
    [targetApi],
  );
  const targetName = targets.find((target) => target.id === targetId)?.name || '本机';
  const [, updateNotifications] = useState(0);
  const notificationOpen = useRef<(id: string) => void>(() => {});
  const [notifications] = useState(
    () =>
      new BrowserSessionNotifications(
        location.origin,
        targetId,
        {
          getItem: (key) => localStorage.getItem(key),
          setItem: (key, value) => localStorage.setItem(key, value),
        },
        (id) => notificationOpen.current(id),
        () => updateNotifications((value) => value + 1),
      ),
  );
  const authRevision = useRef(0);
  const refreshTask = useRef<Promise<void> | null>(null);
  const refreshAgain = useRef(false);
  const refreshForce = useRef(false);
  const refreshForChat = useRef(false);
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [checked, setChecked] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [error, setErrorState] = useState('');
  const [notice, setNotice] = useState('');
  const asyncErrorOwner = useRef<AsyncAnswerSubmission | null>(null);
  const requestErrorOwner = useRef<RequestSubmission | null>(null);
  const setError = useCallback((value: SetStateAction<string>) => {
    asyncErrorOwner.current = null;
    requestErrorOwner.current = null;
    setErrorState(value);
  }, []);
  const [browserIdentity] = useState(readBrowserIdentity);
  const [identityNotice, setIdentityNotice] = useState(browserIdentity.notice);
  const [live, setLive] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncFailed, setSyncFailed] = useState(false);
  const syncError = useRef('');
  const [historyOnly, setHistoryOnly] = useState(false);
  const [previewOnly, setPreviewOnly] = useState(false);
  const previewOnlyRef = useRef(false);
  const previewCache = useRef(new SnapshotPreviewCache());
  const durableCache = useRef<PersistentWorkspaceCache | null>(null);
  const canonicalHistory = useRef(new Map<string, ThreadSnapshot>());
  const historyPrefetch = useRef<HistoryPrefetcher | null>(null);
  const historyEventVersions = useRef(new HistoryContentVersions());
  const rememberHistory = useCallback((value: ThreadSnapshot) => {
    // A background read can be newer than the retained chat snapshot after returning to the list.
    // Only a new authoritative sync may replace that replica, never saving the old view again.
    if (value.delta || previewCache.current.isPrefetched(value.thread.id)) return;
    previewCache.current.put(value);
    const base = previewCache.current.get(value.thread.id);
    if (!value.cache && validHistoryBase(value))
      canonicalHistory.current.set(value.thread.id, structuredClone(value));
    else if (!canonicalHistory.current.has(value.thread.id) && base && validHistoryBase(base))
      canonicalHistory.current.set(value.thread.id, base);
    while (canonicalHistory.current.size > 10)
      canonicalHistory.current.delete(canonicalHistory.current.keys().next().value!);
    durableCache.current?.putSnapshot(value);
  }, []);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | undefined>();
  const [genericOutcomeUnknown, setOutcomeUnknown] = useState(false);
  const [creationOutcomeUnknown, setCreationOutcomeUnknown] = useState(false);
  const uncertainThreads = useRef(new Set<string>());
  const messageDeliveries = useRef(new MessageDeliveries());
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [loadedWorkspaceThreads, setLoadedWorkspaceThreads] = useState<ThreadSummary[]>([]);
  const [prefetchCandidates, setPrefetchCandidates] = useState<ThreadVisibilitySummary[]>([]);
  const [nextThreads, setNextThreads] = useState<string | null>(null);
  const [browserQuery, setBrowserQuery] = useState<BrowserQuery>(initialBrowserQuery);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const workspaceVisibility = useRef(new WorkspaceVisibilityTracker());
  const [listBusy, setListBusy] = useState(false);
  const [listError, setListError] = useState('');
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const [contextPromptId, setContextPromptId] = useState<string | null>(null);
  const [contextPromptTop, setContextPromptTop] = useState(0);
  const [expandedPrompt, setExpandedPrompt] = useState<ConversationItem | null>(null);
  const [mobileChat, setMobileChat] = useState(false);
  const mobileChatRef = useRef(false);
  mobileChatRef.current = mobileChat;
  const [loading, setLoading] = useState(false);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [rateLimits, setRateLimits] = useState<RateLimitsSnapshot>();
  const rateLimitsVersion = useRef(0);
  const [permissionOptions, setPermissionOptions] = useState<{
    threadId: string;
    data?: PermissionOptions;
  }>();
  const permissionOptionsVersion = useRef(0);
  const permissionChanges = useRef(new PermissionModeChanges());
  const nameChanges = useRef(new ThreadNameChanges());
  const [, updateNameChanges] = useState(0);
  const [settings, setSettings] = useState<SessionSettings>({});
  const [modelControlsOpen, setModelControlsOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachmentDrafts = useRef(attachmentsByThread);
  const [sendingDraft, setSending] = useState(false);
  const asyncSubmissions = useRef(new AsyncAnswerSubmissions());
  const [dismissalState, setDismissalState] = useState<{
    entries: QuestionDismissal[];
    error: string;
  }>(() => {
    try {
      return { entries: readQuestionDismissals(location.origin, targetId), error: '' };
    } catch {
      return { entries: [], error: '无法读取已忽略的问题，本次仍显示未回答问题。' };
    }
  });
  const requestSubmissions = useRef(new RequestSubmissions());
  notifications.setIgnoredQuestions(dismissalState.entries);
  const [, updateAsyncSubmissions] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [restoringEdit, setRestoringEdit] = useState(false);
  const [modal, setModal] = useState<'new' | 'settings' | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [newProject, setNewProject] = useState('');
  const [newLocationMode, setNewLocationMode] = useState<CreationLocationMode>('existing');
  const [newCwd, setNewCwd] = useState('');
  const [newProjects, setNewProjects] = useState<Project[]>([]);
  const [newProjectsWarning, setNewProjectsWarning] = useState('');
  const [newProjectsLoading, setNewProjectsLoading] = useState(false);
  const [newProjectsError, setNewProjectsError] = useState('');
  const newProjectsVersion = useRef(0);
  const newDialogOpen = useRef(false);
  const [newSettings, setNewSettings] = useState<SessionSettings>({});
  const [creating, setCreating] = useState(false);
  const [pairToken, setPairToken] = useState(pairingFromUrl);
  const [deviceName, setDeviceName] = useState(
    /iPhone|iPad/.test(navigator.userAgent)
      ? '我的 iPhone'
      : /Android/.test(navigator.userAgent)
        ? '我的 Android'
        : '我的浏览器',
  );
  const [pairing, setPairing] = useState(false);
  const snapshotRef = useRef<ThreadSnapshot | null>(null);
  const selected = useRef<string | null>(null);
  const updateNotificationView = useCallback(() => {
    const threadId = snapshotRef.current?.thread.id;
    const chatVisible = mobileChatRef.current || window.matchMedia('(min-width: 701px)').matches;
    notifications.setView({
      threadId: chatVisible && threadId === selected.current ? threadId : undefined,
      visible: document.visibilityState === 'visible',
      focused: document.hasFocus(),
    });
  }, [notifications]);
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 701px)');
    updateNotificationView();
    document.addEventListener('visibilitychange', updateNotificationView);
    window.addEventListener('focus', updateNotificationView);
    window.addEventListener('blur', updateNotificationView);
    desktop.addEventListener('change', updateNotificationView);
    return () => {
      document.removeEventListener('visibilitychange', updateNotificationView);
      window.removeEventListener('focus', updateNotificationView);
      window.removeEventListener('blur', updateNotificationView);
      desktop.removeEventListener('change', updateNotificationView);
    };
  }, [mobileChat, updateNotificationView]);
  const timeline = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const readingAnchor = useRef<{ threadId: string; anchor: TimelineAnchor } | undefined>(undefined);
  const commitSnapshot = useCallback(
    (
      update: ThreadSnapshot | null | ((current: ThreadSnapshot | null) => ThreadSnapshot | null),
      preview = false,
    ) => {
      const next = typeof update === 'function' ? update(snapshotRef.current) : update;
      if (next?.thread.id !== snapshotRef.current?.thread.id) readingAnchor.current = undefined;
      else if (
        next &&
        next.items !== snapshotRef.current?.items &&
        !nearBottom.current &&
        timeline.current &&
        !readingAnchor.current
      ) {
        readingAnchor.current = {
          threadId: next.thread.id,
          anchor: captureTimelineAnchor(timeline.current),
        };
      }
      if (next && !next.cache && !preview && !previewOnlyRef.current) {
        messageDeliveries.current.reconcileSnapshot(next);
        if (
          next.thread.id !== snapshotRef.current?.thread.id ||
          next.thread.title !== snapshotRef.current?.thread.title ||
          next.thread.preview !== snapshotRef.current?.thread.preview
        ) {
          // Snapshot reads may still be awaiting background preview enrichment.
          threadNameTracker.current.reconcile([next.thread], threadNameTracker.current.revision);
          setThreadNames(threadNameTracker.current.values());
        }
        nameChanges.current.observe(next.thread.id, next.thread.title);
        const resolvedRequests = requestSubmissions.current.reconcile(
          next.thread.id,
          next.pendingRequests,
        );
        if (resolvedRequests.some((entry) => entry === requestErrorOwner.current)) {
          requestErrorOwner.current = null;
          setErrorState('');
        }
        const confirmed = asyncSubmissions.current.reconcile(next.thread.id, next.items);
        if (confirmed.some((submission) => submission === asyncErrorOwner.current)) {
          asyncErrorOwner.current = null;
          setErrorState('');
        }
      }
      snapshotRef.current = next;
      updateNotificationView();
      setSnapshot(next);
    },
    [updateNotificationView],
  );
  const client = useRef<LiveClient | null>(null);
  const snapshotRequestVersion = useRef(0);
  const snapshotReadGeneration = useRef(0);
  const snapshotReads = useRef(new SnapshotReads<ThreadSnapshot | undefined>());
  const selectionRevision = useRef(0);
  const restoringThread = useRef<{ threadId: string } | null>(null);
  const tracker = useRef(new SnapshotTracker());
  const browserQueryRef = useRef(browserQuery);
  const loadListVersion = useRef(0);
  const updateContextPrompt = useCallback(() => {
    const container = timeline.current;
    let promptId: string | null = null;
    if (container) {
      const top = container.getBoundingClientRect().top;
      const history = container.querySelector('.history-button');
      setContextPromptTop(
        Math.max(0, history ? history.getBoundingClientRect().bottom - top + 6 : 0),
      );
      for (const message of container.querySelectorAll<HTMLElement>('.message.user')) {
        if (message.getBoundingClientRect().top > top + 1) break;
        promptId = message.dataset.messageId || null;
      }
      const current = snapshotRef.current;
      if (
        !promptId &&
        current?.items.length &&
        current.contextUser?.role === 'user' &&
        !current.items.some((item) => item.id === current.contextUser?.id)
      )
        promptId = current.contextUser.id;
    }
    setContextPromptId(promptId);
  }, []);
  const reviewingAsyncQuestion = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const transportReady = live && !!boot?.connection.connected;
  const deliveryOutcomePending = messageDeliveries.current.hasUnknown(selected.current);
  const outcomeUnknown =
    genericOutcomeUnknown ||
    deliveryOutcomePending ||
    asyncSubmissions.current.hasUnknown(selected.current) ||
    requestSubmissions.current.hasUnknown(selected.current);
  const syncView = describeSync({
    live,
    backendConnected: !!boot?.connection.connected,
    syncing,
    hasSnapshot: !!snapshot,
    historyOnly: historyOnly || previewOnly,
    writerReadOnly: !!snapshot?.readOnly,
    syncFailed,
    outcomeUnknown: outcomeUnknown || creationOutcomeUnknown,
    lastSyncedAt,
  });
  const ready = syncView.canWrite && !previewOnly;
  const sending =
    sendingDraft ||
    asyncSubmissions.current.hasSending(selected.current) ||
    requestSubmissions.current.hasSending(selected.current) ||
    permissionChanges.current.get(selected.current || '') === 'sending';
  const readOnly = previewOnly || historyOnly || !!snapshot?.readOnly;
  const ignoredQuestionIds = dismissalState.entries
    .filter((entry) => entry.threadId === snapshot?.thread.id)
    .map((entry) => entry.questionId);
  const pendingQuestions = snapshot
    ? pendingAsyncQuestions(
        snapshot.items,
        (itemId) => asyncSubmissions.current.get(snapshot.thread.id, itemId),
        ignoredQuestionIds,
        (itemId) => asyncSubmissions.current.questionIds(snapshot.thread.id, itemId),
      )
    : [];
  const selectedModelId = settings.model || snapshot?.thread.model;
  const selectedModelLabel = selectedModelId
    ? models.find((model) => model.id === selectedModelId)?.label || selectedModelId
    : '沿用电脑';
  const selectedEffortLabel = settings.effort || 'default';
  const contextPrompt =
    snapshot?.items.find((item) => item.id === contextPromptId && item.role === 'user') ||
    (snapshot?.contextUser?.id === contextPromptId ? snapshot.contextUser : undefined);
  const locateAsyncQuestion = (itemId: string, questionId: string) => {
    const container = timeline.current;
    const card =
      container &&
      [...container.querySelectorAll<HTMLElement>('[data-async-item-id]')].find(
        (element) => element.dataset.asyncItemId === itemId,
      );
    const question =
      card &&
      [...card.querySelectorAll<HTMLElement>('[data-question-id]')].find(
        (element) => element.dataset.questionId === questionId,
      );
    if (!container || !question) return;
    reviewingAsyncQuestion.current = true;
    nearBottom.current = false;
    container.scrollTop +=
      question.getBoundingClientRect().top -
      container.getBoundingClientRect().top -
      Math.min(100, container.clientHeight / 4);
    updateContextPrompt();
    question.focus({ preventScroll: true });
  };
  const locateRequest = (requestId: string) => {
    const container = timeline.current;
    const card =
      container &&
      [...container.querySelectorAll<HTMLElement>('[data-request-id]')].find(
        (element) => element.dataset.requestId === requestId,
      );
    if (!container || !card) return;
    reviewingAsyncQuestion.current = true;
    nearBottom.current = false;
    container.scrollTop +=
      card.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
    updateContextPrompt();
    card.focus({ preventScroll: true });
  };
  const setFailure = (e: unknown) => {
    if (e instanceof StaleTargetRequest) return;
    if (e instanceof LiveCommandError) {
      if (selected.current) {
        uncertainThreads.current.add(selected.current);
        setOutcomeUnknown(true);
      } else setCreationOutcomeUnknown(true);
    }
    setError(describeError(e));
  };
  const commandFailure = (e: unknown, id: string | null, revision: number, selection: number) => {
    if (revision !== authRevision.current) return;
    if (e instanceof LiveCommandError) {
      if (id) uncertainThreads.current.add(id);
      else setCreationOutcomeUnknown(true);
    }
    if (selection !== selectionRevision.current) return;
    if (id) setFailure(e);
    else setError(describeError(e));
  };
  const invalidateWorkspace = useCallback(() => {
    historyPrefetch.current?.dispose();
    historyPrefetch.current = null;
    notifications.deactivate();
    if (snapshotRef.current && !previewOnlyRef.current) rememberHistory(snapshotRef.current);
    previewCache.current.clear();
    canonicalHistory.current.clear();
    historyEventVersions.current.clear();
    durableCache.current?.close();
    snapshotReadGeneration.current++;
    snapshotReads.current.clear();
    previewOnlyRef.current = false;
    setPreviewOnly(false);
    authRevision.current++;
    newProjectsVersion.current++;
    newDialogOpen.current = false;
    selectionRevision.current++;
    restoringThread.current = null;
    setRestoringEdit(false);
    loadListVersion.current++;
    workspaceVisibility.current.clear();
    targetScope.invalidate();
    client.current?.close();
    client.current = null;
    asyncSubmissions.current.clear();
    messageDeliveries.current.clear();
    requestSubmissions.current.clear();
    permissionChanges.current.clear();
    nameChanges.current.clear();
    threadNameTracker.current.clear();
    setThreadNames([]);
    permissionOptionsVersion.current++;
    requestErrorOwner.current = null;
    asyncErrorOwner.current = null;
  }, [targetScope, notifications, rememberHistory]);
  useEffect(() => {
    const storageChanged = (event: StorageEvent) => {
      if (event.key !== null && event.key !== questionDismissalsKey(location.origin, targetId))
        return;
      try {
        setDismissalState({
          entries: readQuestionDismissals(location.origin, targetId),
          error: '',
        });
      } catch {
        setDismissalState((current) => ({ ...current, error: '无法同步已忽略的问题，请重试。' }));
      }
    };
    window.addEventListener('storage', storageChanged);
    return () => window.removeEventListener('storage', storageChanged);
  }, [targetId]);
  useEffect(() => {
    if (modal !== 'new') {
      newDialogOpen.current = false;
      newProjectsVersion.current++;
      setNewProjectsLoading(false);
    }
  }, [modal]);
  useEffect(() => () => invalidateWorkspace(), [invalidateWorkspace]);
  const chooseTarget = (id: string) => {
    if (id === targetId) return;
    if (selected.current) {
      storeDraft(selected.current, draft, targetId);
      attachmentDrafts.current.set(selected.current, attachments);
    }
    invalidateWorkspace();
    onChooseTarget(id);
  };
  const clearSession = useCallback(() => {
    const stored = durableCache.current;
    if (stored) void stored.revoke();
    else {
      try {
        const owner = localStorage.getItem(cachedOwnerKey);
        if (owner) void browserCacheStorage.removeOwner(owner).catch(() => {});
      } catch {}
    }
    try {
      localStorage.removeItem(cachedOwnerKey);
    } catch {}
    invalidateWorkspace();
    refreshTask.current = null;
    refreshAgain.current = false;
    loadListVersion.current++;
    selected.current = null;
    commitSnapshot(null);
    setBoot(null);
    setRateLimits(undefined);
    setPermissionOptions(undefined);
    setAuthRequired(true);
    setLive(false);
    setSyncing(false);
    setSyncFailed(false);
    syncError.current = '';
    setHistoryOnly(false);
    setLastSyncedAt(undefined);
    setOutcomeUnknown(false);
    setCreationOutcomeUnknown(false);
    uncertainThreads.current.clear();
    diagnostics.clear();
    setThreads([]);
    setLoadedWorkspaceThreads([]);
    setPrefetchCandidates([]);
    setNextThreads(null);
    setWorkspaces([]);
    browserQueryRef.current = initialBrowserQuery;
    setBrowserQuery(initialBrowserQuery);
    setListBusy(false);
    setListError('');
    setAttachments([]);
    attachmentDrafts.current.clear();
    setDraft('');
    setModal(null);
    setLoading(false);
    setSending(false);
    setUploading(false);
    setOlderBusy(false);
    setCreating(false);
  }, [commitSnapshot, invalidateWorkspace]);

  useEffect(() => {
    const revokedElsewhere = (event: StorageEvent) => {
      if (
        event.key === cachedOwnerKey &&
        event.oldValue &&
        event.oldValue === durableCache.current?.owner &&
        event.newValue !== event.oldValue
      )
        clearSession();
    };
    window.addEventListener('storage', revokedElsewhere);
    return () => window.removeEventListener('storage', revokedElsewhere);
  }, [clearSession]);

  const syncSnapshot = useCallback(
    (retryWrite = false, forceRefresh = false): Promise<ThreadSnapshot | undefined> => {
      const id = selected.current;
      const revision = authRevision.current;
      const selection = selectionRevision.current;
      const connection = client.current;
      if (!id || (!retryWrite && restoringThread.current?.threadId === id))
        return Promise.resolve(undefined);
      if (!connection) {
        setSyncing(false);
        setSyncFailed(true);
        return Promise.reject(new Error('实时连接尚未建立，请稍后重新同步。'));
      }
      if (retryWrite || forceRefresh) snapshotReadGeneration.current++;
      const generation = snapshotReadGeneration.current;
      return snapshotReads.current.run(
        JSON.stringify([id, revision, selection, generation]),
        async () => {
          const version = ++snapshotRequestVersion.current;
          const isCurrent = () =>
            selected.current === id &&
            revision === authRevision.current &&
            selection === selectionRevision.current &&
            generation === snapshotReadGeneration.current &&
            connection === client.current &&
            version === snapshotRequestVersion.current;
          const started = Date.now();
          notifications.beginSnapshot(id);
          setSyncing(true);
          setSyncFailed(false);
          diagnostics.record({
            at: started,
            layer: 'sync',
            action: 'snapshot',
            outcome: 'started',
          });
          try {
            let historyPreview: ThreadSnapshot | undefined;
            let syncedBase: ThreadSnapshot | undefined;
            const result = await readLatestSnapshot(
              async () => {
                const candidate =
                  canonicalHistory.current.get(id) ?? durableCache.current?.snapshot(id);
                const read = await readIncrementalHistory(
                  (options) =>
                    connection.command<ThreadSnapshot>('thread.subscribe', {
                      threadId: id,
                      ...options,
                    }),
                  candidate,
                  isCurrent,
                  retryWrite,
                  forceRefresh,
                );
                syncedBase = read.base;
                if (!read.snapshot.cache) previewCache.current.acceptAuthoritative(id);
                rememberHistory(read.snapshot);
                return read.snapshot;
              },
              () => targetApi<ThreadSnapshot>(`/threads/${encodeURIComponent(id)}?preview=1`),
              isCurrent,
              retryWrite,
              !retryWrite && (!snapshotRef.current || previewOnlyRef.current)
                ? {
                    show: (incoming) => {
                      if (!isCurrent() || incoming.thread.id !== id) return;
                      const current = compatiblePreview(snapshotRef.current, incoming);
                      if (current && snapshotAheadOf(current, incoming)) return;
                      const preview = snapshotPreview(tracker.current.reconcile(current, incoming));
                      historyPreview = incoming;
                      previewOnlyRef.current = true;
                      setPreviewOnly(true);
                      commitSnapshot(preview, true);
                      setLoading(false);
                    },
                    failed: (error) => {
                      if (isCurrent() && error instanceof ApiError && error.status === 401)
                        clearSession();
                    },
                  }
                : undefined,
            );
            const incoming = confirmedSnapshot(result.snapshot, historyPreview);
            const confirmed = tracker.current.reconcile(
              incoming.history
                ? (rebaseHistoryWindow(
                    previewOnlyRef.current ? undefined : (snapshotRef.current ?? undefined),
                    syncedBase,
                    incoming,
                  ) ?? null)
                : previewOnlyRef.current
                  ? null
                  : snapshotRef.current,
              incoming,
            );
            previewOnlyRef.current = false;
            setPreviewOnly(false);
            commitSnapshot(confirmed);
            notifications.seed(incoming);
            setHistoryOnly(result.historyOnly || !!incoming.cache);
            setLastSyncedAt(incoming.cache ? undefined : Date.now());
            setSyncFailed(false);
            const recoveredError = syncError.current;
            // A successful read settles read failures, never an unrelated uncertain submission.
            if (!asyncErrorOwner.current)
              setErrorState((current) => (current === recoveredError ? '' : current));
            syncError.current = '';
            diagnostics.record({
              at: Date.now(),
              layer: 'sync',
              action: result.historyOnly ? 'fallback' : 'snapshot',
              outcome: 'ok',
              durationMs: Date.now() - started,
            });
            return incoming;
          } catch (error) {
            if (isCurrent()) notifications.snapshotFailed(id);
            if (!isCurrent()) throw new StaleTargetRequest();
            if (error instanceof ApiError && error.status === 401) {
              clearSession();
              throw new StaleTargetRequest();
            }
            setSyncFailed(true);
            if (!(error instanceof LiveCommandError)) syncError.current = describeError(error);
            diagnostics.record({
              at: Date.now(),
              layer: 'sync',
              action: 'snapshot',
              outcome: 'failed',
              durationMs: Date.now() - started,
            });
            throw error;
          } finally {
            if (isCurrent()) {
              setSyncing(false);
              setLoading(false);
            }
          }
        },
      );
    },
    [commitSnapshot, targetApi, notifications, clearSession, rememberHistory],
  );
  const loadThreads = useCallback(
    async (cursor?: string) => {
      const version = ++loadListVersion.current;
      const nameRevision = threadNameTracker.current.revision;
      const query = browserQueryRef.current;
      const cacheKey = catalogQueryKey(query);
      let complete = false;
      const showCached = (saved?: CachedCatalog) => {
        if (complete || version !== loadListVersion.current || cursor || !saved) return;
        if (query.mode === 'workspaces' && query.workspace === null && saved.workspaces)
          setWorkspaces(workspaceVisibility.current.apply(saved.workspaces));
        else if (saved.threads) {
          setThreads(saved.threads.filter((thread) => threadMatchesScope(thread, query)));
          setNextThreads(null);
        }
      };
      showCached(durableCache.current?.catalog(cacheKey));
      const store = durableCache.current;
      void store?.ready.then(() => {
        if (store === durableCache.current) showCached(store.catalog(cacheKey));
      });
      setListBusy(true);
      setListError('');
      try {
        if (query.mode === 'workspaces' && query.workspace === null) {
          const result = await targetApi<{ data: WorkspaceSummary[] }>('/workspaces');
          complete = true;
          if (version === loadListVersion.current) {
            setWorkspaces(workspaceVisibility.current.reconcile(result.data));
            durableCache.current?.putCatalog(cacheKey, { workspaces: result.data });
          }
        } else {
          const params = new URLSearchParams({ search: query.search.trim().slice(0, 200) });
          if (query.mode === 'workspaces' && query.workspace !== null)
            params.set('cwd', query.workspace);
          if (cursor) params.set('cursor', cursor);
          const result = await targetApi<{ data: ThreadSummary[]; nextCursor: string | null }>(
            `/threads?${params}`,
          );
          complete = true;
          if (version !== loadListVersion.current) return;
          const data = threadNameTracker.current
            .reconcile(result.data, nameRevision)
            .filter((thread) => threadMatchesScope(thread, query));
          setThreadNames(threadNameTracker.current.values());
          setThreads((previous) =>
            cursor
              ? [...previous, ...data.filter((x) => !previous.some((y) => y.id === x.id))]
              : data,
          );
          setNextThreads(result.nextCursor);
          if (!cursor)
            durableCache.current?.putCatalog(cacheKey, {
              threads: data,
              nextCursor: result.nextCursor,
            });
        }
      } catch (e) {
        if (version !== loadListVersion.current) return;
        if (e instanceof ApiError && e.status === 401) clearSession();
        else setListError(describeError(e));
      } finally {
        complete = true;
        if (version === loadListVersion.current) setListBusy(false);
      }
    },
    [clearSession, targetApi],
  );
  const changeBrowser = (next: BrowserQuery) => {
    const previous = browserQueryRef.current;
    if (
      previous.mode === next.mode &&
      previous.workspace === next.workspace &&
      previous.search === next.search
    )
      return;
    historyPrefetch.current?.pause();
    setPrefetchCandidates([]);
    browserQueryRef.current = next;
    setBrowserQuery(next);
    // Folder search is local; all other changes invalidate old responses now,
    // before the debounce timer can start the next request.
    if (
      previous.mode === next.mode &&
      next.mode === 'workspaces' &&
      previous.workspace === null &&
      next.workspace === null
    )
      return;
    loadListVersion.current++;
    setThreads([]);
    setNextThreads(null);
    setListError('');
    setListBusy(!!boot?.connection.connected);
  };
  const refresh = useCallback(
    function runRefresh(forceRefresh = false): Promise<void> {
      const chatVisible =
        !!selected.current &&
        (mobileChatRef.current || window.matchMedia('(min-width: 701px)').matches);
      // An old catalog refresh must not hold up a newly opened/reconnected chat.
      if (refreshTask.current && (!chatVisible || refreshForChat.current)) {
        refreshAgain.current = true;
        refreshForce.current ||= forceRefresh;
        return refreshTask.current;
      }
      const revision = authRevision.current;
      const selection = selectionRevision.current;
      const snapshotVersion = snapshotRequestVersion.current;
      const bootstrapCurrent = () =>
        revision === authRevision.current &&
        selection === selectionRevision.current &&
        snapshotVersion === snapshotRequestVersion.current;
      if (chatVisible) setSyncing(true);
      const pending = (async () => {
        let state: Bootstrap;
        try {
          state = await targetApi<Bootstrap>('/bootstrap?projects=0');
        } catch (error) {
          if (!bootstrapCurrent()) throw new StaleTargetRequest();
          setSyncFailed(!!selected.current);
          setSyncing(false);
          if (chatVisible) syncError.current = describeError(error);
          throw error;
        }
        if (revision !== authRevision.current) return;
        setBoot(state);
        if (!state.connection.connected && bootstrapCurrent()) {
          setSyncFailed(!!selected.current);
          setSyncing(false);
        }
        if (state.connection.connected) {
          if (chatVisible) {
            if (selection !== selectionRevision.current) return;
            await syncSnapshot(false, forceRefresh);
            return;
          }
          const results = await Promise.allSettled([
            loadThreads(),
            targetApi<{ data: ModelOption[] }>('/models').then((x) => {
              if (revision === authRevision.current) setModels(x.data);
            }),
          ]);
          if (revision !== authRevision.current) return;
          const failed = results.find((x) => x.status === 'rejected');
          if (failed?.status === 'rejected') throw failed.reason;
        }
      })();
      refreshTask.current = pending;
      refreshForChat.current = chatVisible;
      void pending
        .finally(() => {
          if (refreshTask.current === pending) {
            refreshTask.current = null;
            if (refreshAgain.current && revision === authRevision.current) {
              refreshAgain.current = false;
              const force = refreshForce.current;
              refreshForce.current = false;
              void runRefresh(force).catch(setFailure);
            }
          }
        })
        .catch(() => {});
      return pending;
    },
    [loadThreads, syncSnapshot, targetApi],
  );
  useEffect(() => {
    let active = true;
    targetApi<Bootstrap>('/bootstrap?projects=0')
      .then((state) => identifyBrowserSession(state, browserIdentity))
      .then((result) => {
        if (!active) return;
        setBoot(result.bootstrap);
        setIdentityNotice(result.notice);
      })
      .catch((e) => {
        if (!active) return;
        if (e instanceof ApiError && e.status === 401) clearSession();
        else setFailure(e);
      })
      .finally(() => {
        if (active) setChecked(true);
      });
    return () => {
      active = false;
    };
  }, [browserIdentity, targetApi, clearSession]);
  useEffect(() => {
    if (!boot?.device.id) return;
    const owner = JSON.stringify([location.origin, boot.device.id, boot.device.createdAt]);
    try {
      const previous = localStorage.getItem(cachedOwnerKey);
      if (previous && previous !== owner)
        void browserCacheStorage.removeOwner(previous).catch(() => {});
      localStorage.setItem(cachedOwnerKey, owner);
    } catch {}
    const store = new PersistentWorkspaceCache(
      owner,
      JSON.stringify([owner, targetId]),
      browserCacheStorage,
    );
    durableCache.current = store;
    const version = loadListVersion.current;
    void store.ready.then(() => {
      if (store !== durableCache.current || version !== loadListVersion.current) return;
      const query = browserQueryRef.current;
      const saved = store.catalog(catalogQueryKey(query));
      if (query.mode === 'workspaces' && query.workspace === null && saved?.workspaces)
        setWorkspaces(workspaceVisibility.current.apply(saved.workspaces));
      else if (saved?.threads)
        setThreads(saved.threads.filter((thread) => threadMatchesScope(thread, query)));
    });
    const flush = () => {
      if (snapshotRef.current && !previewOnlyRef.current) rememberHistory(snapshotRef.current);
      void store.flush();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
      store.close();
      if (durableCache.current === store) durableCache.current = null;
    };
  }, [boot?.device.id, boot?.device.createdAt, targetId, rememberHistory]);
  useEffect(() => {
    if (!boot?.device.id) return;
    const prefetch = new HistoryPrefetcher({
      scope: JSON.stringify([location.origin, targetId, boot.device.id, boot.device.createdAt]),
      read: (id, history, signal) =>
        targetApi<ThreadSnapshot>(`/threads/${encodeURIComponent(id)}/history`, {
          method: 'POST',
          body: JSON.stringify({ history }),
          signal,
        }),
      base: (id) => previewCache.current.get(id) ?? durableCache.current?.snapshot(id),
      revision: (id) => historyEventVersions.current.get(id),
      save: (value) => {
        if (!previewCache.current.putPrefetched(value, selected.current)) return false;
        canonicalHistory.current.delete(value.thread.id);
        canonicalHistory.current.set(value.thread.id, value);
        while (canonicalHistory.current.size > 10) {
          const oldest = canonicalHistory.current.keys().next().value!;
          canonicalHistory.current.delete(oldest);
        }
        durableCache.current?.putSnapshot(value);
        return (
          previewCache.current.get(value.thread.id)?.history?.revision === value.history?.revision
        );
      },
      unauthorized: clearSession,
    });
    historyPrefetch.current = prefetch;
    return () => {
      prefetch.dispose();
      if (historyPrefetch.current === prefetch) historyPrefetch.current = null;
    };
  }, [boot?.device.id, boot?.device.createdAt, targetId, targetApi, clearSession]);
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 701px)');
    const update = () => {
      const viewingChat = !!selected.current && (mobileChatRef.current || desktop.matches);
      historyPrefetch.current?.update(
        prefetchCandidates,
        !!boot?.device.id &&
          !!boot.connection.connected &&
          !listBusy &&
          !modal &&
          !viewingChat &&
          document.visibilityState === 'visible',
      );
    };
    update();
    document.addEventListener('visibilitychange', update);
    desktop.addEventListener('change', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      desktop.removeEventListener('change', update);
    };
  }, [
    prefetchCandidates,
    boot?.device.id,
    boot?.device.createdAt,
    boot?.connection.connected,
    listBusy,
    modal,
    mobileChat,
  ]);
  useEffect(() => {
    if (snapshotRef.current && !previewOnlyRef.current) rememberHistory(snapshotRef.current);
  }, [
    snapshot?.thread.id,
    snapshot?.thread.status,
    snapshot?.items.length,
    previewOnly,
    rememberHistory,
  ]);
  useEffect(() => {
    if (!boot?.device.id || !boot.connection.connected) return;
    let active = true;
    let reading = false;
    const revision = authRevision.current;
    const read = async () => {
      if (reading || document.visibilityState !== 'visible') return;
      reading = true;
      const version = rateLimitsVersion.current;
      try {
        const next = await targetApi<RateLimitsSnapshot>('/rate-limits');
        if (active && revision === authRevision.current) {
          setRateLimits((current) =>
            mergeRateLimitRead(current, next, version, rateLimitsVersion.current),
          );
        }
      } catch (error) {
        if (active && revision === authRevision.current && !(error instanceof StaleTargetRequest))
          setRateLimits((current) =>
            mergeRateLimitRead(
              current,
              {
                status: 'unavailable',
                buckets: [],
                message: '暂时无法读取额度，稍后自动更新。',
              },
              version,
              rateLimitsVersion.current,
            ),
          );
      } finally {
        reading = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), 60_000);
    const visible = () => {
      if (document.visibilityState === 'visible') void read();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [boot?.device.id, boot?.connection.connected, live, targetApi]);
  useEffect(() => {
    if (!boot?.device.id) return;
    let workspaceRefresh: ReturnType<typeof setTimeout> | undefined;
    snapshotReadGeneration.current++;
    snapshotReads.current.clear();
    tracker.current.reset();
    const revision = authRevision.current;
    let active = true;
    notifications.activate();
    const connection = new LiveClient(
      {
        status: (connected) => {
          if (!active || revision !== authRevision.current) return;
          setLive(connected);
          if (!connected) {
            snapshotReadGeneration.current++;
            snapshotReads.current.clear();
            setSyncFailed(!!selected.current);
            setSyncing(false);
            setLoading(false);
          }
        },
        unauthorized: () => {
          clearSession();
          setNotice('设备登录已失效，请重新配对。');
        },
        resync: () => {
          if (!active || revision !== authRevision.current) return;
          snapshotReadGeneration.current++;
          snapshotReads.current.clear();
          void refresh().catch((e) => {
            if (!active || revision !== authRevision.current) return;
            if (e instanceof ApiError && e.status === 401) clearSession();
            else setFailure(e);
          });
        },
        event: (envelope) => {
          if (!active || revision !== authRevision.current) return;
          tracker.current.record(envelope);
          notifications.observe(envelope);
          const event = envelope.event;
          historyEventVersions.current.observe(event);
          if (event.type === 'rateLimits.updated') {
            rateLimitsVersion.current++;
            setRateLimits((current) =>
              current?.updatedAt &&
              event.rateLimits.updatedAt &&
              current.updatedAt > event.rateLimits.updatedAt
                ? current
                : event.rateLimits,
            );
          }
          if (event.type === 'connection') {
            if (!event.connection.connected) {
              snapshotReadGeneration.current++;
              snapshotReads.current.clear();
            }
            diagnostics.record({
              at: Date.now(),
              layer: 'backend',
              action: 'connect',
              outcome: event.connection.connected ? 'ok' : 'disconnected',
            });
            setBoot((current) =>
              current ? { ...current, connection: event.connection } : current,
            );
            if (event.connection.connected) void refresh().catch(setFailure);
          }
          if (event.type === 'thread.changed') {
            durableCache.current?.updateThread(event.thread);
            threadNameTracker.current.record(event.thread);
            setThreadNames(threadNameTracker.current.values());
            if (nameChanges.current.observe(event.thread.id, event.thread.title))
              updateNameChanges((value) => value + 1);
            workspaceVisibility.current.record(event.thread);
            setWorkspaces((current) => workspaceVisibility.current.apply(current));
            setThreads((current) =>
              updateVisibleThreads(current, event.thread, browserQueryRef.current),
            );
            const query = browserQueryRef.current;
            const knownWorkspace = workspacesRef.current.find(
              (item) => item.cwd === event.thread.cwd,
            );
            if (
              query.mode === 'workspaces' &&
              query.workspace === null &&
              !knownWorkspace?.visibilityThreads &&
              !workspaceRefresh
            ) {
              workspaceRefresh = setTimeout(() => {
                workspaceRefresh = undefined;
                const latest = browserQueryRef.current;
                if (latest.mode === 'workspaces' && latest.workspace === null) void loadThreads();
              }, 1500);
            }
          }
          if (event.type === 'resync') {
            const viewingChat =
              !!selected.current &&
              (mobileChatRef.current || window.matchMedia('(min-width: 701px)').matches);
            if (event.threadId && (!viewingChat || event.threadId !== selected.current)) return;
            snapshotReadGeneration.current++;
            snapshotReads.current.clear();
            void refresh().catch(setFailure);
            return;
          }
          commitSnapshot((current) =>
            current?.eventCursor?.epoch === envelope.epoch &&
            envelope.seq <= current.eventCursor.seq
              ? current
              : applyEvent(current, event),
          );
        },
      },
      targetPath(targetId, '', legacy),
    );
    client.current = connection;
    connection.connect();
    const visible = () => {
      if (document.visibilityState === 'visible') void refresh().catch(setFailure);
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      active = false;
      clearTimeout(workspaceRefresh);
      connection.close();
      if (client.current === connection) client.current = null;
      document.removeEventListener('visibilitychange', visible);
    };
  }, [
    boot?.device.id,
    refresh,
    commitSnapshot,
    clearSession,
    loadThreads,
    targetId,
    legacy,
    notifications,
  ]);
  const threadSearch =
    browserQuery.mode === 'workspaces' && browserQuery.workspace === null
      ? ''
      : browserQuery.search;
  useEffect(() => {
    if (!boot?.connection.connected) {
      loadListVersion.current++;
      setListBusy(false);
      return;
    }
    const timer = setTimeout(() => {
      void loadThreads().catch(setFailure);
    }, 250);
    return () => clearTimeout(timer);
  }, [
    threadSearch,
    browserQuery.mode,
    browserQuery.workspace,
    boot?.connection.connected,
    loadThreads,
  ]);
  useEffect(() => {
    setSettings(snapshot?.settings || {});
  }, [
    snapshot?.thread.id,
    snapshot?.settings?.model,
    snapshot?.settings?.effort,
    snapshot?.settings?.mode,
  ]);
  useEffect(() => {
    setModelControlsOpen(false);
    setExpandedPrompt(null);
  }, [snapshot?.thread.id]);
  useEffect(() => {
    if (!ready || readOnly || snapshot?.thread.status === 'active' || sending)
      setModelControlsOpen(false);
  }, [ready, readOnly, snapshot?.thread.status, sending]);
  useLayoutEffect(() => {
    const previous = readingAnchor.current;
    readingAnchor.current = undefined;
    if (timeline.current) {
      if (nearBottom.current) timeline.current.scrollTop = timeline.current.scrollHeight;
      else if (previous && previous.threadId === snapshot?.thread.id)
        restoreTimelineAnchor(timeline.current, previous.anchor);
    }
    updateContextPrompt();
  }, [snapshot?.items, snapshot?.pendingRequests, snapshot?.contextUser, updateContextPrompt]);
  useEffect(() => {
    const container = timeline.current;
    if (!container) return;
    const observer = new ResizeObserver(updateContextPrompt);
    observer.observe(container);
    const content = container.firstElementChild;
    if (content) observer.observe(content);
    updateContextPrompt();
    return () => observer.disconnect();
  }, [snapshot?.thread.id, loading, mobileChat, updateContextPrompt]);

  useEffect(() => {
    if (!modal) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('.modal input, .modal select, .modal button')?.focus(),
    );
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !creating) setModal(null);
      if (event.key !== 'Tab') return;
      const controls = [
        ...document.querySelectorAll<HTMLElement>(
          '.modal button:not([disabled]), .modal input:not([disabled]), .modal select:not([disabled])',
        ),
      ];
      const first = controls[0],
        last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', keydown);
      previous?.focus();
    };
  }, [modal, creating]);

  async function chooseThread(id: string) {
    historyPrefetch.current?.pause();
    const revision = authRevision.current;
    const selection = ++selectionRevision.current;
    setSending(false);
    setUploading(false);
    setOlderBusy(false);
    if (selected.current) {
      if (snapshotRef.current && !previewOnlyRef.current) rememberHistory(snapshotRef.current);
      attachmentDrafts.current.set(selected.current, attachments);
      notifications.snapshotFailed(selected.current);
    }
    restoringThread.current = null;
    setRestoringEdit(false);
    snapshotRequestVersion.current++;
    setContextPromptId(null);
    selected.current = id;
    const cached = previewCache.current.get(id) ?? durableCache.current?.snapshot(id) ?? null;
    if (!canonicalHistory.current.has(id) && cached && validHistoryBase(cached))
      canonicalHistory.current.set(id, cached);
    previewOnlyRef.current = true;
    setPreviewOnly(true);
    setHistoryOnly(false);
    setSyncFailed(false);
    setSyncing(true);
    setLastSyncedAt(undefined);
    setOutcomeUnknown(uncertainThreads.current.has(id));
    commitSnapshot(cached, true);
    setLoading(!cached);
    mobileChatRef.current = true;
    setMobileChat(true);
    setError('');
    setNotice('');
    setDraft(readDraft(id, targetId));
    setAttachments(attachmentDrafts.current.get(id) || []);
    reviewingAsyncQuestion.current = false;
    nearBottom.current = true;
    const generation = snapshotReadGeneration.current;
    try {
      const store = durableCache.current;
      if (!cached && store) {
        // Disk restoration is best effort and must never delay the live subscription.
        void store.ready
          .then(() => {
            if (
              selection !== selectionRevision.current ||
              revision !== authRevision.current ||
              store !== durableCache.current ||
              !previewOnlyRef.current ||
              snapshotRef.current
            )
              return;
            const restored = store.snapshot(id);
            if (restored) {
              if (!canonicalHistory.current.has(id)) canonicalHistory.current.set(id, restored);
              commitSnapshot(restored, true);
              setLoading(false);
            }
          })
          .catch(() => {});
      }
      await syncSnapshot();
    } catch (e) {
      setFailure(e);
    } finally {
      if (
        revision === authRevision.current &&
        selection === selectionRevision.current &&
        generation === snapshotReadGeneration.current
      )
        setLoading(false);
    }
  }
  notificationOpen.current = (id) => {
    setModal(null);
    void chooseThread(id);
  };
  async function pair(event: FormEvent) {
    event.preventDefault();
    authRevision.current++;
    setPairing(true);
    setError('');
    try {
      await api('/pair', {
        method: 'POST',
        body: JSON.stringify({
          token: pairToken.trim(),
          name: deviceName,
          ...browserIdentityPayload(browserIdentity),
        }),
      });
      setPairToken('');
      const result = await identifyBrowserSession(
        await targetApi<Bootstrap>('/bootstrap'),
        browserIdentity,
      );
      setBoot(result.bootstrap);
      setIdentityNotice(result.notice);
      setNotice('');
      await onRefreshTargets();
    } catch (e) {
      setFailure(e);
    } finally {
      setPairing(false);
    }
  }
  async function refreshNewProjects(opening = false) {
    const revision = authRevision.current;
    const version = ++newProjectsVersion.current;
    const preferredPath = browserQueryRef.current.workspace;
    const isCurrent = () =>
      revision === authRevision.current &&
      version === newProjectsVersion.current &&
      newDialogOpen.current;
    setNewProjectsLoading(true);
    setNewProjectsError('');
    try {
      const incoming = await targetApi<Bootstrap>('/bootstrap');
      if (!isCurrent()) return;
      setNewProjects(incoming.projects);
      setNewProjectsWarning(incoming.projectsWarning || '');
      setNewProject((current) =>
        selectCreationProject(incoming.projects, current, preferredPath, opening, newProject),
      );
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof ApiError && error.status === 401) clearSession();
      else
        setNewProjectsError(
          `工作区列表更新失败：${describeError(error)}。当前仍显示上次载入的选项。`,
        );
    } finally {
      if (isCurrent()) setNewProjectsLoading(false);
    }
  }
  function openNewThread() {
    newDialogOpen.current = true;
    setNewProjects(boot?.projects || []);
    setNewProjectsWarning(boot?.projectsWarning || '');
    setNewProject(
      selectCreationProject(
        boot?.projects || [],
        newProject,
        browserQueryRef.current.workspace,
        true,
      ),
    );
    setNewSettings({});
    setModal('new');
    void refreshNewProjects(true);
  }
  async function createThread(event: FormEvent) {
    event.preventDefault();
    if (
      !client.current ||
      !transportReady ||
      creationOutcomeUnknown ||
      creating ||
      (newLocationMode === 'existing' && newProjectsLoading)
    )
      return;
    let location: ReturnType<typeof creationLocation>;
    try {
      location = creationLocation(newLocationMode, newProjects, newProject, newCwd);
    } catch (error) {
      setError(describeError(error));
      return;
    }
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    setCreating(true);
    setError('');
    try {
      const incoming = await client.current.command<ThreadSnapshot>('thread.create', {
        ...location,
        ...newSettings,
      });
      if (revision !== authRevision.current || selection !== selectionRevision.current) return;
      workspaceVisibility.current.record(incoming.thread);
      setWorkspaces((current) => workspaceVisibility.current.apply(current));
      if (selected.current) attachmentDrafts.current.set(selected.current, attachments);
      snapshotRequestVersion.current++;
      selected.current = incoming.thread.id;
      previewOnlyRef.current = false;
      setPreviewOnly(false);
      setHistoryOnly(false);
      setSyncFailed(false);
      setSyncing(false);
      setLastSyncedAt(Date.now());
      setOutcomeUnknown(false);
      mobileChatRef.current = true;
      setMobileChat(true);
      commitSnapshot(tracker.current.reconcile(null, incoming));
      notifications.seed(incoming);
      setDraft('');
      setAttachments([]);
      const query = browserQueryRef.current;
      if (query.mode === 'workspaces')
        changeBrowser({ mode: 'workspaces', workspace: incoming.thread.cwd, search: '' });
      else if (query.search) changeBrowser({ ...query, search: '' });
      setThreads((current) =>
        updateVisibleThreads(current, incoming.thread, browserQueryRef.current),
      );
      setModal(null);
      reviewingAsyncQuestion.current = false;
      nearBottom.current = true;
    } catch (e) {
      commandFailure(e, null, revision, selection);
    } finally {
      if (revision === authRevision.current) setCreating(false);
    }
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (
      !snapshot ||
      !ready ||
      messageDeliveries.current.hasUnknown(snapshot.thread.id) ||
      previewOnlyRef.current ||
      snapshotRef.current?.readOnly ||
      historyOnly ||
      !client.current ||
      sending ||
      uploading
    )
      return;
    const id = snapshot.thread.id;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    const text = draft;
    const images = attachments;
    setSending(true);
    setError('');
    setNotice('');
    try {
      await client.current.command('turn.send', {
        threadId: id,
        text,
        imageIds: images.map((x) => x.id),
        ...(snapshot.thread.status === 'active'
          ? { expectedTurnId: snapshot.thread.activeTurnId }
          : settings),
      });
      if (revision !== authRevision.current) return;
      storeDraft(id, remainingDraftText(readDraft(id, targetId), text), targetId);
      attachmentDrafts.current.set(
        id,
        remainingDraftAttachments(attachmentDrafts.current.get(id) || [], images),
      );
      if (id === selected.current) {
        setDraft((current) => remainingDraftText(current, text));
        setAttachments((current) => remainingDraftAttachments(current, images));
        reviewingAsyncQuestion.current = false;
        nearBottom.current = true;
      }
    } catch (e) {
      commandFailure(e, id, revision, selection);
      return;
    } finally {
      if (revision === authRevision.current && selection === selectionRevision.current)
        setSending(false);
    }
    if (revision !== authRevision.current || selection !== selectionRevision.current) return;
    // A read failure after the receipt cannot change the submitted message's delivery state.
    void syncSnapshot().catch((error) => {
      if (
        error instanceof StaleTargetRequest ||
        revision !== authRevision.current ||
        selection !== selectionRevision.current
      )
        return;
      setNotice('消息已提交，但最新会话同步失败。请刷新核对，无需重复提交。');
      setError(describeError(error));
    });
  }
  function dismissAsyncQuestion(
    threadId: string,
    itemId: string,
    questionId: string,
    dismissed: boolean,
  ) {
    const current = snapshotRef.current;
    if (
      !current ||
      current.thread.id !== threadId ||
      selected.current !== threadId ||
      asyncSubmissions.current.get(threadId, itemId)
    )
      return;
    const item = current.items.find((entry) => entry.id === itemId);
    if (
      !item ||
      !unansweredQuestions(item, current.items).some((question) => question.id === questionId)
    )
      return;
    try {
      const entries = storeQuestionDismissal(
        location.origin,
        targetId,
        threadId,
        questionId,
        dismissed,
      );
      setDismissalState({ entries, error: '' });
    } catch {
      setDismissalState((previous) => ({
        ...previous,
        error: '忽略状态未保存，请检查浏览器存储后重试。',
      }));
    }
  }
  async function answerAsyncQuestions(itemId: string, answers: QuestionAnswer[]) {
    const current = snapshotRef.current;
    const liveClient = client.current;
    if (
      !current ||
      current.thread.id !== selected.current ||
      !!asyncSubmissions.current.get(current.thread.id, itemId) ||
      !ready ||
      messageDeliveries.current.hasUnknown(current.thread.id) ||
      previewOnlyRef.current ||
      historyOnly ||
      current.readOnly ||
      !liveClient ||
      sending ||
      uploading
    )
      return;
    const id = current.thread.id;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    const isCurrent = () =>
      revision === authRevision.current &&
      selection === selectionRevision.current &&
      id === selected.current;
    let prepared: ReturnType<typeof prepareAsyncAnswer>;
    try {
      prepared = prepareAsyncAnswer(
        current,
        itemId,
        answers,
        dismissalState.entries
          .filter((entry) => entry.threadId === current.thread.id)
          .map((entry) => entry.questionId),
      );
    } catch (error) {
      setFailure(error);
      return;
    }
    const submission = asyncSubmissions.current.begin(id, itemId, prepared.questionIds);
    if (!submission) return;
    updateAsyncSubmissions((value) => value + 1);
    setError('');
    setNotice('');
    let sentItemId: string | undefined;
    try {
      const receipt = await liveClient.command<{ itemId?: string } | null>(
        'turn.send',
        prepared.params,
      );
      sentItemId = typeof receipt?.itemId === 'string' ? receipt.itemId : undefined;
    } catch (error) {
      if (revision !== authRevision.current) return;
      const pending = asyncSubmissions.current.finish(
        submission,
        error instanceof LiveCommandError ? 'unknown' : undefined,
      );
      // Accepted history can arrive before the command's delayed failure.
      if (!pending) return;
      updateAsyncSubmissions((value) => value + 1);
      if (isCurrent()) {
        setError(describeError(error));
        if (error instanceof LiveCommandError) asyncErrorOwner.current = submission;
      }
      return;
    }
    if (revision !== authRevision.current) return;
    if (!asyncSubmissions.current.finish(submission, 'sent', sentItemId)) return;
    if (
      snapshotRef.current?.thread.id === id &&
      !snapshotRef.current.cache &&
      !previewOnlyRef.current
    )
      asyncSubmissions.current.reconcile(id, snapshotRef.current.items);
    // Unknown delivery can arrive and be checked before this RPC receipt arrives.
    if (sentItemId && messageDeliveries.current.wasAcknowledged(id, sentItemId))
      asyncSubmissions.current.finish(submission);
    updateAsyncSubmissions((value) => value + 1);
    if (!isCurrent()) return;
    try {
      await syncSnapshot();
    } catch (error) {
      if (!isCurrent()) return;
      setNotice('回答已提交，但最新会话同步失败。请刷新核对，无需重复提交。');
      setError(describeError(error));
    }
  }
  function applyThreadName(threadId: string, title: string) {
    threadNameTracker.current.record({ id: threadId, title });
    setThreadNames(threadNameTracker.current.values());
    // A rename reply only changes the name. A turn may have advanced while it was in flight.
    commitSnapshot((current) =>
      current?.thread.id === threadId
        ? { ...current, thread: { ...current.thread, title } }
        : current,
    );
    setThreads((current) => {
      const previous = current.find((thread) => thread.id === threadId);
      const thread =
        previous ||
        (snapshotRef.current?.thread.id === threadId ? snapshotRef.current.thread : undefined);
      return thread
        ? updateVisibleThreads(current, { ...thread, title }, browserQueryRef.current)
        : current;
    });
  }
  async function renameThread(threadId: string, name: string): Promise<ThreadNameResult> {
    const connection = client.current;
    const invalid = threadNameError(name);
    if (invalid) return { success: false, error: invalid };
    if (!connection || !transportReady || previewOnlyRef.current || selected.current !== threadId)
      return { success: false, error: '连接恢复后可保存名称。' };
    const revision = authRevision.current;
    const change = nameChanges.current.begin(threadId, name);
    if (!change) return { success: false, error: '上次名称修改仍在等待确认，请先核对。' };
    updateNameChanges((value) => value + 1);
    try {
      const result = await connection.command('thread.rename', { threadId, name: change.name });
      if (revision !== authRevision.current) return { success: false };
      const title = renamedThreadTitle(result, threadId);
      if (title === undefined) throw new LiveCommandError('名称修改结果尚未确认，请刷新核对。');
      nameChanges.current.finish(change);
      updateNameChanges((value) => value + 1);
      applyThreadName(threadId, title);
      return { success: true, title };
    } catch (error) {
      if (revision !== authRevision.current) return { success: false };
      nameChanges.current.finish(change, error instanceof LiveCommandError);
      // The confirmation event may precede a lost command reply.
      const current = snapshotRef.current?.thread;
      if (current?.id === threadId && nameChanges.current.observe(threadId, current.title)) {
        updateNameChanges((value) => value + 1);
        return { success: true, title: current.title };
      }
      updateNameChanges((value) => value + 1);
      return { success: false, error: describeError(error) };
    }
  }
  async function checkThreadName(threadId: string): Promise<ThreadNameResult> {
    const revision = authRevision.current;
    const change = nameChanges.current.get(threadId);
    try {
      const incoming = await targetApi<ThreadSnapshot>(`/threads/${encodeURIComponent(threadId)}`);
      if (revision !== authRevision.current) return { success: false };
      const checked = tracker.current.reconcile(
        snapshotRef.current?.thread.id === threadId ? snapshotRef.current : null,
        incoming,
      );
      if (checked.thread.id !== threadId) throw new Error('收到的会话不匹配，请重新核对。');
      if (change) nameChanges.current.checked(change);
      updateNameChanges((value) => value + 1);
      applyThreadName(threadId, checked.thread.title);
      return { success: true, title: checked.thread.title };
    } catch (error) {
      return { success: false, error: describeError(error) };
    }
  }
  async function loadPermissionOptions() {
    const id = selected.current;
    if (!id) return;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    const version = ++permissionOptionsVersion.current;
    const isCurrent = () =>
      revision === authRevision.current &&
      selection === selectionRevision.current &&
      version === permissionOptionsVersion.current &&
      id === selected.current;
    setPermissionOptions({ threadId: id });
    try {
      const data = await targetApi<PermissionOptions>(
        `/threads/${encodeURIComponent(id)}/permission-options`,
      );
      if (isCurrent()) setPermissionOptions({ threadId: id, data });
    } catch (error) {
      if (isCurrent())
        setPermissionOptions({
          threadId: id,
          data: {
            status: 'unavailable',
            profiles: [],
            message:
              error instanceof ApiError && error.status === 404
                ? '当前后端暂不支持切换权限模式。'
                : '暂时无法读取权限模式，请重新打开面板刷新。',
          },
        });
    }
  }
  async function changePermissions(profileId: string) {
    const current = snapshotRef.current;
    const connection = client.current;
    const id = current?.thread.id;
    const options = permissionOptions?.threadId === id ? permissionOptions?.data : undefined;
    if (
      !current ||
      !id ||
      id !== selected.current ||
      !ready ||
      previewOnlyRef.current ||
      historyOnly ||
      current.readOnly ||
      current.thread.status !== 'idle' ||
      !connection ||
      sending ||
      permissionChanges.current.get(id) ||
      options?.status !== 'ready' ||
      !options.profiles.some((profile) => profile.id === profileId)
    )
      return;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    const isCurrent = () =>
      revision === authRevision.current &&
      selection === selectionRevision.current &&
      id === selected.current;
    const change = permissionChanges.current.begin(id, profileId);
    if (!change) return;
    updateAsyncSubmissions((value) => value + 1);
    setError('');
    try {
      const result = await connection.command('thread.permissions.update', {
        threadId: id,
        profileId,
      });
      if (!permissionChangeConfirmed(result, profileId))
        throw new LiveCommandError('权限切换结果尚未确认，请同步核对当前模式，系统不会自动重发。');
    } catch (error) {
      if (revision !== authRevision.current) return;
      if (!permissionChanges.current.finish(change, error instanceof LiveCommandError)) return;
      updateAsyncSubmissions((value) => value + 1);
      commandFailure(error, id, revision, selection);
      if (isCurrent()) void loadPermissionOptions();
      return;
    }
    if (revision !== authRevision.current) return;
    if (!permissionChanges.current.finish(change)) return;
    updateAsyncSubmissions((value) => value + 1);
    if (!isCurrent()) return;
    setNotice('');
    // The authoritative event/snapshot supplies effective settings; never copy the selected option into metadata.
    try {
      await syncSnapshot();
    } catch (error) {
      if (isCurrent()) setFailure(error);
    }
  }
  async function answerRequest(requestId: string, answer: RequestAnswer) {
    const current = snapshotRef.current;
    const connection = client.current;
    const request = current?.pendingRequests.find((entry) => entry.id === requestId);
    if (
      !current ||
      current.thread.id !== selected.current ||
      !request ||
      request.responding ||
      !ready ||
      previewOnlyRef.current ||
      historyOnly ||
      current.readOnly ||
      !connection ||
      sending
    )
      return;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    const isCurrent = () =>
      revision === authRevision.current &&
      selection === selectionRevision.current &&
      selected.current === current.thread.id;
    const submission = requestSubmissions.current.begin(current.thread.id, requestId);
    if (!submission) return;
    updateAsyncSubmissions((value) => value + 1);
    setError('');
    try {
      await connection.command('request.respond', { requestId, ...answer });
    } catch (error) {
      if (revision !== authRevision.current) return;
      const pending = requestSubmissions.current.finish(
        submission,
        error instanceof LiveCommandError ? 'unknown' : undefined,
      );
      if (!pending) return;
      updateAsyncSubmissions((value) => value + 1);
      if (isCurrent()) {
        setError(describeError(error));
        if (error instanceof LiveCommandError) requestErrorOwner.current = submission;
      }
      return;
    }
    if (revision !== authRevision.current) return;
    requestSubmissions.current.finish(submission, 'sent');
    updateAsyncSubmissions((value) => value + 1);
    if (!isCurrent()) return;
    setNotice('');
    try {
      await syncSnapshot();
    } catch (error) {
      if (isCurrent()) setFailure(error);
    }
  }
  async function interruptTurn() {
    const current = snapshotRef.current;
    if (
      !ready ||
      previewOnlyRef.current ||
      historyOnly ||
      current?.readOnly ||
      !current?.thread.activeTurnId ||
      !client.current
    )
      return;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    try {
      await client.current.command('turn.interrupt', {
        threadId: current.thread.id,
        turnId: current.thread.activeTurnId,
      });
      if (revision === authRevision.current && selection === selectionRevision.current)
        setNotice('');
    } catch (error) {
      commandFailure(error, current.thread.id, revision, selection);
    }
  }
  async function upload(files: FileList | null) {
    if (
      !files?.length ||
      !ready ||
      previewOnlyRef.current ||
      !selected.current ||
      snapshotRef.current?.readOnly ||
      historyOnly
    )
      return;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    const id = selected.current;
    const existing = [...attachments];
    setUploading(true);
    setError('');
    try {
      if (existing.length + files.length > 8) throw new Error('每条消息最多添加 8 张图片。');
      for (const file of files) {
        if (revision !== authRevision.current || selection !== selectionRevision.current) return;
        if (snapshotRef.current?.thread.id === id && snapshotRef.current.readOnly) return;
        if (
          !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
          file.size > 10 * 1024 * 1024
        )
          throw new Error('请选择 10 MB 以内的 PNG、JPEG 或 WebP 图片。');
        const image = await targetApi<{ id: string; url: string }>('/uploads', {
          method: 'POST',
          headers: { 'Content-Type': file.type, 'X-File-Name': encodeURIComponent(file.name) },
          body: file,
        });
        if (revision !== authRevision.current) return;
        if (!safeImageUrl(image.url, targetId)) throw new Error('网关返回了不属于当前机器的图片。');
        existing.push({ ...image, name: file.name });
        attachmentDrafts.current.set(id, [...existing]);
        if (selected.current === id) setAttachments([...existing]);
      }
    } catch (e) {
      if (revision === authRevision.current && selection === selectionRevision.current)
        setFailure(e);
    } finally {
      if (revision === authRevision.current && selection === selectionRevision.current) {
        setUploading(false);
        if (fileInput.current) fileInput.current.value = '';
      }
    }
  }
  async function restoreEditing() {
    const id = selected.current;
    if (
      !id ||
      !transportReady ||
      previewOnlyRef.current ||
      historyOnly ||
      !snapshotRef.current?.readOnly ||
      restoringThread.current
    )
      return;
    const revision = authRevision.current;
    const request = { threadId: id };
    restoringThread.current = request;
    setRestoringEdit(true);
    setError('');
    setNotice('');
    try {
      const incoming = await syncSnapshot(true);
      if (
        incoming &&
        selected.current === id &&
        revision === authRevision.current &&
        restoringThread.current === request
      )
        setNotice(incoming.readOnly ? '其他客户端仍在写入，可稍后再试。' : '');
    } catch (error) {
      if (
        selected.current === id &&
        revision === authRevision.current &&
        restoringThread.current === request
      )
        setFailure(error);
    } finally {
      if (restoringThread.current === request) {
        restoringThread.current = null;
        setRestoringEdit(false);
      }
    }
  }
  async function older() {
    if (!snapshot?.nextCursor || previewOnlyRef.current) return;
    const id = snapshot.thread.id;
    const cursor = snapshot.nextCursor;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    setOlderBusy(true);
    reviewingAsyncQuestion.current = true;
    nearBottom.current = false;
    try {
      const incoming = await targetApi<ThreadSnapshot>(
        `/threads/${encodeURIComponent(id)}?cursor=${encodeURIComponent(cursor)}`,
      );
      if (revision === authRevision.current && selection === selectionRevision.current) {
        notifications.seed(incoming);
        commitSnapshot((current) => tracker.current.reconcile(current, incoming, true));
      }
    } catch (e) {
      if (revision === authRevision.current && selection === selectionRevision.current)
        setFailure(e);
    } finally {
      if (revision === authRevision.current && selection === selectionRevision.current)
        setOlderBusy(false);
    }
  }
  async function exportDiagnostics() {
    const revision = authRevision.current;
    setExportingDiagnostics(true);
    const clientReport = JSON.parse(diagnostics.export('web'));
    let gatewayReport: unknown = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      timer = setTimeout(() => controller.abort(), 2000);
      try {
        const report = await api<unknown>(targetPath(targetId, '/diagnostics', legacy), {
          signal: controller.signal,
        });
        gatewayReport = JSON.parse(sanitizeDiagnosticReport(JSON.stringify(report), 'gateway'));
      } catch {
        // Local export remains available while offline or against an older gateway.
      }
      if (revision !== authRevision.current) return;
      const bundle = {
        version: 1,
        client: clientReport,
        gateway: gatewayReport,
      };
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `codex-phone-diagnostics-${Date.now()}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (revision === authRevision.current) setFailure(error);
    } finally {
      clearTimeout(timer);
      if (revision === authRevision.current) setExportingDiagnostics(false);
    }
  }
  async function openSettings() {
    const revision = authRevision.current;
    updateNotifications((value) => value + 1);
    setModal('settings');
    try {
      if (boot && identityNotice && browserIdentity.clientKey) {
        const identified = await identifyBrowserSession(boot, browserIdentity);
        if (revision !== authRevision.current) return;
        setBoot(identified.bootstrap);
        setIdentityNotice(identified.notice);
      }
      const result = await api<{ data: Device[] }>('/devices');
      if (revision === authRevision.current) setDevices(result.data);
    } catch (e) {
      if (revision !== authRevision.current) return;
      if (e instanceof ApiError && e.status === 401) clearSession();
      else setFailure(e);
    }
  }
  async function revoke(device: Device) {
    if (!confirm(`撤销「${device.name}」的所有访问权限？该客户端的所有入口都需要重新配对。`))
      return;
    try {
      await api(`/devices/${device.id}`, { method: 'DELETE' });
      setDevices((current) => current.filter((x) => x.id !== device.id));
      if (device.id === boot?.device.id) clearSession();
    } catch (e) {
      setFailure(e);
    }
  }
  async function logout() {
    if (
      (boot?.device.authorizationCount || 0) > 1 &&
      !confirm('退出当前客户端？该客户端的所有入口授权都会失效，需要重新配对。')
    )
      return;
    try {
      await api('/logout', { method: 'POST' });
      clearSession();
    } catch (e) {
      setFailure(e);
    }
  }

  if (!checked)
    return (
      <main className="pair-shell">
        <div className="pair-card">
          <div className="spinner" />
          <p>正在连接你的工作空间…</p>
        </div>
      </main>
    );
  if (!boot && !authRequired)
    return (
      <main className="pair-shell">
        <section className="pair-card">
          <h2>暂时无法连接{targetName}</h2>
          <p className="error-banner" role="alert">
            {error || '正在恢复连接，请稍后重试。'}
          </p>
          <TargetPicker targets={targets} targetId={targetId} onChange={chooseTarget} />
          <button
            className="secondary"
            onClick={() => {
              void refresh().catch((error) => {
                if (error instanceof ApiError && error.status === 401) clearSession();
                else setFailure(error);
              });
              void onRefreshTargets();
            }}
          >
            重新连接
          </button>
        </section>
      </main>
    );
  if (!boot)
    return (
      <main className="pair-shell">
        <section className="pair-intro">
          <div className="brand">
            <span className="brand-mark">c/</span> Codex <span>随行</span>
          </div>
          <p className="eyebrow">YOUR WORK, WITH YOU</p>
          <h1>
            想法继续，
            <br />
            不必守在电脑前。
          </h1>
          <p className="subtitle">
            在手机上接续你的 Codex 会话。
            <br />
            任务留在电脑，进展随时可见。
          </p>
          <div className="pair-badge">
            <span className="connection-dot" /> 你的电脑 · 你的会话
          </div>
        </section>
        <section className="pair-card">
          <div className="pair-logo">
            <Icon name="arrow" />
          </div>
          <h2>连接你的电脑</h2>
          <p>扫描电脑生成的二维码，或输入一次性配对凭据。</p>
          <form onSubmit={pair}>
            <label className="form-field">
              客户端名称
              <input
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                maxLength={80}
                required
                autoComplete="off"
              />
            </label>
            <label className="form-field">
              配对凭据
              <input
                type="password"
                value={pairToken}
                onChange={(e) => setPairToken(e.target.value)}
                required
                autoComplete="off"
                spellCheck={false}
                placeholder="粘贴电脑上显示的配对凭据"
              />
            </label>
            {error && (
              <p className="error-banner" role="alert">
                {error}
              </p>
            )}
            {notice && <p className="notice">{notice}</p>}
            {identityNotice && (
              <p className="notice" role="status">
                {identityNotice}
              </p>
            )}
            <button className="primary" disabled={pairing || !pairToken.trim()}>
              {pairing ? '正在配对…' : '配对并进入'}
              <Icon name="arrow" />
            </button>
          </form>
          <div className="pair-footer">
            在电脑项目目录运行 <code>npm run pair</code>
            <br />
            凭据 5 分钟内有效，仅可使用一次。
          </div>
        </section>
      </main>
    );

  return (
    <div className={`app-shell ${mobileChat ? 'chat-open' : ''}`}>
      <aside className="sidebar">
        <div className="sidebar-head">
          <div className="brand">
            <span className="brand-mark">c/</span> Codex <span>随行</span>
          </div>
          <TargetPicker
            targets={targets.map((target) =>
              target.id === targetId ? { ...target, connection: boot.connection } : target,
            )}
            targetId={targetId}
            onChange={chooseTarget}
          />
          {directoryError && (
            <p className="target-directory-error" role="status">
              {directoryError}
            </p>
          )}
          <button className="new-thread" disabled={!transportReady} onClick={openNewThread}>
            <Icon name="plus" /> 新建会话
          </button>
        </div>
        <ThreadBrowser
          threadNames={threadNames}
          key={`${location.origin}:${targetId}`}
          targetId={targetId}
          loadWorkspaceThreads={loadWorkspaceThreads}
          mode={browserQuery.mode}
          workspace={browserQuery.workspace}
          workspaces={workspaces}
          threads={threads}
          loadedWorkspaceThreads={loadedWorkspaceThreads}
          search={browserQuery.search}
          loading={listBusy}
          error={listError}
          nextCursor={nextThreads}
          selectedId={selected.current}
          connected={boot.connection.connected}
          onModeChange={(mode) => changeBrowser({ mode, workspace: null, search: '' })}
          onWorkspaceChange={(workspace) =>
            changeBrowser({ mode: 'workspaces', workspace, search: '' })
          }
          onSearchChange={(search) => changeBrowser({ ...browserQueryRef.current, search })}
          onChooseThread={(id) => void chooseThread(id)}
          onLoadMore={() => {
            if (nextThreads && !listBusy) void loadThreads(nextThreads);
          }}
          onRetry={() => void loadThreads()}
          onPrefetchCandidates={setPrefetchCandidates}
        />
        <footer className="sidebar-foot">
          <button onClick={() => void openSettings()}>
            <span className={`connection-dot ${transportReady ? '' : 'offline'}`} />
            <span>
              {targetName} ·{' '}
              {snapshot ? syncView.label : transportReady ? '连接已建立' : '等待连接'}
              <small>{boot.device.name}</small>
            </span>
            <Icon name="settings" />
          </button>
        </footer>
      </aside>
      <main className="main-panel">
        <header className="conversation-header">
          <button
            className="icon-button mobile-only"
            aria-label="返回会话列表"
            onClick={() => setMobileChat(false)}
          >
            <Icon name="back" />
          </button>
          <div className="header-title">
            {snapshot ? (
              <ThreadNameEditor
                key={snapshot.thread.id}
                title={snapshot.thread.title}
                connected={transportReady && !previewOnly}
                change={nameChanges.current.get(snapshot.thread.id)}
                rename={(name) => renameThread(snapshot.thread.id, name)}
                check={() => checkThreadName(snapshot.thread.id)}
              />
            ) : (
              <strong>你的工作空间</strong>
            )}
            <span title={snapshot?.thread.cwd}>
              {targetName} · {snapshot?.thread.cwd || '随时接续，保持专注'}
            </span>
          </div>
          <div className="header-actions">
            <button
              className="icon-button"
              aria-label="刷新状态"
              onClick={() => {
                setError('');
                void refresh(true).catch(setFailure);
                void onRefreshTargets();
              }}
            >
              <Icon name="refresh" />
            </button>
            <button
              className="icon-button"
              aria-label="连接与客户端设置"
              onClick={() => void openSettings()}
            >
              <Icon name="settings" />
            </button>
          </div>
        </header>
        <CompactSyncStatus
          key={selected.current || 'no-thread'}
          view={{
            ...syncView,
            label:
              selected.current || outcomeUnknown || creationOutcomeUnknown
                ? syncView.label
                : transportReady
                  ? '连接已建立'
                  : '正在恢复连接',
            detail:
              selected.current || outcomeUnknown || creationOutcomeUnknown
                ? syncView.detail
                : '选择会话后开始同步消息。',
          }}
          outcomeUnknown={outcomeUnknown || creationOutcomeUnknown}
          syncing={syncing}
          hasSnapshot={!!snapshot}
          retry={
            selected.current
              ? () => {
                  setError('');
                  void syncSnapshot().catch(setFailure);
                }
              : undefined
          }
          exportingDiagnostics={exportingDiagnostics}
          confirmOutcome={() => {
            if (selected.current) {
              uncertainThreads.current.delete(selected.current);
              messageDeliveries.current.confirmUnknown(selected.current);
              asyncSubmissions.current.confirmUnknown(selected.current);
              requestSubmissions.current.confirmUnknown(selected.current);
              permissionChanges.current.confirmUnknown(selected.current);
              updateAsyncSubmissions((value) => value + 1);
            }
            setOutcomeUnknown(false);
            setCreationOutcomeUnknown(false);
            setError('');
          }}
          exportDiagnostics={() => void exportDiagnostics()}
        />
        {error && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button className="icon-button" aria-label="关闭错误提示" onClick={() => setError('')}>
              <Icon name="close" />
            </button>
          </div>
        )}
        {(loading || syncing) && !snapshot ? (
          <div className="empty-state" role="status">
            <div className="spinner" aria-hidden="true" />
            <p>正在读取消息…</p>
          </div>
        ) : !snapshot && selected.current ? (
          <div className="empty-state">
            <p>暂时没有取得会话消息</p>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setError('');
                void syncSnapshot().catch(setFailure);
              }}
            >
              重新同步
            </button>
          </div>
        ) : !snapshot ? (
          <div className="empty-state">
            <div className="hero-mark">c/</div>
            <p className="eyebrow">A LITTLE SPACE TO KEEP GOING</p>
            <h1>把下一步，带在身边。</h1>
            <p className="subtitle">
              打开一个会话，看看进展。
              <br />
              或者让一个新想法开始发生。
            </p>
            <button className="primary" disabled={!transportReady} onClick={openNewThread}>
              <Icon name="plus" /> 新建会话
            </button>
          </div>
        ) : (
          <>
            {snapshot.readOnly && !historyOnly && !previewOnly && (
              <div className="read-only-banner" role="status">
                <div>
                  <strong>只读会话</strong>
                  <p>其他客户端正在写入此会话。可以查看历史消息，刷新可读取最新内容。</p>
                </div>
                <button
                  type="button"
                  className="secondary"
                  disabled={!transportReady || restoringEdit}
                  onClick={() => void restoreEditing()}
                >
                  {restoringEdit ? '正在尝试…' : '尝试恢复编辑'}
                </button>
              </div>
            )}
            <div className="timeline-region">
              <div
                className="timeline"
                ref={timeline}
                onWheel={() => {
                  reviewingAsyncQuestion.current = false;
                }}
                onTouchMove={() => {
                  reviewingAsyncQuestion.current = false;
                }}
                onPointerDown={(event) => {
                  if (event.target === event.currentTarget) reviewingAsyncQuestion.current = false;
                }}
                onKeyDown={(event) => {
                  if ((event.target as HTMLElement).closest('input, textarea, select, button'))
                    return;
                  if (
                    ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(
                      event.key,
                    )
                  )
                    reviewingAsyncQuestion.current = false;
                }}
                onScroll={() => {
                  const el = timeline.current;
                  if (el)
                    nearBottom.current =
                      !reviewingAsyncQuestion.current &&
                      el.scrollHeight - el.scrollTop - el.clientHeight < 100;
                  updateContextPrompt();
                }}
              >
                <div className="timeline-content">
                  {snapshot.nextCursor && (
                    <button
                      className="secondary history-button"
                      disabled={olderBusy || previewOnly}
                      onClick={() => void older()}
                    >
                      {olderBusy ? '正在加载…' : '查看更早的消息'}
                    </button>
                  )}
                  <ActivityTimeline
                    key={`${targetId}:${snapshot.thread.id}`}
                    items={snapshot.items}
                    onInspect={() => {
                      reviewingAsyncQuestion.current = true;
                      nearBottom.current = false;
                    }}
                    onLayout={updateContextPrompt}
                    renderItem={(item) => (
                      <Fragment>
                        {(!item.questions?.length || item.text.trim() || !!item.images?.length) && (
                          <Message item={item} targetId={targetId} />
                        )}
                        {!!item.questions?.length && (
                          <AsyncQuestionCard
                            itemId={item.id}
                            questions={unansweredQuestions(item, snapshot.items)}
                            ignoredQuestionIds={ignoredQuestionIds.filter(
                              (id) =>
                                !asyncSubmissions.current
                                  .questionIds(snapshot.thread.id, item.id)
                                  .includes(id),
                            )}
                            dismiss={(questionId, dismissed) =>
                              dismissAsyncQuestion(
                                snapshot.thread.id,
                                item.id,
                                questionId,
                                dismissed,
                              )
                            }
                            state={asyncSubmissions.current.get(snapshot.thread.id, item.id)}
                            connected={
                              ready &&
                              !deliveryOutcomePending &&
                              !readOnly &&
                              !sending &&
                              !uploading
                            }
                            answer={(answers) => answerAsyncQuestions(item.id, answers)}
                          />
                        )}
                      </Fragment>
                    )}
                  />
                  {!snapshot.items.length && (
                    <div className="empty-state compact">
                      <h2>{readOnly ? '暂无历史消息' : '一切从你的想法开始'}</h2>
                      <p>
                        {readOnly ? '刷新可读取其他客户端的新消息。' : '描述任务，或附上一张截图。'}
                      </p>
                    </div>
                  )}
                  {snapshot.warning && <p className="notice">{snapshot.warning}</p>}
                  {snapshot.pendingRequests.map((request) => (
                    <RequestCard
                      key={request.id}
                      request={request}
                      connected={ready && !readOnly && !sending}
                      state={requestSubmissions.current.get(snapshot.thread.id, request.id)}
                      answer={answerRequest}
                    />
                  ))}
                  {snapshot.thread.status === 'active' && (
                    <div className="working-indicator" role="status">
                      <span className="connection-dot" /> Codex 正在处理
                    </div>
                  )}
                </div>
              </div>
              {contextPrompt && (
                <aside
                  className="context-prompt"
                  style={{ top: contextPromptTop }}
                  aria-label="当前阅读位置的提问"
                >
                  <div className="context-prompt-meta">
                    <span>当前提问</span>
                    <MessageTime createdAt={contextPrompt.createdAt} />
                    <button
                      type="button"
                      onClick={() => {
                        const container = timeline.current;
                        const original =
                          container &&
                          [...container.querySelectorAll<HTMLElement>('.message.user')].find(
                            (message) => message.dataset.messageId === contextPrompt.id,
                          );
                        if (!container || !original) {
                          setExpandedPrompt(contextPrompt);
                          return;
                        }
                        nearBottom.current = false;
                        container.scrollTop +=
                          original.getBoundingClientRect().top -
                          container.getBoundingClientRect().top -
                          12;
                        updateContextPrompt();
                        original.focus({ preventScroll: true });
                      }}
                    >
                      查看原文
                    </button>
                  </div>
                  <p>
                    {contextPrompt.text || (contextPrompt.images?.length ? '图片提问' : '空白提问')}
                  </p>
                </aside>
              )}
            </div>
            <AsyncQuestionInbox
              key={snapshot.thread.id}
              entries={pendingQuestions}
              requests={snapshot.pendingRequests}
              requestState={(requestId) =>
                requestSubmissions.current.get(snapshot.thread.id, requestId)
              }
              hasEarlierHistory={!!snapshot.nextCursor}
              locate={locateAsyncQuestion}
              locateRequest={locateRequest}
              dismiss={(itemId, questionId) =>
                dismissAsyncQuestion(snapshot.thread.id, itemId, questionId, true)
              }
            />
            {dismissalState.error && (
              <p className="notice" role="alert">
                {dismissalState.error}
              </p>
            )}
            <form className="composer" onSubmit={send}>
              {modelControlsOpen && (
                <div className="composer-model-panel" id="composer-model-settings">
                  <ModelControls
                    models={models}
                    value={settings}
                    onChange={(value) => {
                      if (!snapshotRef.current?.readOnly) setSettings(value);
                    }}
                    disabled={!ready || readOnly || snapshot.thread.status === 'active' || sending}
                    planAvailable={boot.capabilities.planMode}
                  />
                </div>
              )}
              {!!attachments.length && (
                <div className="attachment-list">
                  {attachments.map((image) => (
                    <div className="attachment" key={image.id}>
                      <img src={image.url} alt={image.name} />
                      <span>{image.name}</span>
                      <button
                        type="button"
                        aria-label={`移除 ${image.name}`}
                        disabled={readOnly || sending || uploading}
                        onClick={() => {
                          if (snapshotRef.current?.readOnly) return;
                          const updated = attachments.filter((x) => x.id !== image.id);
                          setAttachments(updated);
                          attachmentDrafts.current.set(snapshot.thread.id, updated);
                        }}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="composer-row">
                <textarea
                  aria-label="发送给 Codex 的消息"
                  value={draft}
                  placeholder={
                    historyOnly
                      ? '正在读取历史，实时同步恢复后可发送'
                      : readOnly
                        ? '只读模式，恢复编辑后可发送消息'
                        : snapshot.thread.status === 'active'
                          ? '追加一条指令…'
                          : '描述你想做的事…'
                  }
                  maxLength={64000}
                  rows={3}
                  disabled={readOnly || sending}
                  onChange={(e) => {
                    if (snapshotRef.current?.readOnly) return;
                    setDraft(e.target.value);
                    storeDraft(snapshot.thread.id, e.target.value, targetId);
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      (e.metaKey || e.ctrlKey) &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
                <div className="composer-tools">
                  <div className="composer-preferences">
                    <button
                      type="button"
                      className="composer-model-button"
                      aria-label={`模型与思考强度：${selectedModelLabel} · ${selectedEffortLabel}${settings.mode === 'plan' ? ' · Plan' : ''}`}
                      aria-expanded={modelControlsOpen}
                      aria-controls="composer-model-settings"
                      title={`${selectedModelLabel} · ${selectedEffortLabel}`}
                      disabled={
                        !ready || readOnly || snapshot.thread.status === 'active' || sending
                      }
                      onClick={() => setModelControlsOpen((open) => !open)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') setModelControlsOpen(false);
                      }}
                    >
                      <span className="composer-model-name">{selectedModelLabel}</span>
                      <span className="composer-effort">{selectedEffortLabel}</span>
                      {settings.mode === 'plan' && <span className="composer-plan">Plan</span>}
                      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="m5 6.5 3 3 3-3" />
                      </svg>
                    </button>
                    <WeeklyQuota
                      key={snapshot.thread.id}
                      data={rateLimits}
                      model={selectedModelId}
                      connected={transportReady}
                      snapshot={snapshot}
                      locateRequest={locateRequest}
                      permissionOptions={
                        permissionOptions?.threadId === snapshot.thread.id
                          ? permissionOptions.data
                          : undefined
                      }
                      permissionState={permissionChanges.current.get(snapshot.thread.id)}
                      permissionDisabledReason={
                        readOnly
                          ? '当前会话只读，恢复编辑后可切换。'
                          : !transportReady
                            ? '连接恢复后可切换权限模式。'
                            : !ready
                              ? '正在同步或操作结果待核对，恢复后可切换权限模式。'
                              : snapshot.thread.status !== 'idle'
                                ? '任务结束并恢复空闲后可切换权限模式。'
                                : sending
                                  ? '正在提交其他操作，请稍后再试。'
                                  : undefined
                      }
                      applyPermissions={(profileId) => void changePermissions(profileId)}
                      refresh={() => {
                        void syncSnapshot(false, true).catch(setFailure);
                        void loadPermissionOptions();
                      }}
                    />
                  </div>
                  <input
                    ref={fileInput}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple
                    hidden
                    disabled={readOnly}
                    onChange={(e) => void upload(e.target.files)}
                  />
                  <button
                    type="button"
                    className="icon-button composer-image-button"
                    aria-label="添加图片"
                    title={uploading ? '正在上传图片…' : '添加图片'}
                    disabled={
                      !ready ||
                      readOnly ||
                      !boot.capabilities.images ||
                      uploading ||
                      sending ||
                      attachments.length >= 8
                    }
                    onClick={() => fileInput.current?.click()}
                  >
                    {uploading ? <span className="spinner" /> : <Icon name="image" />}
                  </button>
                  <div className="input-actions">
                    {snapshot.thread.activeTurnId && (
                      <button
                        type="button"
                        className="secondary composer-stop-button"
                        aria-label="停止"
                        title="停止当前任务"
                        disabled={!ready || readOnly}
                        onClick={() => void interruptTurn()}
                      >
                        <Icon name="stop" />
                      </button>
                    )}
                    <button
                      className="send-button primary"
                      aria-label="发送消息"
                      title={snapshot.thread.status === 'active' ? '追加到当前任务' : '发送消息'}
                      disabled={
                        !ready ||
                        deliveryOutcomePending ||
                        readOnly ||
                        sending ||
                        uploading ||
                        (!draft.trim() && !attachments.length) ||
                        snapshot.thread.canAcceptDirectInput === false
                      }
                    >
                      {sending ? <span className="spinner" /> : <Icon name="send" />}
                    </button>
                  </div>
                </div>
              </div>
              <div className="composer-caption" role="status">
                {readOnly
                  ? notice || '草稿与图片已保留。只读时无法发送、停止任务或处理确认。'
                  : snapshot.thread.canAcceptDirectInput === false
                    ? '此会话暂不接受远程输入，请在电脑处理。'
                    : deliveryOutcomePending
                      ? '请先核对待确认消息并点击“我已核对”，再发送新的内容。'
                      : notice || '任务在你的电脑上运行。关闭页面不会停止任务。'}
              </div>
            </form>
          </>
        )}
      </main>
      {expandedPrompt && (
        <PromptDialog
          item={expandedPrompt}
          targetId={targetId}
          onClose={() => setExpandedPrompt(null)}
        />
      )}
      {modal && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creating) setModal(null);
          }}
        >
          <section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
            <div className="modal-head">
              <div>
                <p className="eyebrow">{modal === 'new' ? 'START SOMETHING' : 'YOUR CONNECTION'}</p>
                <h2 id="modal-title">{modal === 'new' ? '新建会话' : '连接与客户端'}</h2>
              </div>
              <button
                className="icon-button"
                aria-label="关闭对话框"
                disabled={creating}
                onClick={() => setModal(null)}
              >
                <Icon name="close" />
              </button>
            </div>
            {modal === 'new' ? (
              <form onSubmit={createThread}>
                <CreationLocationPicker
                  targetName={targetName}
                  mode={newLocationMode}
                  onMode={setNewLocationMode}
                  path={newCwd}
                  onPath={setNewCwd}
                  projects={newProjects}
                  projectId={newProject}
                  onProject={setNewProject}
                  loading={newProjectsLoading}
                  busy={creating}
                  warning={newProjectsWarning}
                  error={newProjectsError}
                  refresh={() => void refreshNewProjects()}
                />
                <ModelControls
                  models={models}
                  value={newSettings}
                  onChange={setNewSettings}
                  planAvailable={boot.capabilities.planMode}
                  disabled={creating}
                />
                <p className="notice">在所选项目中开始新会话，权限沿用电脑设置。</p>
                {creationOutcomeUnknown && (
                  <div className="read-only-banner" role="status">
                    <div>
                      <strong>创建结果待确认</strong>
                      <p>请先在会话列表中核对，避免重复创建。</p>
                    </div>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setCreationOutcomeUnknown(false);
                        setError('');
                      }}
                    >
                      我已核对
                    </button>
                  </div>
                )}
                {error && <p className="error-banner">{error}</p>}
                <div className="modal-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={creating}
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button
                    className="primary"
                    disabled={
                      creating ||
                      (newLocationMode === 'existing' && newProjectsLoading) ||
                      creationOutcomeUnknown ||
                      !transportReady ||
                      (newLocationMode === 'path'
                        ? !!creationPathError(newCwd)
                        : !newProjects.some((project) => project.id === newProject))
                    }
                  >
                    {creating ? '正在创建…' : '创建会话'}
                    <Icon name="arrow" />
                  </button>
                </div>
              </form>
            ) : (
              <div className="settings-panel">
                <div className="connection-pill">
                  <span className={`connection-dot ${transportReady ? '' : 'offline'}`} />
                  {boot.connection.message}
                </div>
                <p className="notice">
                  {location.origin} · {targetName}
                </p>
                <NotificationSettings
                  state={notifications.state()}
                  enable={() => void notifications.enable()}
                  disable={() => notifications.disable()}
                />
                <h3>已授权客户端</h3>
                {identityNotice && (
                  <p className="notice" role="status">
                    {identityNotice}
                  </p>
                )}
                {devices.map((device) => (
                  <div className="device-row" key={device.id}>
                    <div>
                      <strong>
                        {device.name}
                        {device.current ? ' · 当前客户端' : ''}
                      </strong>
                      <small>
                        {clientTypeLabel(device)}
                        {(device.authorizationCount || 0) > 1
                          ? ` · ${device.authorizationCount} 个入口授权`
                          : ''}
                      </small>
                      <small>
                        最近使用：{device.lastSeenAt ? timeLabel(device.lastSeenAt) : '暂无记录'}
                      </small>
                      <small>首次配对：{timeLabel(device.createdAt)}</small>
                      <small>到期：{timeLabel(device.expiresAt)}</small>
                    </div>
                    <button className="secondary" onClick={() => void revoke(device)}>
                      撤销
                    </button>
                  </div>
                ))}
                <p className="notice">
                  同一 App 重复配对会更新原记录。浏览器受存储范围限制，局域网地址与 Funnel
                  地址分别识别；App 与浏览器也分别显示。
                  旧版授权无法仅凭名称自动合并，可撤销不再使用的记录。
                </p>
                <p className="notice">
                  要添加客户端，请在电脑运行 <code>npm run pair</code>。
                </p>
                <p className="notice">撤销或退出会使该客户端的所有入口授权同时失效。</p>
                <button className="secondary danger" onClick={() => void logout()}>
                  退出当前客户端
                </button>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
