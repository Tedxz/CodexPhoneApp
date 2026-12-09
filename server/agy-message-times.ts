import type { ChildProcess } from 'node:child_process';
import type { SshAgyTargetConfig } from './config.js';
import type { AgyMessageTimeHistory, AgyMessageTimeRecord } from './agy-message-time-match.js';
import { CodexError } from './codex.js';
import { spawnManaged, sshOptions, type CommandSpawner } from './ssh.js';

const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxOutput = 4 * 1024 * 1024;
const maxRecords = 20_000;

// Verified against the installed agy 1.5.27 protobuf descriptors and isolated
// text/tool conversations. Unknown layouts fail closed. No message text leaves
// the remote reader, and callers must match the entire ordered replay by hash.
export const AGY_MESSAGE_TIME_READER = String.raw`
import hashlib, json, re, sqlite3, sys, time
from pathlib import Path

identity = sys.argv[1]
if not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', identity):
    raise ValueError('invalid session selection')
base = Path.home() / '.gemini' / 'antigravity-cli' / 'conversations'
deadline = time.monotonic() + 3

def fields(data):
    offset = 0
    result = []
    def varint():
        nonlocal offset
        value = 0
        for shift in range(0, 70, 7):
            if offset >= len(data): raise ValueError('truncated protobuf')
            byte = data[offset]
            offset += 1
            if shift == 63 and byte > 1: raise ValueError('oversized varint')
            value |= (byte & 127) << shift
            if byte < 128: return value
        raise ValueError('invalid varint')
    while offset < len(data):
        if len(result) >= 4096 or time.monotonic() > deadline: raise ValueError('protobuf budget')
        key = varint()
        number, wire = key >> 3, key & 7
        if not number or number >= 2**29: raise ValueError('invalid field')
        if wire == 0: value = varint()
        elif wire in (1, 2, 5):
            size = varint() if wire == 2 else (8 if wire == 1 else 4)
            if size > len(data) - offset: raise ValueError('truncated field')
            value = data[offset:offset + size]
            offset += size
        else: raise ValueError('unknown protobuf wire type')
        result.append((number, wire, value))
    return result

def values(parts, number, wire):
    return [value for n, w, value in parts if n == number and w == wire]

def original_time(metadata):
    try:
        if not isinstance(metadata, bytes): return None
        created = values(fields(metadata), 1, 2)
        if len(created) != 1: return None
        parts = fields(created[0])
        if any(n not in (1, 2) or w != 0 for n, w, _ in parts): return None
        seconds, nanos = values(parts, 1, 0), values(parts, 2, 0)
        if len(seconds) != 1 or len(nanos) > 1: return None
        nanoseconds = nanos[0] if nanos else 0
        if not 0 < seconds[0] <= 253402300799 or not 0 <= nanoseconds < 1000000000: return None
        return seconds[0] * 1000 + nanoseconds // 1000000
    except (ValueError, TypeError): return None

def message(parts, kind):
    content = values(parts, 19 if kind == 14 else 20, 2)
    if len(content) != 1: raise ValueError('unknown message body')
    body = fields(content[0])
    if kind == 14:
        # Image/resource-only history needs a separately verified ACP rendering.
        if values(body, 5, 2) or values(body, 9, 2): raise ValueError('media input')
        texts = values(body, 2, 2)
        if len(texts) != 1: raise ValueError('unknown user text')
        text = texts[0]
    else:
        if values(body, 20, 2) or values(body, 21, 2): raise ValueError('unknown assistant rendering')
        primary, modified = values(body, 1, 2), values(body, 8, 2)
        if len(primary) > 1 or len(modified) > 1: raise ValueError('duplicate assistant text')
        if modified and (not primary or modified[0] != primary[0]): raise ValueError('modified assistant text')
        text = primary[0] if primary else b''
        # A planner step containing only tool calls emits no ACP dialogue item.
        # Empty text likewise produces no item in the existing ACP adapter.
    text.decode('utf8')
    return text

def read():
    connection = None
    try:
        path = base / (identity + '.db')
        if path.is_symlink() or not path.is_file() or path.resolve().parent != base.resolve(): return None
        # mode=ro observes committed WAL data; do not use immutable or migrate.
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
        records = []
        total = 0
        previous = -1
        for index, kind, status, format, metadata_size, payload_size in rows:
            if time.monotonic() >= deadline: return None
            if type(index) is not int or not previous < index <= 9007199254740991: return None
            previous = index
            if kind not in (14, 15, 132) or status != 3 or format != 0: return None
            if metadata_size is not None and (type(metadata_size) is not int or not 0 <= metadata_size <= 2097152): return None
            if type(payload_size) is not int or not 0 < payload_size <= 2097152: return None
            total += (metadata_size or 0) + payload_size
            if total > 33554432: return None
            metadata, payload = connection.execute('SELECT metadata,step_payload FROM steps WHERE idx=?', (index,)).fetchone()
            if not isinstance(payload, bytes): return None
            parts = fields(payload)
            if values(parts, 1, 0) != [kind] or values(parts, 4, 0) != [status]: return None
            if kind == 132:
                # The verified generic tool step has a ChatToolCall in metadata
                # and CortexStepGeneric in field140; other generic forms are unknown.
                if not isinstance(metadata, bytes) or len(values(fields(metadata), 4, 2)) != 1 or len(values(parts, 140, 2)) != 1: return None
                continue
            text = message(parts, kind)
            if not text: continue
            record = {'stepIndex': index, 'type': 'userMessage' if kind == 14 else 'agentMessage', 'textSha256': hashlib.sha256(text).hexdigest()}
            created = original_time(metadata)
            embedded = values(parts, 5, 2)
            if len(embedded) > 1: created = None
            elif embedded and original_time(embedded[0]) != created: created = None
            if created is not None: record['createdAt'] = created
            records.append(record)
        return {'complete': True, 'records': records}
    except (OSError, sqlite3.Error, ValueError, TypeError, IndexError, UnicodeError): return None
    finally:
        if connection is not None: connection.close()

print(json.dumps(read() or {'complete': False, 'records': []}))
`;

