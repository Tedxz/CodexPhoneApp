import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type {
  PendingRequest,
  PermissionOptions,
  RateLimitsSnapshot,
  ThreadSnapshot,
  TokenUsageBreakdown,
} from '../shared/protocol';
import { Icon } from './components';
import { requestStatus } from './approval-requests';
import { PermissionModeControls } from './PermissionModeControls';
import { permissionProfileLabel } from './permission-modes';
import { resetCreditsView } from '../shared/reset-credits';

export const QUOTA_MAX_AGE_MS = 5 * 60 * 1000;

/** Account invalidations may arrive before an older HTTP response, without a timestamp. */
export function mergeRateLimitRead(
  current: RateLimitsSnapshot | undefined,
  incoming: RateLimitsSnapshot,
  startedVersion: number,
  currentVersion: number,
): RateLimitsSnapshot | undefined {
  if (startedVersion !== currentVersion) return current;
  return current?.updatedAt && incoming.updatedAt && current.updatedAt > incoming.updatedAt
    ? current
    : incoming;
}

export function weeklyQuotaView(
  data: RateLimitsSnapshot | undefined,
  model: string | undefined,
  connected: boolean,
  now = Date.now(),
): { label: string; detail: string; remaining?: number; source?: string; resetsAt?: number } {
  const unknown = (detail: string) => ({ label: '— left', detail });
  if (!connected) return unknown('连接恢复后更新额度。');
  if (!data) return unknown('正在读取周额度。');
  if (data.status !== 'ready') return unknown(data.message || '当前账户暂未提供额度信息。');
  if (!data.updatedAt || now - data.updatedAt > QUOTA_MAX_AGE_MS)
    return unknown('额度信息已过期，等待更新。');
  const bucket =
    (model && data.buckets.find((entry) => entry.model === model)) ||
    data.buckets.find((entry) => entry.id === 'codex') ||
    data.buckets.find((entry) => entry.id === 'default');
  const weekly = bucket?.weekly;
  if (
    !weekly ||
    !Number.isFinite(weekly.remainingPercent) ||
    weekly.remainingPercent < 0 ||
    weekly.remainingPercent > 100
  )
    return unknown('当前模型未提供周额度信息。');
  if (weekly.resetsAt !== undefined && weekly.resetsAt <= now)
    return unknown('周额度窗口已结束，等待更新。');
  return {
    label: `${Math.round(weekly.remainingPercent)}% left`,
    remaining: weekly.remainingPercent,
    detail: '额度由当前连接的账户提供。',
    source: bucket.label,
    resetsAt: weekly.resetsAt,
  };
}

const quotaTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const usageNumberFormatter = new Intl.NumberFormat('zh-CN');

const timeLabel = (value: number) => quotaTimeFormatter.format(value);

export function usageNumber(value?: number): string {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? usageNumberFormatter.format(value)
    : '—';
}

export function approvalOptionLabels(request: PendingRequest): string {
  if (request.responding) return '提交结果待确认';
  return (
    request.decisions
      ?.map((decision) =>
        decision === 'accept'
          ? request.kind === 'guardian'
            ? '批准一次重试'
            : '允许本次'
          : decision === 'decline'
            ? request.kind === 'guardian'
              ? '忽略'
              : '拒绝'
            : decision === 'cancel'
              ? '取消任务'
              : '',
      )
      .filter(Boolean)
      .join(' / ') || '请在电脑端处理'
  );
}

const tokenRows: [string, keyof TokenUsageBreakdown][] = [
  ['总量', 'totalTokens'],
  ['输入', 'inputTokens'],
  ['缓存读取', 'cachedInputTokens'],
  ['缓存写入', 'cacheWriteInputTokens'],
  ['输出', 'outputTokens'],
  ['推理输出', 'reasoningOutputTokens'],
];

function MetadataTime({
  updatedAt,
  connected,
  now,
}: {
  updatedAt?: number;
  connected: boolean;
  now: number;
}) {
  if (!updatedAt) return null;
  return (
    <p className="usage-caption">
      {!connected || now - updatedAt > QUOTA_MAX_AGE_MS ? '最近记录（非实时）' : '最近上报'}：
      {timeLabel(updatedAt)}
    </p>
  );
}

