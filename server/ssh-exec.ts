import type { ChildProcess } from 'node:child_process';
import { spawnManaged, sshOptions, type CommandSpawner } from './ssh.js';

const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export function isValidSshHost(host: string): boolean {
  return SSH_HOST_PATTERN.test(host);
}

/** POSIX single-quote escaping with strict control-character rejection for untrusted args. */
export function shellQuote(
  value: string,
  createError: (message: string) => Error = (message) => new Error(message),
): string {
  if (CONTROL_CHAR_PATTERN.test(value)) throw createError('远端参数不能包含控制字符');
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** POSIX single-quote escaping for trusted multi-line script bodies (newlines allowed, NUL rejected). */
export function shellQuoteScript(
  script: string,
  createError: (message: string) => Error = (message) => new Error(message),
): string {
  if (script.includes('\x00')) throw createError('远端脚本不能包含空字符');
  return "'" + script.replace(/'/g, "'\\''") + "'";
}

export interface RunSshCommandMessages {
  aborted: string;
  spawnFailed: string;
  timeout: string;
  maxOutput: string;
  ioError: string;
  nonZeroExit: string;
}

export interface RunSshCommandOptions {
  sshHost: string;
  remoteCommand: string;
  timeoutMs: number;
  maxOutputBytes: number;
  messages: RunSshCommandMessages;
  createError: (message: string) => Error;
  spawn?: CommandSpawner;
  signal?: AbortSignal;
}

/** Run a one-shot non-interactive SSH command with bounded output, cancellation and cleanup. */
export function runSshCommand(options: RunSshCommandOptions): Promise<string> {
  const {
    sshHost,
    remoteCommand,
    timeoutMs,
    maxOutputBytes,
    messages,
    createError,
    spawn = spawnManaged,
    signal,
  } = options;
  if (signal?.aborted) return Promise.reject(createError(messages.aborted));
  return new Promise<string>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn('ssh', [
        ...sshOptions(),
        '-T',
        '-o',
        'ClearAllForwardings=yes',
        sshHost,
        remoteCommand,
      ]);
    } catch {
      reject(createError(messages.spawnFailed));
      return;
    }
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString('utf8'));
      chunks.length = 0;
    };
    const stop = (message: string) => {
      if (settled) return;
      done(createError(message));
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* Process already exited. */
        }
      }, 2_000);
      killTimer.unref();
    };
    const abort = () => stop(messages.aborted);
    timer = setTimeout(() => stop(messages.timeout), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > maxOutputBytes) stop(messages.maxOutput);
      else chunks.push(data);
    });
    child.stdout?.on('error', () => stop(messages.ioError));
    // Diagnostics may contain sensitive details; drain without exposing them in errors or logs.
    child.stderr?.on('error', () => stop(messages.ioError));
    child.stderr?.resume();
    child.stdin?.on('error', () => stop(messages.ioError));
    child.stdin?.end();
    child.once('error', () => stop(messages.spawnFailed));
    child.once('close', (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (code !== 0) done(createError(messages.nonZeroExit));
      else done();
    });
    signal?.addEventListener('abort', abort, { once: true });
    // A custom spawner may abort synchronously; adding a listener alone would miss that.
    if (signal?.aborted) abort();
  });
}