/** Only the caller-selected, catalog-known session is read. No directory scan. */
export async function loadAgyMessageTimes(
  config: SshAgyTargetConfig,
  threadId: string,
  options: { spawn?: CommandSpawner; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AgyMessageTimeHistory> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(config.sshHost) || !sessionId.test(threadId))
    throw new CodexError('MESSAGE_TIMES_UNAVAILABLE', 'Antigravity 消息时间查询标识无效');
  if (options.signal?.aborted)
    throw new CodexError('MESSAGE_TIMES_UNAVAILABLE', 'Antigravity 消息时间查询已取消');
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
        `exec python3 -c ${quote(AGY_MESSAGE_TIME_READER)} ${quote(threadId)}`,
      ]);
    } catch {
      reject(new CodexError('MESSAGE_TIMES_UNAVAILABLE', '无法启动 Antigravity 消息时间查询'));
      return;
    }
    let settled = false,
      bytes = 0;
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout;
    const done = (message?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (message) reject(new CodexError('MESSAGE_TIMES_UNAVAILABLE', message));
      else {
        try {
          const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (
            !raw ||
            typeof raw !== 'object' ||
            typeof raw.complete !== 'boolean' ||
            !Array.isArray(raw.records) ||
            raw.records.length > maxRecords
          )
            throw new Error();
          const records: AgyMessageTimeRecord[] = [];
          let previous = -1;
          for (const record of raw.records) {
            if (
              !record ||
              typeof record !== 'object' ||
              !Number.isSafeInteger(record.stepIndex) ||
              record.stepIndex <= previous ||
              !['userMessage', 'agentMessage'].includes(record.type) ||
              typeof record.textSha256 !== 'string' ||
              !/^[0-9a-f]{64}$/.test(record.textSha256) ||
              (record.createdAt !== undefined &&
                (!Number.isSafeInteger(record.createdAt) ||
                  record.createdAt <= 0 ||
                  record.createdAt > 8_640_000_000_000_000))
            )
              throw new Error();
            previous = record.stepIndex;
            records.push({
              stepIndex: record.stepIndex,
              type: record.type,
              textSha256: record.textSha256,
              ...(record.createdAt !== undefined ? { createdAt: record.createdAt } : {}),
            });
          }
          resolve({ complete: raw.complete, records });
        } catch {
          reject(new CodexError('MESSAGE_TIMES_UNAVAILABLE', 'Antigravity 消息时间格式不可用'));
        }
      }
      chunks.length = 0;
    };
    const stop = (message: string) => {
      if (settled) return;
      done(message);
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
    };
    const abort = () => stop('Antigravity 消息时间查询已取消');
    timer = setTimeout(() => stop('Antigravity 消息时间读取超时'), options.timeoutMs ?? 10_000);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > maxOutput) stop('Antigravity 消息时间超过接收限制');
      else chunks.push(data);
    });
    child.stdout?.on('error', () => stop('Antigravity 消息时间连接已中断'));
    child.stderr?.on('error', () => stop('Antigravity 消息时间连接已中断'));
    child.stderr?.resume();
    child.stdin?.on('error', () => stop('Antigravity 消息时间连接已中断'));
    child.stdin?.end();
    child.once('error', () => stop('无法启动 Antigravity 消息时间查询'));
    child.once('close', (code) => done(code === 0 ? undefined : 'Antigravity 消息时间读取失败'));
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
  });
}
