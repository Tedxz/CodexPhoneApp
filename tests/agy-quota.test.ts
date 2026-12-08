import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import type { SshAgyTargetConfig } from '../server/config.js';
import { associateAgyQuota, loadAgyRateLimits, parseAgyUsage } from '../server/agy-quota.js';

const now = Date.parse('2026-12-08T12:00:00Z');
const future = '2026-12-13T14:15:27Z';
const config: SshAgyTargetConfig = {
  id: 'agy',
  name: 'Antigravity',
  backend: 'agy',
  sshHost: 'remote-alias',
  agy: { executable: '/remote/.local/bin/agy', cwd: '/remote/project' },
  projects: [],
};
const quota = (overrides: Record<string, unknown> = {}) => ({
  id: 'gemini-weekly',
  window: 'weekly',
  name: 'Weekly Limit Remaining',
  remaining_fraction: 0.375,
  reset_time: future,
  ...overrides,
});
function usage(buckets: unknown[] = [quota()], name = 'Gemini Models'): string {
  return JSON.stringify({
    status: 'SUCCESS',
    conversation_id: 'must-not-escape',
    response: 'private diagnostic',
    usage: { total_tokens: 500 },
    resetCredits: { availableCount: 999 },
    command: { name: 'usage', data: { groups: [{ name, buckets }] } },
  });
}
class Child extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills = 0;
  kill() {
    this.kills++;
    return true;
  }
}
const asProcess = (child: Child) => child as unknown as ChildProcess;

test('agy quota reads explicit weekly percentages and never exposes other usage or account fields', () => {
  const value = parseAgyUsage(
    usage([quota(), quota({ id: 'gemini-5h', window: '5h', remaining_fraction: 0.01 })]),
    now,
  );
  assert.deepEqual(value, {
    status: 'ready',
    updatedAt: now,
    buckets: [
      {
        id: 'gemini-weekly',
        label: 'Gemini Models',
        weekly: {
          remainingPercent: 37.5,
          resetsAt: Date.parse(future),
        },
      },
    ],
  });
  assert.doesNotMatch(
    JSON.stringify(value),
    /must-not-escape|diagnostic|total_tokens|resetCredits/,
  );
  assert.equal(
    parseAgyUsage(usage([quota({ remaining_fraction: 0 })]), now).buckets[0].weekly
      ?.remainingPercent,
    0,
  );
});

test('agy quota rejects malformed envelopes and never derives a weekly value from missing or invalid data', () => {
  for (const value of [
    '',
    'private-token invalid json',
    '{}',
    '[]',
    JSON.stringify({
      status: 'ERROR',
      response: 'private-token',
      command: { name: 'usage', data: { groups: [] } },
    }),
    JSON.stringify({ status: 'SUCCESS', command: { name: 'models', data: { groups: [] } } }),
  ]) {
    assert.throws(
      () => parseAgyUsage(value, now),
      (error: Error) => {
        assert.doesNotMatch(error.message, /private-token/);
        return true;
      },
    );
  }
  for (const overrides of [
    { remaining_fraction: undefined },
    { remaining_fraction: null },
    { remaining_fraction: '0.5' },
    { remaining_fraction: -0.1 },
    { remaining_fraction: 1.1 },
    { remaining_fraction: Infinity },
    { window: undefined },
    { window: '5h' },
    { window: 'monthly' },
    { id: 'bad\nname' },
  ]) {
    const result = parseAgyUsage(usage([quota(overrides)]), now);
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.buckets, []);
    assert.equal(result.updatedAt, undefined);
  }
  assert.equal(parseAgyUsage(usage([]), now).status, 'unavailable');
  assert.throws(() => parseAgyUsage(' '.repeat(512 * 1024 + 1)), /超过接收限制/);
});

