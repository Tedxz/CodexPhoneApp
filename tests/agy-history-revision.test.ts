import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  AGY_HISTORY_REVISION_READER,
  loadAgyHistoryRevision,
} from '../server/agy-history-revision.js';
import type { SshAgyTargetConfig } from '../server/config.js';

const id = '00000000-0000-4000-8000-000000000001';
const config: SshAgyTargetConfig = {
  id: 'agy',
  name: 'AGY',
  backend: 'agy',
  sshHost: 'remote-test',
  projects: [],
  agy: { executable: '/bin/agy', cwd: '/work' },
};
function revisionFixture(t: test.TestContext, input: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-history-revision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const setup = String.raw`
import json,sqlite3,sys
from pathlib import Path
root=Path(sys.argv[2]); Path.home=lambda:root
base=root/'.gemini'/'antigravity-cli'/'conversations'; base.mkdir(parents=True)
fixture=json.load(sys.stdin)
path=base/(sys.argv[1]+'.db')
if fixture.get('symlink'):
    outside=root/'outside.db'; sqlite3.connect(outside).close(); path.symlink_to(outside)
elif not fixture.get('missing'):
    writer=sqlite3.connect(path)
    if fixture.get('wal'): writer.execute('PRAGMA journal_mode=WAL')
    if fixture.get('unknown'): writer.execute('CREATE TABLE future_steps(value TEXT)')
    else:
        writer.execute('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER,status INTEGER,step_format INTEGER,metadata BLOB,step_payload BLOB)')
        writer.execute('CREATE TABLE catalog(updated_at INTEGER)')
        writer.execute('INSERT INTO catalog VALUES(?)',(fixture.get('access',1),))
        writer.execute('INSERT INTO steps VALUES(0,14,3,0,?,?)',(b'original-time',b'user-content'))
        writer.commit()
        if fixture.get('wal'): writer.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        if not fixture.get('remove'):
            writer.execute('INSERT INTO steps VALUES(1,132,?,?,?,?)',(fixture.get('status',3),fixture.get('format',0),None if fixture.get('null_metadata') else b'tool-metadata',bytes(fixture.get('payload','tool-content'),'utf8')))
        if fixture.get('oversize'): writer.execute('UPDATE steps SET step_payload=zeroblob(2097153) WHERE idx=0')
        if fixture.get('count_overflow'):
            writer.executemany('INSERT INTO steps VALUES(?,14,3,0,NULL,?)',((index,b'x') for index in range(2,20001)))
    writer.commit()
    if not fixture.get('wal'): writer.close()
`;
  return JSON.parse(
    execFileSync('python3', ['-c', setup + AGY_HISTORY_REVISION_READER, id, dir], {
      input: JSON.stringify(input),
      timeout: 10_000,
      maxBuffer: 8192,
    }).toString('utf8'),
  ) as { revision: string | null };
}

test('agy revisions fingerprint committed step content including WAL and tool-only status changes', (t) => {
  const base = revisionFixture(t);
  assert.match(base.revision!, /^[a-f0-9]{64}$/);
  assert.deepEqual(revisionFixture(t, { wal: true }), base);
  assert.deepEqual(
    revisionFixture(t, { access: 999999 }),
    base,
    'opening a session can touch catalog time without changing history',
  );
  for (const change of [
    { status: 2 },
    { payload: 'different tool output' },
    { null_metadata: true },
    { remove: true },
  ])
    assert.notEqual(revisionFixture(t, change).revision, base.revision);
});

test('agy revision reads fail closed for unsupported storage and bounded-history violations', (t) => {
  for (const input of [
    { missing: true },
    { symlink: true },
    { unknown: true },
    { format: 2 },
    { oversize: true },
    { count_overflow: true },
  ])
    assert.equal(revisionFixture(t, input).revision, null);
});

class Child extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdio = [this.stdin, this.stdout, this.stderr, new PassThrough()];
  kills = 0;
  kill(): boolean {
    this.kills++;
    return true;
  }
}
const asChild = (child: Child) => child as unknown as ChildProcess;

test('agy revision transport validates selections and sends only the fixed read-only reader', async () => {
  let captured: string[] = [];
  const child = new Child();
  const reading = loadAgyHistoryRevision(config, id, {
    spawn: (command, args) => {
      assert.equal(command, 'ssh');
      captured = args;
      return asChild(child);
    },
  });
  child.stdout.end(JSON.stringify({ revision: 'a'.repeat(64) }));
  child.emit('close', 0);
  assert.equal(await reading, 'a'.repeat(64));
  assert.ok(captured.includes('StrictHostKeyChecking=yes'));
  assert.equal(captured.at(-2), 'remote-test');
  assert.ok(captured.at(-1)!.includes('PRAGMA query_only=ON'));
  assert.ok(captured.at(-1)!.endsWith(`'${id}'`));
  for (const bad of ['../escape', 'a;touch /tmp/no', ''])
    await assert.rejects(
      loadAgyHistoryRevision(config, bad, {
        spawn() {
          throw Error('must not spawn');
        },
      }),
      /标识无效/,
    );
  const unknown = new Child();
  const unavailable = loadAgyHistoryRevision(config, id, { spawn: () => asChild(unknown) });
  unknown.stdout.end('{"revision":null}');
  unknown.emit('close', 0);
  assert.equal(await unavailable, undefined);
});

test('agy revision transport bounds output, handles cancellation and hides remote errors', async () => {
  for (const mode of ['overflow', 'abort', 'timeout', 'error', 'exit', 'malformed']) {
    const child = new Child(),
      controller = new AbortController();
    const reading = loadAgyHistoryRevision(config, id, {
      spawn: () => asChild(child),
      signal: controller.signal,
      timeoutMs: mode === 'timeout' ? 1 : 1000,
    });
    const failed = assert.rejects(reading, (error: Error) => !error.message.includes('private'));
    if (mode === 'overflow') child.stdout.write('x'.repeat(4097));
    if (mode === 'abort') controller.abort();
    if (mode === 'error') child.emit('error', Error('private'));
    if (mode === 'exit') {
      child.stderr.write('private');
      child.emit('close', 1);
    }
    if (mode === 'malformed') {
      child.stdout.end('{"revision":"private"}');
      child.emit('close', 0);
    }
    await failed;
    if (['overflow', 'abort', 'timeout', 'error'].includes(mode)) assert.equal(child.kills, 1);
  }
});
