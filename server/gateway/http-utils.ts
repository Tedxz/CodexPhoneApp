import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { SessionSettings } from '../../shared/protocol.js';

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

export async function serveStaticAsset(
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
  try {
    if ((await stat(file)).isFile()) target = file;
  } catch {
    /* Fall back to SPA index when path has no file extension. */
  }
  if (!target) target = path.includes('.') ? null : resolve(root, 'index.html');
  if (!target) throw new HttpError(404, '网页尚未构建，请运行 npm run build');
  let realTarget: string;
  let realRoot: string;
  try {
    [realTarget, realRoot] = await Promise.all([realpath(target), realpath(root)]);
  } catch {
    throw new HttpError(404, '网页尚未构建，请运行 npm run build');
  }
  if (!realTarget.startsWith(realRoot + sep)) throw new HttpError(404, '页面不存在');
  res.setHeader('Content-Type', STATIC_MIME[extname(target)] || 'application/octet-stream');
  if (method === 'HEAD') {
    res.end();
    return 0;
  }
  const content = await readFile(target);
  res.end(content);
  return content.length;
}