export function WeeklyQuota({
  data,
  model,
  connected,
  snapshot,
  locateRequest,
  refresh,
  permissionOptions,
  permissionState,
  permissionDisabledReason,
  applyPermissions,
}: {
  data?: RateLimitsSnapshot;
  model?: string;
  connected: boolean;
  snapshot?: ThreadSnapshot;
  locateRequest?(id: string): void;
  refresh?(): void;
  permissionOptions?: PermissionOptions;
  permissionState?: 'sending' | 'unknown';
  permissionDisabledReason?: string;
  applyPermissions?(profileId: string): void;
}) {
  const [now, setNow] = useState(Date.now);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const navigating = useRef(false);
  const titleId = useId();
  useEffect(() => {
    if (!open) return;
    navigating.current = false;
    const frame = requestAnimationFrame(() => panel.current?.querySelector('button')?.focus());
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
      if (event.key !== 'Tab') return;
      const controls = [
        ...(panel.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), select:not(:disabled)',
        ) || []),
      ];
      const first = controls[0];
      const last = controls.at(-1);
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
      if (!navigating.current) trigger.current?.focus({ preventScroll: true });
    };
  }, [open]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const view = weeklyQuotaView(data, model, connected, now);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="composer-weekly-quota"
        data-low={view.remaining !== undefined && view.remaining <= 10}
        aria-label={`周剩余额度：${view.remaining === undefined ? '未知' : `${Math.round(view.remaining)}%`}，查看会话用量与权限`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(true);
          refresh?.();
        }}
      >
        {view.label}
      </button>
      {open && (
        <div
          className="modal-backdrop"
          onClick={(event) => {
            if (event.currentTarget === event.target) setOpen(false);
          }}
        >
          <section
            ref={panel}
            className="modal session-usage-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
          >
            <div className="modal-head">
              <h2 id={titleId}>会话用量与权限</h2>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭会话用量与权限"
                onClick={() => setOpen(false)}
              >
                <Icon name="close" />
              </button>
            </div>
            <SessionUsageDetails
              data={data}
              model={model}
              connected={connected}
              snapshot={snapshot}
              now={now}
              permissionOptions={permissionOptions}
              permissionState={permissionState}
              permissionDisabledReason={permissionDisabledReason}
              applyPermissions={applyPermissions}
              locateRequest={(id) => {
                navigating.current = true;
                setOpen(false);
                locateRequest?.(id);
              }}
            />
          </section>
        </div>
      )}
    </>
  );
}

