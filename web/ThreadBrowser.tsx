import type { ThreadSummary, ThreadVisibilitySummary, WorkspaceSummary } from '../shared/protocol';
import { Icon } from './components';
import { workspaceName, type ThreadBrowserMode } from './thread-browser';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { recentHistoryCandidates } from '../shared/history-prefetch';
import {
  parseThreadVisibility,
  setThreadVisibility,
  threadHiddenReason,
  threadVisibilityKey,
  visibleThreads,
  workspaceHasVisibleThreads,
  type ThreadVisibilityOverride,
} from '../shared/thread-visibility';
import { ThreadPress } from './thread-press';
import { applyThreadNames, type ThreadName } from './thread-names';
import {
  parseWorkspacePins,
  workspacePathLabel,
  workspacePinsKey,
  workspaceSections,
} from './workspaces';

interface ThreadBrowserProps {
  threadNames?: ThreadName[];
  targetId: string;
  loadWorkspaceThreads: WorkspaceLoader;
  mode: ThreadBrowserMode;
  workspace: string | null;
  workspaces: WorkspaceSummary[];
  threads: ThreadSummary[];
  loadedWorkspaceThreads?: ThreadSummary[];
  search: string;
  loading: boolean;
  error: string;
  nextCursor: string | null;
  selectedId: string | null;
  connected: boolean;
  onModeChange: (mode: ThreadBrowserMode) => void;
  onWorkspaceChange: (cwd: string | null) => void;
  onSearchChange: (search: string) => void;
  onChooseThread: (id: string) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onPrefetchCandidates?: (threads: ThreadVisibilitySummary[]) => void;
}

const threadTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const timeLabel = (time: number) => (time ? threadTimeFormatter.format(time) : '');

