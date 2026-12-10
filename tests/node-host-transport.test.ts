import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { SshAgyTargetConfig } from '../server/config.js';
import { NodeHostError, type NodeHostInstallation } from '../server/node-host-deploy.js';
import {
  HostAcpTransport,
  type HostAcpTransportOptions,
  type HostTransportState,
} from '../server/node-host-transport.js';

const config: SshAgyTargetConfig = {
  id: 'agy',
  name: 'AGY',
  backend: 'agy',
  sshHost: 'my-node',
  agy: { executable: '/home/test/bin/agy', cwd: '/home/test/My Project' },
  projects: [],
};
const installation: NodeHostInstallation = {
  stateDir: '/var/tmp/codex-phone-node-host-1000',
  executable: '/var/tmp/codex-phone-node-host-1000/current/codex-phone-node-host',
  version: '1.0.0',
  protocol: 1,
};

class Input extends Writable {
  frames: any[] = [];
  holdMessages = false;
  pending: ((error?: Error | null) => void)[] = [];
  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    const frame = JSON.parse(chunk.toString().trim());
    this.frames.push(frame);
    if (this.holdMessages && frame.kind === 'message') this.pending.push(done);
    else done();
  }
}

class FakeProcess extends EventEmitter {
  stdin = new Input();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdio = [this.stdin, this.stdout, this.stderr, new PassThrough()];
  signals: string[] = [];
  kill(signal: string) {
    this.signals.push(signal);
    this.finish();
    return true;
  }
  finish() {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.emit('exit', 0, null);
  }
  output(frame: unknown) {
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }
  hello(epoch = 'host-epoch-1') {
    this.output({
      kind: 'hello',
      protocol: 1,
      version: '1.0.0',
      channel: this.stdin.frames[0].channel,
      epoch,
    });
  }
  message(seq: number, message: unknown) {
    this.output({ kind: 'message', seq, message });
  }
}

async function until(check: () => boolean, timeout = 1000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out');
    await delay(5);
  }
}

function fixture(overrides: Partial<HostAcpTransportOptions> = {}) {
  const children: FakeProcess[] = [];
  const calls: { command: string; args: string[] }[] = [];
  const transport = new HostAcpTransport({
    config,
    installation,
    reconnectDelayMs: 5,
    connectTimeoutMs: 500,
    reconnectTimeoutMs: 500,
    spawn(command, args) {
      calls.push({ command, args });
      const child = new FakeProcess();
      children.push(child);
      return child as unknown as ChildProcess;
    },
    ...overrides,
  });
  const received: unknown[] = [];
  const errors: { code: string; message: string }[] = [];
  const states: HostTransportState[] = [];
  transport.on('message', (message) => received.push(message));
  transport.on('close', (error) => errors.push(error));
  transport.on('state', (state) => states.push(state));
  return {
    transport,
    children,
    received,
    errors,
    states,
    calls,
    async ready(index = 0) {
      await until(() => children.length > index);
      children[index].hello();
      await until(() => transport.state.connected);
      return children[index];
    },
  };
}

test('Host transport waits for hello, preserves ACP frames and only starts an SSH bridge', async () => {
  const f = fixture();
  try {
    const initialize = { id: 1, method: 'initialize', params: { protocolVersion: 1 } };
    const pending = f.transport.send(initialize);
    await until(() => f.children.length === 1);
    assert.equal(f.children[0].stdin.frames.length, 1);
    const child = await f.ready();
    await pending;
    const attach = child.stdin.frames[0];
    assert.match(attach.channel, /^[\da-f-]{36}$/);
    assert.equal(attach.op, 'attach');
    assert.equal(attach.after, 0);
    assert.equal(attach.epoch, undefined);
    assert.equal(attach.executable, config.agy.executable);
    assert.equal(attach.cwd, config.agy.cwd);
    assert.deepEqual(child.stdin.frames[1], { kind: 'message', message: initialize });
    assert.equal(f.calls[0].command, 'ssh');
    assert.ok(f.calls[0].args.includes('StrictHostKeyChecking=yes'));
    assert.match(f.calls[0].args.at(-1)!, / connect --state-dir /);
    assert.doesNotMatch(f.calls[0].args.at(-1)!, /serve|kill|agy acp/);
    const text = Buffer.from(
      `${JSON.stringify({ kind: 'message', seq: 1, message: { id: 1, result: '中文' } })}\n`,
    );
    const split = text.indexOf(Buffer.from('中')) + 1;
    child.stdout.write(text.subarray(0, split));
    child.stdout.write(text.subarray(split));
    assert.deepEqual(f.received, [{ id: 1, result: '中文' }]);
  } finally {
    f.transport.close();
  }
  assert.deepEqual(f.children[0].signals, ['SIGTERM']);
  assert.equal(f.errors.length, 0);
});

