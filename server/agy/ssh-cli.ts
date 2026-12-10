import type { ModelOption, RateLimitsSnapshot } from '../../shared/protocol.js';
import type { AgyAdapterOptions } from '../agy.js';
import { loadAgyHistoryRevision } from '../agy-history-revision.js';
import type { AgyMessageTimeHistory } from '../agy-message-time-match.js';
import { loadAgyMessageTimes } from '../agy-message-times.js';
import { loadAgyPreviews } from '../agy-previews.js';
import { loadAgyRateLimits } from '../agy-quota.js';
import { remotePath, type SshAgyTargetConfig } from '../config.js';
import { CodexError } from '../errors.js';
import { spawnManaged, sshOptions, type CommandSpawner } from '../ssh.js';
import { isValidSshHost, shellQuote } from '../ssh-exec.js';

export function agySshArgs(config: SshAgyTargetConfig): string[] {
  if (!isValidSshHost(config.sshHost)) throw new Error('agy 需要有效的 SSH Host 别名');
  const cwd = remotePath(config.agy.cwd, 'agy.cwd');
  const executable = remotePath(config.agy.executable, 'agy.executable');
  return [
    ...sshOptions(),
    '-T',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'Compression=yes',
    config.sshHost,
    `cd ${shellQuote(cwd)} && exec ${shellQuote(executable)} acp --stdio`,
  ];
}

export function agyLaunchOptions(
  config: SshAgyTargetConfig,
  workspaceDirectory: (path: string) => Promise<boolean> = (path) =>
    probeAgyDirectory(config, path),
  loadModels: () => Promise<ModelOption[]> = () => loadAgyModels(config),
  loadRateLimits: () => Promise<RateLimitsSnapshot> = () => loadAgyRateLimits(config),
  loadPreviews: (threadIds: string[]) => Promise<Record<string, string>> = (threadIds) =>
    loadAgyPreviews(config, threadIds),
  loadMessageTimes: (threadId: string) => Promise<AgyMessageTimeHistory> = (threadId) =>
    loadAgyMessageTimes(config, threadId),
  loadHistoryRevision: (threadId: string) => Promise<string | undefined> = (threadId) =>
    loadAgyHistoryRevision(config, threadId),
): AgyAdapterOptions {
  return {
    command: 'ssh',
    args: agySshArgs(config),
    cwd: config.agy.cwd,
    workspaceDirectory,
    loadModels,
    loadRateLimits,
    loadPreviews,
    loadMessageTimes,
    loadHistoryRevision,
  };
}

const agyEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

/** `agy models` is a read-only tab-separated catalog. A suffix is an effort only
 * when the human-readable label independently identifies the same effort. */
export function parseAgyModels(output: string): ModelOption[] {
  const models = new Map<string, ModelOption>();
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split('\t');
    if (columns.length !== 2) continue;
    const [slug, name] = columns.map((value) => value.trim());
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(slug) ||
      !name ||
      name.length > 512 ||
      /[\x00-\x1f\x7f]/.test(name)
    )
      continue;
    const suffix = /-(low|medium|high|xhigh|max)$/.exec(slug);
    const labelEffort = /\s+\((low|medium|high|xhigh|max)\)$/i.exec(name);
    const grouped = !!suffix && labelEffort?.[1].toLowerCase() === suffix[1];
    const id = grouped ? slug.slice(0, -suffix![0].length) : slug;
    const label = grouped ? name.slice(0, -labelEffort![0].length).trim() : name;
    if (!id || !label) continue;
    let model = models.get(id);
    if (!model) {
      model = { id, label, efforts: [] };
      models.set(id, model);
    }
    if (grouped && !model.efforts.includes(suffix![1])) model.efforts.push(suffix![1]);
  }
  for (const model of models.values())
    model.efforts.sort((a, b) => agyEfforts.indexOf(a) - agyEfforts.indexOf(b));
  return [...models.values()];
}

export async function loadAgyModels(
  config: SshAgyTargetConfig,
  options: { spawn?: CommandSpawner; signal?: AbortSignal } = {},
): Promise<ModelOption[]> {
  const args = agySshArgs(config);
  args[args.length - 1] =
    `cd ${shellQuote(config.agy.cwd)} && exec ${shellQuote(config.agy.executable)} models`;
  if (options.signal?.aborted)
    throw new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭');
  return new Promise<ModelOption[]>((resolve, reject) => {
    const child = (options.spawn ?? spawnManaged)('ssh', args);
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else {
        const models = parseAgyModels(Buffer.concat(chunks).toString('utf8'));
        if (!models.length)
          reject(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 未返回可识别的模型目录'));
        else resolve(models);
      }
    };
    const abort = () => {
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
      done(new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭'));
    };
    const timer = setTimeout(() => {
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
      done(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 模型目录读取超时'));
    }, 30_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > 512 * 1024) {
        child.stdio?.[3]?.destroy();
        child.kill('SIGTERM');
        done(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 模型目录超过接收限制'));
      } else chunks.push(data);
    });
    child.stderr?.resume();
    child.stdin?.on('error', () => {});
    child.stdin?.end();
    child.once('error', () =>
      done(new CodexError('MODELS_UNAVAILABLE', '无法启动 Antigravity 模型目录读取')),
    );
    child.once('close', (code) => {
      if (code !== 0) done(new CodexError('MODELS_UNAVAILABLE', 'Antigravity 模型目录读取失败'));
      else done();
    });
  });
}

export async function probeAgyDirectory(
  config: SshAgyTargetConfig,
  path: string,
  options: { spawn?: CommandSpawner; signal?: AbortSignal } = {},
): Promise<boolean> {
  const directory = remotePath(path, '工作路径');
  if (!isValidSshHost(config.sshHost)) throw new Error('agy 需要有效的 SSH Host 别名');
  if (options.signal?.aborted)
    throw new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭');
  return new Promise<boolean>((resolve, reject) => {
    const child = (options.spawn ?? spawnManaged)('ssh', [
      ...sshOptions(),
      '-T',
      '-o',
      'ClearAllForwardings=yes',
      config.sshHost,
      `test -d ${shellQuote(directory)}`,
    ]);
    let settled = false;
    const done = (error?: Error, isDirectory = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(isDirectory);
    };
    const abort = () => {
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
      done(new CodexError('BACKEND_UNAVAILABLE', 'Antigravity 连接已关闭'));
    };
    const timer = setTimeout(() => {
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
      done(new CodexError('REMOTE_PATH_UNAVAILABLE', '远端目录核验超时，尚未创建会话'));
    }, 15_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.resume();
    child.stderr?.resume();
    child.stdin?.on('error', () => {});
    child.stdin?.end();
    child.once('error', () =>
      done(new CodexError('REMOTE_PATH_UNAVAILABLE', '无法启动远端目录核验')),
    );
    child.once('exit', (code) => {
      if (code !== 0 && code !== 1)
        done(new CodexError('REMOTE_PATH_UNAVAILABLE', '远端目录核验失败，尚未创建会话'));
      else done(undefined, code === 0);
    });
  });
}
