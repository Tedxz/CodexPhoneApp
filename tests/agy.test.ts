import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgyAdapter } from '../server/agy.js';
import { CodexError } from '../server/codex.js';
import type { AcpTransport } from '../server/acp.js';
import type { GatewayEvent } from '../shared/protocol.js';

type Message = Record<string, any>;
const configOptions = () => [
  {
    id: 'model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-test',
    options: [
      { value: 'gemini-test', name: 'Gemini test' },
      { value: 'gemini-other', name: 'Gemini other' },
    ],
  },
  {
    id: 'thought_level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    id: 'mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
    ],
  },
];
class FakeAcp extends EventEmitter implements AcpTransport {
  sent: Message[] = [];
  closed = false;
  options = configOptions();
  history: Message[] = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '历史问题' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '历史回复' } },
  ];
  holdLoad = false;
  handler?: (message: Message) => boolean;
  async send(value: unknown): Promise<void> {
    if (this.closed) throw new Error('closed');
    const message = JSON.parse(JSON.stringify(value)) as Message;
    this.sent.push(message);
    if (this.handler?.(message)) return;
    queueMicrotask(() => {
      if (message.method === 'initialize')
        this.reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          agentInfo: { version: '1.5.26' },
        });
      if (message.method === 'session/list')
        this.reply(message.id, {
          sessions: [
            {
              sessionId: 'saved',
              cwd: '/project',
              title: '保存的会话',
              updatedAt: '2026-12-08T10:00:00Z',
            },
          ],
        });
      if (message.method === 'session/new')
        this.reply(message.id, { sessionId: 'created', configOptions: this.options });
      if (message.method === 'session/load' && !this.holdLoad) {
        for (const update of this.history) this.update(message.params.sessionId, update);
        this.reply(message.id, { configOptions: this.options });
      }
      if (message.method === 'session/set_config_option') {
        this.options = this.options.map((o) =>
          o.id === message.params.configId ? { ...o, currentValue: message.params.value } : o,
        );
        this.reply(message.id, { configOptions: this.options });
      }
    });
  }
  reply(id: string | number, result: unknown): void {
    this.emit('message', { jsonrpc: '2.0', id, result });
  }
  fail(id: string | number, code: number, message: string): void {
    this.emit('message', { jsonrpc: '2.0', id, error: { code, message } });
  }
  update(sessionId: string, update: Message): void {
    this.emit('message', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    });
  }
  request(id: number, method: string, params: Message): void {
    this.emit('message', { jsonrpc: '2.0', id, method, params });
  }
  close(): void {
    this.closed = true;
  }
  methods(method: string): Message[] {
    return this.sent.filter((m) => m.method === method);
  }
}
function fixture(
  t: test.TestContext,
  extra: Partial<ConstructorParameters<typeof AgyAdapter>[0]> = {},
) {
  const transport = new FakeAcp();
  const adapter = new AgyAdapter({
    command: 'agy',
    transportFactory: () => transport,
    reconnectDelayMs: 100_000,
    ...extra,
  });
  const events: GatewayEvent[] = [];
  adapter.on('event', (event) => events.push(event));
  t.after(() => adapter.close());
  return { adapter, transport, events };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('agy handshake and catalog preserve provider identity without inventing shared ownership or quota', async (t) => {
  const { adapter } = fixture(t);
  const list = await adapter.listThreads();
  assert.equal(adapter.connection.serverVersion, '1.5.26');
  assert.equal(adapter.connection.sharedBackend, false);
  assert.equal(adapter.capabilities.images, true);
  assert.equal(list.data[0].source, 'antigravity');
  assert.equal(list.data[0].cwd, '/project');
  assert.equal((await adapter.listWorkspaces())[0].visibilityThreads?.length, 1);
  assert.equal((await adapter.rateLimits()).status, 'unavailable');
  assert.equal((await adapter.permissionOptions('saved')).status, 'unavailable');
});

test('agy simultaneous snapshot and subscribe share load; replay never sends notifications', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.listThreads();
  const [snapshot, editable] = await Promise.all([
    adapter.snapshot('saved'),
    adapter.subscribe('saved'),
  ]);
  assert.equal(transport.methods('session/load').length, 1);
  assert.equal(snapshot.items.length, 2);
  assert.equal(editable.readOnly, false);
  assert.equal(events.filter((e) => e.type === 'item.updated').length, 0);
  assert.deepEqual(editable.settings, { model: 'gemini-test', effort: 'high', mode: 'default' });
});

