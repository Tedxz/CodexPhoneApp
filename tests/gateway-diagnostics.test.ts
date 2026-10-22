import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayDiagnostics } from '../server/diagnostics.js';
import type { DiagnosticEvent } from '../shared/diagnostics.js';

const event: DiagnosticEvent = {
  at: 1,
  layer: 'http',
  action: 'request',
  outcome: 'success',
  operation: 'snapshot',
};

test('gateway diagnostic scopes expire and evict oldest logs without mixing identities', () => {
  let now = 100;
  const diagnostics = new GatewayDiagnostics(2, 100, () => now);
  diagnostics.record('device-a', 'local', event);
  diagnostics.record('device-b', 'local', { ...event, operation: 'models' });
  diagnostics.record('device-a', 'local', event); // Refresh A before adding C.
  diagnostics.record('device-c', 'remote', event);
  assert.equal(diagnostics.report('device-b', 'local').events.length, 0);
  assert.equal(diagnostics.report('device-a', 'local').events.length, 2);
  assert.equal(diagnostics.report('device-a', 'remote').events.length, 0);
  assert.equal(diagnostics.report('device-c', 'remote').events.length, 1);
  diagnostics.removeDevice('device-a');
  assert.equal(diagnostics.report('device-a', 'local').events.length, 0);
  now += 101;
  assert.equal(diagnostics.report('device-c', 'remote').events.length, 0);
});

test('gateway reports merge only generic target lifecycle events and remain bounded and sanitized', () => {
  const diagnostics = new GatewayDiagnostics();
  diagnostics.backend('target-secret', true);
  diagnostics.record('device-secret', 'target-secret', {
    ...event,
    action: 'secret-action',
    operation: 'secret-operation',
    url: 'https://secret-host/private-path',
    cookie: 'secret-cookie',
  } as DiagnosticEvent);
  const initial = diagnostics.report('device-secret', 'target-secret');
  assert.equal(initial.events.length, 2);
  const request = initial.events.find((entry) => entry.layer === 'http')!;
  assert.equal(request.action, 'other');
  assert.equal(request.operation, 'other');
  assert.ok(!JSON.stringify(initial).includes('secret'));
  assert.equal(diagnostics.report('other-device', 'target-secret').events.length, 1);
  for (let index = 0; index < 500; index++)
    diagnostics.record('device-secret', 'target-secret', { ...event, at: Date.now() + index });
  const report = diagnostics.report('device-secret', 'target-secret');
  assert.equal(report.events.length, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) < 64 * 1024);
  diagnostics.clear();
  assert.equal(diagnostics.report('device-secret', 'target-secret').events.length, 0);
});
