import {
  Fragment,
  useCallback,
  useEffect,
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
  QuestionAnswer,
  SessionSettings,
  TargetSummary,
  ThreadSnapshot,
  ThreadSummary,
  WorkspaceSummary,
} from '../shared/protocol';
import { api, ApiError, LiveClient, LiveCommandError } from './api';
import { describeSync } from '../shared/sync';
import { sanitizeDiagnosticReport } from '../shared/diagnostics';
import { diagnostics } from './diagnostics';
import { readLatestSnapshot } from './sync';
import { unansweredQuestions } from '../shared/async-questions';
import { AsyncQuestionCard } from './AsyncQuestionCard';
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
import { updateVisibleThreads } from './thread-browser';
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
  const targetApi = useCallback(
    <T,>(path: string, options?: RequestInit) => targetScope.fetch<T>(path, options),
    [targetScope],
  );
  const loadWorkspaceThreads = useCallback(
    (cwd: string, cursor?: string) => {
      const params = new URLSearchParams({ cwd });
      if (cursor) params.set('cursor', cursor);
      return targetApi<{ data: ThreadSummary[]; nextCursor: string | null }>(`/threads?${params}`);
    },
    [targetApi],
  );
  const targetName = targets.find((target) => target.id === targetId)?.name || '本机';
  const authRevision = useRef(0);
  const refreshTask = useRef<Promise<void> | null>(null);
  const refreshAgain = useRef(false);
  const refreshForChat = useRef(false);
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [checked, setChecked] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [error, setErrorState] = useState('');
  const [notice, setNoticeState] = useState('');
  const asyncErrorOwner = useRef<AsyncAnswerSubmission | null>(null);
  const asyncNoticeOwner = useRef<AsyncAnswerSubmission | null>(null);
  const setError = useCallback((value: SetStateAction<string>) => {
    asyncErrorOwner.current = null;
    setErrorState(value);
  }, []);
  const setNotice = useCallback((value: SetStateAction<string>) => {
    asyncNoticeOwner.current = null;
    setNoticeState(value);
  }, []);
  const [browserIdentity] = useState(readBrowserIdentity);
  const [identityNotice, setIdentityNotice] = useState(browserIdentity.notice);
  const [live, setLive] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncFailed, setSyncFailed] = useState(false);
  const syncError = useRef('');
  const [historyOnly, setHistoryOnly] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | undefined>();
  const [genericOutcomeUnknown, setOutcomeUnknown] = useState(false);
  const [creationOutcomeUnknown, setCreationOutcomeUnknown] = useState(false);
  const uncertainThreads = useRef(new Set<string>());
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [nextThreads, setNextThreads] = useState<string | null>(null);
  const [browserQuery, setBrowserQuery] = useState<BrowserQuery>(initialBrowserQuery);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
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
  const [settings, setSettings] = useState<SessionSettings>({});
  const [modelControlsOpen, setModelControlsOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachmentDrafts = useRef(attachmentsByThread);
  const [sendingDraft, setSending] = useState(false);
  const asyncSubmissions = useRef(new AsyncAnswerSubmissions());
  const [, updateAsyncSubmissions] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [restoringEdit, setRestoringEdit] = useState(false);
  const [modal, setModal] = useState<'new' | 'settings' | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [newProject, setNewProject] = useState('');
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
  const commitSnapshot = useCallback(
    (
      update: ThreadSnapshot | null | ((current: ThreadSnapshot | null) => ThreadSnapshot | null),
    ) => {
      const next = typeof update === 'function' ? update(snapshotRef.current) : update;
      if (next) {
        const confirmed = asyncSubmissions.current.reconcile(next.thread.id, next.items);
        if (confirmed.some((submission) => submission === asyncErrorOwner.current)) {
          asyncErrorOwner.current = null;
          setErrorState('');
        }
        if (confirmed.some((submission) => submission === asyncNoticeOwner.current)) {
          asyncNoticeOwner.current = null;
          setNoticeState('回答已确认');
        }
      }
      snapshotRef.current = next;
      setSnapshot(next);
    },
    [],
  );
  const client = useRef<LiveClient | null>(null);
  const selected = useRef<string | null>(null);
  const snapshotRequestVersion = useRef(0);
  const selectionRevision = useRef(0);
  const restoringThread = useRef<{ threadId: string } | null>(null);
  const tracker = useRef(new SnapshotTracker());
  const browserQueryRef = useRef(browserQuery);
  const loadListVersion = useRef(0);
  const timeline = useRef<HTMLDivElement>(null);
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
  const nearBottom = useRef(true);
  const fileInput = useRef<HTMLInputElement>(null);
  const transportReady = live && !!boot?.connection.connected;
  const outcomeUnknown =
    genericOutcomeUnknown || asyncSubmissions.current.hasUnknown(selected.current);
  const syncView = describeSync({
    live,
    backendConnected: !!boot?.connection.connected,
    syncing,
    hasSnapshot: !!snapshot,
    historyOnly,
    writerReadOnly: !!snapshot?.readOnly,
    syncFailed,
    outcomeUnknown: outcomeUnknown || creationOutcomeUnknown,
    lastSyncedAt,
  });
  const ready = syncView.canWrite;
  const sending = sendingDraft || asyncSubmissions.current.hasSending(selected.current);
  const readOnly = historyOnly || !!snapshot?.readOnly;
  const selectedModelId = settings.model || snapshot?.thread.model;
  const selectedModelLabel = selectedModelId
    ? models.find((model) => model.id === selectedModelId)?.label || selectedModelId
    : '沿用电脑';
  const selectedEffortLabel = settings.effort || 'default';
  const contextPrompt =
    snapshot?.items.find((item) => item.id === contextPromptId && item.role === 'user') ||
    (snapshot?.contextUser?.id === contextPromptId ? snapshot.contextUser : undefined);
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
    authRevision.current++;
    selectionRevision.current++;
    restoringThread.current = null;
    setRestoringEdit(false);
    loadListVersion.current++;
    targetScope.invalidate();
    client.current?.close();
    client.current = null;
    asyncSubmissions.current.clear();
    asyncErrorOwner.current = null;
    asyncNoticeOwner.current = null;
  }, [targetScope]);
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
    invalidateWorkspace();
    refreshTask.current = null;
    refreshAgain.current = false;
    loadListVersion.current++;
    selected.current = null;
    commitSnapshot(null);
    setBoot(null);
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

  const syncSnapshot = useCallback(
    async (retryWrite = false) => {
      const id = selected.current;
      const revision = authRevision.current;
      const connection = client.current;
      if (!id || !connection || (!retryWrite && restoringThread.current?.threadId === id)) return;
      const version = ++snapshotRequestVersion.current;
      const isCurrent = () =>
        selected.current === id &&
        revision === authRevision.current &&
        version === snapshotRequestVersion.current;
      const started = Date.now();
      setSyncing(true);
      setSyncFailed(false);
      diagnostics.record({ at: started, layer: 'sync', action: 'snapshot', outcome: 'started' });
      try {
        const result = await readLatestSnapshot(
          () =>
            connection.command<ThreadSnapshot>('thread.subscribe', {
              threadId: id,
              ...(retryWrite ? { retryWrite: true } : {}),
            }),
          () => targetApi<ThreadSnapshot>(`/threads/${encodeURIComponent(id)}`),
          isCurrent,
          retryWrite,
        );
        const incoming = result.snapshot;
        commitSnapshot((current) => tracker.current.reconcile(current, incoming));
        setHistoryOnly(result.historyOnly);
        setLastSyncedAt(Date.now());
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
        if (!isCurrent()) throw new StaleTargetRequest();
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
        if (isCurrent()) setSyncing(false);
      }
    },
    [commitSnapshot, targetApi],
  );
  const loadThreads = useCallback(
    async (cursor?: string) => {
      const version = ++loadListVersion.current;
      const query = browserQueryRef.current;
      setListBusy(true);
      setListError('');
      try {
        if (query.mode === 'workspaces' && query.workspace === null) {
          const result = await targetApi<{ data: WorkspaceSummary[] }>('/workspaces');
          if (version === loadListVersion.current) setWorkspaces(result.data);
        } else {
          const params = new URLSearchParams({ search: query.search.trim().slice(0, 200) });
          if (query.mode === 'workspaces' && query.workspace !== null)
            params.set('cwd', query.workspace);
          if (cursor) params.set('cursor', cursor);
          const result = await targetApi<{ data: ThreadSummary[]; nextCursor: string | null }>(
            `/threads?${params}`,
          );
          if (version !== loadListVersion.current) return;
          setThreads((previous) =>
            cursor
              ? [...previous, ...result.data.filter((x) => !previous.some((y) => y.id === x.id))]
              : result.data,
          );
          setNextThreads(result.nextCursor);
        }
      } catch (e) {
        if (version !== loadListVersion.current) return;
        if (e instanceof ApiError && e.status === 401) clearSession();
        else setListError(describeError(e));
      } finally {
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
    function runRefresh(): Promise<void> {
      const chatVisible =
        !!selected.current &&
        (mobileChatRef.current || window.matchMedia('(min-width: 701px)').matches);
      // An old catalog refresh must not hold up a newly opened/reconnected chat.
      if (refreshTask.current && (!chatVisible || refreshForChat.current)) {
        refreshAgain.current = true;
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
          state = await targetApi<Bootstrap>('/bootstrap');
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
            await syncSnapshot();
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
              void runRefresh().catch(setFailure);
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
    targetApi<Bootstrap>('/bootstrap')
      .then((state) => identifyBrowserSession(state, browserIdentity))
      .then((result) => {
        if (!active) return;
        setBoot(result.bootstrap);
        setIdentityNotice(result.notice);
      })
      .catch((e) => {
        if (!active) return;
        if (e instanceof ApiError && e.status === 401) setAuthRequired(true);
        else setFailure(e);
      })
      .finally(() => {
        if (active) setChecked(true);
      });
    return () => {
      active = false;
    };
  }, [browserIdentity, targetApi]);
  useEffect(() => {
    if (!boot?.device.id) return;
    let workspaceRefresh: ReturnType<typeof setTimeout> | undefined;
    tracker.current.reset();
    const revision = authRevision.current;
    let active = true;
    const connection = new LiveClient(
      {
        status: (connected) => {
          if (!active || revision !== authRevision.current) return;
          setLive(connected);
          if (!connected) setSyncFailed(!!selected.current);
        },
        unauthorized: () => {
          clearSession();
          setNotice('设备登录已失效，请重新配对。');
        },
        resync: () => {
          if (!active || revision !== authRevision.current) return;
          void refresh().catch((e) => {
            if (!active || revision !== authRevision.current) return;
            if (e instanceof ApiError && e.status === 401) clearSession();
            else setFailure(e);
          });
        },
        event: (envelope) => {
          if (!active || revision !== authRevision.current) return;
          tracker.current.record(envelope);
          const event = envelope.event;
          if (event.type === 'connection') {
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
            setThreads((current) =>
              updateVisibleThreads(current, event.thread, browserQueryRef.current),
            );
            const query = browserQueryRef.current;
            if (query.mode === 'workspaces' && query.workspace === null && !workspaceRefresh) {
              workspaceRefresh = setTimeout(() => {
                workspaceRefresh = undefined;
                const latest = browserQueryRef.current;
                if (latest.mode === 'workspaces' && latest.workspace === null) void loadThreads();
              }, 1500);
            }
          }
          if (event.type === 'resync') {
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
  }, [boot?.device.id, refresh, commitSnapshot, clearSession, loadThreads, targetId, legacy]);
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
  useEffect(() => {
    if (nearBottom.current && timeline.current)
      timeline.current.scrollTop = timeline.current.scrollHeight;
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
    const revision = authRevision.current;
    const selection = ++selectionRevision.current;
    setSending(false);
    setUploading(false);
    setOlderBusy(false);
    if (selected.current) attachmentDrafts.current.set(selected.current, attachments);
    restoringThread.current = null;
    setRestoringEdit(false);
    snapshotRequestVersion.current++;
    setContextPromptId(null);
    selected.current = id;
    setHistoryOnly(false);
    setSyncFailed(false);
    setSyncing(false);
    setLastSyncedAt(undefined);
    setOutcomeUnknown(uncertainThreads.current.has(id));
    commitSnapshot(null);
    setLoading(true);
    setMobileChat(true);
    setError('');
    setNotice('');
    setDraft(readDraft(id, targetId));
    setAttachments(attachmentDrafts.current.get(id) || []);
    nearBottom.current = true;
    try {
      await syncSnapshot();
    } catch (e) {
      setFailure(e);
    } finally {
      if (revision === authRevision.current && selection === selectionRevision.current)
        setLoading(false);
    }
  }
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
  async function createThread(event: FormEvent) {
    event.preventDefault();
    if (!client.current || !transportReady || creationOutcomeUnknown) return;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    setCreating(true);
    setError('');
    try {
      const incoming = await client.current.command<ThreadSnapshot>('thread.create', {
        projectId: newProject || boot?.projects[0]?.id,
        ...newSettings,
      });
      if (revision !== authRevision.current || selection !== selectionRevision.current) return;
      if (selected.current) attachmentDrafts.current.set(selected.current, attachments);
      snapshotRequestVersion.current++;
      selected.current = incoming.thread.id;
      setHistoryOnly(false);
      setSyncFailed(false);
      setSyncing(false);
      setLastSyncedAt(Date.now());
      setOutcomeUnknown(false);
      commitSnapshot(tracker.current.reconcile(null, incoming));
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
      setMobileChat(true);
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
      storeDraft(id, '', targetId);
      attachmentDrafts.current.delete(id);
      if (selection === selectionRevision.current) {
        setDraft('');
        setAttachments([]);
        nearBottom.current = true;
        setNotice('消息已发送');
      }
      if (selection === selectionRevision.current) await syncSnapshot();
    } catch (e) {
      commandFailure(e, id, revision, selection);
    } finally {
      if (revision === authRevision.current && selection === selectionRevision.current)
        setSending(false);
    }
  }
  async function answerAsyncQuestions(itemId: string, answers: QuestionAnswer[]) {
    const current = snapshotRef.current;
    const liveClient = client.current;
    if (
      !current ||
      current.thread.id !== selected.current ||
      !ready ||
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
      prepared = prepareAsyncAnswer(current, itemId, answers);
    } catch (error) {
      setFailure(error);
      return;
    }
    const submission = asyncSubmissions.current.begin(id, itemId, prepared.questionIds);
    if (!submission) return;
    updateAsyncSubmissions((value) => value + 1);
    setError('');
    setNotice('');
    try {
      await liveClient.command('turn.send', prepared.params);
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
    if (!asyncSubmissions.current.finish(submission, 'sent')) return;
    updateAsyncSubmissions((value) => value + 1);
    if (!isCurrent()) return;
    setNotice('回答已发送，等待会话确认');
    asyncNoticeOwner.current = submission;
    try {
      await syncSnapshot();
    } catch (error) {
      if (!isCurrent()) return;
      setNotice('回答已发送，但最新会话同步失败。请刷新核对，无需重复提交。');
      setFailure(error);
    }
  }
  async function interruptTurn() {
    const current = snapshotRef.current;
    if (
      !ready ||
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
        setNotice('停止请求已发送');
    } catch (error) {
      commandFailure(error, current.thread.id, revision, selection);
    }
  }
  async function upload(files: FileList | null) {
    if (
      !files?.length ||
      !ready ||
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
        setNotice(
          incoming.readOnly ? '其他客户端仍在写入，可稍后再试。' : '已恢复编辑，草稿已保留。',
        );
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
    if (!snapshot?.nextCursor) return;
    const id = snapshot.thread.id;
    const cursor = snapshot.nextCursor;
    const revision = authRevision.current;
    const selection = selectionRevision.current;
    setOlderBusy(true);
    const before = timeline.current?.scrollHeight || 0;
    const scroll = timeline.current?.scrollTop || 0;
    try {
      const incoming = await targetApi<ThreadSnapshot>(
        `/threads/${encodeURIComponent(id)}?cursor=${encodeURIComponent(cursor)}`,
      );
      if (revision === authRevision.current && selection === selectionRevision.current) {
        commitSnapshot((current) => tracker.current.reconcile(current, incoming, true));
        requestAnimationFrame(() => {
          if (
            revision === authRevision.current &&
            selection === selectionRevision.current &&
            timeline.current
          )
            timeline.current.scrollTop = scroll + timeline.current.scrollHeight - before;
        });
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
      setNotice('连接诊断已导出，仅包含连接指标，不含消息正文。');
    } catch (error) {
      if (revision === authRevision.current) setFailure(error);
    } finally {
      clearTimeout(timer);
      if (revision === authRevision.current) setExportingDiagnostics(false);
    }
  }
  async function openSettings() {
    const revision = authRevision.current;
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
          <button
            className="new-thread"
            disabled={!transportReady}
            onClick={() => {
              setNewProject(
                boot.projects.find((project) => project.path === browserQuery.workspace)?.id ||
                  boot.projects[0]?.id ||
                  '',
              );
              setNewSettings({});
              setModal('new');
            }}
          >
            <Icon name="plus" /> 新建会话
          </button>
        </div>
        <ThreadBrowser
          targetId={targetId}
          loadWorkspaceThreads={loadWorkspaceThreads}
          mode={browserQuery.mode}
          workspace={browserQuery.workspace}
          workspaces={workspaces}
          threads={threads}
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
            <strong>{snapshot?.thread.title || '你的工作空间'}</strong>
            <span title={snapshot?.thread.cwd}>
              {targetName} · {snapshot?.thread.cwd || '随时接续，保持专注'}
            </span>
          </div>
          <div className="header-actions">
            <span className="connection-pill" title={syncView.detail}>
              <span className={`connection-dot ${transportReady ? '' : 'offline'}`} />
              {selected.current || outcomeUnknown || creationOutcomeUnknown
                ? syncView.label
                : transportReady
                  ? '连接已建立'
                  : '等待连接'}
            </span>
            <button
              className="icon-button"
              aria-label="刷新状态"
              onClick={() => {
                setError('');
                void refresh().catch(setFailure);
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
        <div className={`sync-status sync-${syncView.phase}`} role="status">
          <div>
            <strong>
              {selected.current || outcomeUnknown || creationOutcomeUnknown
                ? syncView.label
                : transportReady
                  ? '连接已建立'
                  : '正在恢复连接'}
            </strong>
            <p>
              {selected.current || outcomeUnknown || creationOutcomeUnknown
                ? syncView.detail
                : '选择会话后开始同步消息。'}
            </p>
          </div>
          <div className="sync-status-actions">
            {(outcomeUnknown || creationOutcomeUnknown) && (
              <button
                className="secondary"
                onClick={() => {
                  if (selected.current) {
                    uncertainThreads.current.delete(selected.current);
                    asyncSubmissions.current.confirmUnknown(selected.current);
                    updateAsyncSubmissions((value) => value + 1);
                  }
                  setOutcomeUnknown(false);
                  setCreationOutcomeUnknown(false);
                  setError('');
                }}
              >
                我已核对
              </button>
            )}
            <button
              className="secondary"
              disabled={exportingDiagnostics}
              onClick={() => void exportDiagnostics()}
            >
              {exportingDiagnostics ? '正在导出…' : '导出连接诊断'}
            </button>
          </div>
        </div>
        {error && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button className="icon-button" aria-label="关闭错误提示" onClick={() => setError('')}>
              <Icon name="close" />
            </button>
          </div>
        )}
        {loading ? (
          <div className="empty-state">
            <div className="spinner" />
            <p>正在同步会话…</p>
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
            <button className="primary" disabled={!transportReady} onClick={() => setModal('new')}>
              <Icon name="plus" /> 新建会话
            </button>
          </div>
        ) : (
          <>
            {snapshot.readOnly && !historyOnly && (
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
                onScroll={() => {
                  const el = timeline.current;
                  if (el)
                    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
                  updateContextPrompt();
                }}
              >
                <div className="timeline-content">
                  {snapshot.nextCursor && (
                    <button
                      className="secondary history-button"
                      disabled={olderBusy}
                      onClick={() => void older()}
                    >
                      {olderBusy ? '正在加载…' : '查看更早的消息'}
                    </button>
                  )}
                  {snapshot.items.map((item) => (
                    <Fragment key={item.id}>
                      {(!item.questions?.length || item.text.trim() || !!item.images?.length) && (
                        <Message item={item} targetId={targetId} />
                      )}
                      {!!item.questions?.length && (
                        <AsyncQuestionCard
                          questions={unansweredQuestions(item, snapshot.items)}
                          state={asyncSubmissions.current.get(snapshot.thread.id, item.id)}
                          connected={ready && !readOnly && !sending && !uploading}
                          answer={(answers) => answerAsyncQuestions(item.id, answers)}
                        />
                      )}
                    </Fragment>
                  ))}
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
                      answer={async (requestId, answer) => {
                        if (!ready || historyOnly || snapshotRef.current?.readOnly) return;
                        const revision = authRevision.current;
                        const selection = selectionRevision.current;
                        const id = selected.current;
                        try {
                          await client.current!.command('request.respond', {
                            requestId,
                            ...answer,
                          });
                          if (
                            revision !== authRevision.current ||
                            selection !== selectionRevision.current
                          )
                            return;
                          setNotice('回答已发送，等待电脑更新执行状态');
                          await syncSnapshot();
                        } catch (error) {
                          commandFailure(error, id, revision, selection);
                          if (
                            revision === authRevision.current &&
                            selection === selectionRevision.current
                          )
                            throw error;
                        }
                      }}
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
                  <button
                    type="button"
                    className="composer-model-button"
                    aria-label={`模型与思考强度：${selectedModelLabel} · ${selectedEffortLabel}${settings.mode === 'plan' ? ' · Plan' : ''}`}
                    aria-expanded={modelControlsOpen}
                    aria-controls="composer-model-settings"
                    title={`${selectedModelLabel} · ${selectedEffortLabel}`}
                    disabled={!ready || readOnly || snapshot.thread.status === 'active' || sending}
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
                <label className="form-field">
                  {targetName}上的项目
                  <select
                    value={newProject || boot.projects[0]?.id || ''}
                    onChange={(e) => setNewProject(e.target.value)}
                  >
                    {boot.projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name} · {project.path}
                      </option>
                    ))}
                  </select>
                </label>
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
                      creating || creationOutcomeUnknown || !transportReady || !boot.projects.length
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