test('agy idle refresh rereads external changes and invalidates old history cursors', async (t) => {
  const { adapter, transport } = fixture(t);
  transport.history = Array.from({ length: 100 }, (_, n) => ({
    sessionUpdate: n % 2 ? 'agent_message_chunk' : 'user_message_chunk',
    content: { type: 'text', text: `old ${n}` },
  }));
  const first = await adapter.subscribe('saved');
  assert.equal(first.items.length, 80);
  assert.ok(first.nextCursor);
  assert.equal((await adapter.snapshot('saved', first.nextCursor!)).items.length, 20);
  transport.history = [
    ...transport.history,
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'new external message' },
    },
  ];
  const refreshed = await adapter.snapshot('saved');
  assert.equal(refreshed.items.at(-1)?.text, 'new external message');
  await assert.rejects(adapter.snapshot('saved', first.nextCursor!), { code: 'INVALID_CURSOR' });
});

test('agy waits for its prompt reply and never acknowledges unrelated idle output or pipe flush', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  let accepted = false;
  const sent = adapter.send({ threadId: 'created', text: 'new prompt' }).then((v) => {
    accepted = true;
    return v;
  });
  await tick();
  assert.equal(accepted, false);
  const pending = (await adapter.snapshot('created')).items[0];
  assert.equal(pending.role, undefined);
  assert.notEqual(pending.type, 'userMessage');
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'answer' },
  });
  await tick();
  assert.equal(accepted, false);
  const snapshot = await adapter.snapshot('created');
  assert.deepEqual(
    snapshot.items.map((i) => i.role),
    [undefined, 'assistant'],
  );
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 0);
  transport.reply(transport.methods('session/prompt')[0].id, {
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
  });
  const result = (await sent) as { turnId: string };
  assert.ok(result.turnId);
  const confirmed = events.find((e) => e.type === 'item.updated' && e.item.role === 'user');
  assert.equal(confirmed?.type === 'item.updated' && confirmed.item.id, pending.id);
  await tick();
  const metadata = events.filter((e) => e.type === 'thread.metadata.updated').at(-1);
  assert.equal(
    metadata?.type === 'thread.metadata.updated' && metadata.metadata.tokenUsage?.last?.totalTokens,
    12,
  );
  assert.ok(events.some((e) => e.type === 'turn.completed' && e.status === 'completed'));
});

test('agy rejects a refused prompt without a falsely accepted history item', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const sent = adapter.send({ threadId: 'created', text: 'rejected' });
  await tick();
  transport.fail(transport.methods('session/prompt')[0].id, -32602, 'invalid input');
  await assert.rejects(sent, { code: 'AGY_-32602' });
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 0);
});

test('agy preserves a confirmed user message when the corresponding prompt later fails', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const sent = adapter.send({ threadId: 'created', text: 'accepted before execution failed' });
  await tick();
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'accepted before execution failed' },
  });
  const { turnId } = (await sent) as { turnId: string };
  const confirmed = events.find((e) => e.type === 'item.updated' && e.item.role === 'user');
  assert.ok(confirmed?.type === 'item.updated');
  transport.fail(transport.methods('session/prompt')[0].id, -32603, 'execution failed');
  await tick();
  const userUpdates = events.filter(
    (e) => e.type === 'item.updated' && e.item.id === confirmed.item.id,
  );
  const lastUserUpdate = userUpdates.at(-1);
  assert.equal(lastUserUpdate?.type === 'item.updated' && lastUserUpdate.item.role, 'user');
  const failed = events.find((e) => e.type === 'item.updated' && e.item.status === 'failed');
  assert.ok(failed?.type === 'item.updated');
  assert.notEqual(failed.item.id, confirmed.item.id);
  assert.equal(failed.item.turnId, turnId);
  assert.match(failed.item.text, /本轮执行失败.*请核对结果/);
});

