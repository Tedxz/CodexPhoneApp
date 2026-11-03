type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {};
const string = (value: unknown): value is string => typeof value === 'string';
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(string);
const nullableString = (value: unknown): boolean => value === null || string(value);

/**
 * Pinned to the installed desktop's Snn/Cnn GuardianAssessmentEvent conversion.
 * Only observed server notifications enter here. Clients never supply events.
 */
export function guardianDeniedEvent(params: RecordValue): RecordValue | undefined {
  const review = record(params.review);
  if (
    review.status !== 'denied' ||
    !string(params.reviewId) ||
    !params.reviewId ||
    !string(params.turnId) ||
    !params.turnId ||
    !nullableString(params.targetItemId) ||
    !(
      review.riskLevel === null ||
      ['low', 'medium', 'high', 'critical'].includes(String(review.riskLevel))
    ) ||
    !(
      review.userAuthorization === null ||
      ['unknown', 'low', 'medium', 'high'].includes(String(review.userAuthorization))
    ) ||
    !nullableString(review.rationale) ||
    !(params.decisionSource == null || params.decisionSource === 'agent')
  )
    return undefined;
  const raw = record(params.action);
  let action: RecordValue | undefined;
  const source =
    raw.source === 'shell' ? 'shell' : raw.source === 'unifiedExec' ? 'unified_exec' : undefined;
  switch (raw.type) {
    case 'command':
      if (source && string(raw.command) && string(raw.cwd))
        action = { type: 'command', source, command: raw.command, cwd: raw.cwd };
      break;
    case 'execve':
      if (source && string(raw.program) && strings(raw.argv) && string(raw.cwd))
        action = { type: 'execve', source, program: raw.program, argv: raw.argv, cwd: raw.cwd };
      break;
    case 'writeStdin':
      if (string(raw.approvalId) && string(raw.processId) && string(raw.stdin) && string(raw.cwd))
        action = {
          type: 'write_stdin',
          approval_id: raw.approvalId,
          process_id: raw.processId,
          stdin: raw.stdin,
          cwd: raw.cwd,
        };
      break;
    case 'applyPatch':
      if (string(raw.cwd) && strings(raw.files))
        action = { type: 'apply_patch', cwd: raw.cwd, files: raw.files };
      break;
    case 'networkAccess': {
      const protocol = (
        {
          http: 'http',
          https: 'https',
          socks5Tcp: 'socks5_tcp',
          socks5Udp: 'socks5_udp',
        } as Record<string, string>
      )[String(raw.protocol)];
      if (
        string(raw.target) &&
        string(raw.host) &&
        typeof protocol === 'string' &&
        typeof raw.port === 'number' &&
        Number.isInteger(raw.port) &&
        raw.port >= 0 &&
        raw.port <= 65535
      )
        action = {
          type: 'network_access',
          target: raw.target,
          host: raw.host,
          protocol,
          port: raw.port,
        };
      break;
    }
    case 'mcpToolCall':
      if (
        string(raw.server) &&
        string(raw.toolName) &&
        nullableString(raw.connectorId) &&
        nullableString(raw.connectorName) &&
        nullableString(raw.toolTitle)
      )
        action = {
          type: 'mcp_tool_call',
          server: raw.server,
          tool_name: raw.toolName,
          connector_id: raw.connectorId,
          connector_name: raw.connectorName,
          tool_title: raw.toolTitle,
        };
      break;
    case 'requestPermissions': {
      const permissions = record(raw.permissions);
      if (nullableString(raw.reason) && 'network' in permissions && 'fileSystem' in permissions)
        action = {
          type: 'request_permissions',
          reason: raw.reason,
          permissions: { network: permissions.network, file_system: permissions.fileSystem },
        };
      break;
    }
  }
  if (!action) return undefined;
  return {
    id: params.reviewId,
    target_item_id: params.targetItemId,
    turn_id: params.turnId,
    status: 'denied',
    risk_level: review.riskLevel,
    user_authorization: review.userAuthorization,
    rationale: review.rationale,
    decision_source: params.decisionSource ?? null,
    action,
  };
}

export function guardianActionDetail(value: unknown): string {
  const action = record(value);
  switch (action.type) {
    case 'command':
      return `命令：${action.command}\n目录：${action.cwd}`;
    case 'execve':
      return `程序：${action.program}\n参数：${JSON.stringify(action.argv)}\n目录：${action.cwd}`;
    case 'writeStdin':
      return `向进程 ${action.processId} 写入：\n${action.stdin}\n目录：${action.cwd}`;
    case 'applyPatch':
      return `修改文件：${JSON.stringify(action.files)}\n目录：${action.cwd}`;
    case 'networkAccess':
      return `网络请求：${action.protocol} ${action.host}:${action.port}\n目标：${action.target}`;
    case 'mcpToolCall':
      return `工具：${action.server} / ${action.toolName}${string(action.toolTitle) ? `\n${action.toolTitle}` : ''}`;
    case 'requestPermissions':
      return `申请权限：${JSON.stringify(action.permissions, null, 2)}${string(action.reason) ? `\n${action.reason}` : ''}`;
    default:
      return '当前动作类型尚不支持手机批准，请在电脑端查看';
  }
}
