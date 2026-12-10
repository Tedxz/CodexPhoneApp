import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ensureNodeHost,
  inspectNodeHost,
  nodeHostSshArgs,
  type NodeHostHealth,
} from '../server/node-host-deploy.js';
import type { CommandSpawner } from '../server/ssh.js';

const target = { sshHost: 'configured-node' };
const machineId = 'a'.repeat(32);
const probe = { platform: 'linux-amd64', uid: 1012, machineId, linger: true, userManager: true };
const health = (version = '1.0.0'): NodeHostHealth => ({
  version,
  protocol: 1,
  providers: ['agy'],
  capabilities: ['acp.resume', 'codex.diagnostics'],
  epoch: 'epoch-test',
  activeRequests: 0,
  attachedChannels: 0,
  channels: 0,
  busy: false,
  draining: false,
});
class FakeProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  kill() {
    this.killed = true;
    this.emit('close', 1);
    return true;
  }
}
function fixture(version = '1.0.0', bytes: Buffer = Buffer.from('test host artifact')) {
  const dir = mkdtempSync(join(tmpdir(), 'phone-host-deploy-'));
  writeFileSync(join(dir, 'host-linux-amd64'), bytes);
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      version,
      protocol: 1,
      artifacts: [
        {
          platform: 'linux-amd64',
          filename: 'host-linux-amd64',
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    }),
  );
  return { dir, bytes, close: () => rmSync(dir, { recursive: true, force: true }) };
}
function decodeScript(command: string): string {
  assert.ok(command.startsWith("bash -c '"));
  assert.ok(command.endsWith("'"));
  return command.slice(9, -1).replace(/'\\''/g, "'");
}
function fakeRemote(
  responses: { value?: unknown; code?: number; stderr?: string; upload?: boolean }[],
) {
  const calls: { args: string[]; input: Buffer; script: string }[] = [];
  const spawn: CommandSpawner = (command, args) => {
    assert.equal(command, 'ssh');
    assert.equal(args.at(-2), target.sshHost);
    for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no'])
      assert.ok(args.includes(option));
    const reply = responses[calls.length];
    assert.ok(reply, 'unexpected remote operation');
    const child = new FakeProcess();
    const call = { args, input: Buffer.alloc(0), script: decodeScript(args.at(-1)!) };
    calls.push(call);
    child.stdin.on('data', (chunk) => {
      call.input = Buffer.concat([call.input, chunk]);
    });
    const respond = () => {
      if (reply.stderr) child.stderr.write(reply.stderr);
      if (reply.value !== undefined) child.stdout.write(JSON.stringify(reply.value));
      child.emit('close', reply.code ?? 0);
    };
    if (reply.upload === false) queueMicrotask(respond);
    else {
      child.stdin.on('finish', () => queueMicrotask(respond));
      if (call.script.includes('upload_artifact()'))
        queueMicrotask(() => child.stdout.write('{"upload":true}\n'));
    }
    return child as unknown as ChildProcess;
  };
  return { calls, spawn };
}

test('Host deployment sends a verified artifact and keeps its transaction under the install lock', async () => {
  const f = fixture();
  const remote = fakeRemote([{ value: probe }, { value: { health: health() } }]);
  try {
    const result = await ensureNodeHost(target, { artifactDir: f.dir, spawn: remote.spawn });
    assert.equal(result.stateDir, '/var/tmp/codex-phone-node-host-1012');
    assert.equal(result.version, '1.0.0');
    assert.deepEqual(remote.calls[1].input, f.bytes);
    for (const call of remote.calls) {
      const syntax = spawnSync('/bin/bash', ['-n'], { input: call.script, encoding: 'utf8' });
      assert.equal(syntax.status, 0, syntax.stderr);
      // Execute only printf: verify SSH shell argument quoting reconstructs the
      // exact multiline program rather than expanding any embedded substitutions.
      const quoted = call.args.at(-1)!.slice('bash -c '.length);
      const roundtrip = spawnSync('/bin/bash', ['-c', `printf '%s' ${quoted}`], {
        encoding: 'utf8',
      });
      assert.equal(roundtrip.status, 0);
      assert.equal(roundtrip.stdout, call.script);
    }
    const script = remote.calls[1].script;
    assert.ok(script.indexOf('flock -w 30 9') < script.indexOf('cat >"$incoming"'));
    assert.ok(script.indexOf('prepare-update') < script.indexOf('switched=1'));
    assert.ok(script.includes('KillMode=control-group'));
    assert.ok(script.includes('trap cleanup EXIT'));
    assert.ok(!script.includes('pkill'));
    assert.ok(!script.includes('sudo'));
    assert.ok(!script.includes('curl'));
    const connect = nodeHostSshArgs(target, result);
    assert.ok(connect.includes('Compression=yes'), 'large ACP history must use SSH compression');
    assert.ok(connect.at(-1)!.includes(' connect --state-dir '));
    assert.ok(connect.includes('ClearAllForwardings=yes'));
  } finally {
    f.close();
  }
});

test('inspection is read-only and needs neither a release artifact nor linger', async () => {
  const remote = fakeRemote([
    { value: { ...probe, linger: false } },
    { value: { health: health('1.2.0') } },
  ]);
  const result = await inspectNodeHost(target, { spawn: remote.spawn, artifactDir: '/missing' });
  assert.equal(result.version, '1.2.0');
  assert.equal(remote.calls[1].input.length, 0);
  assert.ok(
    !/systemctl .* (start|restart|enable)|prepare-update|mkdir/.test(remote.calls[1].script),
  );
});

test('deployment rejects corrupt releases before upload, and unsupported user service setup before mutation', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'host-linux-amd64'), 'modified');
    const remote = fakeRemote([{ value: probe }]);
    await assert.rejects(ensureNodeHost(target, { artifactDir: f.dir, spawn: remote.spawn }), {
      code: 'HOST_ARTIFACT_INVALID',
    });
    assert.equal(remote.calls.length, 1);
    for (const [override, code] of [
      [{ linger: false }, 'HOST_LINGER_REQUIRED'],
      [{ userManager: false }, 'HOST_USER_MANAGER'],
    ] as const) {
      const failed = fakeRemote([{ value: { ...probe, ...override } }]);
      await assert.rejects(ensureNodeHost(target, { artifactDir: f.dir, spawn: failed.spawn }), {
        code,
      });
      assert.equal(failed.calls.length, 1);
    }
  } finally {
    f.close();
  }
});