test('agy reset time omits epoch sentinels and malformed dates but keeps valid expired and offset times', () => {
  for (const reset_time of [
    '1970-01-01T00:00:00Z',
    '1970-01-01T08:00:00+08:00',
    'not-a-time',
    '2026-12-13T14:15:27',
    '2026-02-30T12:00:00Z',
    '2026-13-01T12:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T12:00:00+24:00',
    0,
    null,
  ]) {
    const result = parseAgyUsage(usage([quota({ reset_time })]), now);
    assert.equal(result.buckets[0].weekly?.remainingPercent, 37.5);
    assert.equal(result.buckets[0].weekly?.resetsAt, undefined);
  }
  for (const reset_time of [
    '2026-12-01T12:00:00Z',
    '2026-12-13T22:15:27+08:00',
    '2024-02-29T12:00:00.123Z',
  ]) {
    assert.equal(
      parseAgyUsage(usage([quota({ reset_time })]), now).buckets[0].weekly?.resetsAt,
      Date.parse(reset_time),
    );
  }
});

test('agy quota drops conflicting duplicate IDs instead of choosing an arbitrary balance', () => {
  const conflict = parseAgyUsage(
    usage([quota(), quota({ remaining_fraction: 0.8 }), quota()]),
    now,
  );
  assert.equal(conflict.status, 'unavailable');
  assert.deepEqual(conflict.buckets, []);
  assert.equal(parseAgyUsage(usage([quota(), quota()]), now).buckets.length, 1);
});

test('agy quota never exposes reserved legacy fallback IDs to unrelated models', () => {
  const snapshot = parseAgyUsage(
    usage([quota({ id: 'default' }), quota({ id: 'codex' }), quota()]),
    now,
  );
  assert.deepEqual(
    snapshot.buckets.map((bucket) => bucket.id),
    ['gemini-weekly'],
  );
  const mapped = associateAgyQuota(snapshot, [
    { id: 'unknown-model', label: 'Unknown', efforts: [] },
  ]);
  assert.deepEqual(mapped.buckets, snapshot.buckets);
  assert.equal(parseAgyUsage(usage([quota({ id: 'default' })]), now).status, 'unavailable');
});

test('agy quota associates only known model families from the actual catalog without a default fallback', () => {
  const snapshot = parseAgyUsage(
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            { name: 'Gemini Models', buckets: [quota()] },
            {
              name: 'Claude and GPT models',
              buckets: [
                quota({
                  id: '3p-weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                }),
              ],
            },
            {
              name: 'Future Models',
              buckets: [quota({ id: 'future-weekly', remaining_fraction: 0.2 })],
            },
          ],
        },
      },
    }),
    now,
  );
  const ids = [
    'gemini-example',
    'claude-example',
    'gpt-example',
    'unknown-model',
    'gemini-example',
    'gemini-',
    'claude-example\n',
  ];
  const models = ids.map((id) => ({ id, label: id, efforts: [] }));
  const mapped = associateAgyQuota(snapshot, models);
  assert.deepEqual(
    mapped.buckets.filter((b) => b.model).map((b) => [b.model, b.weekly?.remainingPercent]),
    [
      ['gemini-example', 37.5],
      ['claude-example', 100],
      ['gpt-example', 100],
    ],
  );
  assert.deepEqual(
    mapped.buckets.filter((b) => !b.model),
    snapshot.buckets,
  );
  assert.equal(
    mapped.buckets.some((b) => b.id === 'default'),
    false,
  );
  assert.deepEqual(associateAgyQuota(mapped, models), mapped);
  mapped.buckets[0].weekly!.remainingPercent = 0;
  assert.equal(snapshot.buckets[0].weekly?.remainingPercent, 37.5);
  const unknown = parseAgyUsage(usage([quota({ id: 'future-weekly' })]), now);
  assert.equal(
    associateAgyQuota(unknown, models).buckets.some((b) => b.model),
    false,
  );
});

