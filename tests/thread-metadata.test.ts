import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allowedPermissionProfiles,
  normalizePermissions,
  normalizeTokenUsage,
} from '../server/thread-metadata.js';

test('context derives from last reported call, while cumulative token usage remains separate', () => {
  assert.deepEqual(
    normalizeTokenUsage(
      {
        total: {
          totalTokens: 900000,
          inputTokens: 800000,
          cachedInputTokens: 700000,
          cacheWriteInputTokens: 0,
          outputTokens: 100000,
          reasoningOutputTokens: 2000,
        },
        last: { totalTokens: 30000, inputTokens: 28000, outputTokens: 2000 },
        modelContextWindow: 100000,
      },
      'turn-1',
      123,
    ),
    {
      updatedAt: 123,
      turnId: 'turn-1',
      total: {
        totalTokens: 900000,
        inputTokens: 800000,
        cachedInputTokens: 700000,
        cacheWriteInputTokens: 0,
        outputTokens: 100000,
        reasoningOutputTokens: 2000,
      },
      last: { totalTokens: 30000, inputTokens: 28000, outputTokens: 2000 },
      contextWindow: 100000,
      contextUsedTokens: 30000,
      contextRemainingTokens: 70000,
    },
  );
  const clamped = normalizeTokenUsage(
    { last: { totalTokens: 120 }, modelContextWindow: 100 },
    undefined,
    1,
  )!;
  assert.equal(clamped.contextUsedTokens, 100);
  assert.equal(clamped.contextRemainingTokens, 0);
  assert.equal(clamped.last!.totalTokens, 120);
});

test('unknown and malformed counters do not become zero or inferred token usage', () => {
  for (const value of [-1, 1.5, Infinity, '100', null, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(
      normalizeTokenUsage({ last: { totalTokens: value }, modelContextWindow: null }, undefined, 1),
      undefined,
    );
  assert.deepEqual(
    normalizeTokenUsage({ total: { totalTokens: 0 }, modelContextWindow: 100 }, '', 1),
    { updatedAt: 1, total: { totalTokens: 0 }, contextWindow: 100 },
  );
  assert.equal(
    normalizeTokenUsage(
      { last: { inputTokens: 10, outputTokens: 3 }, modelContextWindow: 100 },
      undefined,
      1,
    )!.contextUsedTokens,
    undefined,
  );
  assert.equal(
    normalizeTokenUsage({ last: { totalTokens: 5 }, modelContextWindow: 0 }, undefined, 1)!
      .contextWindow,
    undefined,
  );
});

test('effective permission normalization has no default policy, network or profile guesses', () => {
  assert.equal(normalizePermissions({}, 1), undefined);
  assert.deepEqual(
    normalizePermissions(
      {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: { type: 'workspaceWrite', networkAccess: true, writableRoots: ['/project'] },
        activePermissionProfile: { id: ':workspace', extends: null },
        secret: 'private',
      },
      1,
    ),
    {
      updatedAt: 1,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandboxMode: 'workspace-write',
      networkAccess: true,
      writableRoots: ['/project'],
      permissionProfile: { id: ':workspace' },
    },
  );
  assert.deepEqual(
    normalizePermissions(
      { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } },
      2,
    ),
    { updatedAt: 2, approvalPolicy: 'never', sandboxMode: 'read-only', networkAccess: false },
  );
  assert.deepEqual(normalizePermissions({ sandbox: { type: 'dangerFullAccess' } }, 3), {
    updatedAt: 3,
    sandboxMode: 'danger-full-access',
  });
  assert.equal(
    normalizePermissions(
      {
        approvalPolicy: 'future',
        sandbox: { type: 'future', networkAccess: true },
        activePermissionProfile: null,
      },
      4,
    ),
    undefined,
  );
});

test('granular approval flags and external network access are explicitly mapped', () => {
  assert.deepEqual(
    normalizePermissions(
      {
        approvalPolicy: {
          granular: {
            sandbox_approval: true,
            rules: false,
            skill_approval: true,
            request_permissions: false,
            mcp_elicitations: true,
            secret: 'ignored',
          },
        },
        sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
      },
      1,
    ),
    {
      updatedAt: 1,
      approvalPolicy: 'granular',
      granular: {
        sandboxApproval: true,
        rules: false,
        skillApproval: true,
        requestPermissions: false,
        mcpElicitations: true,
      },
      sandboxMode: 'external-sandbox',
      networkAccess: false,
    },
  );
});

test('permission options require backend allowed flags and managed restrictions, never invented modes', () => {
  const profiles = [
    { id: ':read-only', allowed: true },
    { id: ':workspace', allowed: true },
    { id: ':danger-full-access', allowed: false },
    { id: 'custom', allowed: true, description: 'Managed profile' },
    { id: 'missing-allowed' },
  ];
  assert.deepEqual(
    allowedPermissionProfiles(profiles, {
      requirements: {
        allowedPermissionProfiles: { ':read-only': true, ':workspace': false, custom: true },
      },
    }),
    [
      { id: ':read-only', label: '只读' },
      { id: 'custom', label: 'custom', description: 'Managed profile' },
    ],
  );
  assert.deepEqual(
    allowedPermissionProfiles(profiles, {
      requirements: { allowedSandboxModes: ['read-only'] },
    }).map((p) => p.id),
    [':read-only', 'custom'],
  );
  assert.equal(allowedPermissionProfiles(profiles, { requirements: null }).length, 3);
  assert.throws(() => allowedPermissionProfiles(profiles, {}));
  assert.throws(() =>
    allowedPermissionProfiles(profiles, { requirements: { allowedPermissionProfiles: [] } }),
  );
});