test('busy updates and newer compatible installations are accepted without fabricating a requested version', async () => {
  const f = fixture('1.1.0');
  try {
    for (const [version, updateDeferred] of [
      ['1.0.0', true],
      ['1.2.0', false],
    ] as const) {
      const remote = fakeRemote([
        { value: probe },
        { value: { health: health(version), updateDeferred }, upload: false },
      ]);
      const result = await ensureNodeHost(target, { artifactDir: f.dir, spawn: remote.spawn });
      assert.equal(result.version, version);
      assert.equal(result.updateDeferred === true, updateDeferred);
      assert.equal(remote.calls[1].input.length, 0, 'healthy/busy reuse must not upload a binary');
    }
  } finally {
    f.close();
  }
});

test('SSH errors are redacted and an aborted deployment does not start another command', async () => {
  const remote = fakeRemote([{ code: 255, stderr: 'Permission denied (SECRET DETAILS)' }]);
  await assert.rejects(inspectNodeHost(target, { spawn: remote.spawn }), (error: any) => {
    assert.equal(error.code, 'SSH_AUTH');
    assert.ok(!error.message.includes('SECRET'));
    return true;
  });
  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(
    inspectNodeHost(target, {
      signal: controller.signal,
      spawn: () => {
        called = true;
        throw new Error('must not spawn');
      },
    }),
    { code: 'HOST_ABORTED' },
  );
  assert.equal(called, false);
  assert.throws(
    () =>
      nodeHostSshArgs(target, {
        stateDir: '/ok\nBAD',
        executable: '/host',
        version: '1.0.0',
        protocol: 1,
      }),
    { code: 'HOST_DEPLOY_FAILED' },
  );
});

