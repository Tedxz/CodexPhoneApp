type ObjectValue = Record<string, unknown>;

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const schemaKeys = new Set(['type', 'properties', 'required', '$schema']);
const requestKeys = new Set([
  'threadId',
  'turnId',
  'serverName',
  'mode',
  '_meta',
  'message',
  'requestedSchema',
]);
const metadataKeys = new Set([
  'callId',
  'codex_approval_kind',
  'connector_id',
  'connector_name',
  'persist',
  'x-codex-turn-metadata',
  'riskLevel',
  'tool_name',
  'tool_params',
  'tool_params_display',
]);
const schemaDialects = new Set([
  'http://json-schema.org/draft-07/schema#',
  'https://json-schema.org/draft-07/schema#',
  'https://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2020-12/schema',
]);

/**
 * Only the observed Computer Use tool-access prompt has this approval contract.
 * Other MCP empty forms may carry execution bindings or additional constraints.
 */
export function isMcpConfirmation(params: ObjectValue): boolean {
  const schema = params.requestedSchema;
  const meta = params._meta;
  return (
    Object.keys(params).every((key) => requestKeys.has(key)) &&
    params.mode === 'form' &&
    typeof params.message === 'string' &&
    !!params.message.trim() &&
    params.serverName === 'cua_repl' &&
    object(meta) &&
    meta.codex_approval_kind === 'mcp_tool_call' &&
    meta.connector_id === 'computer-use' &&
    Object.keys(meta).every((key) => metadataKeys.has(key)) &&
    object(schema) &&
    schema.type === 'object' &&
    object(schema.properties) &&
    Object.keys(schema.properties).length === 0 &&
    Object.keys(schema).every((key) => schemaKeys.has(key)) &&
    (schema.required === undefined ||
      (Array.isArray(schema.required) && schema.required.length === 0)) &&
    (schema.$schema === undefined ||
      (typeof schema.$schema === 'string' && schemaDialects.has(schema.$schema)))
  );
}

/** Display only the request's public prompt and explicitly user-facing action metadata. */
export function mcpConfirmationDetail(params: ObjectValue): string {
  const meta = object(params._meta) ? params._meta : {};
  const lines = [typeof params.message === 'string' ? params.message : ''];
  if (typeof params.serverName === 'string') lines.push(`服务：${params.serverName}`);
  if (typeof meta.connector_name === 'string') lines.push(`连接器：${meta.connector_name}`);
  if (typeof meta.tool_name === 'string') lines.push(`工具：${meta.tool_name}`);
  if (Array.isArray(meta.tool_params_display)) {
    for (const field of meta.tool_params_display) {
      if (
        object(field) &&
        typeof field.display_name === 'string' &&
        ['string', 'number', 'boolean'].includes(typeof field.value)
      )
        lines.push(`${field.display_name}：${String(field.value)}`);
    }
  }
  return lines.filter(Boolean).join('\n\n');
}
