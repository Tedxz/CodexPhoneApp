import type { BrowserNotificationState } from './session-notifications';

export function NotificationSettings({
  state,
  enable,
  disable,
}: {
  state: BrowserNotificationState;
  enable(): void;
  disable(): void;
}) {
  const active = state.enabled && state.permission === 'granted';
  return (
    <section className="notification-settings" aria-label="系统通知">
      <div className="notification-settings-heading">
        <h3>系统通知</h3>
        <button
          type="button"
          className="secondary"
          disabled={state.requesting || (!state.enabled && state.permission === 'unsupported')}
          onClick={state.enabled ? disable : enable}
        >
          {state.requesting ? '正在请求…' : state.enabled ? '关闭提醒' : '开启提醒'}
        </button>
      </div>
      <p className="notice" role="status">
        {state.permission === 'unsupported'
          ? '此浏览器或当前地址不支持系统通知，可使用 HTTPS 或原生 App。'
          : state.permission === 'denied'
            ? '浏览器已阻止本站通知，请在站点权限设置中允许通知。'
            : active
              ? '已开启：回复完成、需要回答问题或审批时提醒。'
              : '开启后，回复完成或需要你处理时显示系统通知。'}
      </p>
      <p className="notice">
        仅提醒当前机器收到的实时事件，网页须保持运行与连接。声音和振动遵循浏览器及系统设置；关闭网页后不接收提醒。
      </p>
      {state.error && (
        <p className="error-banner" role="alert">
          {state.error}
        </p>
      )}
    </section>
  );
}
