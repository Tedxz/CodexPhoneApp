import assert from 'node:assert/strict';
import test from 'node:test';
import { guardianDeniedEvent } from '../server/guardian.js';

const review = {
  threadId: 'thread',
  turnId: 'turn',
  reviewId: 'review',
  targetItemId: null,
  decisionSource: 'agent',
  review: {
    status: 'denied',
    riskLevel: 'high',
    userAuthorization: 'low',
    rationale: 'Needs explicit authorization',
  },
};

test('guardian retry serializer matches desktop snake-case protocol for every supported action', () => {
  const actions: [Record<string, unknown>, Record<string, unknown>][] = [
    [
      {
        type: 'command',
        source: 'unifiedExec',
        command: 'echo example',
        cwd: '/repo',
        ignored: true,
      },
      { type: 'command', source: 'unified_exec', command: 'echo example', cwd: '/repo' },
    ],
    [
      { type: 'execve', source: 'shell', program: 'echo', argv: ['example'], cwd: '/repo' },
      { type: 'execve', source: 'shell', program: 'echo', argv: ['example'], cwd: '/repo' },
    ],
    [
      { type: 'writeStdin', approvalId: 'a', processId: 'p', stdin: 'example', cwd: '/repo' },
      { type: 'write_stdin', approval_id: 'a', process_id: 'p', stdin: 'example', cwd: '/repo' },
    ],
    [
      { type: 'applyPatch', cwd: '/repo', files: ['/repo/file'] },
      { type: 'apply_patch', cwd: '/repo', files: ['/repo/file'] },
    ],
    [
      {
        type: 'networkAccess',
        target: 'example.com:443',
        host: 'example.com',
        protocol: 'socks5Tcp',
        port: 443,
      },
      {
        type: 'network_access',
        target: 'example.com:443',
        host: 'example.com',
        protocol: 'socks5_tcp',
        port: 443,
      },
    ],
    [
      {
        type: 'mcpToolCall',
        server: 'service',
        toolName: 'tool',
        connectorId: null,
        connectorName: 'Service',
        toolTitle: null,
      },
      {
        type: 'mcp_tool_call',
        server: 'service',
        tool_name: 'tool',
        connector_id: null,
        connector_name: 'Service',
        tool_title: null,
      },
    ],
    [
      {
        type: 'requestPermissions',
        reason: 'access',
        permissions: { network: { enabled: true }, fileSystem: null },
      },
      {
        type: 'request_permissions',
        reason: 'access',
        permissions: { network: { enabled: true }, file_system: null },
      },
    ],
  ];
  for (const [action, expected] of actions) {
    assert.deepEqual(guardianDeniedEvent({ ...review, action }), {
      id: 'review',
      target_item_id: null,
      turn_id: 'turn',
      status: 'denied',
      risk_level: 'high',
      user_authorization: 'low',
      rationale: 'Needs explicit authorization',
      decision_source: 'agent',
      action: expected,
    });
  }
});

test('unknown, incomplete and non-denied auto-review notifications cannot authorize retries', () => {
  const action = { type: 'command', source: 'shell', command: 'echo example', cwd: '/repo' };
  for (const status of ['inProgress', 'approved', 'timedOut', 'aborted'])
    assert.equal(
      guardianDeniedEvent({ ...review, action, review: { ...review.review, status } }),
      undefined,
    );
  for (const malformed of [
    { type: 'other' },
    { ...action, source: 'other' },
    { type: 'networkAccess', target: 'x', host: 'x', protocol: 'toString', port: 443 },
    { type: 'requestPermissions', reason: null, permissions: {} },
  ])
    assert.equal(guardianDeniedEvent({ ...review, action: malformed }), undefined);
  assert.equal(guardianDeniedEvent({ ...review, action, reviewId: '' }), undefined);
  assert.equal(
    guardianDeniedEvent({ ...review, action, review: { ...review.review, riskLevel: 'future' } }),
    undefined,
  );
});