test('agy treats a failed write without a close event as unknown and forces history reconciliation', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.handler = (message) => {
    if (message.method === 'session/prompt')
      throw new CodexError('OUTCOME_UNKNOWN', 'partial write');
    return false;
  };
  await assert.rejects(adapter.send({ threadId: 'created', text: 'possibly delivered' }), {
    code: 'OUTCOME_UNKNOWN',
  });
  await tick();
  assert.equal(transport.closed, true);
  assert.equal(adapter.connection.connected, false);
  assert.equal(adapter.connection.errorCode, 'OUTCOME_UNKNOWN');
  assert.equal(transport.methods('session/prompt').length, 1);
  assert.equal(
    events.filter(
      (e) => e.type === 'item.updated' && (e.item.role === 'user' || e.item.status === 'failed'),
    ).length,
    0,
  );
  const placeholder = events.find((e) => e.type === 'item.updated');
  assert.ok(placeholder?.type === 'item.updated');
  assert.equal(placeholder.item.status, 'pending');
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 0);
});

test('agy never joins different or missing echo message IDs into a prompt acknowledgement', async (t) => {
  for (const ids of [
    ['one', 'two'],
    [undefined, undefined],
  ]) {
    const { adapter, transport, events } = fixture(t);
    await adapter.createThread({ cwd: '/project' });
    let accepted = false;
    const sent = adapter.send({ threadId: 'created', text: 'new message' }).then(() => {
      accepted = true;
    });
    await tick();
    for (const [n, text] of ['new ', 'message'].entries())
      transport.update('created', {
        sessionUpdate: 'user_message_chunk',
        ...(ids[n] ? { messageId: ids[n] } : {}),
        content: { type: 'text', text },
      });
    await tick();
    assert.equal(accepted, false);
    assert.equal(
      events.filter(
        (e) => e.type === 'item.updated' && e.item.role === 'user' && e.item.text === 'new message',
      ).length,
      0,
    );
    transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
    await sent;
    assert.equal(accepted, true);
  }
});

test('agy text echo cannot acknowledge a prompt containing images', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-echo-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = join(directory, 'test.png');
  await writeFile(
    image,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGdUAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  let accepted = false;
  const sent = adapter
    .send({ threadId: 'created', text: 'describe image', imagePaths: [image] })
    .then(() => {
      accepted = true;
    });
  while (!transport.methods('session/prompt').length) await tick();
  assert.equal(transport.methods('session/prompt')[0].params.prompt[1].type, 'image');
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'image-message',
    content: { type: 'text', text: 'describe image' },
  });
  await tick();
  assert.equal(accepted, false);
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 0);
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await sent;
  assert.equal(accepted, true);
});

test('agy steering is confirmed only by its own full echo or reply, never an older stream', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const first = adapter.send({ threadId: 'created', text: 'first' });
  await tick();
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'first' },
  });
  const { turnId } = (await first) as { turnId: string };
  let accepted = false;
  const steering = adapter
    .send({ threadId: 'created', text: 'second', expectedTurnId: turnId })
    .then((v) => {
      accepted = true;
      return v;
    });
  await tick();
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'older output' },
  });
  await tick();
  assert.equal(accepted, false);
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'steering-message',
    content: { type: 'text', text: 'sec' },
  });
  await tick();
  assert.equal(accepted, false);
  transport.update('created', {
    sessionUpdate: 'user_message_chunk',
    messageId: 'steering-message',
    content: { type: 'text', text: 'ond' },
  });
  await steering;
  assert.equal(
    events.filter(
      (e) => e.type === 'item.updated' && e.item.role === 'user' && e.item.text === 'second',
    ).length,
    1,
  );
});

test('agy unknown prompt outcome blocks retry and only its own late reply confirms delivery', async (t) => {
  const { adapter, transport, events } = fixture(t, { requestTimeoutMs: 20 });
  await adapter.createThread({ cwd: '/project' });
  const sent = adapter.send({ threadId: 'created', text: 'uncertain' });
  const assertion = assert.rejects(sent, { code: 'OUTCOME_UNKNOWN' });
  await delay(30);
  await assertion;
  await assert.rejects(adapter.send({ threadId: 'created', text: 'uncertain' }), {
    code: 'OUTCOME_UNKNOWN',
  });
  assert.equal(transport.methods('session/prompt').length, 1);
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 0);
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'late response' },
  });
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 0);
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 1);
});

test('agy disconnect expires approvals and rejects pending mutations without replay', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const sent = adapter.send({ threadId: 'created', text: 'pending' });
  await tick();
  const assertion = assert.rejects(sent, { code: 'OUTCOME_UNKNOWN' });
  transport.emit('close', new Error('network down'));
  await assertion;
  transport.update('created', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'stale' },
  });
  assert.equal(adapter.connection.connected, false);
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role).length, 0);
  assert.equal(transport.methods('session/prompt').length, 1);
});

