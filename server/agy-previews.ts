import type { ChildProcess } from 'node:child_process';
import type { SshAgyTargetConfig } from './config.js';
import { CodexError } from './codex.js';
import { spawnManaged, sshOptions, type CommandSpawner } from './ssh.js';
import { userMessagePreview } from './thread-preview.js';

const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isAgyPreviewSessionId = (value: string): boolean => sessionId.test(value);
const maxOutput = 512 * 1024;

// The installed agy SQLite/protobuf layout is private and may change. Only the
// observed user-input schema is accepted; unknown layouts yield no preview.
// Python's stdlib SQLite reads committed WAL state with mode=ro, never immutable.
export const AGY_PREVIEW_READER = String.raw`
import json, re, sqlite3, sys, time
from pathlib import Path

ids = json.loads(sys.argv[1])
if not isinstance(ids, list) or len(ids) > 100 or any(not isinstance(x, str) or not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', x) for x in ids):
    raise ValueError('invalid session selection')
base = Path.home() / '.gemini' / 'antigravity-cli' / 'conversations'
batch_deadline = time.monotonic() + 5
result = {}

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
        if len(result) >= 4096 or time.monotonic() > batch_deadline: raise ValueError('protobuf budget')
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

def readable(text):
    match = re.fullmatch(r'\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*</send_user_message_question_reply>\s*', text)
    if match:
        try:
            answers = json.loads(match[1])
            if not isinstance(answers, list) or not answers or len(answers) > 100: raise ValueError()
            seen = set()
            output = []
            for answer in answers:
                if not isinstance(answer, dict) or set(answer) != {'questionItemId', 'question', 'answer'}: raise ValueError()
                if any(not isinstance(answer[k], str) or not answer[k].strip() for k in answer): raise ValueError()
                key = json.loads(answer['questionItemId'])
                if not isinstance(key, list) or len(key) != 3 or key[0] != 'request_user_input_async' or not isinstance(key[1], str) or not key[1] or type(key[2]) is not int or not 0 <= key[2] <= 9007199254740991: raise ValueError()
                identity = tuple(key)
                if identity in seen: raise ValueError()
                seen.add(identity)
                output.extend([answer['question'], answer['answer']])
            text = '\n'.join(output)
        except (ValueError, TypeError): pass
    text = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', text)
    text = re.sub(r'\s+', ' ', text).strip()
    return text[:239] + '…' if len(text) > 240 else text

def preview(payload):
    step = fields(payload)
    if values(step, 1, 0) != [14] or values(step, 4, 0) != [3]: return None
    inputs = values(step, 19, 2)
    if len(inputs) != 1: return None
    parts = fields(inputs[0])
    texts = values(parts, 2, 2)
    if len(texts) > 1: return None
    if texts: text = texts[0].decode('utf8')
    else:
        text = ''.join(value.decode('utf8') for item in values(parts, 3, 2) for value in values(fields(item), 1, 2))
        if not text:
            old_queries = values(parts, 1, 2)
            if len(old_queries) > 1: return None
            text = old_queries[0].decode('utf8') if old_queries else ''
    if text.strip(): return readable(text)
    image = any(value.decode('utf8').startswith('image/') for media in values(parts, 9, 2) for value in values(fields(media), 1, 2))
    image = image or any(value.decode('utf8').startswith('image/') for media in values(parts, 5, 2) for value in values(fields(media), 2, 2))
    # Empty/unknown non-text user input is still the latest user input: do not
    # accidentally fall back to a previous user message or to assistant text.
    return '[图片]' if image else ''

for identity in dict.fromkeys(ids):
    if time.monotonic() >= batch_deadline: break
    connection = None
    try:
        path = base / (identity + '.db')
        if path.is_symlink() or not path.is_file() or path.resolve().parent != base.resolve(): continue
        connection = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.05, isolation_level=None)
        connection.execute('PRAGMA query_only=ON')
        connection.execute('PRAGMA trusted_schema=OFF')
        deadline = min(batch_deadline, time.monotonic() + 0.25)
        steps = [0]
        def progress():
            steps[0] += 1
            return 1 if steps[0] > 200 or time.monotonic() >= deadline else 0
        connection.set_progress_handler(progress, 1000)
        connection.execute('BEGIN')
        schema = connection.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='steps'").fetchone()
        if not schema or not re.match(r'CREATE\s+TABLE\s', schema[0], re.I): continue
        columns = {row[1]: row for row in connection.execute('PRAGMA table_info(steps)')}
        if not {'idx','step_type','status','step_format','step_payload'} <= set(columns) or not columns['idx'][5]: continue
        row = connection.execute('SELECT idx, step_format, length(step_payload) FROM steps WHERE step_type=14 AND status=3 ORDER BY idx DESC LIMIT 1').fetchone()
        if row is None:
            result[identity] = ''
            continue
        if row[1] != 0 or not isinstance(row[2], int) or not 0 < row[2] <= 2 * 1024 * 1024: continue
        payload = connection.execute('SELECT step_payload FROM steps WHERE idx=?', (row[0],)).fetchone()[0]
        if not isinstance(payload, bytes): continue
        value = preview(payload)
        if value is not None: result[identity] = value
    except (OSError, sqlite3.Error, ValueError, TypeError, IndexError, UnicodeError): pass
    finally:
        if connection is not None: connection.close()
print(json.dumps(result, ensure_ascii=False))
`;

