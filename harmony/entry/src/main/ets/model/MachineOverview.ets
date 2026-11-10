import { TargetSummary } from './Protocol';

export interface MachineOverviewStatus {
  label: string;
  connected: boolean;
}

// An unreachable saved connection is normal on the overview. Keep raw failures
// in the store for diagnostics; only the selected machine reports active errors.
export function connectionOverviewLabel(paired: boolean, failed: boolean, loading: boolean, count: number): string {
  if (!paired) return '需要重新配对';
  if (failed) return '暂未连接';
  if (count > 0) return '';
  return loading ? '正在获取机器…' : '尚未配置机器';
}

export function machineOverviewStatus(target: TargetSummary, available: boolean): MachineOverviewStatus {
  if (!available) return { label: '状态未更新', connected: false };
  const connection = target.connection;
  if (connection.connected) return { label: '已连接', connected: true };
  if (!connection.errorCode && (connection.stage === 'ssh_connecting' ||
    connection.stage === 'codex_connecting' || connection.stage === 'codex_checking')) {
    return { label: '正在连接', connected: false };
  }
  const remoteUnavailable = target.kind === 'ssh' &&
    (connection.stage === 'ssh_error' || connection.stage === 'stopped' || connection.stage === 'ssh_connecting');
  return { label: remoteUnavailable ? '未连接' : 'Codex 未连接', connected: false };
}