test('Host reconnect resumes after the output cursor and never repeats prompts or approvals', async () => {
  const f = fixture();
  try {
    const first = await f.ready();
    const prompt = { id: 1, method: 'session/prompt', params: { prompt: 'hello' } };
    const approval = {
      id: 'approve-1',
      result: { outcome: { outcome: 'selected', optionId: 'once' } },
    };
    await f.transport.send(prompt);
    first.message(1, { id: 'approve-1', method: 'session/request_permission', params: {} });
    await f.transport.send(approval);
    // A partial frame never advances the cursor; a complete replay will be accepted once.
    first.stdout.write('{"kind":"message","seq":2,"message":');
    first.finish();
    assert.equal(f.transport.state.stage, 'reconnecting');
    await assert.rejects(f.transport.send({ id: 2, method: 'session/prompt' }), {
      code: 'BACKEND_UNAVAILABLE',
    });
    const second = await f.ready(1);
    assert.equal(second.stdin.frames[0].channel, first.stdin.frames[0].channel);
    assert.equal(second.stdin.frames[0].epoch, 'host-epoch-1');
    assert.equal(second.stdin.frames[0].after, 1);
    assert.equal(second.stdin.frames.length, 1);
    second.message(1, { id: 'approve-1', method: 'session/request_permission', params: {} });
    second.message(2, { id: 1, result: { stopReason: 'end_turn' } });
    assert.equal(f.received.length, 2);
    assert.equal(f.errors.length, 0);
    assert.deepEqual(
      first.stdin.frames.slice(1).map((frame) => frame.message),
      [prompt, approval],
    );
    assert.equal(second.stdin.frames.length, 1);
  } finally {
    f.transport.close();
  }
});

test('Host reconnect includes the epoch even before the first ACP output', async () => {
  const f = fixture();
  try {
    const first = await f.ready();
    first.finish();
    await until(() => f.children.length === 2);
    assert.equal(f.children[1].stdin.frames[0].after, 0);
    assert.equal(f.children[1].stdin.frames[0].epoch, 'host-epoch-1');
    f.children[1].hello('new-host-epoch');
    assert.equal(f.errors[0]?.code, 'HOST_EPOCH_CHANGED');
    assert.equal(f.transport.state.stage, 'closed');
    await delay(20);
    assert.equal(f.children.length, 2);
  } finally {
    f.transport.close();
  }
});

test('Host output gaps and explicit expiry terminate the transport without replaying input', async () => {
  for (const explicit of [false, true]) {
    const f = fixture();
    try {
      const child = await f.ready();
      await f.transport.send({ id: 1, method: 'session/prompt' });
      if (explicit)
        child.output({ kind: 'error', code: 'EVENT_GAP', message: 'sensitive backend output' });
      else child.message(2, { id: 1, result: {} });
      assert.equal(f.errors[0]?.code, 'EVENT_GAP');
      assert.doesNotMatch(f.errors[0].message, /sensitive/);
      assert.equal(f.received.length, 0);
      await delay(20);
      assert.equal(f.children.length, 1);
    } finally {
      f.transport.close();
    }
  }
});

test('Host write uncertainty rejects pending input once and never opens another bridge', async () => {
  const f = fixture();
  try {
    const child = await f.ready();
    child.stdin.holdMessages = true;
    const send = f.transport.send({ id: 5, method: 'session/prompt' });
    const rejected = assert.rejects(send, { code: 'OUTCOME_UNKNOWN' });
    child.finish();
    await rejected;
    assert.equal(f.errors[0]?.code, 'OUTCOME_UNKNOWN');
    child.stdin.pending[0](new Error('uncertain'));
    await delay(20);
    assert.equal(f.errors.length, 1);
    assert.equal(f.children.length, 1);
  } finally {
    f.transport.close();
  }
});

