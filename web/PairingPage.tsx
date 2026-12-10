import type { FormEvent } from 'react';
import { Icon } from './components';

interface PairingPageProps {
  deviceName: string;
  onDeviceNameChange: (value: string) => void;
  pairToken: string;
  onPairTokenChange: (value: string) => void;
  pairing: boolean;
  error: string;
  notice: string;
  identityNotice: string;
  onSubmit: (event: FormEvent) => void;
}

export function PairingPage({
  deviceName,
  onDeviceNameChange,
  pairToken,
  onPairTokenChange,
  pairing,
  error,
  notice,
  identityNotice,
  onSubmit,
}: PairingPageProps) {
  return (
    <main className="pair-shell">
      <section className="pair-intro">
        <div className="brand">
          <span className="brand-mark">c/</span> Codex <span>随行</span>
        </div>
        <p className="eyebrow">YOUR WORK, WITH YOU</p>
        <h1>
          想法继续，
          <br />
          不必守在电脑前。
        </h1>
        <p className="subtitle">
          在手机上接续你的 Codex 会话。
          <br />
          任务留在电脑，进展随时可见。
        </p>
        <div className="pair-badge">
          <span className="connection-dot" /> 你的电脑 · 你的会话
        </div>
      </section>
      <section className="pair-card">
        <div className="pair-logo">
          <Icon name="arrow" />
        </div>
        <h2>连接你的电脑</h2>
        <p>扫描电脑生成的二维码，或输入一次性配对凭据。</p>
        <form onSubmit={onSubmit}>
          <label className="form-field">
            客户端名称
            <input
              value={deviceName}
              onChange={(e) => onDeviceNameChange(e.target.value)}
              maxLength={80}
              required
              autoComplete="off"
            />
          </label>
          <label className="form-field">
            配对凭据
            <input
              type="password"
              value={pairToken}
              onChange={(e) => onPairTokenChange(e.target.value)}
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="粘贴电脑上显示的配对凭据"
            />
          </label>
          {error && (
            <p className="error-banner" role="alert">
              {error}
            </p>
          )}
          {notice && <p className="notice">{notice}</p>}
          {identityNotice && (
            <p className="notice" role="status">
              {identityNotice}
            </p>
          )}
          <button className="primary" disabled={pairing || !pairToken.trim()}>
            {pairing ? '正在配对…' : '配对并进入'}
            <Icon name="arrow" />
          </button>
        </form>
        <div className="pair-footer">
          在电脑项目目录运行 <code>npm run pair</code>
          <br />
          凭据 5 分钟内有效，仅可使用一次。
        </div>
      </section>
    </main>
  );
}