test('agy single-use approvals preserve original command details and never upgrade to always allow', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.update('created', {
    sessionUpdate: 'tool_call',
    toolCallId: 'tool',
    title: 'Run a command',
    kind: 'execute',
    rawInput: { CommandLine: 'printf OK' },
  });
  transport.request(42, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool' },
    options: [
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'once', kind: 'allow_once' },
      { optionId: 'no', kind: 'reject_once' },
    ],
  });
  // Keep the session active so snapshot does not intentionally reload history.
  const request = (await adapter.snapshot('created')).pendingRequests[0];
  assert.match(request.detail, /printf OK/);
  await adapter.respond(request.id, { decision: 'accept' });
  assert.deepEqual(transport.sent.find((m) => m.id === 42 && m.result)?.result, {
    outcome: { outcome: 'selected', optionId: 'once' },
  });
  await assert.rejects(adapter.respond(request.id, { decision: 'accept' }), {
    code: 'REQUEST_EXPIRED',
  });
  transport.request(43, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool', title: 'Permission' },
    options: [{ optionId: 'always', kind: 'allow_always' }],
  });
  const second = (await adapter.snapshot('created')).pendingRequests[0];
  assert.deepEqual(second.decisions, ['cancel']);
  await assert.rejects(adapter.respond(second.id, { decision: 'accept' }), {
    code: 'INVALID_ANSWER',
  });
});

test('agy forms validate typed answers, reject unsupported schemas, and support cancellation', async (t) => {
  const { adapter, transport } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.request(44, 'elicitation/create', {
    sessionId: 'created',
    mode: 'form',
    message: 'Choose',
    requestedSchema: {
      type: 'object',
      properties: {
        color: { type: 'string', enum: ['purple', 'green'] },
        count: { type: 'integer', minimum: 1, maximum: 3 },
      },
      required: ['color', 'count'],
    },
  });
  const request = (await adapter.snapshot('created')).pendingRequests[0];
  assert.equal(request.kind, 'userInput');
  await assert.rejects(
    adapter.respond(request.id, { answers: { color: ['blue'], count: ['2'] } }),
    { code: 'INVALID_ANSWER' },
  );
  await adapter.respond(request.id, { answers: { color: ['purple'], count: ['2'] } });
  assert.deepEqual(transport.sent.find((m) => m.id === 44 && m.result)?.result, {
    action: 'accept',
    content: { color: 'purple', count: 2 },
  });
  transport.request(45, 'elicitation/create', {
    sessionId: 'created',
    mode: 'form',
    message: 'Unsupported',
    requestedSchema: { type: 'object', properties: { nested: { type: 'object' } } },
  });
  const unsupported = (await adapter.snapshot('created')).pendingRequests[0];
  assert.equal(unsupported.kind, 'unsupported');
  await assert.rejects(adapter.respond(unsupported.id, { decision: 'accept' }), {
    code: 'INVALID_ANSWER',
  });
  await adapter.respond(unsupported.id, { decision: 'cancel' });
  assert.deepEqual(transport.sent.find((m) => m.id === 45 && m.result)?.result, {
    action: 'cancel',
  });
});

test('agy tools keep command and diff details when later updates only change status', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  transport.update('created', {
    sessionUpdate: 'tool_call',
    toolCallId: 'tool',
    title: 'Execute',
    kind: 'execute',
    rawInput: { CommandLine: 'printf OK' },
  });
  transport.update('created', {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool',
    status: 'completed',
    rawOutput: { output: 'OK', exit_code: 0 },
  });
  const event = events.filter((e) => e.type === 'item.updated').at(-1);
  assert.equal(event?.type === 'item.updated' && event.item.type, 'commandExecution');
  assert.match(event?.type === 'item.updated' ? event.item.text : '', /printf OK/);
  assert.match(event?.type === 'item.updated' ? event.item.text : '', /exit_code/);
});

test('agy honors real thought_level choices and returns created session on unsupported requested settings', async (t) => {
  const { adapter, transport } = fixture(t);
  const created = await adapter.createThread({ cwd: '/project', effort: 'low', mode: 'plan' });
  assert.equal(created.settings?.effort, 'low');
  assert.equal(created.settings?.mode, 'plan');
  assert.deepEqual(
    transport.methods('session/set_config_option').map((m) => m.params.configId),
    ['thought_level', 'mode'],
  );
  assert.deepEqual((await adapter.models())[0].efforts, ['low', 'high']);
  const invalid = await adapter.createThread({ cwd: '/project', model: 'unavailable' });
  assert.equal(invalid.thread.id, 'created');
  assert.match(invalid.warning ?? '', /会话已创建/);
  assert.equal(invalid.settings?.model, 'gemini-test');
});

