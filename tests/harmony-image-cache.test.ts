import assert from 'node:assert/strict';
import test from 'node:test';
import { loadNativeModule } from './helpers/native-module';

interface MockStoreInstance {
  api: { image: (path: string) => Promise<ArrayBuffer> } | undefined;
  context: { cacheDir: string } | undefined;
  activeServerId: string;
  activeTargetId: string;
  authVersion: number;
  selected: string;
  screen: string;
  imageVersion: number;
  previewImagePath: string;
  previewImageUri: string;
  snapshot:
    | {
        thread?: { id: string; title: string; cwd: string; status: string; updatedAt: number };
        contextUser?: { id: string; images?: string[] };
        items: { id: string; images?: string[] }[];
      }
    | undefined;
  imageCache: Map<string, string>;
  imagePending: Set<string>;
  imageUrl(path: string): string;
  cacheImages(): Promise<void>;
  setVisibleImages(paths: string[]): Promise<void>;
  setPreviewImage(path: string): Promise<void>;
  requestImage(path: string): Promise<void>;
  backToThreads(): void;
  leaveContext(): Promise<void>;
}

function createHarness(options?: {
  onDownload?: (path: string) => Promise<ArrayBuffer>;
  onWrite?: (fd: string, bytes: ArrayBuffer) => Promise<number>;
}) {
  let uuid = 0;
  let activeDownloads = 0;
  let maxConcurrentDownloads = 0;
  const downloadCounts = new Map<string, number>();
  const diskFiles = new Set<string>();
  const deletedFiles: string[] = [];

  const io = {
    OpenMode: { CREATE: 1, WRITE_ONLY: 2, TRUNC: 4 },
    open: async (path: string) => {
      diskFiles.add(path);
      return { fd: path };
    },
    write: async (fd: string, bytes: ArrayBuffer) => {
      if (options?.onWrite) return options.onWrite(fd, bytes);
      return bytes.byteLength;
    },
    close: async () => {},
    unlink: async (path: string) => {
      diskFiles.delete(path);
      deletedFiles.push(path);
    },
    listFile: async () => Array.from(diskFiles).map((p) => p.split('/').pop() || ''),
  };

  const { AppStore } = loadNativeModule<{ AppStore: new () => MockStoreInstance }>(
    'state/AppStore',
    {
      globals: { Observed: <T>(value: T): T => value },
      stubs: {
        '@kit.ArkTS': { util: { generateRandomUUID: () => String(++uuid) } },
        '@kit.ArkData': {},
        '@kit.CoreFileKit': { fileIo: io },
        '@kit.MediaLibraryKit': {},
        '@kit.ImageKit': {},
        '../transport/SessionVault': { SessionVault: class {} },
        '../transport/SessionNotifications': { SessionNotifications: class {} },
        '../transport/GatewayApi': {},
        '../transport/NativeLiveClient': {},
      },
    },
  );

  const store = new AppStore();
  store.context = { cacheDir: '/mock-cache' };
  store.activeServerId = 'gateway-A';
  store.activeTargetId = 'local';
  store.authVersion = 1;
  store.api = {
    image: async (path: string) => {
      downloadCounts.set(path, (downloadCounts.get(path) || 0) + 1);
      activeDownloads++;
      if (activeDownloads > maxConcurrentDownloads) maxConcurrentDownloads = activeDownloads;
      try {
        if (options?.onDownload) return await options.onDownload(path);
        await new Promise<void>((resolve) => setImmediate(resolve));
        return new ArrayBuffer(4);
      } finally {
        activeDownloads--;
      }
    },
  };

  const totalDownloads = () => {
    let sum = 0;
    for (const count of downloadCounts.values()) sum += count;
    return sum;
  };

  return {
    store,
    diskFiles,
    deletedFiles,
    downloadCounts,
    totalDownloads,
    getMaxConcurrentDownloads: () => maxConcurrentDownloads,
  };
}

