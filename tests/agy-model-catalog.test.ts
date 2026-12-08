import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import type { SshAgyTargetConfig } from '../server/config.js';
import { agyLaunchOptions, loadAgyModels, parseAgyModels } from '../server/targets.js';

const config: SshAgyTargetConfig = {
  id: 'agy',
  name: 'agy',
  backend: 'agy',
  sshHost: 'remote-alias',
  agy: { executable: '/remote/.local/bin/agy', cwd: '/remote/workspace' },
  projects: [],
};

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

test('agy models merges effort suffixes only when the label explicitly agrees', () => {
  assert.deepEqual(
    parseAgyModels(
      [
        'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
        'gemini-pro-orchestrator\tOrchestrator (Carbon)',
        'unrelated-high\tUnrelated (Medium)',
        'name-low\tModel Without Effort Label',
      ].join('\n'),
    ),
    [
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high', 'xhigh'] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low'] },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
      { id: 'unrelated-high', label: 'Unrelated (Medium)', efforts: [] },
      { id: 'name-low', label: 'Model Without Effort Label', efforts: [] },
    ],
  );
  assert.deepEqual(parseAgyModels('Fetching models...\nmalformed\t\nbad\tname\textra\n'), []);
});

test('agy model loader executes only the read-only models command and drains complete UTF-8 output', async () => {
  const child = new Child();
  const pending = loadAgyModels(config, {
    spawn(command, args) {
      assert.equal(command, 'ssh');
      assert.equal(args.at(-2), config.sshHost);
      assert.equal(args.at(-1), "cd '/remote/workspace' && exec '/remote/.local/bin/agy' models");
      assert.ok(args.includes('BatchMode=yes'));
      assert.ok(args.includes('StrictHostKeyChecking=yes'));
      assert.ok(args.includes('ClearAllForwardings=yes'));
      return child as unknown as ChildProcess;
    },
  });
  const output = Buffer.from('gemini-test-high\t测试模型 (High)\n');
  child.stderr.write('diagnostic: secret-not-forwarded');
  child.stdout.write(output.subarray(0, 21));
  // A process may exit before its final stdout bytes have drained.
  child.emit('exit', 0);
  child.stdout.write(output.subarray(21));
  child.emit('close', 0);
  assert.deepEqual(await pending, [{ id: 'gemini-test', label: '测试模型', efforts: ['high'] }]);
  assert.equal(child.kills, 0);
  const options = agyLaunchOptions(
    config,
    async () => true,
    async () => [],
  );
  assert.deepEqual(await options.loadModels!(), []);
});

test('agy model loader bounds output and fails without exposing remote diagnostics', async () => {
  const large = new Child();
  const oversized = loadAgyModels(config, { spawn: () => large as unknown as ChildProcess });
  large.stdout.write(Buffer.alloc(512 * 1024 + 1, 65));
  await assert.rejects(oversized, /超过接收限制/);
  assert.equal(large.kills, 1);
  const denied = new Child();
  const failure = loadAgyModels(config, { spawn: () => denied as unknown as ChildProcess });
  denied.stderr.write('secret-token diagnostic');
  denied.emit('close', 255);
  await assert.rejects(failure, (error: Error) => {
    assert.match(error.message, /读取失败/);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
});

test('agy model loader stops with the target and rejects empty successful output', async () => {
  const controller = new AbortController();
  const child = new Child();
  const pending = loadAgyModels(config, {
    signal: controller.signal,
    spawn: () => child as unknown as ChildProcess,
  });
  controller.abort();
  await assert.rejects(pending, /已关闭/);
  assert.equal(child.kills, 1);
  child.emit('close', 0);
  await assert.rejects(
    loadAgyModels(config, {
      signal: controller.signal,
      spawn() {
        throw new Error('must not spawn');
      },
    }),
    /已关闭/,
  );
  const empty = new Child();
  const missing = loadAgyModels(config, { spawn: () => empty as unknown as ChildProcess });
  empty.emit('close', 0);
  await assert.rejects(missing, /未返回可识别/);
});
