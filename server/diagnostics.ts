import {
  DiagnosticLog,
  type DiagnosticEvent,
  type DiagnosticReport,
} from '../shared/diagnostics.js';

interface Scope {
  deviceId?: string;
  targetId: string;
  touchedAt: number;
  log: DiagnosticLog;
}

/** Internal identifiers only select a bounded log; they never become report fields. */
export class GatewayDiagnostics {
  private readonly scopes = new Map<string, Scope>();
  constructor(
    private readonly maxScopes = 128,
    private readonly idleMs = 60 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private key(deviceId: string | undefined, targetId: string): string {
    return JSON.stringify([deviceId ?? null, targetId]);
  }

  private prune(): void {
    const cutoff = this.now() - this.idleMs;
    for (const [key, scope] of this.scopes) if (scope.touchedAt < cutoff) this.scopes.delete(key);
  }

  private log(deviceId: string | undefined, targetId: string): DiagnosticLog {
    this.prune();
    const key = this.key(deviceId, targetId);
    const existing = this.scopes.get(key);
    // Refresh insertion order so the oldest inactive scope is evicted first.
    if (existing) this.scopes.delete(key);
    const scope = existing ?? {
      deviceId,
      targetId,
      touchedAt: this.now(),
      log: new DiagnosticLog(),
    };
    scope.touchedAt = this.now();
    this.scopes.set(key, scope);
    while (this.scopes.size > this.maxScopes) this.scopes.delete(this.scopes.keys().next().value!);
    return scope.log;
  }

  record(deviceId: string, targetId: string, event: DiagnosticEvent): void {
    this.log(deviceId, targetId).record(event);
  }

  backend(targetId: string, connected: boolean): void {
    this.log(undefined, targetId).record({
      at: this.now(),
      layer: 'backend',
      action: 'connection',
      outcome: connected ? 'success' : 'unavailable',
    });
  }

  report(deviceId: string, targetId: string): DiagnosticReport {
    this.prune();
    const events: DiagnosticEvent[] = [];
    for (const id of [undefined, deviceId]) {
      const scope = this.scopes.get(this.key(id, targetId));
      if (scope) {
        const report = JSON.parse(scope.log.export('gateway')) as DiagnosticReport;
        events.push(...report.events);
      }
    }
    // Replay through the allowlist and limit again after merging generic backend events.
    const log = new DiagnosticLog();
    for (const event of events.sort((a, b) => a.at - b.at)) log.record(event);
    return JSON.parse(log.export('gateway')) as DiagnosticReport;
  }

  removeDevice(deviceId: string): void {
    for (const [key, scope] of this.scopes)
      if (scope.deviceId === deviceId) this.scopes.delete(key);
  }

  clear(): void {
    this.scopes.clear();
  }
}