test('closing while installation is pending aborts and never starts a late child or sends', async () => {
  let finish!: (installation: NodeHostInstallation) => void;
  let signal: AbortSignal | undefined;
  const f = fixture({
    installation: undefined,
    ensure: (abortSignal) => {
      signal = abortSignal;
      return new Promise((resolve) => (finish = resolve));
    },
  });
  const pending = f.transport.send({ id: 1, method: 'initialize' });
  const rejected = assert.rejects(pending, { code: 'AGY_DISCONNECTED' });
  f.transport.close();
  await rejected;
  assert.equal(signal?.aborted, true);
  finish(installation);
  await delay(20);
  assert.equal(f.children.length, 0);
  assert.equal(f.errors.length, 0);
});

test('Host backpressure has a bounded write deadline and discards queued input on close', async () => {
  const f = fixture({ writeTimeoutMs: 20 });
  try {
    const child = await f.ready();
    child.stdin.holdMessages = true;
    const written = f.transport.send({ id: 10, method: 'session/prompt' });
    const rejected = assert.rejects(written, { code: 'OUTCOME_UNKNOWN' });
    await delay(40);
    await rejected;
    assert.equal(child.stdin.destroyed, true);
    assert.equal(f.errors[0]?.code, 'OUTCOME_UNKNOWN');
    assert.equal(f.children.length, 1);
  } finally {
    f.transport.close();
  }
});

test('Host reconnect expires within its bounded deadline and cancels retry timers', async () => {
  const f = fixture({ reconnectTimeoutMs: 35 });
  try {
    const first = await f.ready();
    first.finish();
    await until(() => f.children.length === 2);
    await until(() => f.errors.length === 1);
    assert.equal(f.errors[0].code, 'HOST_RECONNECT_TIMEOUT');
    assert.equal(f.transport.state.stage, 'closed');
    const count = f.children.length;
    await delay(30);
    assert.equal(f.children.length, count);
  } finally {
    f.transport.close();
  }
});

test('Host rejects malformed, oversized and pre-handshake data without exposing it', async () => {
  for (const data of ['[]\n', '{invalid}\n', 'x'.repeat(513)]) {
    const f = fixture({ maxFrameBytes: 512 });
    try {
      await until(() => f.children.length === 1);
      f.children[0].stdout.write(data);
      assert.equal(f.errors.length, 1);
      assert.equal(f.received.length, 0);
    } finally {
      f.transport.close();
    }
  }
  const f = fixture();
  try {
    await until(() => f.children.length === 1);
    f.children[0].message(1, { id: 1, result: {} });
    assert.equal(f.errors[0]?.code, 'HOST_PROTOCOL');
  } finally {
    f.transport.close();
  }
});

test('Host bounds initial waiting input and fails unconfirmed startup without late sends', async () => {
  const f = fixture({ connectTimeoutMs: 30, maxFrameBytes: 512 });
  try {
    await assert.rejects(f.transport.send({ value: 'x'.repeat(512) }), {
      code: 'HOST_FRAME_TOO_LARGE',
    });
    const pending = f.transport.send({ id: 1, method: 'initialize' });
    const rejected = assert.rejects(pending, { code: 'HOST_CONNECT_TIMEOUT' });
    await delay(45);
    await rejected;
    assert.equal(f.errors[0]?.code, 'HOST_CONNECT_TIMEOUT');
    assert.ok(f.children.every((child) => child.stdin.frames.length === 1));
  } finally {
    f.transport.close();
  }
});

test('Host transport preserves specific NodeHostError codes and messages during preparation', async () => {
  const f = fixture({
    installation: undefined,
    ensure: async () => {
      throw new NodeHostError('HOST_LINGER_REQUIRED');
    },
  });
  try {
    await until(() => f.errors.length === 1);
    assert.equal(f.errors[0].code, 'HOST_LINGER_REQUIRED');
    assert.equal(f.transport.state.errorCode, 'HOST_LINGER_REQUIRED');
    assert.match(f.errors[0].message, /linger/i);
  } finally {
    f.transport.close();
  }
});