function fakeHostBinary(version: string): Buffer {
  return Buffer.from(`#!/bin/bash
set -eu
version='${version}'
case "$1" in
version) printf '{"version":"%s","protocol":1,"providers":["agy"]}\\n' "$version" ;;
health)
  [ -f "$NODE_HOST_TEST_DIR/active" ] || exit 1
  active=$(cat "$NODE_HOST_TEST_DIR/active")
  if [ -f "$NODE_HOST_TEST_DIR/fail-version" ] && [ "$active" = "$(cat "$NODE_HOST_TEST_DIR/fail-version")" ]; then exit 1; fi
  draining=false; [ ! -f "$NODE_HOST_TEST_DIR/state/update-draining" ] || draining=true
  printf '{"version":"%s","protocol":1,"providers":["agy"],"capabilities":[],"epoch":"test","activeRequests":0,"attachedChannels":0,"channels":0,"busy":false,"draining":%s}\\n' "$active" "$draining" ;;
prepare-update)
  if [ -f "$NODE_HOST_TEST_DIR/busy" ]; then printf '{"error":{"code":"HOST_BUSY"}}\\n' >&2; exit 1; fi
  touch "$NODE_HOST_TEST_DIR/state/update-draining"; printf '{}\\n' ;;
cancel-update) rm -f "$NODE_HOST_TEST_DIR/state/update-draining"; "$0" health ;;
*) exit 1 ;;
esac
`);
}