test('Harmony AppStore image cache bounds capacity and concurrency on 65+ images without thrashing and reloads on viewport scroll', async () => {
  const harness = createHarness();
  const { store, diskFiles, deletedFiles, downloadCounts, totalDownloads } = harness;
  const paths = Array.from({ length: 70 }, (_, i) => `/api/v1/uploads/${i}.png`);
  store.snapshot = {
    items: paths.map((path, i) => ({ id: String(i), images: [path] })),
  };

  await store.cacheImages();
  assert.equal(store.imageCache.size, 64);
  assert.equal(store.imagePending.size, 0);
  assert.equal(diskFiles.size, 64);
  assert.ok(harness.getMaxConcurrentDownloads() <= 3);
  // Newest 64 images (6..69) are cached; older 0..5 await viewport demand without futile download+delete.
  assert.equal(!!store.imageUrl(paths[69]), true);
  assert.equal(!!store.imageUrl(paths[6]), true);
  assert.equal(!!store.imageUrl(paths[0]), false);
  assert.equal(totalDownloads(), 64);
  assert.equal(deletedFiles.length, 0);

  // Repeated cacheImages() calls (e.g. during live text updates) must not thrash or re-download.
  await store.cacheImages();
  await store.cacheImages();
  assert.equal(totalDownloads(), 64);
  assert.equal(deletedFiles.length, 0);

  // Scrolling up to the top viewport (0..7) reloads evicted/uncached 0..5 and protects all 0..7.
  await store.setVisibleImages(paths.slice(0, 8));
  assert.equal(store.imageCache.size, 64);
  assert.equal(diskFiles.size, 64);
  for (let i = 0; i < 8; i++) {
    assert.notEqual(store.imageUrl(paths[i]), '', `visible image ${i} must be loaded`);
  }
  assert.equal(totalDownloads(), 70);
  assert.equal(deletedFiles.length, 6);

  // Live snapshot refresh while user remains at the top must keep 0..7 protected and avoid thrashing.
  await store.cacheImages();
  assert.equal(totalDownloads(), 70);
  for (let i = 0; i < 8; i++) {
    assert.notEqual(store.imageUrl(paths[i]), '');
  }

  // Scrolling back down to the evicted range (8..15) reloads evicted entries deduplicatedly, then back to bottom (64..69).
  await Promise.all([
    store.setVisibleImages(paths.slice(8, 16)),
    store.requestImage(paths[8]),
    store.requestImage(paths[8]),
  ]);
  assert.equal(store.imageCache.size, 64);
  for (let i = 8; i < 16; i++) {
    assert.notEqual(store.imageUrl(paths[i]), '', `scrolled image ${i} must reload`);
  }
  assert.equal(downloadCounts.get(paths[8]), 2, 'evicted image 8 should only reload once');

  await store.setVisibleImages(paths.slice(64, 70));
  for (let i = 64; i < 70; i++) {
    assert.notEqual(store.imageUrl(paths[i]), '');
  }
});