test('agy quota loader executes only safely quoted usage --json and waits for complete UTF-8 stdout', async () => {
  const child = new Child();
  const target = {
    ...config,
    agy: { executable: "/remote/tool's/agy", cwd: "/remote/space dir'$(touch never)" },
  };
  const pending = loadAgyRateLimits(target, {
    spawn(command, args) {
      assert.equal(command, 'ssh');
      assert.equal(args.at(-2), 'remote-alias');
      assert.equal(
        args.at(-1),
        "cd '/remote/space dir'\\''$(touch never)' && exec '/remote/tool'\\''s/agy' usage --json",
      );
      for (const flag of [
        'BatchMode=yes',
        'StrictHostKeyChecking=yes',
        'ClearAllForwardings=yes',
        'ForwardAgent=no',
      ])
        assert.ok(args.includes(flag));
      return asProcess(child);
    },
  });
  const output = Buffer.from(usage([quota()], '测试模型组'));
  const split = output.indexOf(Buffer.from('测试')) + 1;
  child.stderr.write('private-token diagnostic');
  child.stdout.write(output.subarray(0, split));
  child.emit('exit', 0);
  child.stdout.write(output.subarray(split));
  child.emit('close', 0);
  const result = await pending;
  assert.equal(result.status, 'ready');
  assert.equal(result.buckets[0].label, '测试模型组');
  assert.equal(result.buckets[0].weekly?.remainingPercent, 37.5);
  assert.equal(child.kills, 0);
});

test('agy quota loader refuses invalid SSH targets before spawning', async () => {
  for (const target of [
    { ...config, sshHost: '-oProxyCommand=bad' },
    { ...config, agy: { ...config.agy, cwd: '/remote/\ncommand' } },
    { ...config, agy: { ...config.agy, executable: 'agy' } },
    { ...config, agy: { ...config.agy, executable: '/' } },
  ])
    await assert.rejects(
      loadAgyRateLimits(target, {
        spawn() {
          throw new Error('must not spawn');
        },
      }),
      (error: Error) => !error.message.includes('must not spawn'),
    );
});

test('agy quota loader cancels in-flight, pre-aborted, and synchronous-spawn aborts', async () => {
  const controller = new AbortController();
  const child = new Child();
  const pending = loadAgyRateLimits(config, {
    signal: controller.signal,
    spawn: () => asProcess(child),
  });
  controller.abort();
  await assert.rejects(pending, /已取消/);
  assert.equal(child.kills, 1);
  child.stdout.write(usage());
  child.emit('close', 0);
  let spawned = false;
  await assert.rejects(
    loadAgyRateLimits(config, {
      signal: controller.signal,
      spawn() {
        spawned = true;
        return asProcess(new Child());
      },
    }),
    /已取消/,
  );
  assert.equal(spawned, false);
  const race = new AbortController();
  const lateChild = new Child();
  await assert.rejects(
    loadAgyRateLimits(config, {
      signal: race.signal,
      spawn() {
        race.abort();
        return asProcess(lateChild);
      },
    }),
    /已取消/,
  );
  assert.equal(lateChild.kills, 1);
});

test('agy quota loader bounds time and output and hides subprocess failures', async () => {
  const timed = new Child();
  await assert.rejects(
    loadAgyRateLimits(config, { spawn: () => asProcess(timed), timeoutMs: 5 }),
    /超时/,
  );
  assert.equal(timed.kills, 1);
  const large = new Child();
  const oversized = loadAgyRateLimits(config, { spawn: () => asProcess(large) });
  large.stdout.write(Buffer.alloc(512 * 1024 + 1, 65));
  await assert.rejects(oversized, /超过接收限制/);
  assert.equal(large.kills, 1);
  for (const mode of ['exit', 'error', 'stdout', 'malformed']) {
    const failed = new Child();
    const pending = loadAgyRateLimits(config, { spawn: () => asProcess(failed) });
    failed.stderr.write('private-token diagnostic');
    if (mode === 'exit') failed.emit('close', 255);
    if (mode === 'error') failed.emit('error', new Error('private-token spawn failed'));
    if (mode === 'stdout') failed.stdout.emit('error', new Error('private-token read failed'));
    if (mode === 'malformed') {
      failed.stdout.write('private-token');
      failed.emit('close', 0);
    }
    await assert.rejects(pending, (error: Error) => {
      assert.doesNotMatch(error.message, /private-token/);
      assert.equal((error as Error & { code?: string }).code, 'RATE_LIMITS_UNAVAILABLE');
      return true;
    });
  }
  await assert.rejects(
    loadAgyRateLimits(config, {
      spawn() {
        throw new Error('private-token');
      },
    }),
    (error: Error) => !error.message.includes('private-token'),
  );
});
