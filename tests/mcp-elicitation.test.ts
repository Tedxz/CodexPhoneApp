import test from 'node:test';
import assert from 'node:assert/strict';
import { isMcpConfirmation, mcpConfirmationDetail } from '../server/mcp-elicitation.js';

const confirmation = () => ({
  mode: 'form',
  serverName: 'cua_repl',
  message: 'Allow the tool to access Notes?',
  requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use' },
});

test('only empty form schemas are accepted as no-input MCP confirmations', () => {
  assert.equal(isMcpConfirmation(confirmation()), true);
  assert.equal(
    isMcpConfirmation({
      ...confirmation(),
      requestedSchema: {
        type: 'object',
        properties: {},
        required: [],
        $schema: 'https://json-schema.org/draft/2020-12/schema',
      },
    }),
    true,
  );
  for (const requestedSchema of [
    null,
    [],
    {},
    { type: 'object' },
    { type: 'object', properties: [] },
    { type: 'object', properties: { choice: { type: 'string' } } },
    { type: 'object', properties: {}, required: ['secret'] },
    { type: 'object', properties: {}, required: null },
    { type: 'object', properties: {}, minProperties: 1 },
    { type: 'object', properties: {}, default: { enabled: true } },
    { type: 'object', properties: {}, allOf: [{ required: ['confirmation'] }] },
    { type: 'object', properties: {}, $schema: 'https://unknown.example/custom-dialect' },
  ])
    assert.equal(
      isMcpConfirmation({ ...confirmation(), requestedSchema }),
      false,
      JSON.stringify(requestedSchema),
    );
});

test('URL and extended forms, or requests without a prompt and source, are not confirmations', () => {
  for (const mode of ['url', 'openai/form', 'openaiForm', 'unknown', undefined])
    assert.equal(isMcpConfirmation({ ...confirmation(), mode }), false);
  for (const field of ['message', 'serverName'])
    for (const value of [undefined, null, '', '   ', 42])
      assert.equal(isMcpConfirmation({ ...confirmation(), [field]: value }), false);
});

test('other empty MCP forms and approval constraints never inherit the Computer Use contract', () => {
  for (const serverName of ['codex_apps', 'example_tools', undefined])
    assert.equal(isMcpConfirmation({ ...confirmation(), serverName }), false);
  for (const _meta of [
    null,
    {},
    { connector_id: 'computer-use' },
    { codex_approval_kind: 'mcp_tool_call' },
    { ...confirmation()._meta, codex_approval_kind: 'execution_confirmation' },
    { ...confirmation()._meta, connector_id: 'another-connector' },
    { ...confirmation()._meta, approveDisabled: true },
    { ...confirmation()._meta, approveDisabled: false },
    { ...confirmation()._meta, executionBound: true },
    {
      ...confirmation()._meta,
      confirmation_summary: 'Confirm this execution',
      plan_token: 'bound',
    },
    { ...confirmation()._meta, futureApprovalConstraint: true },
  ])
    assert.equal(isMcpConfirmation({ ...confirmation(), _meta }), false);
  for (const field of ['approveDisabled', 'executionBound', 'futureApprovalConstraint'])
    assert.equal(isMcpConfirmation({ ...confirmation(), [field]: true }), false);
});

test('MCP confirmation detail exposes only user-facing tool metadata', () => {
  const detail = mcpConfirmationDetail({
    ...confirmation(),
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      connector_name: 'Example Tools',
      tool_name: 'read_notes',
      connector_id: 'private-connector-id',
      callId: 'private-call-id',
      persist: ['session', 'always'],
      tool_params: { secret: 'private-tool-param' },
      'x-codex-turn-metadata': { path: '/private-workspace', account: 'private-account' },
      tool_params_display: [
        { display_name: 'App', name: 'private-field-name', value: 'Notes' },
        { display_name: 'Count', value: 2 },
        { display_name: 'Enabled', value: false },
        { display_name: 'Nested', value: { secret: 'private-nested-value' } },
        { value: 'private-unlabelled-value' },
      ],
    },
  });
  assert.match(detail, /Allow the tool to access Notes\?/);
  assert.match(detail, /服务：cua_repl/);
  assert.match(detail, /连接器：Example Tools/);
  assert.match(detail, /工具：read_notes/);
  assert.match(detail, /App：Notes/);
  assert.match(detail, /Count：2/);
  assert.match(detail, /Enabled：false/);
  assert.doesNotMatch(detail, /private-|session|always|Nested|x-codex/);
  assert.doesNotThrow(() => mcpConfirmationDetail({ _meta: { tool_params_display: [null, []] } }));
});
