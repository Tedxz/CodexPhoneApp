import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { join, posix } from 'node:path';
import { writeFileAtomicSync } from './fs-atomic.js';
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export interface Upload {
  id: string;
  path: string;
  mime: string;
  createdAt: number;
  attached: boolean;
  remotePath?: string;
  remotePendingPath?: string;
}
interface CachedUploadFile {
  ino: number;
  mtimeMs: number;
  size: number;
  entry: Upload;
}
export class UploadStore {
  private dir: string;
  private pathToId = new Map<string, string>();
  private fileCache = new Map<string, CachedUploadFile>();
  constructor(
    dataDir: string,
    private readonly urlPrefix = '/api/v1/uploads',
  ) {
    this.dir = join(dataDir, 'uploads');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.cleanup();
  }
  save(bytes: Buffer, contentType: string): { id: string; url: string } {
    const mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      ? 'image/png'
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        ? 'image/jpeg'
        : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
          ? 'image/webp'
          : null;
    if (!mime || mime !== contentType || bytes.length < 12 || bytes.length > MAX_IMAGE_BYTES)
      throw new Error('仅支持 10 MB 以内的 PNG、JPEG 和 WebP 图片');
    const id = randomUUID();
    const path = join(
      this.dir,
      id + { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }[mime],
    );
    const entry: Upload = { id, path, mime, createdAt: Date.now(), attached: false };
    const metaPath = join(this.dir, id + '.json');
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
    writeFileSync(metaPath, JSON.stringify(entry), {
      mode: 0o600,
      flag: 'wx',
    });
    this.cacheMetadataFile(id + '.json', metaPath, entry);
    return { id, url: `${this.urlPrefix}/${id}` };
  }
  get(id: string): Upload | undefined {
    if (!/^[a-f0-9-]{36}$/.test(id)) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.dir, id + '.json'), 'utf8'));
    } catch {
      return undefined;
    }
  }
  attach(ids: string[]): string[] {
    const entries = this.entries(ids);
    for (const entry of entries) this.write({ ...entry, attached: true });
    return entries.map((entry) => entry.path);
  }
  entries(ids: string[]): Upload[] {
    return ids.map((id) => {
      const entry = this.get(id);
      if (!entry) throw new Error('图片不存在或属于其他机器，请重新上传');
      return entry;
    });
  }
  recordRemotePath(id: string, remotePath: string): void {
    const [entry] = this.entries([id]);
    const { remotePendingPath: _pending, ...stored } = entry;
    this.write({ ...stored, remotePath });
  }
  recordRemotePendingPath(id: string, remotePendingPath: string): void {
    const [entry] = this.entries([id]);
    this.write({ ...entry, remotePendingPath });
  }
  attachRemote(ids: string[]): string[] {
    const entries = this.entries(ids);
    if (entries.some((entry) => !entry.remotePath)) throw new Error('远端图片尚未上传完成');
    for (const entry of entries) this.write({ ...entry, attached: true });
    return entries.map((entry) => entry.remotePath!);
  }
  expiredRemoteUploads(): Upload[] {
    return this.all().filter(
      (entry) =>
        (entry.remotePath || entry.remotePendingPath) &&
        !entry.attached &&
        Date.now() - entry.createdAt > 86400_000,
    );
  }
  remove(id: string): void {
    const entry = this.get(id);
    if (!entry || entry.attached) return;
    unlinkSync(entry.path);
    unlinkSync(join(this.dir, id + '.json'));
    this.evictMetadataFile(id + '.json', entry);
  }
  private indexEntry(entry: Upload): void {
    this.pathToId.set(entry.path, entry.id);
    if (entry.remotePath) this.pathToId.set(entry.remotePath, entry.id);
  }
  private unindexEntry(entry: Upload): void {
    if (this.pathToId.get(entry.path) === entry.id) this.pathToId.delete(entry.path);
    if (entry.remotePath && this.pathToId.get(entry.remotePath) === entry.id)
      this.pathToId.delete(entry.remotePath);
  }
  private cacheMetadataFile(file: string, fullPath: string, entry: Upload): void {
    const previous = this.fileCache.get(file);
    if (previous) this.unindexEntry(previous.entry);
    this.indexEntry(entry);
    try {
      const info = statSync(fullPath);
      this.fileCache.set(file, {
        ino: info.ino,
        mtimeMs: info.mtimeMs,
        size: info.size,
        entry,
      });
    } catch {
      this.fileCache.delete(file);
    }
  }
  private evictMetadataFile(file: string, fallback?: Upload): void {
    const existing = this.fileCache.get(file);
    if (existing) {
      this.fileCache.delete(file);
      this.unindexEntry(existing.entry);
    } else if (fallback) {
      this.unindexEntry(fallback);
    }
  }
  private syncIndexFromDisk(): void {
    const files = new Set(
      readdirSync(this.dir).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name)),
    );
    for (const cachedFile of [...this.fileCache.keys()]) {
      if (!files.has(cachedFile)) this.evictMetadataFile(cachedFile);
    }
    for (const file of files) {
      const fullPath = join(this.dir, file);
      try {
        const info = statSync(fullPath);
        const cached = this.fileCache.get(file);
        if (
          cached &&
          cached.ino === info.ino &&
          cached.mtimeMs === info.mtimeMs &&
          cached.size === info.size
        )
          continue;
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as Upload;
        if (cached) this.unindexEntry(cached.entry);
        this.indexEntry(parsed);
        this.fileCache.set(file, {
          ino: info.ino,
          mtimeMs: info.mtimeMs,
          size: info.size,
          entry: parsed,
        });
      } catch {
        this.evictMetadataFile(file);
      }
    }
  }
  private write(entry: Upload): void {
    const file = entry.id + '.json';
    const fullPath = join(this.dir, file);
    writeFileAtomicSync(fullPath, JSON.stringify(entry));
    this.cacheMetadataFile(file, fullPath, entry);
  }
  urlForPath(path: string): string | undefined {
    const cachedId = this.pathToId.get(path);
    if (cachedId) {
      if (existsSync(join(this.dir, cachedId + '.json'))) return `${this.urlPrefix}/${cachedId}`;
      this.evictMetadataFile(cachedId + '.json');
    }
    const base = posix.basename(path.replaceAll('\\', '/'));
    const match = /^([0-9a-f-]{36})\.(?:png|jpg|webp)$/i.exec(base);
    if (match) {
      const id = match[1].toLowerCase();
      const entry = this.get(id);
      if (entry && (entry.path === path || entry.remotePath === path)) {
        this.cacheMetadataFile(id + '.json', join(this.dir, id + '.json'), entry);
        return `${this.urlPrefix}/${entry.id}`;
      }
    }
    // Another gateway sharing dataDir may have uploaded or staged a custom remotePath.
    this.syncIndexFromDisk();
    const resolvedId = this.pathToId.get(path);
    return resolvedId ? `${this.urlPrefix}/${resolvedId}` : undefined;
  }
  private all(): Upload[] {
    return readdirSync(this.dir)
      .filter((x) => x.endsWith('.json'))
      .flatMap((x) => this.get(x.slice(0, -5)) ?? []);
  }
  private cleanup() {
    for (const item of this.all())
      if (
        !item.attached &&
        !item.remotePath &&
        !item.remotePendingPath &&
        Date.now() - item.createdAt > 86400_000
      ) {
        try {
          unlinkSync(item.path);
          unlinkSync(join(this.dir, item.id + '.json'));
        } catch {
          this.cacheMetadataFile(item.id + '.json', join(this.dir, item.id + '.json'), item);
          /* Retry next startup. */
        }
      } else {
        this.cacheMetadataFile(item.id + '.json', join(this.dir, item.id + '.json'), item);
      }
  }
}