// Execute the actual generated installer in a private temporary tree. Only Linux
// platform utilities and systemd are simulated; checksum, file upload, version
// comparison, immutable releases, drain decisions and rollback run as real shell.
test(
  'installer executes fresh install, busy deferral, upgrade, no downgrade and health rollback',
  { timeout: 45_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phone-host-transaction-'));
    const root = join(dir, 'state');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const executable = (name: string, script: string) =>
      writeFileSync(join(bin, name), script, { mode: 0o755 });
    executable('flock', '#!/bin/sh\nexit 0\n');
    executable('timeout', '#!/bin/sh\nshift\nexec "$@"\n');
    executable(
      'stat',
      `#!/usr/bin/env python3
import os,stat,sys
if sys.argv[1:3]==['-f','-c']: print('ext4'); sys.exit(0)
s=os.stat(sys.argv[-1]); print(s.st_uid if sys.argv[2]=='%u' else oct(stat.S_IMODE(s.st_mode))[2:])
`,
    );
    executable(
      'mv',
      `#!/usr/bin/env python3
import os,sys
args=[a for a in sys.argv[1:] if not a.startswith('-')]
os.replace(args[0],args[1])
`,
    );
    executable(
      'systemctl',
      `#!/bin/bash
set -eu
[ "$1" = --user ] && shift
printf '%s\\n' "$*" >> "$NODE_HOST_TEST_DIR/actions"
case "$1" in
enable)
  mkdir -p "$NODE_HOST_TEST_DIR/user-units"
  fragment="$NODE_HOST_TEST_DIR/user-units/$(basename "$2")"
  ln -sf "$2" "$fragment"
  printf '%s' "$fragment" > "$NODE_HOST_TEST_DIR/fragment" ;;
show) cat "$NODE_HOST_TEST_DIR/fragment" 2>/dev/null || true ;;
is-active) [ -f "$NODE_HOST_TEST_DIR/active" ] ;;
start|restart)
  "$NODE_HOST_TEST_DIR/state/current/codex-phone-node-host" version | sed -nE 's/.*"version":"([^"]+)".*/\\1/p' > "$NODE_HOST_TEST_DIR/active"
  : ;;
stop) rm -f "$NODE_HOST_TEST_DIR/active" ;;
disable|daemon-reload) : ;;
*) exit 1 ;;
esac
`,
    );
    const run = async (version: string) => {
      const f = fixture(version, fakeHostBinary(version));
      try {
        const remote = fakeRemote([{ value: probe }, { value: { health: health(version) } }]);
        await ensureNodeHost(target, { artifactDir: f.dir, spawn: remote.spawn });
        const script = remote.calls[1].script
          .replace("root='/var/tmp/codex-phone-node-host-1012'", `root='${root}'`)
          .replace('uid=1012', `uid=${process.getuid!()}`);
        const result = spawnSync('/bin/bash', ['-c', script], {
          input: f.bytes,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NODE_HOST_TEST_DIR: dir },
          timeout: 20_000,
        });
        assert.ifError(result.error);
        return { ...result, value: JSON.parse(result.stdout.trim().split('\n').at(-1)!) };
      } finally {
        f.close();
      }
    };
    try {
      const fresh = await run('1.0.0');
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.equal(fresh.value.health.version, '1.0.0');
      assert.equal(readlinkSync(join(root, 'current')), join(root, 'releases/1.0.0'));
      const ownedFragment = readFileSync(join(dir, 'fragment'), 'utf8');
      assert.ok(ownedFragment.includes('/user-units/'));
      writeFileSync(join(dir, 'fragment'), '/unrelated/user.service');
      const conflict = await run('1.1.0');
      assert.equal(conflict.status, 1);
      assert.equal(conflict.value.error.code, 'HOST_SERVICE_CONFLICT');
      assert.ok(!conflict.stdout.includes('"upload":true'));
      assert.equal(readlinkSync(join(root, 'current')), join(root, 'releases/1.0.0'));
      writeFileSync(join(dir, 'fragment'), ownedFragment);
      writeFileSync(join(dir, 'busy'), 'yes');
      const busy = await run('1.1.0');
      assert.equal(busy.status, 0, busy.stderr);
      assert.equal(busy.value.updateDeferred, true);
      assert.equal(busy.value.health.version, '1.0.0');
      assert.equal(readlinkSync(join(root, 'current')), join(root, 'releases/1.0.0'));
      rmSync(join(dir, 'busy'));
      const upgraded = await run('1.1.0');
      assert.equal(upgraded.status, 0, upgraded.stderr);
      assert.equal(upgraded.value.health.version, '1.1.0');
      writeFileSync(join(root, 'update-draining'), 'stale interrupted updater');
      const recovered = await run('1.1.0');
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.equal(recovered.value.health.draining, false);
      const oldGateway = await run('1.0.0');
      assert.equal(oldGateway.status, 0, oldGateway.stderr);
      assert.equal(oldGateway.value.health.version, '1.1.0');
      writeFileSync(join(dir, 'fail-version'), '1.2.0');
      const failed = await run('1.2.0');
      assert.equal(failed.status, 1);
      assert.equal(failed.value.error.code, 'HOST_UPDATE_FAILED');
      assert.equal(readlinkSync(join(root, 'current')), join(root, 'releases/1.1.0'));
      assert.equal(readFileSync(join(dir, 'active'), 'utf8').trim(), '1.1.0');
      assert.ok(
        readFileSync(join(dir, 'actions'), 'utf8').includes('restart codex-phone-node-host-'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('node-host release version in build.sh and main.go match and advance past 1.0.0', () => {
  const buildScript = readFileSync('node-host/build.sh', 'utf8');
  const mainGo = readFileSync('node-host/main.go', 'utf8');
  const buildMatch = /^release_version=([0-9]+\.[0-9]+\.[0-9]+)$/m.exec(buildScript);
  const goMatch = /^var version = "([0-9]+\.[0-9]+\.[0-9]+)"$/m.exec(mainGo);
  assert.ok(buildMatch, 'build.sh must declare release_version');
  assert.ok(goMatch, 'main.go must declare version');
  assert.equal(buildMatch[1], goMatch[1]);
  assert.notEqual(buildMatch[1], '1.0.0');
});
