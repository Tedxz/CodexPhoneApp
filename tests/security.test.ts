import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthStore, PairingLimiter, sessionCookie, sessionToken } from '../server/auth.js';
import { UploadStore, MAX_IMAGE_BYTES } from '../server/uploads.js';

test('pairing is one-use, expires, and persists only credential hashes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-auth-'));
  let now = 1000;
  try {
    const auth = new AuthStore(dir, () => now);
    const pair = auth.createPairing();
    const result = auth.pair(pair.token, 'iPhone');
    assert.ok(result);
    assert.equal(auth.pair(pair.token, 'replay'), null);
    assert.equal(auth.authenticate(result.token)?.name, 'iPhone');
    const file = readFileSync(join(dir, 'devices', readdirSync(join(dir, 'devices'))[0]), 'utf8');
    assert.ok(!file.includes(result.token));
    assert.ok(!file.includes(pair.token));
    const expiry = auth.createPairing();
    now += 5 * 60_000;
    assert.equal(auth.pair(expiry.token, 'expired'), null);
    assert.equal(auth.authenticate('invalid'), null);
    const secondProcess = new AuthStore(dir, () => now);
    assert.equal(secondProcess.revoke(result.device.id), true);
    assert.equal(auth.authenticate(result.token), null);
    assert.equal(auth.revoke('../../escape'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session expiry, cookies, and bounded pairing rate limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-session-'));
  let now = 1000;
  try {
    const auth = new AuthStore(dir, () => now);
    const result = auth.pair(auth.createPairing().token, 'Phone')!;
    const cookie = sessionCookie(result.token, true);
    assert.ok(cookie.includes('HttpOnly; SameSite=Strict'));
    assert.ok(cookie.endsWith('; Secure'));
    assert.equal(sessionToken(cookie), result.token);
    assert.equal(result.device.expiresAt, now + 180 * 86400_000);
    assert.ok(cookie.includes('Max-Age=15552000'));
    assert.ok(sessionCookie('', true, true).includes('Max-Age=0'));
    now += 30 * 86400_000;
    assert.ok(auth.authenticate(result.token));
    now = result.device.expiresAt - 1;
    assert.ok(auth.authenticate(result.token));
    now = result.device.expiresAt;
    assert.equal(auth.authenticate(result.token), null);
    assert.deepEqual(auth.list(), []);
    const limiter = new PairingLimiter(() => now);
    for (let i = 0; i < 10; i++) assert.equal(limiter.allow('one'), true);
    assert.equal(limiter.allow('one'), false);
    assert.equal(limiter.allow('two'), true);
    now += 60001;
    assert.equal(limiter.allow('one'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uploads reject MIME spoofing, SVG, oversized data and unowned paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-upload-'));
  try {
    const store = new UploadStore(dir);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJVkAAAAASUVORK5CYII=',
      'base64',
    );
    const saved = store.save(png, 'image/png');
    assert.ok(saved.url.startsWith('/api/v1/uploads/'));
    assert.throws(() => store.save(png, 'image/jpeg'));
    assert.throws(() => store.save(Buffer.from('<svg onload="alert(1)"></svg>'), 'image/svg+xml'));
    const large = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    png.copy(large);
    assert.throws(() => store.save(large, 'image/png'));
    assert.equal(store.get('../../etc/passwd'), undefined);
    assert.equal(store.urlForPath('/etc/passwd'), undefined);
    assert.throws(() => store.attach(['missing']));
    const [path] = store.attach([saved.id]);
    assert.equal(store.urlForPath(path), saved.url);
    assert.equal(store.get(saved.id)?.attached, true);
    const removable = store.save(png, 'image/png');
    const removablePath = store.get(removable.id)!.path;
    assert.equal(store.urlForPath(removablePath), removable.url);
    store.remove(removable.id);
    assert.equal(store.urlForPath(removablePath), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dual UploadStore instances sharing dataDir resolve each other local, remote and removed images', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-dual-upload-'));
  try {
    const gatewayA = new UploadStore(dir);
    const gatewayB = new UploadStore(dir);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJVkAAAAASUVORK5CYII=',
      'base64',
    );

    // Local image uploaded and attached via Gateway A is immediately visible on Gateway B.
    const localSaved = gatewayA.save(png, 'image/png');
    const [localPath] = gatewayA.attach([localSaved.id]);
    assert.equal(gatewayB.urlForPath(localPath), localSaved.url);

    // Remote SSH image uploaded via Gateway A (even after Gateway B saw initial metadata) resolves on Gateway B.
    const remoteSaved = gatewayA.save(png, 'image/png');
    assert.equal(gatewayB.urlForPath(gatewayA.get(remoteSaved.id)!.path), remoteSaved.url);
    const stagedUuidPath = `/var/tmp/remote-uploads/${remoteSaved.id}.png`;
    gatewayA.recordRemotePath(remoteSaved.id, stagedUuidPath);
    gatewayA.attachRemote([remoteSaved.id]);
    assert.equal(gatewayB.urlForPath(stagedUuidPath), remoteSaved.url);

    // Custom non-UUID remotePath staged via Gateway A also resolves via incremental disk sync on Gateway B.
    const customSaved = gatewayA.save(png, 'image/png');
    const customRemotePath = '/var/tmp/remote-uploads/custom-staged-image.png';
    gatewayA.recordRemotePath(customSaved.id, customRemotePath);
    gatewayA.attachRemote([customSaved.id]);
    assert.equal(gatewayB.urlForPath(customRemotePath), customSaved.url);

    // Unattached draft upload removed on Gateway A is evicted on Gateway B.
    const transient = gatewayA.save(png, 'image/png');
    const transientPath = gatewayA.get(transient.id)!.path;
    assert.equal(gatewayB.urlForPath(transientPath), transient.url);
    gatewayA.remove(transient.id);
    assert.equal(gatewayB.urlForPath(transientPath), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AuthStore cache sees cross-instance revocation immediately and prunes expired pairing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-auth-cache-'));
  let now = 1000;
  try {
    const gateway = new AuthStore(dir, () => now);
    const cli = new AuthStore(dir, () => now);
    const stale = gateway.createPairing();
    assert.ok(stale.token);
    const active = gateway.createPairing();
    const paired = gateway.pair(active.token, 'Phone');
    assert.ok(paired);
    assert.equal(gateway.authenticate(paired.token)?.id, paired.device.id);
    // Cross-process revocation must invalidate cached authentication immediately.
    assert.equal(cli.revoke(paired.device.id), true);
    assert.equal(gateway.authenticate(paired.token), null);
    // Expired unconsumed pairing files are pruned when creating new pairings.
    now += 6 * 60_000;
    gateway.createPairing();
    assert.equal(readdirSync(join(dir, 'pairings')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
