import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HostAcpTransport } from '../server/node-host-transport.js';

const exec = promisify(execFile);
const platform = `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
const binary = resolve(
  process.env.CODEX_PHONE_NODE_HOST_TEST_BINARY ??
    `node-host/dist/codex-phone-node-host-${platform}`,
);
const skip =
  !process.env.CODEX_PHONE_NODE_HOST_TEST_BINARY && !existsSync(binary)
    ? 'Build the native Node Host first with npm run host:build, or set CODEX_PHONE_NODE_HOST_TEST_BINARY'
    : false;

async function until(check: () => boolean, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for isolated Node Host');
    await delay(10);
  }
}

/** Uses a real compiled Go daemon and its Unix socket, but only a fake ACP child.
 * The SSH spawner is replaced with the local bridge: no network, accounts, native
 * conversations, terminal configuration or real backend processes are touched. */
test(
  'real Node Host preserves active ACP across bridge loss, replays once and drains before restart',
  { skip, timeout: 15_000 },
  async () => {
    // Unix socket paths must remain short, including on macOS's long TMPDIR.
    const base = process.platform === 'darwin' ? '/private/tmp' : realpathSync(tmpdir());
    const root = mkdtempSync(join(base, 'phone-host-it-'));
    chmodSync(root, 0o700);
    const stateDir = join(root, 'state');
    const log = join(root, 'requests.jsonl');
    const script = join(root, 'fake-acp.cjs');
    writeFileSync(
      script,
      `const fs = require('node:fs');
const rl = require('node:readline').createInterface({input: process.stdin});
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let prompt;
rl.on('line', (line) => {
  const message = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(message) + '\\n');
  if (message.method === 'initialize') {
    send({id: message.id, result: {protocolVersion: 1, agentInfo: {version: 'test'}}});
  } else if (message.method === 'session/prompt') {
    prompt = message;
    setTimeout(() => send({method: 'session/update', params: {text: 'buffered while offline'}}), 50);
    setTimeout(() => send({id: 'approval-one', method: 'session/request_permission', params: {options: []}}), 100);
  } else if (message.id === 'approval-one' && !message.method) {
    send({id: prompt.id, result: {stopReason: 'end_turn'}});
  }
});
`,
    );
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const executable = join(root, 'fake-agy');
    writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}\n`, {
      mode: 0o700,
    });
    const children: ChildProcess[] = [];
    const runDaemon = () => {
      const child = spawn(binary, ['serve', '--state-dir', stateDir], { stdio: 'ignore' });
      children.push(child);
      return child;
    };
    const daemon = runDaemon();
    const independent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    children.push(independent);
    const bridges: ChildProcess[] = [];
    const frames: any[] = [];
    const errors: { code: string }[] = [];
    let transport: HostAcpTransport | undefined;
    const health = async () =>
      JSON.parse((await exec(binary, ['health', '--state-dir', stateDir])).stdout);
    try {
      await until(() => existsSync(join(stateDir, 'host.sock')));
      assert.equal((await health()).version, '1.0.1');
      transport = new HostAcpTransport({
        config: {
          id: 'isolated-test',
          name: 'Isolated test',
          backend: 'agy',
          sshHost: 'unused-test-alias',
          agy: { executable, cwd: root },
          projects: [],
        },
        installation: { stateDir, executable: binary, version: '1.0.1', protocol: 1 },
        reconnectDelayMs: 250,
        reconnectTimeoutMs: 3000,
        spawn() {
          const child = spawn(binary, ['connect', '--state-dir', stateDir], {
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          bridges.push(child);
          children.push(child);
          return child;
        },
      });
      transport.on('message', (message) => frames.push(message));
      transport.on('close', (error) => errors.push(error));
      await transport.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });
      await until(() => frames.some((message) => message.id === 1));
      await transport.send({
        id: 2,
        method: 'session/prompt',
        params: { sessionId: 'isolated-test-session', prompt: [] },
      });
      await until(() => readFileSync(log, 'utf8').includes('session/prompt'));
      bridges[0].kill('SIGKILL');
      await until(() => transport!.state.stage === 'reconnecting');
      assert.equal((await health()).busy, true, 'ACP request survives bridge loss');
      await assert.rejects(exec(binary, ['prepare-update', '--state-dir', stateDir]), (error) => {
        assert.match(String((error as { stderr?: unknown }).stderr), /HOST_BUSY/);
        return true;
      });
      await until(() => frames.some((message) => message.id === 'approval-one'));
      assert.equal(bridges.length, 2);
      assert.equal(frames.filter((message) => message.id === 'approval-one').length, 1);
      assert.equal(
        frames.filter((message) => message.params?.text === 'buffered while offline').length,
        1,
      );
      await transport.send({
        id: 'approval-one',
        result: { outcome: { outcome: 'selected', optionId: 'once' } },
      });
      await until(() => frames.some((message) => message.id === 2));
      const requests = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(requests.filter((message) => message.method === 'session/prompt').length, 1);
      assert.equal(requests.filter((message) => message.id === 'approval-one').length, 1);
      assert.equal((await health()).busy, false);
      await exec(binary, ['prepare-update', '--state-dir', stateDir]);
      await transport.send({
        id: 3,
        method: 'session/prompt',
        params: { sessionId: 'isolated-test-session', prompt: [] },
      });
      await until(() => errors.length === 1);
      assert.equal(errors[0].code, 'HOST_DRAINING');
      assert.equal(readFileSync(log, 'utf8').includes('"id":3'), false);
      daemon.kill('SIGTERM');
      await until(() => daemon.exitCode !== null || daemon.signalCode !== null);
      process.kill(independent.pid!, 0);
      assert.equal(independent.exitCode, null, 'independent process survives Host shutdown');
      runDaemon();
      await until(() => existsSync(join(stateDir, 'host.sock')));
      assert.equal((await health()).draining, true, 'replacement starts with the drain flag');
      await exec(binary, ['cancel-update', '--state-dir', stateDir]);
      assert.equal((await health()).draining, false);
    } finally {
      transport?.close();
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await until(
        () => children.every((child) => child.exitCode !== null || child.signalCode !== null),
        3000,
      ).catch(() => {
        for (const child of children)
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
      rmSync(root, { recursive: true, force: true });
    }
  },
);
