import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Stats } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { SessionSettings } from '../../shared/protocol.js';

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'BAD_REQUEST',
  ) {
    super(message);
  }
}

export function text(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || !value || value.length > max)
    throw new HttpError(400, `${name} 无效`);
  return value;
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, '无效的请求对象');
  return value as Record<string, unknown>;
}

export function settings(value: Record<string, unknown>): SessionSettings {
  if (value.mode !== undefined && !['default', 'plan'].includes(String(value.mode)))
    throw new HttpError(400, '无效的会话模式');
  return {
    ...(value.model !== undefined ? { model: text(value.model, '模型') } : {}),
    ...(value.effort !== undefined ? { effort: text(value.effort, '推理强度', 30) } : {}),
    ...(value.mode !== undefined ? { mode: value.mode as SessionSettings['mode'] } : {}),
  };
}

export function decodePathParam(raw: string, label: string, maxLength = 512): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `${label} 编码无效`);
  }
  if (!decoded || decoded.length > maxLength) throw new HttpError(400, `${label} 无效`);
  return decoded;
}

export async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  if (Number(req.headers['content-length'] || 0) > max) throw new HttpError(413, '请求内容过大');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, '请求内容过大');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.svg', '.webmanifest']);
const HASHED_ASSET_PATTERN = /\/assets\/[^/]+-[A-Za-z0-9_-]{6,}\.[A-Za-z0-9]+$/;
const COMPRESS_MIN_BYTES = 1024;
const STATIC_CACHE_LIMIT = 32;
const staticCompressedCache = new Map<string, Buffer>();

export type ContentEncoding = 'br' | 'gzip' | undefined;

export function negotiateEncoding(acceptEncoding: string | string[] | undefined): ContentEncoding {
  const header = Array.isArray(acceptEncoding)
    ? acceptEncoding.join(',')
    : String(acceptEncoding || '');
  if (!header) return undefined;
  let brAllowed = false;
  let gzipAllowed = false;
  for (const part of header.toLowerCase().split(',')) {
    const [tokenRaw, ...params] = part.trim().split(';');
    const token = tokenRaw?.trim();
    if (token !== 'br' && token !== 'gzip') continue;
    const qParam = params.find((entry) => entry.trim().startsWith('q='));
    const q = qParam ? Number(qParam.trim().slice(2)) : 1;
    if (Number.isFinite(q) && q <= 0) continue;
    if (token === 'br') brAllowed = true;
    if (token === 'gzip') gzipAllowed = true;
  }
  if (brAllowed) return 'br';
  if (gzipAllowed) return 'gzip';
  return undefined;
}

export async function compressPayload(
  payload: Buffer,
  encoding: ContentEncoding,
): Promise<{ body: Buffer; encoding: ContentEncoding }> {
  if (!encoding || payload.length < COMPRESS_MIN_BYTES) {
    return { body: payload, encoding: undefined };
  }
  try {
    const body =
      encoding === 'br'
        ? await compressBrotli(payload, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          })
        : await compressGzip(payload, { level: 6 });
    if (body.length < payload.length) return { body, encoding };
  } catch {
    /* Fall back to uncompressed response. */
  }
  return { body: payload, encoding: undefined };
}

export function etagMatches(
  ifNoneMatch: string | string[] | undefined,
  currentEtag: string,
): boolean {
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : String(ifNoneMatch || '');
  if (!header) return false;
  const normalized = currentEtag.replace(/^W\//, '');
  return header.split(',').some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === '*' || trimmed === currentEtag || trimmed.replace(/^W\//, '') === normalized;
  });
}

export async function sendCompressedJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  value: unknown,
): Promise<number> {
  const raw = Buffer.from(JSON.stringify(value), 'utf8');
  const encoding = negotiateEncoding(req.headers['accept-encoding']);
  const { body, encoding: applied } = await compressPayload(raw, encoding);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    Vary: 'Accept-Encoding',
  };
  if (applied) headers['Content-Encoding'] = applied;
  res.writeHead(status, headers);
  res.end(body);
  return body.length;
}

export async function serveStaticAsset(
  req: IncomingMessage,
  path: string,
  method: string,
  res: ServerResponse,
): Promise<number> {
  const root = resolve('dist');
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new HttpError(400, '请求路径无效');
  }
  const file = resolve(root, '.' + decoded);
  if (file !== root && !file.startsWith(root + sep)) throw new HttpError(404, '页面不存在');
  let target: string | null = null;
  let info: Stats | undefined;
  try {
    const candidate = await stat(file);
    if (candidate.isFile()) {
      target = file;
      info = candidate;
    }
  } catch {
    /* Fall back to SPA index when path has no file extension. */
  }
  if (!target) {
    target = path.includes('.') ? null : resolve(root, 'index.html');
    if (target) {
      try {
        info = await stat(target);
      } catch {
        target = null;
      }
    }
  }
  if (!target || !info) throw new HttpError(404, '网页尚未构建，请运行 npm run build');
  let realTarget: string;
  let realRoot: string;
  try {
    [realTarget, realRoot] = await Promise.all([realpath(target), realpath(root)]);
  } catch {
    throw new HttpError(404, '网页尚未构建，请运行 npm run build');
  }
  if (!realTarget.startsWith(realRoot + sep)) throw new HttpError(404, '页面不存在');

  const ext = extname(target);
  const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
  const isHashed = HASHED_ASSET_PATTERN.test(decoded) && target === file;
  res.setHeader('Cache-Control', isHashed ? 'public, max-age=31536000, immutable' : 'no-cache');
  res.setHeader('ETag', etag);
  res.setHeader('Content-Type', STATIC_MIME[ext] || 'application/octet-stream');
  if (COMPRESSIBLE_EXTS.has(ext)) res.setHeader('Vary', 'Accept-Encoding');

  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, {});
    res.end();
    return 0;
  }
  if (method === 'HEAD') {
    res.end();
    return 0;
  }

  const encoding = COMPRESSIBLE_EXTS.has(ext)
    ? negotiateEncoding(req.headers['accept-encoding'])
    : undefined;
  if (encoding && info.size >= COMPRESS_MIN_BYTES) {
    const cacheKey = `${realTarget}:${info.size}:${Math.trunc(info.mtimeMs)}:${encoding}`;
    const cached = staticCompressedCache.get(cacheKey);
    if (cached) {
      res.setHeader('Content-Encoding', encoding);
      res.end(cached);
      return cached.length;
    }
    const content = await readFile(target);
    const compressed = await compressPayload(content, encoding);
    if (compressed.encoding) {
      if (staticCompressedCache.size >= STATIC_CACHE_LIMIT) {
        const oldest = staticCompressedCache.keys().next().value;
        if (oldest) staticCompressedCache.delete(oldest);
      }
      staticCompressedCache.set(cacheKey, compressed.body);
      res.setHeader('Content-Encoding', compressed.encoding);
    }
    res.end(compressed.body);
    return compressed.body.length;
  }
  const content = await readFile(target);
  res.end(content);
  return content.length;
}
