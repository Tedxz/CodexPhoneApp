import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { AGY_MESSAGE_TIME_READER, loadAgyMessageTimes } from '../server/agy-message-times.js';
import type { SshAgyTargetConfig } from '../server/config.js';

const id = '00000000-0000-4000-8000-000000000001';
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
function varint(input: number | bigint): Buffer {
  let value = BigInt(input);
  const bytes: number[] = [];
  do {
    bytes.push(Number(value & 127n) | (value > 127n ? 128 : 0));
    value >>= 7n;
  } while (value);
  return Buffer.from(bytes);
}
function field(number: number, value: number | bigint | Buffer | string): Buffer {
  if (typeof value === 'number' || typeof value === 'bigint')
    return Buffer.concat([varint(number << 3), varint(value)]);
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
}
const timestamp = (seconds = 1796730274, nanos = 123456789) =>
  Buffer.concat([field(1, seconds), field(2, nanos)]);
const metadata = (created = timestamp()) => field(1, created);
interface Row {
  index: number;
  kind: number;
  status: number;
  format: number;
  metadata: string | null;
  payload: string;
  repeat?: number;
}
function row(index: number, kind: number, text: string, meta: Buffer | null = metadata()): Row {
  const content = field(kind === 14 ? 2 : 1, text);
  return {
    index,
    kind,
    status: 3,
    format: 0,
    metadata: meta?.toString('base64') ?? null,
    payload: Buffer.concat([
      field(1, kind),
      field(4, 3),
      ...(meta ? [field(5, meta)] : []),
      field(kind === 14 ? 19 : 20, content),
    ]).toString('base64'),
  };
}
function bodyRow(index: number, kind: number, body: Buffer, meta = metadata()): Row {
  return {
    ...row(index, kind, ''),
    metadata: meta.toString('base64'),
    payload: Buffer.concat([
      field(1, kind),
      field(4, 3),
      field(5, meta),
      field(kind === 14 ? 19 : kind === 15 ? 20 : 140, body),
    ]).toString('base64'),
  };
}
function readFixture(
  t: test.TestContext,
  rows: Row[],
  options: { wal?: boolean; unknown?: boolean; symlink?: boolean; missing?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-message-times-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const setup = String.raw`
import base64,json,sqlite3,sys
from pathlib import Path
root=Path(sys.argv[2]); Path.home=lambda:root
directory=root/'.gemini'/'antigravity-cli'/'conversations'; directory.mkdir(parents=True)
fixture=json.load(sys.stdin)
path=directory/(sys.argv[1]+'.db')
if fixture.get('symlink'):
    target=root/'outside.db'
    sqlite3.connect(target).close()
    path.symlink_to(target)
elif not fixture.get('missing'):
    writer=sqlite3.connect(path)
    if fixture.get('wal'):writer.execute('PRAGMA journal_mode=WAL')
    if fixture.get('unknown'):writer.execute('CREATE TABLE future_layout(value TEXT)')
    else:
        writer.execute('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_format INTEGER,metadata BLOB,step_payload BLOB)')
        for entry in fixture['rows']:
            for offset in range(entry.get('repeat',1)):
                writer.execute('INSERT INTO steps VALUES(?,?,?,?,?,?)',(entry['index']+offset,entry['kind'],entry['status'],entry['format'],base64.b64decode(entry['metadata']) if entry['metadata'] is not None else None,base64.b64decode(entry['payload'])))
            if fixture.get('wal'):
                writer.commit()
                if entry is fixture['rows'][0]:writer.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    writer.commit()
    if not fixture.get('wal'):writer.close()
`;
  const result = JSON.parse(
    execFileSync('python3', ['-c', setup + AGY_MESSAGE_TIME_READER, id, dir], {
      input: JSON.stringify({ rows, ...options }),
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10_000,
    }).toString('utf8'),
  );
  return { result, dir };
}

test('agy original message times come from metadata.created_at and exact UTF-8 text, including WAL commits', (t) => {
  const text = '  用户\n问题 😀  ';
  const meta = Buffer.concat([
    metadata(),
    field(6, timestamp(1796730280)),
    field(8, timestamp(1796730290)),
  ]);
  const { result } = readFixture(
    t,
    [row(0, 14, text, meta), bodyRow(1, 15, Buffer.concat([field(1, '回答'), field(8, '回答')]))],
    { wal: true },
  );
  assert.deepEqual(result, {
    complete: true,
    records: [
      { stepIndex: 0, type: 'userMessage', textSha256: digest(text), createdAt: 1796730274123 },
      { stepIndex: 1, type: 'agentMessage', textSha256: digest('回答'), createdAt: 1796730274123 },
    ],
  });
});

test('agy missing, invalid or inconsistent original timestamps preserve message positions without fabricated times', (t) => {
  const conflicting = row(3, 15, 'conflict');
  conflicting.metadata = metadata(timestamp(1796730200)).toString('base64');
  const { result } = readFixture(t, [
    row(0, 14, 'missing', null),
    row(1, 15, 'invalid', metadata(timestamp(1796730274, 1000000000))),
    row(2, 14, 'malformed', Buffer.from([255])),
    conflicting,
    row(4, 14, 'last'),
  ]);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.records.map((entry: any) => entry.stepIndex),
    [0, 1, 2, 3, 4],
  );
  assert.ok(result.records.slice(0, 4).every((entry: any) => !Object.hasOwn(entry, 'createdAt')));
  assert.equal(result.records[4].createdAt, 1796730274123);
});

