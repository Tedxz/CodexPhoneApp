import type { Device } from '../shared/protocol';
import { NotificationSettings } from './NotificationSettings';
import type { BrowserNotificationState } from './session-notifications';

interface SettingsModalProps {
  transportReady: boolean;
  connectionMessage: string;
  targetName: string;
  notificationState: BrowserNotificationState;
  onEnableNotifications: () => void;
  onDisableNotifications: () => void;
  identityNotice: string;
  devices: Device[];
  clientTypeLabel: (device: Device) => string;
  timeLabel: (time: number) => string;
  onRevokeDevice: (device: Device) => void;
  onLogout: () => void;
}

export function SettingsModal({
  transportReady,
  connectionMessage,
  targetName,
  notificationState,
  onEnableNotifications,
  onDisableNotifications,
  identityNotice,
  devices,
  clientTypeLabel,
  timeLabel,
  onRevokeDevice,
  onLogout,
}: SettingsModalProps) {
  return (
    <div className="settings-panel">
      <div className="connection-pill">
        <span className={`connection-dot ${transportReady ? '' : 'offline'}`} />
        {connectionMessage}
      </div>
      <p className="notice">
        {location.origin} · {targetName}
      </p>
      <NotificationSettings
        state={notificationState}
        enable={onEnableNotifications}
        disable={onDisableNotifications}
      />
      <h3>已授权客户端</h3>
      {identityNotice && (
        <p className="notice" role="status">
          {identityNotice}
        </p>
      )}
      {devices.map((device) => (
        <div className="device-row" key={device.id}>
          <div>
            <strong>
              {device.name}
              {device.current ? ' · 当前客户端' : ''}
            </strong>
            <small>
              {clientTypeLabel(device)}
              {(device.authorizationCount || 0) > 1
                ? ` · ${device.authorizationCount} 个入口授权`
                : ''}
            </small>
            <small>最近使用：{device.lastSeenAt ? timeLabel(device.lastSeenAt) : '暂无记录'}</small>
            <small>首次配对：{timeLabel(device.createdAt)}</small>
            <small>到期：{timeLabel(device.expiresAt)}</small>
          </div>
          <button className="secondary" onClick={() => onRevokeDevice(device)}>
            撤销
          </button>
        </div>
      ))}
      <p className="notice">
        同一 App 重复配对会更新原记录。浏览器受存储范围限制，局域网地址与 Funnel 地址分别识别；App
        与浏览器也分别显示。 旧版授权无法仅凭名称自动合并，可撤销不再使用的记录。
      </p>
      <p className="notice">
        要添加客户端，请在电脑运行 <code>npm run pair</code>。
      </p>
      <p className="notice">撤销或退出会使该客户端的所有入口授权同时失效。</p>
      <button className="secondary danger" onClick={onLogout}>
        退出当前客户端
      </button>
    </div>
  );
}
