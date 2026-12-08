import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { StdioAcpTransport } from '../server/acp.js';
import type { CodexError } from '../server/codex.js';

class Input extends EventEmitter {
  writable = true;
  endCalls = 0;
  writes: string[] = [];
  callbacks: ((error?: Error | null) => void)[] = [];
  write(value: string, callback: (error?: Error | null) => void) {
    this.writes.push(value);
    this.callbacks.push(callback);
    return true;
  }
  end() {
    this.endCalls++;
    this.writable = false;
  }
}

class Child extends EventEmitter {
  stdin = new Input();
  stdout = new PassThrough();
  stderr = new PassThrough();
  lifeline = new PassThrough();
  stdio = [this.stdin, this.stdout, this.stderr, this.lifeline];
  signals: string[] = [];
  kill(signal = 'SIGTERM') {
    this.signals.push(signal);
    return true;
  }
  finish() {
    this.emit('exit', 0, null);
  }
}

function fixture(maxFrameBytes?: number) {
  const child = new Child();
  const messages: unknown[] = [];
  const errors: CodexError[] = [];
  let spawns = 0;
  const transport = new StdioAcpTransport({
    command: 'ssh',
    args: ['remote-host', 'agy acp --stdio'],
    maxFrameBytes,
    spawn(command, args) {
      assert.equal(command, 'ssh');
      assert.deepEqual(args, ['remote-host', 'agy acp --stdio']);
      spawns++;
      return child as unknown as ChildProcess;
    },
  });
  transport.on('message', (message) => messages.push(message));
  transport.on('close', (error) => errors.push(error));
  return {
    child,
    transport,
    messages,
    errors,
    get spawns() {
      return spawns;
    },
    close() {
      transport.close();
      child.finish();
    },
  };
}

test('ACP transport reconstructs fragmented UTF-8 and multiple NDJSON frames without emitting partial messages', () => {
  const f = fixture();
  try {
    const first = { jsonrpc: '2.0', id: 1, result: { text: '中文🙂' } };
    const second = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's' } };
    const frame = Buffer.from(JSON.stringify(first) + '\n');
    for (let offset = 0; offset < frame.length - 1; offset++)
      f.child.stdout.write(frame.subarray(offset, offset + 1));
    assert.deepEqual(f.messages, []);
    f.child.stdout.write(
      Buffer.concat([frame.subarray(-1), Buffer.from('\r\n' + JSON.stringify(second) + '\n')]),
    );
    assert.deepEqual(f.messages, [first, second]);
    assert.deepEqual(f.errors, []);
    f.child.stderr.write('ignored diagnostics containing a private value');
    assert.deepEqual(f.messages, [first, second]);
  } finally {
    f.close();
  }
});

test('ACP transport rejects malformed or non-object frames once and never processes trailing data', () => {
  for (const invalid of ['{bad', 'null', '[]', '42', '"text"']) {
    const f = fixture();
    try {
      f.child.stdout.write(invalid + '\n' + JSON.stringify({ id: 9, result: {} }) + '\n');
      assert.equal(f.errors.length, 1);
      assert.equal(f.errors[0].code, 'AGY_PROTOCOL');
      assert.deepEqual(f.messages, []);
      f.child.stdout.write('{}\n');
      f.child.finish();
      assert.equal(f.errors.length, 1);
      assert.deepEqual(f.child.signals, ['SIGTERM']);
      assert.equal(f.spawns, 1);
    } finally {
      f.close();
    }
  }
});

test('ACP frame limits count bytes and whitespace for complete and incomplete frames', () => {
  for (const frame of [' '.repeat(65) + '{}\n', ' '.repeat(65) + '\n', '中'.repeat(22)]) {
    const f = fixture(64);
    try {
      f.child.stdout.write(frame);
      assert.equal(f.errors.length, 1);
      assert.equal(f.errors[0].code, 'AGY_FRAME_TOO_LARGE');
      assert.deepEqual(f.messages, []);
      assert.equal(f.child.lifeline.destroyed, true);
    } finally {
      f.close();
    }
  }
  const f = fixture(64);
  try {
    const object = { value: 'x'.repeat(52) };
    assert.equal(Buffer.byteLength(JSON.stringify(object)), 64);
    f.child.stdout.write(JSON.stringify(object) + '\n');
    assert.deepEqual(f.messages, [object]);
    assert.deepEqual(f.errors, []);
  } finally {
    f.close();
  }
});