/** Reads only caller-selected catalog IDs; never scans the conversation directory. */
export async function loadAgyPreviews(
  config: SshAgyTargetConfig,
  threadIds: string[],
  options: { spawn?: CommandSpawner; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Record<string, string>> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(config.sshHost))
    throw new CodexError('PREVIEW_UNAVAILABLE', 'Antigravity SSH 目标无效');
  if (threadIds.length > 100 || threadIds.some((id) => !sessionId.test(id)))
    throw new CodexError('PREVIEW_UNAVAILABLE', 'Antigravity 会话预览标识无效');
  if (!threadIds.length) return {};
  if (options.signal?.aborted)
    throw new CodexError('PREVIEW_UNAVAILABLE', 'Antigravity 预览查询已取消');
  const ids = [...new Set(threadIds)];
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
        `exec python3 -c ${quote(AGY_PREVIEW_READER)} ${quote(JSON.stringify(ids))}`,
      ]);
    } catch {
      reject(new CodexError('PREVIEW_UNAVAILABLE', '无法启动 Antigravity 预览查询'));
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
      if (message) reject(new CodexError('PREVIEW_UNAVAILABLE', message));
      else {
        try {
          const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
          const result: Record<string, string> = {};
          for (const id of ids) {
            const value = (raw as Record<string, unknown>)[id];
            if (typeof value === 'string' && value.length <= 2000)
              result[id] = userMessagePreview(value);
          }
          resolve(result);
        } catch {
          reject(new CodexError('PREVIEW_UNAVAILABLE', 'Antigravity 预览格式不可用'));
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
    const abort = () => stop('Antigravity 预览查询已取消');
    timer = setTimeout(() => stop('Antigravity 预览读取超时'), options.timeoutMs ?? 10_000);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > maxOutput) stop('Antigravity 预览超过接收限制');
      else chunks.push(data);
    });
    child.stdout?.on('error', () => stop('Antigravity 预览连接已中断'));
    child.stderr?.on('error', () => stop('Antigravity 预览连接已中断'));
    child.stderr?.resume();
    child.stdin?.on('error', () => stop('Antigravity 预览连接已中断'));
    child.stdin?.end();
    child.once('error', () => stop('无法启动 Antigravity 预览查询'));
    child.once('close', (code) => done(code === 0 ? undefined : 'Antigravity 预览读取失败'));
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
  });
}
