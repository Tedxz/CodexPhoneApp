import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import type { ChildProcess } from 'node:child_process';
import { spawnManaged, type CommandSpawner } from './ssh.js';
import { CodexError } from './errors.js';

export interface AcpTransport {
  on(event: string, listener: (...args: any[]) => void): unknown;
  send(message: unknown): Promise<void>;
  close(): void;
}
export interface AcpProcessOptions {
  command: string;
  args?: string[];
  spawn?: CommandSpawner;
  maxFrameBytes?: number;
}

/** ACP v1 uses one JSON-RPC object per UTF-8 line, not LSP Content-Length frames. */
export class StdioAcpTransport extends EventEmitter implements AcpTransport {
  private readonly child: ChildProcess;
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private stopped = false;
  private killTimer?: NodeJS.Timeout;
  constructor(private readonly options: AcpProcessOptions) {
    super();
    this.child = (options.spawn ?? spawnManaged)(
      options.command,
      options.args ?? ['acp', '--stdio'],
    );
    this.child.stdout?.on('data', (data: Buffer) => this.receive(this.decoder.write(data)));
    this.child.stdout?.on('error', () => this.failed('AGY_READ_FAILED', 'agy 输出连接已中断'));
    this.child.stdout?.on('end', () => {
      if (this.stopped) return;
      this.buffer += this.decoder.end();
      this.failed(
        this.buffer.trim() ? 'AGY_PROTOCOL' : 'AGY_DISCONNECTED',
        this.buffer.trim() ? 'agy 输出结束时协议消息不完整' : 'agy 输出连接已关闭',
      );
    });
    this.child.stdout?.on('close', () => this.failed('AGY_DISCONNECTED', 'agy 输出连接已关闭'));
    // Drain diagnostics without copying credentials, prompts or shell output into gateway logs.
    this.child.stderr?.on('data', () => {});
    this.child.stdin?.on('error', () => this.failed('AGY_WRITE_FAILED', 'agy 输入连接已中断'));
    this.child.on('error', () =>
      this.failed('AGY_START_FAILED', '无法启动 agy ACP，请检查目标配置'),
    );
    this.child.on('exit', () => {
      if (this.killTimer) clearTimeout(this.killTimer);
      this.failed('AGY_DISCONNECTED', 'agy ACP 进程已结束');
    });
  }
  private receive(text: string): void {
    if (this.stopped) return;
    this.buffer += text;
    const max = this.options.maxFrameBytes ?? 16 * 1024 * 1024;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const rawLine = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (Buffer.byteLength(rawLine) > max)
        return this.failed('AGY_FRAME_TOO_LARGE', 'agy 消息超过接收限制');
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const value: unknown = JSON.parse(line);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        this.emit('message', value);
      } catch {
        return this.failed('AGY_PROTOCOL', 'agy 返回了无法识别的协议消息');
      }
    }
    if (Buffer.byteLength(this.buffer) > max)
      this.failed('AGY_FRAME_TOO_LARGE', 'agy 消息超过接收限制');
  }
  send(message: unknown): Promise<void> {
    if (this.stopped || !this.child.stdin?.writable)
      return Promise.reject(new CodexError('AGY_DISCONNECTED', 'agy ACP 尚未连接'));
    return new Promise((resolve, reject) => {
      this.child.stdin!.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error || this.stopped) {
          reject(new CodexError('OUTCOME_UNKNOWN', '连接中断，操作结果待确认，请先同步核对'));
          if (error) this.failed('AGY_WRITE_FAILED', 'agy 输入连接中断，操作结果待确认');
        } else resolve();
      });
    });
  }
  private failed(code: string, message: string): void {
    if (this.stopped) return;
    this.close();
    this.emit('close', new CodexError(code, message));
  }
  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.buffer = '';
    this.child.stdin?.end();
    // spawnManaged's fd-3 lifeline also cleans up SSH when the gateway is killed.
    this.child.stdio[3]?.destroy();
    this.child.kill('SIGTERM');
    this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
    this.killTimer.unref();
  }
}