export const ThreadBrowser = memo(function ThreadBrowser({
  threadNames = [],
  targetId,
  loadWorkspaceThreads,
  mode,
  workspace,
  workspaces,
  threads,
  loadedWorkspaceThreads = [],
  search,
  loading,
  error,
  nextCursor,
  selectedId,
  connected,
  onModeChange,
  onWorkspaceChange,
  onSearchChange,
  onChooseThread,
  onLoadMore,
  onRetry,
  onPrefetchCandidates,
}: ThreadBrowserProps) {
  const storageKey = workspacePinsKey(location.origin, targetId);
  const visibilityKey = threadVisibilityKey(location.origin, targetId);
  const [visibility, setVisibility] = useState<ThreadVisibilityOverride[]>(() => {
    try {
      return parseThreadVisibility(localStorage.getItem(visibilityKey) || '[]');
    } catch {
      return [];
    }
  });
  const [showHidden, setShowHidden] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [threadActions, setThreadActions] = useState<ThreadSummary | null>(null);
  const threadDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    const foreground = () => {
      if (document.visibilityState === 'visible') setNow(Date.now());
    };
    document.addEventListener('visibilitychange', foreground);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, []);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === visibilityKey || event.key === null) {
        setVisibility(parseThreadVisibility(event.newValue || '[]'));
      }
    };
    window.addEventListener('storage', update);
    return () => window.removeEventListener('storage', update);
  }, [visibilityKey]);
  useEffect(() => {
    if (threadActions) threadDialog.current?.showModal();
    else threadDialog.current?.close();
  }, [threadActions]);
  const updateVisibility = (id: string, mode: 'hidden' | 'visible') => {
    const next = setThreadVisibility(visibility, id, mode);
    setVisibility(next);
    try {
      localStorage.setItem(visibilityKey, JSON.stringify(next));
      setMessage(mode === 'hidden' ? '已隐藏会话' : '已恢复显示会话');
    } catch {
      setMessage('显示偏好已在本次浏览中生效，但未能保存到设备。');
    }
    setThreadActions(null);
  };
  const [pins, setPins] = useState<string[]>(() => {
    try {
      return parseWorkspacePins(localStorage.getItem(storageKey) || '[]');
    } catch {
      return [];
    }
  });
  const savePins = (nextPins: string[]) => {
    setPins(nextPins);
    try {
      localStorage.setItem(storageKey, JSON.stringify(nextPins));
      setMessage('');
    } catch {
      setMessage('排序已在本次浏览中生效，但未能保存到设备。');
    }
  };
  const [details, setDetails] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (details !== null) dialog.current?.showModal();
    else dialog.current?.close();
  }, [details]);
  const togglePin = (cwd: string) =>
    savePins(pins.includes(cwd) ? pins.filter((path) => path !== cwd) : [...pins, cwd]);
  const overview = mode === 'workspaces' && workspace === null;
  const inFolder = mode === 'workspaces' && workspace !== null;
  const includeHidden = showHidden || !!search.trim();
  const sections = useMemo(
    () =>
      workspaceSections(
        workspaces.filter((item) =>
          workspaceHasVisibleThreads(item, visibility, includeHidden, now),
        ),
        pins,
        search,
      ),
    [workspaces, visibility, includeHidden, now, pins, search],
  );
  const visibleWorkspaces = useMemo(() => sections.flatMap((section) => section.items), [sections]);
  const paths = useMemo(() => workspaces.map((item) => item.cwd), [workspaces]);
  const displayedThreads = useMemo(
    () => visibleThreads(applyThreadNames(threads, threadNames), visibility, includeHidden, now),
    [threads, threadNames, visibility, includeHidden, now],
  );
  const empty = overview ? visibleWorkspaces.length === 0 : displayedThreads.length === 0;
  const searchLabel = overview ? '搜索工作路径' : inFolder ? '搜索此路径下的会话' : '搜索会话';
  const prefetchCandidates = useMemo(() => {
    const source =
      mode === 'workspaces' && workspace === null
        ? workspaces
            .filter(
              (item) =>
                !search.trim() || item.cwd.toLowerCase().includes(search.trim().toLowerCase()),
            )
            .flatMap(
              (item) =>
                item.visibilityThreads ??
                loadedWorkspaceThreads.filter((thread) => thread.cwd === item.cwd),
            )
        : threads;
    // Showing/searching hidden rows never opts those conversations into speculative reads.
    return recentHistoryCandidates(source, visibility, now);
  }, [mode, workspace, workspaces, threads, loadedWorkspaceThreads, search, visibility, now]);
  useEffect(() => {
    onPrefetchCandidates?.(prefetchCandidates);
  }, [onPrefetchCandidates, prefetchCandidates]);

  return (
    <section className="thread-browser" aria-label="浏览会话">
      <div className="thread-browser-controls">
        <div className="thread-browser-modes" role="group" aria-label="会话查看方式">
          <button
            aria-pressed={mode === 'all'}
            onClick={() => onModeChange('all')}
            className={mode === 'all' ? 'selected' : ''}
          >
            全部会话
          </button>
          <button
            aria-pressed={mode === 'workspaces'}
            onClick={() => onModeChange('workspaces')}
            className={mode === 'workspaces' ? 'selected' : ''}
          >
            工作路径
          </button>
        </div>
        {inFolder && (
          <div className="workspace-location">
            <button className="workspace-back" onClick={() => onWorkspaceChange(null)}>
              <Icon name="back" /> 全部工作路径
            </button>
            <strong>{workspaceName(workspace)}</strong>
            {workspace && <span className="workspace-path">{workspace}</span>}
          </div>
        )}
        <label className="search">
          <span className="sr-only">{searchLabel}</span>
          <input
            type="search"
            maxLength={overview ? undefined : 200}
            placeholder={overview ? '搜索项目名称或完整路径' : searchLabel}
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
          />
        </label>
        <div className="thread-visibility-controls">
          <button
            type="button"
            aria-pressed={includeHidden}
            disabled={!!search.trim()}
            onClick={() => setShowHidden((value) => !value)}
          >
            {search.trim() ? '搜索含隐藏' : showHidden ? '收起隐藏' : '显示隐藏'}
          </button>
          <span>
            {search.trim()
              ? '搜索结果包含隐藏会话'
              : showHidden
                ? '正在显示全部会话'
                : '默认隐藏 3 天无交互的会话'}
          </span>
        </div>
        <div className="thread-browser-caption">
          <span>{overview ? '工作路径' : inFolder ? '此路径下的会话' : '你的会话'}</span>
          <span>{overview ? visibleWorkspaces.length : displayedThreads.length}</span>
        </div>
        {message && (
          <p className="thread-visibility-notice" role="status">
            {message}
          </p>
        )}
      </div>
      <dialog
        ref={threadDialog}
        className="workspace-dialog thread-actions-dialog"
        onCancel={() => setThreadActions(null)}
        onClose={() => setThreadActions(null)}
        aria-labelledby="thread-actions-title"
      >
        <h2 id="thread-actions-title">会话显示</h2>
        {threadActions && (
          <>
            <p className="workspace-full-path">{threadActions.title || '新会话'}</p>
            <p className="workspace-notice">
              {threadHiddenReason(threadActions, visibility, now) === 'manual'
                ? '此会话已手动隐藏。'
                : threadHiddenReason(threadActions, visibility, now) === 'inactive'
                  ? '此会话因 3 天无交互而自动隐藏。'
                  : '此设置仅影响当前设备上的会话列表。'}
            </p>
            {threadHiddenReason(threadActions, visibility, now) && (
              <p className="workspace-notice">恢复后保持显示，直到再次手动隐藏。</p>
            )}
            <div className="workspace-dialog-actions">
              <button
                type="button"
                onClick={() =>
                  updateVisibility(
                    threadActions.id,
                    threadHiddenReason(threadActions, visibility, now) ? 'visible' : 'hidden',
                  )
                }
              >
                {threadHiddenReason(threadActions, visibility, now) ? '恢复显示' : '隐藏会话'}
              </button>
              <button type="button" onClick={() => setThreadActions(null)}>
                取消
              </button>
            </div>
          </>
        )}
      </dialog>
      <dialog
        ref={dialog}
        className="workspace-dialog"
        onCancel={() => setDetails(null)}
        onClose={() => setDetails(null)}
        aria-labelledby="workspace-dialog-title"
      >
        <h2 id="workspace-dialog-title">完整工作路径</h2>
        <p className="workspace-full-path">{details || '未记录工作路径'}</p>
        <div className="workspace-dialog-actions">
          {details !== null && (
            <button onClick={() => togglePin(details)}>
              {pins.includes(details) ? '取消置顶' : '置顶路径'}
            </button>
          )}
          <button
            disabled={!details}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(details || '');
                setMessage('已复制完整路径');
              } catch {
                setMessage('复制失败，请选择完整路径后手动复制。');
              }
            }}
          >
            复制路径
          </button>
          <button onClick={() => setDetails(null)}>关闭</button>
        </div>
        <p role="status">{message}</p>
      </dialog>
      <nav
        className="thread-list"
        aria-label={overview ? '工作路径列表' : '会话列表'}
        aria-busy={loading}
      >
        {overview
          ? sections.map((section) => (
              <div className="workspace-section" key={section.id}>
                {(section.id !== 'recent' || pins.length > 0) && (
                  <h3 className="workspace-section-heading">
                    {section.title}
                    <span>{section.items.length}</span>
                  </h3>
                )}
                {section.items.map((item) => (
                  <WorkspaceGroup
                    key={item.cwd}
                    item={item}
                    label={workspacePathLabel(item.cwd, paths)}
                    load={loadWorkspaceThreads}
                    threadNames={threadNames}
                    selectedId={selectedId}
                    onChoose={onChooseThread}
                    visibility={visibility}
                    includeHidden={includeHidden}
                    now={now}
                    onThreadActions={setThreadActions}
                    onShowHidden={() => setShowHidden(true)}
                    onDetails={() => {
                      setMessage('');
                      setDetails(item.cwd);
                    }}
                  />
                ))}
              </div>
            ))
          : displayedThreads.map((thread) => (
              <ThreadCard
                key={thread.id}
                thread={thread}
                selectedId={selectedId}
                onChoose={onChooseThread}
                hiddenReason={threadHiddenReason(thread, visibility, now)}
                onActions={() => setThreadActions(thread)}
              />
            ))}
        {error && (
          <div className="thread-browser-feedback" role="alert">
            <p>{error}</p>
            <button className="browser-retry" onClick={onRetry} disabled={loading}>
              <Icon name="refresh" /> 重试
            </button>
          </div>
        )}
        {loading && (
          <p className="thread-browser-loading" role="status">
            {overview ? '正在整理工作路径…' : '正在加载会话…'}
          </p>
        )}
        {empty && !loading && !error && (
          <p className="sidebar-empty">
            {!connected
              ? '连接电脑后，你的会话会出现在这里。'
              : search
                ? overview
                  ? '没有匹配的工作路径'
                  : '没有匹配的会话'
                : overview
                  ? workspaces.length
                    ? '这些工作路径下的会话均已隐藏，可搜索路径或显示隐藏会话。'
                    : '现有会话的工作路径会出现在这里。'
                  : inFolder
                    ? threads.length
                      ? '已载入的会话均已隐藏，可显示隐藏会话或继续加载。'
                      : '此工作路径下还没有会话。'
                    : threads.length
                      ? '已载入的会话均已隐藏，可显示隐藏会话或继续加载。'
                      : '还没有会话，从一个新想法开始。'}
          </p>
        )}
        {!overview && nextCursor && (
          <button className="browser-load-more" onClick={onLoadMore} disabled={loading}>
            加载更多会话
          </button>
        )}
      </nav>
    </section>
  );
});