test('ACP process and pipe errors fail closed without exposing raw diagnostics', () => {
  const cases = [
    { stream: 'process', code: 'AGY_START_FAILED' },
    { stream: 'stdin', code: 'AGY_WRITE_FAILED' },
    { stream: 'stdout', code: 'AGY_READ_FAILED' },
  ];
  for (const entry of cases) {
    const f = fixture();
    try {
      const source =
        entry.stream === 'process'
          ? f.child
          : entry.stream === 'stdin'
            ? f.child.stdin
            : f.child.stdout;
      source.emit('error', new Error('private-token-and-command'));
      assert.equal(f.errors.length, 1);
      assert.equal(f.errors[0].code, entry.code);
      assert.doesNotMatch(f.errors[0].message, /private-token/);
      assert.equal(f.child.stdin.endCalls, 1);
      assert.equal(f.child.lifeline.destroyed, true);
      assert.deepEqual(f.child.signals, ['SIGTERM']);
      f.child.finish();
      assert.equal(f.errors.length, 1);
    } finally {
      f.close();
    }
  }
});

test('ACP stdout ending or closing independently disconnects and incomplete final frames are rejected', async () => {
  for (const partial of ['', '{"jsonrpc":"2.0"']) {
    const f = fixture();
    try {
      const ended = once(f.child.stdout, 'end');
      f.child.stdout.end(Buffer.from(partial));
      await ended;
      assert.equal(f.errors.length, 1);
      assert.equal(f.errors[0].code, partial ? 'AGY_PROTOCOL' : 'AGY_DISCONNECTED');
      assert.deepEqual(f.messages, []);
      await assert.rejects(f.transport.send({ id: 2 }), { code: 'AGY_DISCONNECTED' });
    } finally {
      f.close();
    }
  }
  const f = fixture();
  try {
    f.child.stdout.emit('close');
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0].code, 'AGY_DISCONNECTED');
    f.child.finish();
    assert.equal(f.errors.length, 1);
  } finally {
    f.close();
  }
});

test('ACP send writes exactly one frame, resolves only on write callback, and never replays failed writes', async () => {
  const f = fixture();
  try {
    const message = { jsonrpc: '2.0', id: 8, method: 'session/prompt', params: { text: '中文' } };
    let settled = false;
    const sent = f.transport.send(message).then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.deepEqual(f.child.stdin.writes, [JSON.stringify(message) + '\n']);
    f.child.stdin.callbacks.shift()!();
    await sent;
    assert.equal(settled, true);
    const failed = f.transport.send(message);
    f.child.stdin.callbacks.shift()!(new Error('write failed with private details'));
    await assert.rejects(failed, (error: CodexError) => {
      assert.equal(error.code, 'OUTCOME_UNKNOWN');
      assert.doesNotMatch(error.message, /private details/);
      return true;
    });
    assert.equal(f.child.stdin.writes.length, 2);
    assert.equal(f.spawns, 1);
    assert.equal(f.errors[0]?.code, 'AGY_WRITE_FAILED');
    assert.equal(f.child.lifeline.destroyed, true);
    await assert.rejects(f.transport.send(message), { code: 'AGY_DISCONNECTED' });
    assert.equal(f.child.stdin.writes.length, 2);
  } finally {
    f.close();
  }
});

test('ACP close invalidates pending write callbacks, closes the lifeline once, and suppresses late messages', async () => {
  const f = fixture();
  try {
    const pending = f.transport.send({ id: 1 });
    f.transport.close();
    f.transport.close();
    f.child.stdin.callbacks.shift()!();
    await assert.rejects(pending, { code: 'OUTCOME_UNKNOWN' });
    await assert.rejects(f.transport.send({ id: 2 }), { code: 'AGY_DISCONNECTED' });
    f.child.stdout.write('{}\n');
    assert.deepEqual(f.messages, []);
    assert.deepEqual(f.errors, []);
    assert.equal(f.child.stdin.endCalls, 1);
    assert.equal(f.child.lifeline.destroyed, true);
    assert.deepEqual(f.child.signals, ['SIGTERM']);
    assert.equal(f.child.stdin.writes.length, 1);
    assert.equal(f.spawns, 1);
  } finally {
    f.close();
  }
});

test('ACP close escalates a stuck child and clears the kill timer after exit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stuck = fixture();
  const exited = fixture();
  try {
    stuck.transport.close();
    exited.transport.close();
    exited.child.finish();
    t.mock.timers.tick(2000);
    assert.deepEqual(stuck.child.signals, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual(exited.child.signals, ['SIGTERM']);
  } finally {
    stuck.close();
    exited.close();
    t.mock.timers.reset();
  }
});
