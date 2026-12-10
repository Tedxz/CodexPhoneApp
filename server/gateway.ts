import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { readFileSync, existsSync, statSync, realpathSync, watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { Config } from './config.js';
import { AuthError, AuthStore, PairingLimiter, sessionToken, sessionCookie } from './auth.js';
import { MAX_IMAGE_BYTES } from './uploads.js';
import { normalizeThreadName } from './errors.js';
import type { BackendAdapter } from './backend.js';
import { TargetManager, type TargetRuntime } from './targets.js';
import { GatewayDiagnostics } from './diagnostics.js';
import { HistoryStore } from './history-store.js';
import { CatalogCache } from './catalog-cache.js';
import { historyPreview, historyReply } from './history-reply.js';
import { creationProjects, manualWorkspacePath } from './creation-projects.js';
import { diagnosticOperation, utf8Bytes } from '../shared/diagnostics.js';
import type {
  ConversationItem,
  ClientType,
  Device,
  GatewayEvent,
  RequestAnswer,
  SessionSettings,
  ThreadSnapshot,
  TargetSummary,
} from '../shared/protocol.js';

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'BAD_REQUEST',
  ) {
    super(message);
  }
}
function text(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || !value || value.length > max)
    throw new HttpError(400, `${name} 无效`);
  return value;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, '无效的请求对象');
  return value as Record<string, unknown>;
}
function settings(value: Record<string, unknown>): SessionSettings {
  if (value.mode !== undefined && !['default', 'plan'].includes(String(value.mode)))
    throw new HttpError(400, '无效的会话模式');
  return {
    ...(value.model !== undefined ? { model: text(value.model, '模型') } : {}),
    ...(value.effort !== undefined ? { effort: text(value.effort, '推理强度', 30) } : {}),
    ...(value.mode !== undefined ? { mode: value.mode as SessionSettings['mode'] } : {}),
  };
}
async function body(req: IncomingMessage, max: number): Promise<Buffer> {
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
export function createGateway(
  config: Config,
  backend: BackendAdapter | Pick<TargetManager, 'all' | 'get' | 'close'>,
) {
  const targets = 'all' in backend ? backend : new TargetManager(config, backend);
  const auth = new AuthStore(config.dataDir);
  const limiter = new PairingLimiter();
  const diagnostics = new GatewayDiagnostics();
  const historyStore = new HistoryStore(config.dataDir);
  const catalogs = new CatalogCache(config.dataDir);
  // A reused target ID must not reveal history from a different backend/account.
  const cacheScopes = new Map(
    targets.all().map((target) => [
      target.id,
      createHash('sha256')
        .update(
          JSON.stringify([
            config.publicUrl,
            target.id,
            config.sshTargets?.find((entry) => entry.id === target.id) ?? config.socketPath,
          ]),
        )
        .digest('hex'),
    ]),
  );
  let closing = false;
  const origins = new Set(config.allowedOrigins);
  const hosts = new Set(config.allowedOrigins.map((x) => new URL(x).host));
  const secure = config.publicUrl.startsWith('https:') || !!config.tls;
  const cursors = new Map(
    targets.all().map((target) => [target.id, { epoch: randomUUID(), seq: 0 }]),
  );
  const clients = new Map<
    WebSocket,
    {
      token: string;
      device: Device;
      target: TargetRuntime;
      legacy: boolean;
      busy: number;
      alive: boolean;
      threadId?: string;
    }
  >();
  const rpcCache = new Map<
    string,
    { digest: string; promise: Promise<unknown>; createdAt: number }
  >();
  const commandLocks = new Set<string>();
  function validateOrigin(req: IncomingMessage, required = false) {
    if (!hosts.has(req.headers.host || ''))
      throw new HttpError(403, '不允许的访问地址', 'ORIGIN_DENIED');
    const origin = req.headers.origin;
    if ((required && !origin) || (origin && !origins.has(origin)))
      throw new HttpError(403, '请求来源不受信任', 'ORIGIN_DENIED');
  }
  function deviceFor(req: IncomingMessage) {
    const device = auth.touch(sessionToken(req.headers.cookie));
    if (!device) throw new HttpError(401, '请先配对设备', 'UNAUTHORIZED');
    return device;
  }
  function targetSummary(target: TargetRuntime): TargetSummary {
    return {
      id: target.id,
      name: target.name,
      kind: target.kind,
      connection: target.connection,
      capabilities: target.capabilities,
    };
  }
  function targetFor(id: string): TargetRuntime {
    const target = targets.get(id);
    if (!target) throw new HttpError(404, '目标机器不存在', 'TARGET_NOT_FOUND');
    return target;
  }
  function requireBackend(target: TargetRuntime): void {
    const connection = target.connection;
    if (!connection.connected)
      throw new HttpError(503, connection.message, connection.errorCode || 'BACKEND_UNAVAILABLE');
  }
  function imageUrl(target: TargetRuntime, id: string, legacy: boolean): string {
    return legacy
      ? `/api/v1/uploads/${id}`
      : `/api/v1/targets/${encodeURIComponent(target.id)}/uploads/${id}`;
  }
  function itemForBrowser(
    item: ConversationItem,
    target: TargetRuntime,
    legacy: boolean,
  ): ConversationItem {
    return {
      ...item,
      images: item.images?.flatMap((path) => {
        const stored = target.uploads.urlForPath(path);
        const id = stored?.match(/\/uploads\/([a-f0-9-]{36})$/)?.[1];
        return id ? [imageUrl(target, id, legacy)] : [];
      }),
    };
  }
  function snapshotForBrowser(snapshot: ThreadSnapshot, target: TargetRuntime, legacy: boolean) {
    return {
      ...snapshot,
      items: snapshot.items.map((item) => itemForBrowser(item, target, legacy)),
      ...(snapshot.contextUser
        ? { contextUser: itemForBrowser(snapshot.contextUser, target, legacy) }
        : {}),
      eventCursor: { ...cursors.get(target.id)! },
    };
  }
  function rememberedSnapshot(snapshot: ThreadSnapshot, target: TargetRuntime): ThreadSnapshot {
    const canonical = historyReply(snapshotForBrowser(snapshot, target, false));
    void historyStore.put(cacheScopes.get(target.id)!, canonical).catch(() => {});
    return canonical;
  }
  function legacySnapshot(snapshot: ThreadSnapshot): ThreadSnapshot {
    const item = (value: ConversationItem): ConversationItem => ({
      ...value,
      images: value.images?.map((url) =>
        url.replace('/api/v1/targets/local/uploads/', '/api/v1/uploads/'),
      ),
    });
    return historyReply({
      ...snapshot,
      items: snapshot.items.map(item),
      ...(snapshot.contextUser ? { contextUser: item(snapshot.contextUser) } : {}),
    });
  }
  function send(ws: WebSocket, message: unknown): number {
    if (ws.readyState !== WebSocket.OPEN) return 0;
    if (ws.bufferedAmount > 2 * 1024 * 1024) {
      const client = clients.get(ws);
      if (client)
        diagnostics.record(client.device.id, client.target.id, {
          at: Date.now(),
          layer: 'websocket',
          action: 'backpressure',
          outcome: 'failure',
          bytes: ws.bufferedAmount,
          closeCode: 1013,
        });
      ws.close(1013, 'Client too slow; reconnect');
      return 0;
    }
    const content = JSON.stringify(message);
    ws.send(content);
    return utf8Bytes(content);
  }
  function revokeSockets() {
    for (const [ws, client] of clients)
      if (!auth.authenticate(client.token)) {
        ws.close(4001, 'Device revoked or expired');
        diagnostics.removeDevice(client.device.id);
      }
  }
  const listeners = targets.all().map((target) => {
    let backendConnected = target.connection.connected;
    diagnostics.backend(target.id, backendConnected);
    const onEvent = (event: GatewayEvent) => {
      if (
        event.type === 'thread.changed' ||
        event.type === 'turn.completed' ||
        event.type === 'connection'
      )
        catalogs.invalidate(cacheScopes.get(target.id)!);
      void historyStore
        .event(
          cacheScopes.get(target.id)!,
          event.type === 'item.updated'
            ? { ...event, item: itemForBrowser(event.item, target, false) }
            : event,
        )
        .catch(() => {});
      if (event.type === 'connection' && backendConnected !== target.connection.connected) {
        backendConnected = target.connection.connected;
        diagnostics.backend(target.id, backendConnected);
      }
      const cursor = cursors.get(target.id)!;
      cursor.seq++;
      // Each target is an independent stream. Legacy and scoped clients for local share its cursor.
      for (const [ws, client] of clients) {
        if (client.target.id !== target.id) continue;
        if (!auth.authenticate(client.token)) {
          ws.close(4001);
          continue;
        }
        const safeEvent =
          event.type === 'item.updated'
            ? { ...event, item: itemForBrowser(event.item, target, client.legacy) }
            : event.type === 'connection'
              ? { ...event, connection: target.connection }
              : event;
        send(ws, { type: 'event', ...cursor, event: safeEvent });
      }
    };
    target.codex.on('event', onEvent);
    return { target, onEvent };
  });

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const startedAt = Date.now();
    let selectedDevice: Device | undefined;
    let selectedTarget: TargetRuntime | undefined;
    let responseBytes = 0;
    let responseStatus = 200;
    function json(response: ServerResponse, status: number, value: unknown) {
      const content = JSON.stringify(value);
      responseBytes = utf8Bytes(content);
      responseStatus = status;
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(content);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      validateOrigin(req);
      const url = new URL(req.url || '/', config.publicUrl);
      let path = url.pathname;
      const method = req.method || 'GET';
      if (!['GET', 'HEAD'].includes(method)) {
        validateOrigin(req, true);
        if (req.headers['x-codex-phone'] !== '1') throw new HttpError(403, '缺少请求校验头');
      }
      if (path === '/api/v1/health' && method === 'GET') return json(res, 200, { ok: true });
      if (path === '/api/v1/pair' && method === 'POST') {
        if (!limiter.allow(req.socket.remoteAddress || 'unknown'))
          throw new HttpError(429, '尝试次数过多，请稍后重试');
        if (!req.headers['content-type']?.startsWith('application/json'))
          throw new HttpError(415, '需要 JSON 请求');
        const input = object(JSON.parse((await body(req, 2048)).toString()));
        const result = auth.pair(
          text(input.token, '配对凭据', 100),
          typeof input.name === 'string' ? input.name : '我的手机',
          {
            clientKey: input.clientKey as string | undefined,
            clientType: input.clientType as ClientType | undefined,
            sessionToken: sessionToken(req.headers.cookie),
            origin: req.headers.origin,
          },
        );
        if (!result)
          throw new HttpError(401, '配对凭据无效或已过期，请在电脑重新生成', 'PAIRING_EXPIRED');
        revokeSockets();
        res.setHeader('Set-Cookie', sessionCookie(result.token, secure));
        return json(res, 200, { device: result.device });
      }
      if (path.startsWith('/api/')) {
        const device = deviceFor(req);
        selectedDevice = device;
        if (path === '/api/v1/devices/current/identify' && method === 'POST') {
          if (!req.headers['content-type']?.startsWith('application/json'))
            throw new HttpError(415, '需要 JSON 请求');
          const input = object(JSON.parse((await body(req, 2048)).toString()));
          const identified = auth.identify(
            sessionToken(req.headers.cookie),
            input.clientKey as string,
            input.clientType as ClientType,
            req.headers.origin,
          );
          if (!identified) throw new HttpError(401, '请先配对客户端', 'UNAUTHORIZED');
          return json(res, 200, { device: identified });
        }
        if (path === '/api/v1/logout' && method === 'POST') {
          auth.revokeSession(sessionToken(req.headers.cookie));
          revokeSockets();
          diagnostics.removeDevice(device.id);
          res.setHeader('Set-Cookie', sessionCookie('', secure, true));
          return json(res, 200, { ok: true });
        }
        if (path === '/api/v1/devices' && method === 'GET')
          return json(res, 200, {
            data: auth.list().map((x) => ({ ...x, current: x.id === device.id })),
          });
        const deviceMatch = /^\/api\/v1\/devices\/([a-f0-9-]{36})$/.exec(path);
        if (deviceMatch && method === 'DELETE') {
          auth.revoke(deviceMatch[1]);
          revokeSockets();
          diagnostics.removeDevice(deviceMatch[1]);
          return json(res, 200, { ok: true });
        }
        if (path === '/api/v1/targets' && method === 'GET')
          return json(res, 200, { data: targets.all().map(targetSummary) });
        const targetMatch = /^\/api\/v1\/targets\/([^/]+)(\/.*)$/.exec(path);
        const legacy = !targetMatch;
        selectedTarget = targetFor(targetMatch ? decodeURIComponent(targetMatch[1]) : 'local');
        const target = selectedTarget;
        const codex = target.codex;
        const uploads = target.uploads;
        if (targetMatch) path = '/api/v1' + targetMatch[2];
        if (path === '/api/v1/diagnostics' && method === 'GET')
          return json(res, 200, diagnostics.report(device.id, target.id));
        if (path === '/api/v1/bootstrap' && method === 'GET') {
          let projects = creationProjects(target.projects, [], target.kind);
          let projectsWarning: string | undefined;
          if (url.searchParams.get('projects') !== '0') {
            if (target.connection.connected) {
              try {
                projects = creationProjects(
                  target.projects,
                  await codex.listWorkspaces(),
                  target.kind,
                );
              } catch {
                projectsWarning = '工作区列表读取失败，暂仅显示已配置工作区。请刷新后重试。';
              }
            } else {
              projectsWarning = '目标机器离线，暂仅显示已配置工作区；连接恢复后可刷新完整列表。';
            }
          }
          deviceFor(req);
          return json(res, 200, {
            device,
            projects,
            ...(projectsWarning ? { projectsWarning } : {}),
            connection: target.connection,
            capabilities: target.capabilities,
            ...(!legacy ? { target: targetSummary(target) } : {}),
          });
        }
        const previewMatch = /^\/api\/v1\/threads\/([^/]+)$/.exec(path);
        if (
          method === 'GET' &&
          previewMatch &&
          url.searchParams.get('preview') === '1' &&
          !url.searchParams.has('cursor')
        ) {
          const cached = await historyStore.get(
            cacheScopes.get(target.id)!,
            decodeURIComponent(previewMatch[1]),
          );
          if (cached) return json(res, 200, legacy ? legacySnapshot(cached) : cached);
        }
        const catalogQuery =
          path === '/api/v1/workspaces'
            ? { kind: 'workspaces' }
            : path === '/api/v1/threads'
              ? {
                  kind: 'threads',
                  cursor: url.searchParams.get('cursor') || undefined,
                  search: url.searchParams.get('search')?.slice(0, 200) || undefined,
                  cwd: url.searchParams.get('cwd') ?? undefined,
                }
              : undefined;
        if (
          method === 'GET' &&
          catalogQuery &&
          url.searchParams.get('indexed') === '1' &&
          url.searchParams.get('force') !== '1'
        ) {
          const cached = await catalogs.peek(cacheScopes.get(target.id)!, catalogQuery);
          if (cached) return json(res, 200, cached);
        }
        if (method === 'GET' && /^\/api\/v1\/(workspaces|models|threads(?:\/[^/]+)?)$/.test(path))
          requireBackend(target);
        if (method === 'GET' && catalogQuery && url.searchParams.get('force') === '1')
          codex.invalidateCatalog?.();
        if (path === '/api/v1/workspaces' && method === 'GET')
          return json(
            res,
            200,
            await catalogs.read(
              cacheScopes.get(target.id)!,
              { kind: 'workspaces' },
              url.searchParams.get('indexed') === '1',
              async () => ({
                data: await codex.listWorkspaces(url.searchParams.get('indexed') === '1'),
              }),
              url.searchParams.get('force') === '1',
            ),
          );
        if (path === '/api/v1/threads' && method === 'GET')
          return json(
            res,
            200,
            await catalogs.read(
              cacheScopes.get(target.id)!,
              {
                kind: 'threads',
                cursor: url.searchParams.get('cursor') || undefined,
                search: url.searchParams.get('search')?.slice(0, 200) || undefined,
                cwd: url.searchParams.get('cwd') ?? undefined,
              },
              url.searchParams.get('indexed') === '1',
              () =>
                codex.listThreads({
                  cursor: url.searchParams.get('cursor') || undefined,
                  search: url.searchParams.get('search')?.slice(0, 200) || undefined,
                  cwd: url.searchParams.get('cwd') ?? undefined,
                  ...(url.searchParams.get('indexed') === '1' ? { indexed: true } : {}),
                }),
              url.searchParams.get('force') === '1',
            ),
          );
        const threadMatch = /^\/api\/v1\/threads\/([^/]+)$/.exec(path);
        const historyMatch = /^\/api\/v1\/threads\/([^/]+)\/history$/.exec(path);
        if (historyMatch && method === 'POST') {
          if (!req.headers['content-type']?.startsWith('application/json'))
            throw new HttpError(415, '需要 JSON 请求');
          const input = object(JSON.parse((await body(req, 128 * 1024)).toString()));
          if (Object.keys(input).some((key) => key !== 'history') || url.search)
            throw new HttpError(400, '历史预加载仅接受增量校验信息');
          const id = text(decodeURIComponent(historyMatch[1]), '会话 ID', 512);
          requireBackend(target);
          const snapshot = await codex.snapshot(id, undefined, { waitForHistoryCheck: true });
          // Authentication may have been revoked during an expensive native history read.
          deviceFor(req);
          const canonical = historyPreview(snapshotForBrowser(snapshot, target, false));
          await historyStore.put(cacheScopes.get(target.id)!, { ...canonical, cache: undefined });
          const preview = legacy ? legacySnapshot(canonical) : canonical;
          return json(res, 200, historyReply(preview, input.history));
        }
        if (threadMatch && method === 'GET') {
          const id = decodeURIComponent(threadMatch[1]);
          const cursor = url.searchParams.get('cursor') || undefined;
          const snapshot =
            !cursor && url.searchParams.get('force') === '1' && codex.refreshSnapshot
              ? await codex.refreshSnapshot(id)
              : await codex.snapshot(id, cursor);
          if (cursor) return json(res, 200, snapshotForBrowser(snapshot, target, legacy));
          const response = rememberedSnapshot(snapshot, target);
          return json(res, 200, legacy ? legacySnapshot(response) : response);
        }
        if (path === '/api/v1/models' && method === 'GET')
          return json(res, 200, { data: await codex.models() });
        const permissionOptionsMatch = /^\/api\/v1\/threads\/([^/]+)\/permission-options$/.exec(
          path,
        );
        if (permissionOptionsMatch && method === 'GET')
          return json(
            res,
            200,
            await codex.permissionOptions(decodeURIComponent(permissionOptionsMatch[1])),
          );
        if (path === '/api/v1/rate-limits' && method === 'GET')
          return json(res, 200, await codex.rateLimits());
        if (path === '/api/v1/uploads' && method === 'POST') {
          const bytes = await body(req, MAX_IMAGE_BYTES);
          try {
            const saved = uploads.save(bytes, req.headers['content-type'] || '');
            return json(res, 201, { ...saved, url: imageUrl(target, saved.id, legacy) });
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
        }
        const imageMatch = /^\/api\/v1\/uploads\/([a-f0-9-]{36})$/.exec(path);
        if (imageMatch && method === 'GET') {
          const image = uploads.get(imageMatch[1]);
          if (!image) throw new HttpError(404, '图片不存在');
          res.setHeader('Content-Type', image.mime);
          const content = readFileSync(image.path);
          responseBytes = content.length;
          res.end(content);
          return;
        }
        throw new HttpError(404, '接口不存在', 'NOT_FOUND');
      }
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, '不支持此方法');
      const root = resolve('dist');
      const file = resolve(root, '.' + decodeURIComponent(path));
      if (file !== root && !file.startsWith(root + sep)) throw new HttpError(404, '页面不存在');
      const target =
        existsSync(file) && statSync(file).isFile()
          ? file
          : path.includes('.')
            ? null
            : resolve(root, 'index.html');
      if (!target || !existsSync(target))
        throw new HttpError(404, '网页尚未构建，请运行 npm run build');
      if (!realpathSync(target).startsWith(realpathSync(root) + sep))
        throw new HttpError(404, '页面不存在');
      const mime: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
        '.webmanifest': 'application/manifest+json',
      };
      res.setHeader('Content-Type', mime[extname(target)] || 'application/octet-stream');
      const content = method === 'HEAD' ? undefined : readFileSync(target);
      responseBytes = content?.length ?? 0;
      res.end(content);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const e = error as Error & { code?: string };
      const status =
        error instanceof HttpError || error instanceof AuthError
          ? error.status
          : error instanceof SyntaxError || error instanceof URIError
            ? 400
            : selectedTarget && !selectedTarget.connection.connected
              ? 503
              : 500;
      json(res, status, {
        error: {
          code: e.code || (status === 503 ? 'BACKEND_UNAVAILABLE' : 'REQUEST_FAILED'),
          message: status === 500 ? '请求失败，请查看连接状态后重试' : e.message,
        },
      });
    } finally {
      // Only authenticated, target-scoped requests belong in an exported device report.
      // No request IDs, URL strings, query parameters, headers or payloads are retained.
      if (selectedDevice && selectedTarget)
        diagnostics.record(selectedDevice.id, selectedTarget.id, {
          at: Date.now(),
          layer: 'http',
          action: 'request',
          outcome: responseStatus < 400 ? 'success' : 'failure',
          operation: diagnosticOperation(req.url || '/'),
          durationMs: Date.now() - startedAt,
          bytes: responseBytes,
          status: responseStatus,
        });
    }
  };
  const server = config.tls
    ? httpsServer(
        { cert: readFileSync(config.tls.cert), key: readFileSync(config.tls.key) },
        handler,
      )
    : httpServer(handler);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 512 * 1024,
    perMessageDeflate: false,
  });
  server.on('upgrade', (req, socket, head) => {
    let upgradeDevice: Device | undefined;
    let upgradeTarget: TargetRuntime | undefined;
    try {
      validateOrigin(req, true);
      const device = deviceFor(req);
      upgradeDevice = device;
      const targetMatch = /^\/api\/v1\/targets\/([^/]+)\/ws$/.exec(req.url || '');
      const legacy = req.url === '/api/v1/ws';
      if (!legacy && !targetMatch) throw new HttpError(404, 'Not found');
      const target = targetFor(legacy ? 'local' : decodeURIComponent(targetMatch![1]));
      upgradeTarget = target;
      const token = sessionToken(req.headers.cookie)!;
      if (clients.size >= 12) throw new HttpError(429, '连接数过多');
      wss.handleUpgrade(req, socket, head, (ws) => {
        const openedAt = Date.now();
        const client = {
          device,
          token,
          target,
          legacy,
          busy: 0,
          alive: true,
          threadId: undefined as string | undefined,
        };
        clients.set(ws, client);
        diagnostics.record(device.id, target.id, {
          at: openedAt,
          layer: 'websocket',
          action: 'open',
          outcome: 'success',
        });
        ws.on('error', () => {
          diagnostics.record(client.device.id, target.id, {
            at: Date.now(),
            layer: 'websocket',
            action: 'error',
            outcome: 'failure',
          });
        });
        ws.on('close', (closeCode: number) => {
          clients.delete(ws);
          if (closing) return;
          let authorized = false;
          try {
            authorized = !!auth.authenticate(token);
          } catch {
            // A diagnostic must never make a normal socket shutdown throw.
            return;
          }
          if (!authorized) {
            diagnostics.removeDevice(client.device.id);
            return;
          }
          diagnostics.record(client.device.id, target.id, {
            at: Date.now(),
            layer: 'websocket',
            action: 'close',
            outcome: closeCode === 1000 || closeCode === 1001 ? 'success' : 'failure',
            closeCode,
            durationMs: Date.now() - openedAt,
          });
        });
        ws.on('pong', () => {
          client.alive = true;
          try {
            const current = auth.touch(client.token);
            if (current) {
              client.device = current;
              if (client.threadId && target.connection.connected)
                target.codex.checkHistory?.(client.threadId);
            } else ws.close(4001, 'Client revoked or expired');
          } catch {
            ws.close(1013, 'Authorization store busy; reconnect');
          }
        });
        send(ws, {
          type: 'event',
          ...cursors.get(target.id)!,
          event: { type: 'connection', connection: target.connection },
        });
        ws.on('message', async (data) => {
          const startedAt = Date.now();
          let id = '';
          let operation = 'other';
          try {
            const current = auth.touch(token);
            if (!current) {
              ws.close(4001);
              return;
            }
            client.device = current;
            const request = object(JSON.parse(data.toString()));
            id = text(request.id, '请求 ID', 100);
            if (client.busy >= 8) throw new HttpError(429, '操作过于频繁');
            const method = text(request.method, '方法', 50);
            operation = method;
            const params = object(request.params);
            const cacheKey = JSON.stringify([current.id, target.id, id]);
            const digest = createHash('sha256')
              .update(JSON.stringify({ method, params }))
              .digest('hex');
            for (const [key, entry] of rpcCache)
              if (Date.now() - entry.createdAt > 3600_000) rpcCache.delete(key);
            let cached = rpcCache.get(cacheKey);
            if (cached && cached.digest !== digest)
              throw new HttpError(409, '请求 ID 已用于其他操作');
            if (!cached) {
              if (rpcCache.size >= 10000) throw new HttpError(429, '请求容量已满，请稍后重试');
              client.busy++;
              const promise = command(target, method, params, () => {
                if (!auth.authenticate(token))
                  throw new HttpError(401, '客户端授权已失效，尚未发送消息', 'UNAUTHORIZED');
              }).finally(() => {
                client.busy--;
              });
              cached = { digest, promise, createdAt: Date.now() };
              rpcCache.set(cacheKey, cached);
            }
            const result = await cached.promise;
            if (method === 'thread.subscribe' && typeof params.threadId === 'string')
              client.threadId = params.threadId;
            // Cache one canonical result so a retry across legacy/scoped local
            // connections cannot execute a mutation twice or return the wrong URL namespace.
            const response =
              legacy && (method === 'thread.subscribe' || method === 'thread.create')
                ? legacySnapshot(result as ThreadSnapshot)
                : method === 'thread.subscribe'
                  ? historyReply(result as ThreadSnapshot, params.history)
                  : result;
            const bytes = send(ws, { id, result: response });
            diagnostics.record(client.device.id, target.id, {
              at: Date.now(),
              layer: 'websocket',
              action: 'reply',
              outcome: bytes ? 'success' : 'unavailable',
              operation,
              durationMs: Date.now() - startedAt,
              bytes,
            });
          } catch (error) {
            const e = error as Error & { code?: string };
            const bytes = send(ws, {
              id,
              error: { code: e.code || 'REQUEST_FAILED', message: e.message || '操作失败' },
            });
            diagnostics.record(client.device.id, target.id, {
              at: Date.now(),
              layer: 'websocket',
              action: 'reply',
              outcome: 'failure',
              operation,
              durationMs: Date.now() - startedAt,
              bytes,
              status: error instanceof HttpError ? error.status : undefined,
            });
          }
        });
      });
    } catch (error) {
      if (upgradeDevice && upgradeTarget)
        diagnostics.record(upgradeDevice.id, upgradeTarget.id, {
          at: Date.now(),
          layer: 'websocket',
          action: 'connect',
          outcome: 'failure',
          status: error instanceof HttpError ? error.status : 403,
        });
      socket.end(
        `HTTP/1.1 ${error instanceof HttpError ? error.status : 403} Rejected\r\nConnection: close\r\n\r\n`,
      );
    }
  });
  async function command(
    target: TargetRuntime,
    method: string,
    p: Record<string, unknown>,
    assertAuthorized: () => void,
  ): Promise<unknown> {
    requireBackend(target);
    const assertReady = () => {
      assertAuthorized();
      requireBackend(target);
    };
    const codex = target.codex;
    if (method === 'thread.subscribe') {
      if (p.retryWrite !== undefined && typeof p.retryWrite !== 'boolean')
        throw new HttpError(400, 'retryWrite 必须为布尔值');
      if (p.forceRefresh !== undefined && typeof p.forceRefresh !== 'boolean')
        throw new HttpError(400, 'forceRefresh 必须为布尔值');
      const threadId = text(p.threadId, '会话 ID');
      if (p.forceRefresh === true) await codex.refreshSnapshot?.(threadId);
      return rememberedSnapshot(await codex.subscribe(threadId, p.retryWrite === true), target);
    }
    if (method === 'thread.create') {
      if (
        Object.keys(p).some((key) => !['projectId', 'cwd', 'model', 'effort', 'mode'].includes(key))
      )
        throw new HttpError(400, '新建会话仅接受工作区选项与模型设置');
      if (Object.hasOwn(p, 'projectId') === Object.hasOwn(p, 'cwd'))
        throw new HttpError(400, '请选择已有工作区或手动输入路径，二者只能提供一个');
      const chosenSettings = settings(p);
      if ('cwd' in p) {
        const cwd = manualWorkspacePath(p.cwd, target.kind);
        if (!cwd)
          throw new HttpError(
            400,
            '工作区必须是有效的绝对路径，最多 4096 字符且不含控制字符',
            'INVALID_WORKSPACE_PATH',
          );
        let isDirectory: boolean;
        try {
          isDirectory =
            target.kind === 'local'
              ? (await stat(cwd)).isDirectory()
              : await codex.workspaceDirectory(cwd);
        } catch (error) {
          assertReady();
          const code = (error as { code?: string })?.code;
          if (code === 'CODEX_-32601')
            throw new HttpError(
              503,
              '远端 Codex 暂不支持检查手动路径，请更新远端 Codex 或选择已有工作区',
              'WORKSPACE_CHECK_UNAVAILABLE',
            );
          if (code === 'ENOENT' || code === 'ENOTDIR')
            throw new HttpError(
              400,
              '工作区目录不存在，请输入已有目录的绝对路径',
              'WORKSPACE_UNAVAILABLE',
            );
          throw new HttpError(
            503,
            '无法检查工作区目录，请确认路径存在且可访问后重试',
            'WORKSPACE_CHECK_FAILED',
          );
        }
        assertReady();
        if (!isDirectory)
          throw new HttpError(400, '工作区路径不是目录，请选择已有目录', 'WORKSPACE_NOT_DIRECTORY');
        return snapshotForBrowser(
          await codex.createThread({ cwd, ...chosenSettings }, assertReady),
          target,
          false,
        );
      }
      const projectId = text(p.projectId, '工作区');
      let project = creationProjects(target.projects, [], target.kind).find(
        (x) => x.id === projectId,
      );
      if (!project) {
        try {
          project = creationProjects(
            target.projects,
            await codex.listWorkspaces(),
            target.kind,
          ).find((x) => x.id === projectId);
        } catch {
          assertReady();
          throw new HttpError(503, '无法核对工作区列表，请刷新后重试', 'WORKSPACES_UNAVAILABLE');
        }
      }
      assertReady();
      if (!project)
        throw new HttpError(400, '所选工作区已不可用，请刷新工作区列表', 'PROJECT_UNAVAILABLE');
      return snapshotForBrowser(
        await codex.createThread({ cwd: project.path, ...chosenSettings }, assertReady),
        target,
        false,
      );
    }
    if (method === 'thread.rename') {
      if (Object.keys(p).some((key) => !['threadId', 'name'].includes(key)))
        throw new HttpError(400, '修改名称只接受会话 ID 和名称');
      const threadId = text(p.threadId, '会话 ID');
      const name = normalizeThreadName(p.name);
      assertReady();
      return codex.renameThread(threadId, name, assertReady);
    }
    if (method === 'turn.send') {
      const threadId = text(p.threadId, '会话 ID');
      const message = typeof p.text === 'string' ? p.text.trim() : '';
      if (message.length > 64000) throw new HttpError(400, '消息过长');
      const ids = p.imageIds ?? [];
      if (!Array.isArray(ids) || ids.length > 8 || ids.some((x) => typeof x !== 'string'))
        throw new HttpError(400, '图片列表无效，最多 8 张');
      if (!message && !ids.length) throw new HttpError(400, '请输入消息或添加图片');
      const lockKey = JSON.stringify([target.id, threadId]);
      if (commandLocks.has(lockKey))
        throw new HttpError(409, '会话正在处理另一条发送请求，请同步状态后重试');
      commandLocks.add(lockKey);
      try {
        if (ids.length && !target.capabilities.images)
          throw new HttpError(
            409,
            '该机器的图片传输暂不可用，请检查连接配置',
            'IMAGES_UNAVAILABLE',
          );
        const imagePaths = await target.prepareImages(ids);
        assertReady();
        return await codex.send(
          {
            threadId,
            text: message,
            imagePaths,
            expectedTurnId:
              p.expectedTurnId === undefined ? undefined : text(p.expectedTurnId, '轮次 ID'),
            ...settings(p),
          },
          assertReady,
        );
      } finally {
        commandLocks.delete(lockKey);
      }
    }
    if (method === 'turn.interrupt')
      return codex.interrupt(text(p.threadId, '会话 ID'), text(p.turnId, '轮次 ID'));
    if (method === 'thread.permissions.update') {
      if (Object.keys(p).some((key) => !['threadId', 'profileId'].includes(key)))
        throw new HttpError(400, '权限切换只接受会话和后端提供的模式 ID');
      const threadId = text(p.threadId, '会话 ID');
      const lockKey = JSON.stringify([target.id, threadId]);
      if (commandLocks.has(lockKey))
        throw new HttpError(409, '会话正在处理另一条操作，请同步后重试');
      commandLocks.add(lockKey);
      try {
        return await codex.updatePermissions(
          threadId,
          text(p.profileId, '权限模式 ID', 200),
          assertReady,
        );
      } finally {
        commandLocks.delete(lockKey);
      }
    }
    if (method === 'request.respond') {
      const requestId = text(p.requestId, '审批 ID');
      const answer: RequestAnswer = {};
      if (p.decision !== undefined) {
        if (!['accept', 'decline', 'cancel'].includes(String(p.decision)))
          throw new HttpError(400, '无效的审批选项');
        answer.decision = p.decision as RequestAnswer['decision'];
      }
      if (p.answers !== undefined) {
        const values = object(p.answers);
        if (Object.keys(values).length > 30) throw new HttpError(400, '回答数量过多');
        for (const valuesArray of Object.values(values))
          if (
            !Array.isArray(valuesArray) ||
            valuesArray.length > 20 ||
            valuesArray.some((x) => typeof x !== 'string' || x.length > 10000)
          )
            throw new HttpError(400, '回答格式无效');
        answer.answers = values as Record<string, string[]>;
      }
      return codex.respond(requestId, answer);
    }
    throw new HttpError(400, '不支持的操作');
  }
  // Some macOS sandboxes / heavily loaded machines cannot allocate fs watchers.
  // Authentication on every action/event and the heartbeat remain authoritative.
  let authWatcher: ReturnType<typeof watch> | undefined;
  try {
    authWatcher = watch(resolve(config.dataDir, 'devices'), revokeSockets);
    authWatcher.on('error', () => authWatcher?.close());
  } catch {
    /* Fall back to heartbeat checks. */
  }
  const heartbeat = setInterval(() => {
    revokeSockets();
    for (const [ws, client] of clients) {
      if (!client.alive) {
        diagnostics.record(client.device.id, client.target.id, {
          at: Date.now(),
          layer: 'websocket',
          action: 'heartbeat',
          outcome: 'timeout',
          closeCode: 1006,
        });
        ws.terminate();
      } else {
        client.alive = false;
        ws.ping();
      }
    }
  }, 15_000);
  heartbeat.unref();
  return {
    server,
    auth,
    handler,
    wsServer: wss,
    async close() {
      closing = true;
      clearInterval(heartbeat);
      authWatcher?.close();
      for (const { target, onEvent } of listeners) target.codex.off('event', onEvent);
      for (const ws of clients.keys()) ws.terminate();
      diagnostics.clear();
      wss.close();
      await targets.close();
      await Promise.all([historyStore.close(), catalogs.flush()]);
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