type WorkspaceLoader = (
  cwd: string,
  cursor?: string,
  preview?: (page: { data: ThreadSummary[]; nextCursor: string | null }) => void,
) => Promise<{ data: ThreadSummary[]; nextCursor: string | null }>;

export function ThreadCard({
  thread,
  selectedId,
  onChoose,
  hiddenReason,
  onActions,
}: {
  thread: ThreadSummary;
  selectedId: string | null;
  onChoose: (id: string) => void;
  hiddenReason: ReturnType<typeof threadHiddenReason>;
  onActions: () => void;
}) {
  const action = useRef(onActions);
  action.current = onActions;
  const [press] = useState(() => new ThreadPress(() => action.current()));
  useEffect(() => () => press.end(), [press]);
  const activity = thread.lastActivityAt || thread.updatedAt;
  return (
    <div className={`thread-card ${selectedId === thread.id ? 'selected' : ''}`}>
      <button
        type="button"
        className="thread-button"
        onPointerDown={(event) => {
          if (event.isPrimary && event.button === 0) press.start(event.clientX, event.clientY);
        }}
        onPointerMove={(event) => press.move(event.clientX, event.clientY)}
        onPointerUp={() => press.end()}
        onPointerCancel={() => press.cancel()}
        onPointerLeave={() => press.cancel()}
        onContextMenu={(event) => {
          event.preventDefault();
          press.contextMenu();
        }}
        onKeyDown={(event) => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault();
            press.contextMenu();
          } else if (event.key === 'Enter' || event.key === ' ') press.reset();
        }}
        onClick={() => {
          if (!press.consumeClick()) onChoose(thread.id);
        }}
        aria-current={selectedId === thread.id ? 'page' : undefined}
      >
        <span className="thread-card-heading">
          <span className="thread-title">
            {thread.status === 'active' && (
              <>
                <span className="connection-dot" />
                <span className="sr-only">运行中：</span>
              </>
            )}
            {thread.title || '新会话'}
          </span>

          <time
            className="thread-time"
            dateTime={activity ? new Date(activity).toISOString() : undefined}
          >
            {timeLabel(activity)}
          </time>
        </span>
        {thread.preview && <span className="thread-preview">{thread.preview}</span>}
        {hiddenReason && (
          <span className="thread-hidden-badge">
            {hiddenReason === 'manual' ? '已隐藏 · 手动' : '已隐藏 · 3 天无交互'}
          </span>
        )}
      </button>
      <button
        type="button"
        className="thread-card-menu"
        aria-haspopup="dialog"
        aria-label={`${thread.title || '新会话'}：会话显示选项`}
        onClick={onActions}
      >
        <span aria-hidden="true">⋯</span>
      </button>
    </div>
  );
}