export function SessionUsageDetails({
  data,
  model,
  connected,
  snapshot,
  now = Date.now(),
  locateRequest,
  permissionOptions,
  permissionState,
  permissionDisabledReason,
  applyPermissions,
}: {
  data?: RateLimitsSnapshot;
  model?: string;
  connected: boolean;
  snapshot?: ThreadSnapshot;
  now?: number;
  locateRequest?(id: string): void;
  permissionOptions?: PermissionOptions;
  permissionState?: 'sending' | 'unknown';
  permissionDisabledReason?: string;
  applyPermissions?(profileId: string): void;
}) {
  const weekly = weeklyQuotaView(data, model, connected, now);
  const resets = resetCreditsView(data, connected, now);
  const pending = snapshot?.pendingRequests.filter((request) => request.kind !== 'userInput') || [];
  const usage = snapshot?.metadata?.tokenUsage;
  const permissions = snapshot?.metadata?.permissions;
  const policyLabels = {
    untrusted: '不受信任操作需确认',
    'on-request': '按需申请批准',
    never: '不请求用户审批',
    'on-failure': '失败后申请批准',
    granular: '按操作类别设置',
  };
  const reviewerLabels = {
    user: '用户审批',
    auto_review: '自动审查',
    guardian_subagent: 'Guardian 审查',
  };
  const sandboxLabels = {
    'read-only': '只读',
    'workspace-write': '工作区可写',
    'danger-full-access': '完全访问',
    'external-sandbox': '外部沙箱',
  };
  const granularRows = [
    ['沙箱审批', permissions?.granular?.sandboxApproval],
    ['规则审批', permissions?.granular?.rules],
    ['技能审批', permissions?.granular?.skillApproval],
    ['权限申请', permissions?.granular?.requestPermissions],
    ['MCP 询问', permissions?.granular?.mcpElicitations],
  ] as const;
  return (
    <div className="session-usage-details">
      <section className="usage-group">
        <h3>本周额度</h3>
        <strong>
          {weekly.remaining === undefined ? '周剩余 —' : `周剩余 ${Math.round(weekly.remaining)}%`}
        </strong>
        <p>{weekly.detail}</p>
        {weekly.source && <p>额度来源：{weekly.source}</p>}
        {weekly.resetsAt !== undefined && <p>重置时间：{timeLabel(weekly.resetsAt)}</p>}
        {data?.updatedAt && <p>更新时间：{timeLabel(data.updatedAt)}</p>}
      </section>
      <section className="usage-group" aria-label="使用限额重置">
        <h3>使用限额重置</h3>
        <dl className="usage-metrics">
          <dt>剩余重置额度</dt>
          <dd>{resets.remainingLabel}</dd>
          <dt>到期时间</dt>
          <dd style={{ whiteSpace: 'pre-line' }}>{resets.expiryLabel}</dd>
        </dl>
        <p className="usage-caption">{resets.note}</p>
      </section>
      <section className="usage-group">
        <h3>上下文</h3>
        <dl className="usage-metrics">
          <dt>上下文上限</dt>
          <dd>{usageNumber(usage?.contextWindow)}</dd>
          <dt>已用 Token</dt>
          <dd>{usageNumber(usage?.contextUsedTokens)}</dd>
          <dt>剩余 Token</dt>
          <dd>{usageNumber(usage?.contextRemainingTokens)}</dd>
        </dl>
        {!usage && <p className="usage-caption">当前会话暂未提供上下文统计。</p>}
        <MetadataTime updatedAt={usage?.updatedAt} connected={connected} now={now} />
      </section>
      <section className="usage-group">
        <h3>Token 用量</h3>
        <table className="usage-token-table">
          <thead>
            <tr>
              <th scope="col">项目</th>
              <th scope="col">最近一次</th>
              <th scope="col">会话累计</th>
            </tr>
          </thead>
          <tbody>
            {tokenRows.map(([label, key]) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                <td>{usageNumber(usage?.last?.[key])}</td>
                <td>{usageNumber(usage?.total?.[key])}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="usage-caption">按后端最近上报显示；未提供的统计记为 —。</p>
      </section>
      <section className="usage-group">
        <h3>权限与审批</h3>
        <dl className="usage-metrics">
          <dt>审批策略</dt>
          <dd>
            {permissions?.approvalPolicy ? policyLabels[permissions.approvalPolicy] : '未提供'}
          </dd>
          <dt>审批方式</dt>
          <dd>
            {permissions?.approvalsReviewer
              ? reviewerLabels[permissions.approvalsReviewer]
              : '未提供'}
          </dd>
          <dt>文件权限</dt>
          <dd>{permissions?.sandboxMode ? sandboxLabels[permissions.sandboxMode] : '未提供'}</dd>
          <dt>网络访问</dt>
          <dd>
            {permissions?.networkAccess === true
              ? '允许'
              : permissions?.networkAccess === false
                ? '禁止'
                : '未提供'}
          </dd>
          {permissions?.granular &&
            granularRows.map(([label, enabled]) => (
              <Fragment key={label}>
                <dt>{label}</dt>
                <dd>{enabled === true ? '开启' : enabled === false ? '关闭' : '未提供'}</dd>
              </Fragment>
            ))}
          {permissions?.permissionProfile && (
            <>
              <dt>权限配置</dt>
              <dd>
                {permissionProfileLabel(
                  permissions.permissionProfile.id,
                  permissionOptions?.profiles,
                )}
                {permissions.permissionProfile.extends
                  ? `（继承 ${permissionProfileLabel(permissions.permissionProfile.extends, permissionOptions?.profiles)}）`
                  : ''}
              </dd>
            </>
          )}
        </dl>
        {!!permissions?.writableRoots?.length && (
          <>
            <p>可写目录</p>
            <ul className="usage-roots">
              {permissions.writableRoots.map((root) => (
                <li key={root}>{root}</li>
              ))}
            </ul>
          </>
        )}
        <MetadataTime updatedAt={permissions?.updatedAt} connected={connected} now={now} />
        {applyPermissions && (
          <PermissionModeControls
            choices={permissionOptions?.profiles || []}
            current={permissions?.permissionProfile?.id}
            state={permissionState}
            disabledReason={
              permissionDisabledReason ||
              (!connected
                ? '连接恢复后可切换权限模式。'
                : snapshot?.readOnly
                  ? '当前会话只读，恢复编辑后可切换。'
                  : snapshot?.thread.status === 'active'
                    ? '任务正在运行，结束后可切换权限模式。'
                    : !permissionOptions
                      ? '正在读取可用权限模式…'
                      : permissionOptions.status !== 'ready'
                        ? permissionOptions.message || '当前后端暂不支持切换权限模式。'
                        : !permissionOptions.profiles.length
                          ? '当前后端未提供可用权限模式。'
                          : undefined)
            }
            apply={applyPermissions}
          />
        )}
        {!!pending.length ? (
          <ul className="usage-approval-list">
            {pending.map((request) => (
              <li key={request.id}>
                <button type="button" onClick={() => locateRequest?.(request.id)}>
                  <span>{request.title}</span>
                  <small>{approvalOptionLabels(request)}</small>
                  <small>{requestStatus(request)} · 查看详情 →</small>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p>当前没有待处理的批准请求。</p>
        )}
      </section>
    </div>
  );
}