test('Harmony AppStore protects actively previewed image across 75+ subsequent downloads and prepended older history', async () => {
  const { store, diskFiles } = createHarness();
  const initialPaths = Array.from({ length: 65 }, (_, i) => `/api/v1/uploads/init-${i}.png`);
  store.snapshot = {
    items: initialPaths.map((path, i) => ({ id: `init-${i}`, images: [path] })),
  };
  await store.cacheImages();

  // Open preview on image 0 (currently uncached): it loads immediately and becomes protected.
  await store.setPreviewImage(initialPaths[0]);
  const previewUri = store.previewImageUri;
  assert.ok(previewUri.startsWith('file:///mock-cache/'));
  const previewDiskPath = previewUri.slice('file://'.length);
  assert.equal(diskFiles.has(previewDiskPath), true);

  // Prepend 20 older history items at the top of snapshot.items and load a viewport slice of them.
  const olderPaths = Array.from({ length: 20 }, (_, i) => `/api/v1/uploads/older-${i}.png`);
  store.snapshot = {
    items: [
      ...olderPaths.map((path, i) => ({ id: `older-${i}`, images: [path] })),
      ...store.snapshot.items,
    ],
  };
  await store.cacheImages();
  await store.setVisibleImages(olderPaths.slice(0, 6));
  for (let i = 0; i < 6; i++) {
    assert.notEqual(store.imageUrl(olderPaths[i]), '');
  }

  // Stream 60 more new images at the tail and scroll through them while preview remains open.
  const streamedPaths = Array.from({ length: 60 }, (_, i) => `/api/v1/uploads/live-${i}.png`);
  for (let batch = 0; batch < 60; batch += 10) {
    const chunk = streamedPaths.slice(batch, batch + 10);
    store.snapshot = {
      items: store.snapshot.items.concat(
        chunk.map((path, idx) => ({ id: `live-${batch + idx}`, images: [path] })),
      ),
    };
    await store.setVisibleImages(chunk);
  }

  // Previewed image 0 must still be cached and on disk despite >80 newer downloads.
  assert.equal(store.imageCache.size, 64);
  assert.equal(store.imageUrl(initialPaths[0]), previewUri);
  assert.equal(store.previewImageUri, previewUri);
  assert.equal(diskFiles.has(previewDiskPath), true);

  // Closing preview releases protection while keeping cache bounded.
  await store.setPreviewImage('');
  assert.equal(store.previewImagePath, '');
  assert.equal(store.previewImageUri, '');
  assert.equal(store.imageCache.size, 64);
});

test('Harmony AppStore isolates image cache across thread, target, and auth switches and discards late downloads without leaking files', async () => {
  const deferredDownloads = new Map<string, () => void>();
  const deferredWrites = new Map<string, () => void>();

  const { store, diskFiles } = createHarness({
    onDownload: async (path: string) => {
      if (path.includes('slow-net')) {
        await new Promise<void>((resolve) => {
          deferredDownloads.set(path, resolve);
        });
      }
      return new ArrayBuffer(8);
    },
    onWrite: async (fd: string, bytes: ArrayBuffer) => {
      if (deferredDownloads.size === 0 && store.imagePending.size > 0 && fd.endsWith('2')) {
        await new Promise<void>((resolve) => {
          deferredWrites.set(fd, resolve);
        });
      }
      return bytes.byteLength;
    },
  });

  const netSlowPath = '/api/v1/uploads/slow-net.png';
  const writeSlowPath = '/api/v1/uploads/slow-write.png';
  await store.setPreviewImage('/api/v1/uploads/fast-preview.png');
  assert.notEqual(store.previewImageUri, '');

  const inFlightNet = store.requestImage(netSlowPath);
  const inFlightWrite = store.requestImage(writeSlowPath);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(deferredDownloads.has(netSlowPath), true);

  // Leave context (simulating auth/server/target switch): clears cache, preview, and bumps authVersion.
  await store.leaveContext();
  assert.equal(store.imageCache.size, 0);
  assert.equal(store.previewImagePath, '');
  assert.equal(diskFiles.size, 0);

  // Switch into a new target/scope before late operations complete.
  store.activeServerId = 'gateway-B';
  store.activeTargetId = 'remote-1';
  store.api = {
    image: async () => new ArrayBuffer(4),
  };

  for (const resume of deferredDownloads.values()) resume();
  for (const resume of deferredWrites.values()) resume();
  await Promise.all([inFlightNet, inFlightWrite]);

  // Late results from old scope must never populate cache or leave orphaned temp files behind.
  assert.equal(store.imageCache.size, 0);
  assert.equal(store.imageUrl(netSlowPath), '');
  assert.equal(store.imageUrl(writeSlowPath), '');
  assert.equal(diskFiles.size, 0);

  // Downloading the same path under the new scope caches cleanly only under gateway-B|remote-1.
  await store.requestImage(netSlowPath);
  assert.notEqual(store.imageUrl(netSlowPath), '');
  store.activeServerId = 'gateway-A';
  store.activeTargetId = 'local';
  assert.equal(store.imageUrl(netSlowPath), '');
});