function WorkspaceGroup({
  item,
  label,
  load,
  selectedId,
  onChoose,
  onDetails,
  visibility,
  includeHidden,
  now,
  onThreadActions,
  onShowHidden,
  threadNames,
}: {
  item: WorkspaceSummary;
  label: string;
  load: WorkspaceLoader;
  selectedId: string | null;
  onChoose: (id: string) => void;
  onDetails: () => void;
  visibility: ThreadVisibilityOverride[];
  includeHidden: boolean;
  now: number;
  onThreadActions: (thread: ThreadSummary) => void;
  onShowHidden: () => void;
  threadNames: ThreadName[];
}) {
  const [expanded, setExpanded] = useState(false);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const loadedCwd = useRef<string | null>(null);
  const lastRetry = useRef(0);
  const hasPaginated = useRef(false);
  const displayedThreads = visibleThreads(
    applyThreadNames(threads, threadNames),
    visibility,
    includeHidden,
    now,
  );
  useEffect(() => {
    const version = ++generation.current;
    if (!expanded) {
      loadedCwd.current = null;
      hasPaginated.current = false;
      return;
    }
    const reset = loadedCwd.current !== item.cwd || lastRetry.current !== retry;
    loadedCwd.current = item.cwd;
    lastRetry.current = retry;
    if (reset) {
      hasPaginated.current = false;
      setCursor(null);
    }
    setBusy(true);
    setError('');
    const mergeFirstPage = (page: { data: ThreadSummary[]; nextCursor: string | null }) => {
      if (reset || !hasPaginated.current) {
        setThreads(page.data);
        return;
      }
      setThreads((previous) => {
        const freshIds = new Set(page.data.map((thread) => thread.id));
        return [...page.data, ...previous.filter((thread) => !freshIds.has(thread.id))];
      });
    };
    void load(item.cwd, undefined, (page) => {
      if (version === generation.current) mergeFirstPage(page);
    })
      .then((page) => {
        if (version !== generation.current) return;
        mergeFirstPage(page);
        if (reset || !hasPaginated.current) setCursor(page.nextCursor);
      })
      .catch((e: unknown) => {
        if (version === generation.current) setError(e instanceof Error ? e.message : '加载失败');
      })
      .finally(() => {
        if (version === generation.current) setBusy(false);
      });
    return () => {
      generation.current++;
    };
  }, [expanded, item.cwd, item.updatedAt, item.threadCount, item.activeCount, load, retry]);
  const more = async () => {
    if (!cursor || busy) return;
    const version = generation.current;
    setBusy(true);
    setError('');
    try {
      const page = await load(item.cwd, cursor);
      if (version !== generation.current) return;
      hasPaginated.current = true;
      setThreads((previous) => [
        ...previous,
        ...page.data.filter((t) => !previous.some((p) => p.id === t.id)),
      ]);
      setCursor(page.nextCursor);
    } catch (e) {
      if (version === generation.current) setError(e instanceof Error ? e.message : '加载失败');
    } finally {
      if (version === generation.current) setBusy(false);
    }
  };
  return (
    <div className="workspace-group">
      <div className="workspace-row">
        <button
          className="workspace-button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="workspace-title">
            <span className="workspace-chevron" aria-hidden="true">
              {expanded ? '⌄' : '›'}
            </span>
            <strong>{workspaceName(item.cwd)}</strong>
            {item.activeCount > 0 && (
              <span className="workspace-active">● {item.activeCount} 进行中</span>
            )}
          </span>
          <span className="workspace-summary">
            <span className="workspace-short-path">{label}</span>
            <span className="workspace-count">{item.threadCount} · 含隐藏</span>
          </span>
        </button>
        <button
          className="workspace-more"
          aria-label={`${workspaceName(item.cwd)}：路径排序与完整路径`}
          onClick={onDetails}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 7h7m4 0h5M4 17h3m4 0h9" />
            <circle cx="13" cy="7" r="2" />
            <circle cx="9" cy="17" r="2" />
          </svg>
        </button>
      </div>
      {expanded && (
        <div
          className="workspace-threads"
          aria-label={`${workspaceName(item.cwd)}的会话`}
          aria-busy={busy}
        >
          {displayedThreads.map((thread) => (
            <ThreadCard
              key={thread.id}
              thread={thread}
              selectedId={selectedId}
              onChoose={onChoose}
              hiddenReason={threadHiddenReason(thread, visibility, now)}
              onActions={() => onThreadActions(thread)}
            />
          ))}
          {busy && <p role="status">正在加载会话…</p>}
          {error && (
            <div role="alert">
              <p>{error}</p>
              <button
                className="browser-retry"
                onClick={() => (cursor ? void more() : setRetry(retry + 1))}
              >
                重试
              </button>
            </div>
          )}
          {!busy &&
            !error &&
            !displayedThreads.length &&
            (threads.length ? (
              <div className="workspace-hidden-empty">
                <p>已载入的会话均已隐藏。</p>
                <button className="browser-retry" onClick={onShowHidden}>
                  显示隐藏会话
                </button>
              </div>
            ) : (
              <p>此工作路径下还没有会话。</p>
            ))}
          {cursor && !error && (
            <button className="browser-load-more" disabled={busy} onClick={() => void more()}>
              加载更多会话
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
