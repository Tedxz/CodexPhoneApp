import type { ChildProcess } from 'node:child_process';
import type { SshAgyTargetConfig } from './config.js';
import { CodexError } from './codex.js';
import { spawnManaged, sshOptions, type CommandSpawner } from './ssh.js';

const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Hash committed step rows only: opening ACP can change catalog access times. */
export const AGY_HISTORY_REVISION_READER = String.raw`
import hashlib, json, re, sqlite3, struct, sys, time
from pathlib import Path
identity = sys.argv[1]
if not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', identity):
    raise ValueError('invalid session selection')
base = Path.home() / '.gemini' / 'antigravity-cli' / 'conversations'
deadline = time.monotonic() + 3

def read():
    connection = None
    try:
        path = base / (identity + '.db')
        if path.is_symlink() or not path.is_file() or path.resolve().parent != base.resolve(): return None
        connection = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.05, isolation_level=None)
        connection.execute('PRAGMA query_only=ON')
        connection.execute('PRAGMA trusted_schema=OFF')
        connection.set_progress_handler(lambda: 1 if time.monotonic() >= deadline else 0, 1000)
        connection.execute('BEGIN')
        schema = connection.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='steps'").fetchone()
        if not schema or not re.match(r'CREATE\s+TABLE\s', schema[0], re.I): return None
        columns = {row[1]: row for row in connection.execute('PRAGMA table_info(steps)')}
        if not {'idx','step_type','status','step_format','metadata','step_payload'} <= set(columns) or not columns['idx'][5]: return None
        rows = connection.execute('SELECT idx,step_type,status,step_format,length(metadata),length(step_payload) FROM steps ORDER BY idx LIMIT 20001').fetchall()
        if len(rows) > 20000: return None
        digest = hashlib.sha256(b'codex-phone-agy-steps-v1\x00')
        total, previous = 0, -1
        for index, kind, status, format, metadata_size, payload_size in rows:
            if time.monotonic() >= deadline: return None
            if any(type(value) is not int or not 0 <= value <= 9007199254740991 for value in (index,kind,status,format)): return None
            if index <= previous or format != 0: return None
            previous = index
            if metadata_size is not None and (type(metadata_size) is not int or not 0 <= metadata_size <= 2097152): return None
            if type(payload_size) is not int or not 0 <= payload_size <= 2097152: return None
            total += (metadata_size or 0) + payload_size
            if total > 67108864: return None
            metadata, payload = connection.execute('SELECT metadata,step_payload FROM steps WHERE idx=?', (index,)).fetchone()
            if not isinstance(payload, bytes) or (metadata is not None and not isinstance(metadata, bytes)): return None
            digest.update(struct.pack('>QQQQ', index, kind, status, format))
            for blob in (metadata, payload):
                digest.update(struct.pack('>q', -1 if blob is None else len(blob)))
                if blob is not None: digest.update(blob)
        return digest.hexdigest()
    except (OSError, sqlite3.Error, ValueError, TypeError, IndexError, OverflowError): return None
    finally:
        if connection is not None: connection.close()
print(json.dumps({'revision': read()}))
`;

/** Caller-selected conversation; only a digest leaves the node, never message content. */
export async function loadAgyHistoryRevision(
  config: SshAgyTargetConfig,
  threadId: string,
  options: { spawn?: CommandSpawner; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | undefined> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(config.sshHost) || !sessionId.test(threadId))
    throw new CodexError('HISTORY_REVISION_UNAVAILABLE', 'Antigravity 历史校验标识无效');
  if (options.signal?.aborted)
    throw new CodexError('HISTORY_REVISION_UNAVAILABLE', 'Antigravity 历史校验已取消');
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = (options.spawn ?? spawnManaged)('ssh', [
        ...sshOptions(),
        '-T',
        '-o',
        'ClearAllForwardings=yes',
        config.sshHost,
        `exec python3 -c ${quote(AGY_HISTORY_REVISION_READER)} ${quote(threadId)}`,
      ]);
    } catch {
      reject(new CodexError('HISTORY_REVISION_UNAVAILABLE', '无法启动 Antigravity 历史校验'));
      return;
    }
    let settled = false;
    let output = '';
    const finish = (failed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (failed) {
        reject(new CodexError('HISTORY_REVISION_UNAVAILABLE', 'Antigravity 历史校验暂不可用'));
        return;
      }
      try {
        const value = JSON.parse(output)?.revision;
        if (value === null) resolve(undefined);
        else if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) resolve(value);
        else throw new Error('invalid revision');
      } catch {
        reject(new CodexError('HISTORY_REVISION_UNAVAILABLE', 'Antigravity 历史校验格式不可用'));
      }
    };
    const stop = () => {
      if (settled) return;
      finish(true);
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
    };
    const abort = () => stop();
    const timer = setTimeout(stop, options.timeoutMs ?? 10_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += String(chunk);
      if (Buffer.byteLength(output) > 4096) stop();
    });
    child.stderr?.on('data', () => {});
    child.on('error', stop);
    child.on('close', (code) => finish(code !== 0));
    child.stdin?.end();
    if (options.signal?.aborted) abort();
  });
}
