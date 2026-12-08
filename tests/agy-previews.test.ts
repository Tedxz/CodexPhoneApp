import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { AGY_PREVIEW_READER, loadAgyPreviews } from '../server/agy-previews.js';
import type { SshAgyTargetConfig } from '../server/config.js';

const ids = Array.from(
  { length: 10 },
  (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
);
function varint(value: number): Buffer {
  const bytes: number[] = [];
  do {
    bytes.push((value & 127) | (value > 127 ? 128 : 0));
    value >>>= 7;
  } while (value);
  return Buffer.from(bytes);
}
function field(number: number, value: number | string | Buffer): Buffer {
  if (typeof value === 'number') return Buffer.concat([varint(number << 3), varint(value)]);
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
}
const step = (text: string, type = 14, status = 3) =>
  Buffer.concat([field(1, type), field(4, status), field(19, field(2, text))]);
const row = (idx: number, text: string, type = 14, status = 3, format = 0) => ({
  idx,
  type,
  status,
  format,
  payload: step(text, type, status).toString('base64'),
});
interface Row {
  idx: number;
  type: number;
  status: number;
  format: number;
  payload: string;
}
interface Fixture {
  id: string;
  rows?: Row[];
  wal?: boolean;
  unknown?: boolean;
  symlink?: string;
}
function readFixtures(
  t: test.TestContext,
  fixtures: Fixture[],
  selected = fixtures.map((f) => f.id),
) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-preview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const setup = String.raw`
import base64, json, sqlite3, sys
from pathlib import Path
root = Path(sys.argv[2])
Path.home = lambda: root
directory = root / '.gemini' / 'antigravity-cli' / 'conversations'
directory.mkdir(parents=True)
fixtures = json.load(sys.stdin)
keepers = []
for fixture in fixtures:
    path = directory / (fixture['id'] + '.db')
    if 'symlink' in fixture:
        path.symlink_to(directory / (fixture['symlink'] + '.db'))
        continue
    con = sqlite3.connect(path)
    if fixture.get('wal'): con.execute('PRAGMA journal_mode=WAL')
    if fixture.get('unknown'):
        con.execute('CREATE TABLE future_layout (value TEXT)')
        con.close()
        continue
    con.execute('CREATE TABLE steps (idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_format INTEGER,step_payload BLOB)')
    for index, value in enumerate(fixture.get('rows', [])):
        con.execute('INSERT INTO steps VALUES (?,?,?,?,?)', (value['idx'],value['type'],value['status'],value['format'],base64.b64decode(value['payload'])))
        con.commit()
        if fixture.get('wal') and index == 0: con.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    if fixture.get('wal'): keepers.append(con)
    else: con.close()
`;
  const output = execFileSync(
    'python3',
    ['-c', setup + AGY_PREVIEW_READER, JSON.stringify(selected), dir],
    {
      input: JSON.stringify(fixtures),
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 512 * 1024,
    },
  );
  return { result: JSON.parse(output) as Record<string, string>, dir };
}

test('agy SQLite previews read the latest committed user input, including a live WAL, never an assistant or pending user', (t) => {
  const { result } = readFixtures(t, [
    {
      id: ids[0],
      wal: true,
      rows: [
        row(0, 'first question'),
        row(1, 'assistant answer', 15),
        row(2, '  final\n  user\tmessage  '),
        row(3, 'last assistant', 15),
        row(4, 'unconfirmed', 14, 1),
      ],
    },
  ]);
  assert.deepEqual(result, { [ids[0]]: 'final user message' });
});

test('agy empty latest input never falls back, while explicit image MIME yields an image placeholder', (t) => {
  const image = (mime: string) =>
    Buffer.concat([field(1, 14), field(4, 3), field(19, field(9, field(1, mime)))]);
  const fixtures = [
    { id: ids[0], rows: [row(0, 'previous'), row(1, '')] },
    { id: ids[1], rows: [{ ...row(0, ''), payload: image('image/png').toString('base64') }] },
    { id: ids[2], rows: [{ ...row(0, ''), payload: image('application/pdf').toString('base64') }] },
  ];
  assert.deepEqual(readFixtures(t, fixtures).result, {
    [ids[0]]: '',
    [ids[1]]: '[图片]',
    [ids[2]]: '',
  });
});

test('agy preview reader bounds Unicode text and unwraps only a valid asynchronous answer', (t) => {
  const answer = `<send_user_message_question_reply>\n${JSON.stringify([
    {
      questionItemId: JSON.stringify(['request_user_input_async', 'call-test', 0]),
      question: '选择颜色？',
      answer: '紫色',
    },
  ])}\n</send_user_message_question_reply>`;
  const { result } = readFixtures(t, [
    { id: ids[0], rows: [row(0, '😀'.repeat(300))] },
    { id: ids[1], rows: [row(0, answer)] },
    {
      id: ids[2],
      rows: [row(0, answer.replace('call-test\\\",0', 'call-test\\\",9007199254740992'))],
    },
  ]);
  assert.equal(result[ids[0]], '😀'.repeat(239) + '…');
  assert.equal(result[ids[1]], '选择颜色？ 紫色');
  assert.ok(result[ids[2]].startsWith('<send_user_message_question_reply>'));
});