test('agy verified tool-only steps do not insert artificial dialogue records', (t) => {
  const toolMetadata = Buffer.concat([metadata(), field(4, field(1, 'tool-id'))]);
  const { result } = readFixture(t, [
    row(0, 14, 'question'),
    bodyRow(1, 15, field(7, field(1, 'tool-id'))),
    bodyRow(2, 132, field(1, 'tool'), toolMetadata),
    row(3, 15, 'answer'),
  ]);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.records.map((entry: any) => [entry.stepIndex, entry.type]),
    [
      [0, 'userMessage'],
      [3, 'agentMessage'],
    ],
  );
});

test('agy ambiguous modified responses, media and unknown message layouts fail closed', (t) => {
  for (const body of [
    Buffer.concat([field(1, 'original'), field(8, 'modified')]),
    field(8, 'modified only'),
    Buffer.concat([field(1, 'text'), field(21, field(1, 'unknown'))]),
    Buffer.concat([field(1, 'text'), field(20, field(1, 'image/png'))]),
    Buffer.concat([field(1, 'first'), field(1, 'second')]),
  ]) {
    assert.deepEqual(readFixture(t, [bodyRow(0, 15, body)]).result, {
      complete: false,
      records: [],
    });
  }
  assert.equal(
    readFixture(t, [bodyRow(0, 14, field(1, 'deprecated unknown query'))]).result.complete,
    false,
  );
  assert.equal(
    readFixture(t, [
      bodyRow(0, 14, Buffer.concat([field(2, 'image prompt'), field(9, field(1, 'image/png'))])),
    ]).result.complete,
    false,
  );
});

test('agy unknown step types, unfinished states, newer formats, malformed bodies and unknown generic steps fail closed', (t) => {
  const valid = row(1, 15, 'answer');
  const cases = [
    { ...valid, kind: 999 },
    { ...valid, status: 1 },
    { ...valid, format: 1 },
    { ...valid, payload: '////' },
    bodyRow(1, 132, field(1, 'not a verified tool')),
    bodyRow(1, 14, field(2, Buffer.from([255]))),
  ];
  for (const invalid of cases)
    assert.deepEqual(readFixture(t, [row(0, 14, 'question'), invalid]).result, {
      complete: false,
      records: [],
    });
});

