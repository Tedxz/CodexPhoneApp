import type {
  PermissionProfileOption,
  ThreadPermissions,
  ThreadTokenUsage,
  TokenUsageBreakdown,
} from '../shared/protocol.js';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): ObjectValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as ObjectValue) : {};
const string = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const counters = [
  'totalTokens',
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
] as const;
function breakdown(value: unknown): TokenUsageBreakdown | undefined {
  const raw = record(value),
    result: TokenUsageBreakdown = {};
  for (const key of counters) if (count(raw[key])) result[key] = raw[key] as number;
  return Object.keys(result).length ? result : undefined;
}

/** Backend counters only: never estimate tokens from messages or local history. */
export function normalizeTokenUsage(
  value: unknown,
  turnId: unknown,
  now: number,
): ThreadTokenUsage | undefined {
  const raw = record(value),
    total = breakdown(raw.total),
    last = breakdown(raw.last);
  const window =
    count(raw.modelContextWindow) && raw.modelContextWindow > 0
      ? raw.modelContextWindow
      : undefined;
  if (!total && !last && window === undefined) return undefined;
  const used =
    window !== undefined && last?.totalTokens !== undefined
      ? Math.min(last.totalTokens, window)
      : undefined;
  return {
    updatedAt: now,
    ...(string(turnId) ? { turnId } : {}),
    ...(total ? { total } : {}),
    ...(last ? { last } : {}),
    ...(window !== undefined ? { contextWindow: window } : {}),
    // Same arithmetic as desktop XH: its latest reported call, not cumulative usage.
    ...(used !== undefined
      ? { contextUsedTokens: used, contextRemainingTokens: window! - used }
      : {}),
  };
}

export function normalizePermissions(value: unknown, now: number): ThreadPermissions | undefined {
  const raw = record(value);
  const permissions: ThreadPermissions = { updatedAt: now };
  if (
    typeof raw.approvalPolicy === 'string' &&
    ['untrusted', 'on-request', 'on-failure', 'never'].includes(raw.approvalPolicy)
  )
    permissions.approvalPolicy = raw.approvalPolicy as ThreadPermissions['approvalPolicy'];
  else if (
    raw.approvalPolicy &&
    typeof raw.approvalPolicy === 'object' &&
    'granular' in raw.approvalPolicy
  ) {
    permissions.approvalPolicy = 'granular';
    const granular = record(record(raw.approvalPolicy).granular);
    const normalized: NonNullable<ThreadPermissions['granular']> = {};
    const fields = [
      ['sandbox_approval', 'sandboxApproval'],
      ['rules', 'rules'],
      ['skill_approval', 'skillApproval'],
      ['request_permissions', 'requestPermissions'],
      ['mcp_elicitations', 'mcpElicitations'],
    ] as const;
    for (const [wire, key] of fields)
      if (typeof granular[wire] === 'boolean') normalized[key] = granular[wire];
    if (Object.keys(normalized).length) permissions.granular = normalized;
  }
  if (
    typeof raw.approvalsReviewer === 'string' &&
    ['user', 'auto_review', 'guardian_subagent'].includes(raw.approvalsReviewer)
  )
    permissions.approvalsReviewer = raw.approvalsReviewer as ThreadPermissions['approvalsReviewer'];
  const sandbox = record(raw.sandboxPolicy ?? raw.sandbox);
  const modes: Record<string, NonNullable<ThreadPermissions['sandboxMode']>> = {
    readOnly: 'read-only',
    workspaceWrite: 'workspace-write',
    dangerFullAccess: 'danger-full-access',
    externalSandbox: 'external-sandbox',
  };
  if (typeof sandbox.type === 'string' && Object.hasOwn(modes, sandbox.type)) {
    permissions.sandboxMode = modes[sandbox.type];
    if (typeof sandbox.networkAccess === 'boolean')
      permissions.networkAccess = sandbox.networkAccess;
    else if (
      sandbox.type === 'externalSandbox' &&
      ['enabled', 'restricted'].includes(String(sandbox.networkAccess))
    )
      permissions.networkAccess = sandbox.networkAccess === 'enabled';
    if (
      sandbox.type === 'workspaceWrite' &&
      Array.isArray(sandbox.writableRoots) &&
      sandbox.writableRoots.every(string)
    )
      permissions.writableRoots = sandbox.writableRoots as string[];
  }
  const profile = record(raw.activePermissionProfile);
  if (string(profile.id))
    permissions.permissionProfile = {
      id: profile.id,
      ...(string(profile.extends) ? { extends: profile.extends } : {}),
    };
  return Object.keys(permissions).length > 1 ? permissions : undefined;
}

export function allowedPermissionProfiles(
  values: unknown[],
  requirementsResponse: unknown,
): PermissionProfileOption[] {
  const response = record(requirementsResponse);
  if (
    !('requirements' in response) ||
    (response.requirements !== null &&
      (!response.requirements ||
        typeof response.requirements !== 'object' ||
        Array.isArray(response.requirements)))
  )
    throw new Error('Managed requirements unavailable');
  const requirements = record(response.requirements);
  if (
    requirements.allowedPermissionProfiles != null &&
    (typeof requirements.allowedPermissionProfiles !== 'object' ||
      Array.isArray(requirements.allowedPermissionProfiles))
  )
    throw new Error('Invalid managed permission requirements');
  if (requirements.allowedSandboxModes != null && !Array.isArray(requirements.allowedSandboxModes))
    throw new Error('Invalid managed sandbox requirements');
  const allowed =
    requirements.allowedPermissionProfiles == null
      ? undefined
      : record(requirements.allowedPermissionProfiles);
  const modes: Record<string, string> = {
    ':read-only': 'read-only',
    ':workspace': 'workspace-write',
    ':danger-full-access': 'danger-full-access',
  };
  const labels: Record<string, string> = {
    ':read-only': '只读',
    ':workspace': '工作区读写',
    ':danger-full-access': '完全访问',
  };
  const result = new Map<string, PermissionProfileOption>();
  for (const value of values) {
    const profile = record(value);
    if (
      !string(profile.id) ||
      profile.allowed !== true ||
      (allowed && allowed[profile.id] !== true)
    )
      continue;
    const mode = Object.hasOwn(modes, profile.id) ? modes[profile.id] : undefined;
    if (
      mode &&
      Array.isArray(requirements.allowedSandboxModes) &&
      !requirements.allowedSandboxModes.includes(mode)
    )
      continue;
    if (result.has(profile.id)) continue;
    result.set(profile.id, {
      id: profile.id,
      label: Object.hasOwn(labels, profile.id) ? labels[profile.id]! : profile.id,
      ...(string(profile.description) ? { description: profile.description } : {}),
    });
  }
  return [...result.values()];
}