test('agy preview reader skips unknown layouts, malformed or oversized latest payloads, and symlinks without falling back', (t) => {
  const oversized = Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64');
  const { result, dir } = readFixtures(
    t,
    [
      { id: ids[0], unknown: true },
      { id: ids[1], rows: [row(0, 'old'), row(1, 'new format', 14, 3, 1)] },
      { id: ids[2], rows: [row(0, 'old'), { ...row(1, ''), payload: '////' }] },
      { id: ids[3], rows: [row(0, 'old'), { ...row(1, ''), payload: oversized }] },
      { id: ids[4], rows: [row(0, 'must not leak through a symlink')] },
      { id: ids[5], symlink: ids[4] },
      { id: ids[6], rows: [row(0, 'only assistant', 15)] },
    ],
    [ids[0], ids[1], ids[2], ids[3], ids[5], ids[6], ids[7]],
  );
  assert.deepEqual(result, { [ids[6]]: '' });
  assert.equal(
    existsSync(join(dir, '.gemini/antigravity-cli/conversations', ids[7] + '.db')),
    false,
  );
});

const config: SshAgyTargetConfig = {
  id: 'remote',
  name: 'remote',
  backend: 'agy',
  sshHost: 'test-host',
  agy: { executable: '/home/test/agy', cwd: '/project' },
  projects: [],
};
class Child extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdio = [this.stdin, this.stdout, this.stderr, new PassThrough()];
  kills = 0;
  kill() {
    this.kills++;
    return true;
  }
}

test('agy preview SSH loader reads only selected IDs, drains UTF-8 until close, and does not expose extra fields', async () => {
  const child = new Child();
  const pending = loadAgyPreviews(config, [ids[0]], {
    spawn(command, args) {
      assert.equal(command, 'ssh');
      assert.equal(args.at(-2), 'test-host');
      assert.ok(args.includes('ClearAllForwardings=yes'));
      assert.ok(args.includes('StrictHostKeyChecking=yes'));
      assert.ok(args.at(-1)!.startsWith('exec python3 -c '));
      assert.ok(args.at(-1)!.includes(ids[0]));
      assert.doesNotMatch(args.at(-1)!, /\.glob\(|rglob\(|session\/load/);
      return child as unknown as ChildProcess;
    },
  });
  const output = Buffer.from(
    JSON.stringify({ [ids[0]]: '最后问题', [ids[1]]: 'not requested', secret: 'do not expose' }),
  );
  child.stderr.write('account-private-token');
  child.stdout.write(output.subarray(0, output.length - 12));
  child.emit('exit', 0);
  child.stdout.write(output.subarray(output.length - 12));
  child.emit('close', 0);
  assert.deepEqual(await pending, { [ids[0]]: '最后问题' });
  assert.equal(child.kills, 0);
});

test('agy preview loader rejects arbitrary paths and oversized batches before spawning', async () => {
  let calls = 0;
  const options = {
    spawn() {
      calls++;
      throw new Error('must not spawn');
    },
  };
  for (const selection of [['../credentials'], ['name; command'], Array(101).fill(ids[0])])
    await assert.rejects(loadAgyPreviews(config, selection, options), /标识无效/);
  assert.deepEqual(await loadAgyPreviews(config, [], options), {});
  assert.equal(calls, 0);
});

test('agy preview loader cancels, times out, bounds output, and sanitizes failed queries', async () => {
  const controller = new AbortController();
  const cancelled = new Child();
  const first = loadAgyPreviews(config, [ids[0]], {
    signal: controller.signal,
    spawn: () => cancelled as unknown as ChildProcess,
  });
  controller.abort();
  await assert.rejects(first, /已取消/);
  assert.equal(cancelled.kills, 1);
  await assert.rejects(loadAgyPreviews(config, [ids[0]], { signal: controller.signal }), /已取消/);
  const timed = new Child();
  await assert.rejects(
    loadAgyPreviews(config, [ids[0]], {
      timeoutMs: 5,
      spawn: () => timed as unknown as ChildProcess,
    }),
    /超时/,
  );
  assert.equal(timed.kills, 1);
  const large = new Child();
  const big = loadAgyPreviews(config, [ids[0]], { spawn: () => large as unknown as ChildProcess });
  large.stdout.write(Buffer.alloc(512 * 1024 + 1));
  await assert.rejects(big, /超过接收限制/);
  assert.equal(large.kills, 1);
  const failed = new Child();
  const failure = loadAgyPreviews(config, [ids[0]], {
    spawn: () => failed as unknown as ChildProcess,
  });
  failed.stderr.write('secret conversation');
  failed.emit('close', 255);
  await assert.rejects(
    failure,
    (e: Error) => !e.message.includes('secret') && /读取失败/.test(e.message),
  );
});
