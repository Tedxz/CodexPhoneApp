// Generated from shared/diagnostics.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
export interface DiagnosticEvent {
  at: number;
  layer: 'http' | 'websocket' | 'sync' | 'backend';
  action: string;
  outcome: string;
  operation?: string;
  durationMs?: number;
  bytes?: number;
  closeCode?: number;
  attempt?: number;
  status?: number;
}

export interface DiagnosticReport {
  version: number;
  client: 'web' | 'harmony' | 'gateway';
  exportedAt: number;
  events: DiagnosticEvent[];
}

const actions: string[] = [
  'preview',
  'request',
  'response',
  'connect',
  'open',
  'close',
  'error',
  'retry',
  'reconnect',
  'timeout',
  'heartbeat',
  'resume',
  'subscribe',
  'snapshot',
  'reconcile',
  'gap',
  'reset',
  'fallback',
  'backend',
  'export',
  'clear',
  'command',
  'event',
  'resync',
  'status',
  'rpc',
  'send',
  'receive',
  'auth',
  'backpressure',
  'reply',
  'connection',
];
const outcomes: string[] = [
  'start',
  'success',
  'failure',
  'pending',
  'unknown',
  'recovered',
  'offline',
  'readonly',
  'skipped',
  'stale',
  'gap',
  'duplicate',
  'timeout',
  'canceled',
  'connected',
  'disconnected',
  'accepted',
  'resync',
  'started',
  'ok',
  'failed',
  'aborted',
  'unauthorized',
  'required',
  'scheduled',
  'unavailable',
];
const operations: string[] = [
  'bootstrap',
  'threads',
  'snapshot',
  'workspaces',
  'models',
  'devices',
  'targets',
  'uploads',
  'diagnostics',
  'connection',
  'events',
  'replay',
  'thread.subscribe',
  'thread.create',
  'thread.rename',
  'turn.send',
  'turn.interrupt',
  'request.respond',
];

function allowed(value: string, values: string[]): string {
  return values.indexOf(value) >= 0 ? value : 'other';
}

function bounded(value: number | undefined, maximum: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(maximum, Math.max(0, Math.round(value)));
}

// Do not retain free-form messages, URLs, identifiers, headers, or request bodies.
// Explicit reconstruction also strips unexpected properties on parsed JSON.
export class DiagnosticLog {
  private events: DiagnosticEvent[] = [];

  record(event: DiagnosticEvent): void {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    const clean: DiagnosticEvent = {
      at: bounded(event.at, 8640000000000000) ?? 0,
      layer:
        event.layer === 'http' || event.layer === 'websocket' || event.layer === 'sync'
          ? event.layer
          : 'backend',
      action: allowed(event.action, actions),
      outcome: allowed(event.outcome, outcomes),
      operation: event.operation === undefined ? undefined : allowed(event.operation, operations),
      durationMs: bounded(event.durationMs, 86400000),
      bytes: bounded(event.bytes, 1073741824),
      closeCode: bounded(event.closeCode, 65535),
      attempt: bounded(event.attempt, 1000000),
      status: bounded(event.status, 599),
    };
    this.events.push(clean);
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
  }

  export(client: 'web' | 'harmony' | 'gateway'): string {
    const report: DiagnosticReport = {
      version: 1,
      client: client === 'harmony' || client === 'gateway' ? client : 'web',
      exportedAt: Date.now(),
      events: this.events,
    };
    return JSON.stringify(report, null, 2);
  }

  clear(): void {
    this.events = [];
  }
}

export function sanitizeDiagnosticReport(
  text: string,
  client: 'web' | 'harmony' | 'gateway',
): string {
  const log = new DiagnosticLog();
  // A report contains at most 200 compact entries. Bound parsing work on corrupt input.
  if (typeof text === 'string' && text.length <= 262144) {
    try {
      const report = JSON.parse(text) as DiagnosticReport;
      if (report && typeof report === 'object' && Array.isArray(report.events)) {
        report.events.slice(-200).forEach((event: DiagnosticEvent) => log.record(event));
      }
    } catch {
      // Diagnostics remain exportable even when the gateway report is unavailable.
    }
  }
  return log.export(client);
}

export function diagnosticOperation(path: string): string {
  if (typeof path !== 'string' || path.length > 16384) return 'other';
  let route = path.split(/[?#]/)[0];
  if (route.indexOf('/api/v1/') === 0) route = route.slice(7);
  // Both the legacy route and target-scoped route describe the same operation.
  if (/^\/targets\/[^/]+\//.test(route)) route = route.replace(/^\/targets\/[^/]+/, '');
  if (/^\/threads\/[^/]+(?:\/snapshot)?\/?$/.test(route)) return 'snapshot';
  const segment = route.split('/')[1];
  if (
    [
      'bootstrap',
      'threads',
      'workspaces',
      'models',
      'devices',
      'targets',
      'uploads',
      'diagnostics',
    ].indexOf(segment) >= 0
  ) {
    return segment;
  }
  return 'other';
}

// TextEncoder is unavailable in some native runtimes. Count UTF-8 bytes directly,
// including replacement characters for unmatched UTF-16 surrogate code units.
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}