test('agy time reader refuses unknown databases and symlinks and never creates a missing database', (t) => {
  for (const options of [{ unknown: true }, { symlink: true }, { missing: true }]) {
    const { result, dir } = readFixture(t, [], options);
    assert.deepEqual(result, { complete: false, records: [] });
    if (options.missing)
      assert.equal(
        existsSync(join(dir, '.gemini/antigravity-cli/conversations', id + '.db')),
        false,
      );
  }
  assert.deepEqual(readFixture(t, []).result, { complete: true, records: [] });
});

test('agy time reader caps row count, individual payload and cumulative history bytes', (t) => {
  assert.equal(readFixture(t, [{ ...row(0, 14, 'repeat'), repeat: 20001 }]).result.complete, false);
  assert.equal(
    readFixture(t, [
      { ...row(0, 14, 'oversized'), payload: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') },
    ]).result.complete,
    false,
  );
  const big = row(0, 14, 'x'.repeat(1024 * 1024));
  assert.equal(readFixture(t, [{ ...big, repeat: 33 }]).result.complete, false);
});

const config: SshAgyTargetConfig = {
  id: 'test',
  name: 'test',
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
const asChild = (child: Child) => child as unknown as ChildProcess;
const record = {
  stepIndex: 0,
  type: 'userMessage',
  textSha256: digest('message'),
  createdAt: 1796730274123,
};

test('agy time transport reads only one selected UUID and waits for close before sanitizing the result', async () => {
  const child = new Child();
  const promise = loadAgyMessageTimes(config, id, {
    spawn(command, args) {
      assert.equal(command, 'ssh');
      assert.ok(args.at(-1)?.endsWith(` '${id}'`));
      return asChild(child);
    },
  });
  child.stdout.write('{"complete":true,"records":[');
  child.emit('exit', 0);
  child.stdout.write(
    JSON.stringify({ ...record, text: 'must not escape', account: 'private' }) +
      '],"extra":"private"}',
  );
  child.stderr.write('private diagnostic');
  child.emit('close', 0);
  assert.deepEqual(await promise, { complete: true, records: [record] });
});

test('agy time transport rejects arbitrary paths, bad schemas, unordered records and illegal timestamps', async () => {
  for (const value of ['../outside', '/absolute', 'not-a-uuid'])
    await assert.rejects(
      loadAgyMessageTimes(config, value, {
        spawn() {
          throw new Error('must not spawn');
        },
      }),
    );
  for (const records of [
    [{ ...record, createdAt: -1 }],
    [record, record],
    [{ ...record, textSha256: 'not-a-hash' }],
    [{ ...record, type: 'tool' }],
  ]) {
    const child = new Child();
    const result = loadAgyMessageTimes(config, id, { spawn: () => asChild(child) });
    child.stdout.end(JSON.stringify({ complete: true, records }));
    child.emit('close', 0);
    await assert.rejects(result, /格式不可用/);
  }
});

test('agy time transport aborts, times out, bounds output and hides remote failures', async () => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    loadAgyMessageTimes(config, id, {
      signal: aborted.signal,
      spawn() {
        throw new Error('must not spawn');
      },
    }),
    /取消/,
  );
  for (const mode of ['abort', 'timeout', 'overflow', 'error', 'exit']) {
    const child = new Child(),
      controller = new AbortController();
    const result = loadAgyMessageTimes(config, id, {
      spawn: () => asChild(child),
      signal: controller.signal,
      timeoutMs: mode === 'timeout' ? 1 : 1000,
    });
    const failed = assert.rejects(result, (error: Error) => !error.message.includes('private'));
    if (mode === 'abort') controller.abort();
    if (mode === 'overflow') child.stdout.write(Buffer.alloc(4 * 1024 * 1024 + 1));
    if (mode === 'error') child.emit('error', new Error('private'));
    if (mode === 'exit') {
      child.stderr.write('private');
      child.emit('close', 1);
    }
    await failed;
    if (mode !== 'exit') assert.equal(child.kills, 1);
  }
});