test('agy model discovery coalesces cold reads and refreshes after a connection generation changes', async (t) => {
  let reads = 0;
  const { adapter } = fixture(t, {
    loadModels: async () => {
      reads++;
      await tick();
      return [{ id: 'gemini-test', label: 'Gemini test', efforts: ['high'] }];
    },
  });
  await adapter.connect();
  await Promise.all([adapter.models(), adapter.models()]);
  await adapter.models();
  assert.equal(reads, 1);
  adapter.close();
  await adapter.models();
  assert.equal(reads, 2);
});

test('agy timed out replay tears down the connection and ignores late historical chunks', async (t) => {
  const { adapter, transport, events } = fixture(t, { requestTimeoutMs: 20 });
  transport.holdLoad = true;
  const pending = adapter.subscribe('saved');
  const assertion = assert.rejects(pending, { code: 'TIMEOUT' });
  await delay(35);
  await assertion;
  assert.equal(transport.closed, true);
  transport.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'late replay' },
  });
  assert.equal(events.filter((e) => e.type === 'item.updated').length, 0);
});

test('agy pending approvals immediately release send as uncertain so legacy clients can respond', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const sent = adapter.send({ threadId: 'created', text: 'needs permission' });
  await tick();
  transport.request(61, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool', title: 'Run printf', rawInput: { CommandLine: 'printf OK' } },
    options: [{ optionId: 'once', kind: 'allow_once' }],
  });
  await assert.rejects(sent, { code: 'OUTCOME_UNKNOWN' });
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 0);
  await assert.rejects(adapter.send({ threadId: 'created', text: 'needs permission' }), {
    code: 'OUTCOME_UNKNOWN',
  });
  const pending = (await adapter.snapshot('created')).pendingRequests[0];
  await adapter.respond(pending.id, { decision: 'accept' });
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'end_turn' });
  await tick();
  assert.equal(events.filter((e) => e.type === 'item.updated' && e.item.role === 'user').length, 1);
  assert.equal(transport.methods('session/prompt').length, 1);
});

test('agy cancellation answers open permission requests and keeps unknown send unconfirmed until reply', async (t) => {
  const { adapter, transport, events } = fixture(t);
  await adapter.createThread({ cwd: '/project' });
  const sent = adapter.send({ threadId: 'created', text: 'cancelled prompt' });
  await tick();
  transport.request(62, 'session/request_permission', {
    sessionId: 'created',
    toolCall: { toolCallId: 'tool', title: 'Run' },
    options: [{ optionId: 'yes', kind: 'allow_once' }],
  });
  await assert.rejects(sent, { code: 'OUTCOME_UNKNOWN' });
  const snapshot = await adapter.snapshot('created');
  await adapter.interrupt('created', snapshot.thread.activeTurnId!);
  assert.deepEqual(transport.sent.find((m) => m.id === 62 && m.result)?.result, {
    outcome: { outcome: 'cancelled' },
  });
  assert.equal(transport.methods('session/cancel').length, 1);
  transport.reply(transport.methods('session/prompt')[0].id, { stopReason: 'cancelled' });
  await tick();
  assert.ok(events.some((e) => e.type === 'turn.completed' && e.status === 'interrupted'));
});

test('agy a replaced connection cannot receive historical replay from its predecessor', async (t) => {
  const first = new FakeAcp(),
    second = new FakeAcp();
  first.holdLoad = true;
  let count = 0;
  const adapter = new AgyAdapter({
    command: 'agy',
    transportFactory: () => (++count === 1 ? first : second),
    reconnectDelayMs: 100_000,
  });
  t.after(() => adapter.close());
  const old = adapter.subscribe('saved');
  await tick();
  first.emit('close', new Error('lost'));
  const assertion = assert.rejects(old, { code: 'DISCONNECTED' });
  const fresh = await adapter.subscribe('saved');
  await assertion;
  assert.equal(fresh.items.length, 2);
  first.update('saved', {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'STALE' },
  });
  const again = await adapter.snapshot('saved');
  assert.equal(
    again.items.some((i) => i.text.includes('STALE')),
    false,
  );
});
