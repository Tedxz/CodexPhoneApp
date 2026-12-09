import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../server/config.js';

const agy = {
  id: 'agy-remote',
  name: 'Antigravity remote',
  sshHost: 'remote-alias',
  backend: 'agy',
  agy: { executable: '/home/test/.local/bin/agy', cwd: '/home/test/workspace' },
  projects: [{ path: '/home/test/workspace', name: 'Workspace' }],
};

test('agy configuration supports SSH stdio alongside unchanged Codex socket targets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-agy-config-'));
  const file = join(dir, 'config.json');
  try {
    writeFileSync(
      file,
      JSON.stringify({
        projects: [{ path: dir }],
        sshTargets: [
          agy,
          {
            id: 'codex-remote',
            name: 'Codex remote',
            sshHost: 'codex-host',
            socketPath: '/home/test/.codex/control.sock',
            projects: [],
          },
        ],
      }),
    );
    const [antigravity, codex] = loadConfig(file).sshTargets!;
    assert.equal(antigravity.backend, 'agy');
    assert.equal(antigravity.socketPath, undefined);
    assert.equal(antigravity.uploadDir, undefined);
    assert.deepEqual(antigravity.backend === 'agy' && antigravity.agy, agy.agy);
    assert.equal(antigravity.projects[0].path, '/home/test/workspace');
    assert.equal(codex.backend, undefined);
    assert.equal(codex.socketPath, '/home/test/.codex/control.sock');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy configuration requires explicit remote executable and directory and rejects mixed transports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-agy-invalid-config-'));
  const file = join(dir, 'config.json');
  try {
    for (const override of [
      { backend: 'unknown' },
      { transport: 'unknown' },
      { transport: {} },
      { agy: undefined },
      { agy: [] },
      { agy: { executable: 'agy', cwd: '/workspace' } },
      { agy: { executable: '/agy', cwd: '~/' } },
      { agy: { executable: '/', cwd: '/workspace' } },
      { agy: { executable: '/agy\nwhoami', cwd: '/workspace' } },
      { agy: { executable: '/agy', cwd: '/workspace\tother' } },
      { socketPath: '/codex/socket' },
      { uploadDir: '/uploads' },
      { sshHost: '-oProxyCommand=bad' },
      { backend: 'codex', socketPath: '/codex/socket' },
    ]) {
      writeFileSync(
        file,
        JSON.stringify({ projects: [{ path: dir }], sshTargets: [{ ...agy, ...override }] }),
      );
      assert.throws(() => loadConfig(file));
    }
    writeFileSync(file, JSON.stringify({ projects: [{ path: dir }], sshTargets: [agy, agy] }));
    assert.throws(() => loadConfig(file), /唯一/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AGY defaults to Node Host and allows only an explicit legacy fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-agy-transport-'));
  const file = join(dir, 'config.json');
  try {
    for (const transport of [undefined, 'node-host', 'ssh-stdio'] as const) {
      writeFileSync(
        file,
        JSON.stringify({ projects: [{ path: dir }], sshTargets: [{ ...agy, transport }] }),
      );
      const target = loadConfig(file).sshTargets![0];
      assert.equal(target.backend === 'agy' && target.transport, transport);
    }
    writeFileSync(
      file,
      JSON.stringify({
        projects: [{ path: dir }],
        sshTargets: [
          {
            ...agy,
            backend: 'codex',
            agy: undefined,
            socketPath: '/codex.sock',
            transport: 'node-host',
          },
        ],
      }),
    );
    assert.throws(() => loadConfig(file), /直连/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
