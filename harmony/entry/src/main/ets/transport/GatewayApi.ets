import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { deviceInfo } from '@kit.BasicServicesKit';
import {
  Bootstrap, ClientType, Device, DevicePage, ErrorReply, ModelPage, PairReply,
  ThreadPage, ThreadSnapshot, HistorySyncCursor, UploadResult, WorkspacePage, TargetPage, RateLimitsSnapshot, PermissionOptions
} from '../model/Protocol';
import { diagnosticLog } from './Diagnostics';
import { diagnosticOperation, utf8Bytes, sanitizeDiagnosticReport } from '../model/Diagnostics';
import { extractSessionCookie, isSessionCookie, normalizeOrigin, safeImagePath } from './Endpoint';

interface ClientIdentityInput {
  clientKey: string;
  clientType: ClientType;
}

interface PairInput extends ClientIdentityInput {
  token: string;
  name: string;
}

interface HistoryPrefetchInput { history?: HistorySyncCursor }

interface GatewayHeaders {
  Accept: string;
  Origin: string;
  Cookie: string;
  'X-Codex-Phone': string;
  'Content-Type': string;
}

export class GatewayError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** One origin-bound cookie jar; never uses a system/global WebView cookie store. */
export class GatewayApi {
  readonly origin: string;
  cookie: string;
  readonly targetId: string;
  readonly legacy: boolean;
  get targetPrefix(): string { return this.legacy ? '/api/v1' : `/api/v1/targets/${encodeURIComponent(this.targetId)}`; }

  constructor(serverUrl: string, cookie: string = '', targetId: string = 'local', legacy: boolean = true) {
    this.origin = normalizeOrigin(serverUrl);
    if (cookie && !isSessionCookie(cookie)) throw new GatewayError('登录凭据格式无效，请重新配对。', 401);
    this.cookie = cookie;
    this.targetId = targetId;
    this.legacy = legacy;
  }

  async pair(token: string, name: string, clientKey: string): Promise<Device> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token.trim())) throw new GatewayError('请填写电脑生成的有效配对凭据。', 400);
    if (!/^[A-Za-z0-9_-]{43}$/.test(clientKey)) throw new GatewayError('客户端身份无效，请重试。', 400);
    const body: PairInput = { token: token.trim(), name: name.trim().slice(0, 80) || 'HarmonyOS 手机', clientKey: clientKey, clientType: 'harmony' };
    const response = await this.request('/api/v1/pair', http.RequestMethod.POST, JSON.stringify(body));
    const cookie = extractSessionCookie(response.cookies || '') || extractSessionCookie(JSON.stringify(response.header));
    if (!cookie) throw new GatewayError('配对响应缺少登录凭据，请重新生成配对码后再试。', 502);
    const result = this.parse(this.responseText(response)) as PairReply;
    if (!result.device || !result.device.id) throw new GatewayError('配对响应格式无效，请重试。', 502);
    this.cookie = cookie;
    return result.device;
  }

  async bootstrap(timeoutMs: number = 60000, includeProjects: boolean = true): Promise<Bootstrap> {
    return this.parse(await this.targetJson(includeProjects ? '/bootstrap' : '/bootstrap?projects=0', timeoutMs)) as Bootstrap;
  }

  async targets(): Promise<TargetPage> {
    return this.parse(this.responseText(await this.request('/api/v1/targets', http.RequestMethod.GET, undefined, 'application/json', false, 5000))) as TargetPage;
  }

  async identify(clientKey: string): Promise<Device> {
    if (!this.cookie) throw new GatewayError('请先登录，再识别当前客户端。', 401);
    if (!/^[A-Za-z0-9_-]{43}$/.test(clientKey)) throw new GatewayError('客户端身份无效，请重试。', 400);
    const body: ClientIdentityInput = { clientKey: clientKey, clientType: 'harmony' };
    const result = this.parse(await this.json('/devices/current/identify', http.RequestMethod.POST, JSON.stringify(body))) as PairReply;
    if (!result.device || !result.device.id) throw new GatewayError('客户端识别响应格式无效，请重试。', 502);
    return result.device;
  }

  async threads(search: string = '', cwd?: string, cursor?: string, indexed: boolean = false): Promise<ThreadPage> {
    let path = `/threads?search=${encodeURIComponent(search)}`;
    if (cwd !== undefined) path += `&cwd=${encodeURIComponent(cwd)}`;
    if (cursor) path += `&cursor=${encodeURIComponent(cursor)}`;
    if (indexed) path += '&indexed=1';
    return this.parse(await this.targetJson(path)) as ThreadPage;
  }

  async workspaces(indexed: boolean = false): Promise<WorkspacePage> {
    return this.parse(await this.targetJson(indexed ? '/workspaces?indexed=1' : '/workspaces')) as WorkspacePage;
  }

  async snapshot(id: string, cursor?: string, preview: boolean = false): Promise<ThreadSnapshot> {
    const path = `/threads/${encodeURIComponent(id)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : preview ? '?preview=1' : ''}`;
    return this.parse(await this.targetJson(path, preview && !cursor ? 15000 : 60000)) as ThreadSnapshot;
  }

  async historyPrefetch(id: string, history?: HistorySyncCursor): Promise<ThreadSnapshot> {
    const input: HistoryPrefetchInput = { history: history };
    const response = await this.request(`${this.targetPrefix}/threads/${encodeURIComponent(id)}/history`,
      http.RequestMethod.POST, JSON.stringify(input), 'application/json', false, 15000);
    return this.parse(this.responseText(response)) as ThreadSnapshot;
  }

  async diagnostics(): Promise<string> {
    return sanitizeDiagnosticReport(await this.targetJson('/diagnostics', 5000), 'gateway');
  }

  async models(): Promise<ModelPage> {
    return this.parse(await this.targetJson('/models')) as ModelPage;
  }

  async rateLimits(): Promise<RateLimitsSnapshot> {
    return this.parse(await this.targetJson('/rate-limits', 5000)) as RateLimitsSnapshot;
  }

  async permissionOptions(threadId: string): Promise<PermissionOptions> {
    return this.parse(await this.targetJson(`/threads/${encodeURIComponent(threadId)}/permission-options`, 5000)) as PermissionOptions;
  }

  async devices(): Promise<DevicePage> {
    return this.parse(await this.json('/devices')) as DevicePage;
  }

  async revoke(id: string): Promise<void> {
    await this.json(`/devices/${encodeURIComponent(id)}`, http.RequestMethod.DELETE);
  }

  async logout(): Promise<void> {
    await this.json('/logout', http.RequestMethod.POST, '{}');
    this.cookie = '';
  }

  async upload(bytes: ArrayBuffer, mime: string): Promise<UploadResult> {
    if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') throw new GatewayError('请选择 PNG、JPEG 或 WebP 图片。', 400);
    if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) throw new GatewayError('单张图片不能超过 10 MiB。', 413);
    const response = await this.request(`${this.targetPrefix}/uploads`, http.RequestMethod.POST, bytes, mime);
    return this.parse(this.responseText(response)) as UploadResult;
  }

  async image(path: string): Promise<ArrayBuffer> {
    if (!safeImagePath(path) || !path.startsWith(`${this.targetPrefix}/uploads/`)) throw new GatewayError('图片地址不属于当前网关。', 400);
    const response = await this.request(path, http.RequestMethod.GET, undefined, '', true);
    if (!(response.result instanceof ArrayBuffer)) throw new GatewayError('图片响应格式无效。', 502);
    if (response.result.byteLength > 10 * 1024 * 1024) throw new GatewayError('图片超过大小限制。', 413);
    return response.result;
  }

  private async targetJson(path: string, timeoutMs: number = 60000): Promise<string> {
    return this.responseText(await this.request(`${this.targetPrefix}${path}`, http.RequestMethod.GET, undefined, 'application/json', false, timeoutMs));
  }

  private async json(path: string, method: http.RequestMethod = http.RequestMethod.GET, body?: string): Promise<string> {
    return this.responseText(await this.request(`/api/v1${path}`, method, body));
  }

  private async request(path: string, method: http.RequestMethod, body?: string | ArrayBuffer, contentType: string = 'application/json', binary: boolean = false, timeoutMs: number = 60000): Promise<http.HttpResponse> {
    const startedAt = Date.now();
    const operation = diagnosticOperation(path);
    let responseStatus: number = 0;
    let responseBytes: number = 0;
    diagnosticLog.record({ at: startedAt, layer: 'http', action: 'request', outcome: 'start', operation: operation });
    const task = http.createHttp();
    let redirectBlocked = false;
    // Gateways serve these endpoints directly. On older systems, cancel when
    // a redirect header is observed; API 23+ also disables redirects natively.
    task.on('headersReceive', (headers: Object) => {
      if (/"location"\s*:/i.test(JSON.stringify(headers))) {
        redirectBlocked = true;
        task.destroy();
      }
    });
    const headers: GatewayHeaders = {
      Accept: binary ? 'image/png,image/jpeg,image/webp' : 'application/json',
      Origin: this.origin,
      Cookie: this.cookie,
      'X-Codex-Phone': '1',
      'Content-Type': contentType
    };
    const options: http.HttpRequestOptions = {
      method: method,
      header: headers,
      extraData: body,
      expectDataType: binary ? http.HttpDataType.ARRAY_BUFFER : http.HttpDataType.STRING,
      usingCache: false,
      connectTimeout: Math.min(15000, timeoutMs),
      readTimeout: timeoutMs,
      maxLimit: binary ? 10 * 1024 * 1024 : 5 * 1024 * 1024
    };
    if (deviceInfo.sdkApiVersion >= 23) options.maxRedirects = 0;
    try {
      const response = await task.request(`${this.origin}${path}`, options);
      responseStatus = response.responseCode;
      responseBytes = response.result instanceof ArrayBuffer ? response.result.byteLength : utf8Bytes(this.responseText(response));
      if (redirectBlocked || (response.responseCode >= 300 && response.responseCode < 400)) {
        throw new GatewayError('网关地址发生跳转，请直接填写最终访问地址后重新配对。', 502);
      }
      if (response.responseCode < 200 || response.responseCode >= 300) {
        let message = `请求失败（${response.responseCode}）。`;
        try {
          const failure = JSON.parse(this.responseText(response)) as ErrorReply;
          message = failure.error?.message || failure.message || message;
        } catch { /* Keep the status if a reverse proxy returns HTML. */ }
        throw new GatewayError(message, response.responseCode);
      }
      diagnosticLog.record({ at: Date.now(), layer: 'http', action: 'response', outcome: 'success', operation: operation, status: responseStatus, durationMs: Date.now() - startedAt, bytes: responseBytes });
      return response;
    } catch (caught) {
      diagnosticLog.record({ at: Date.now(), layer: 'http', action: 'response', outcome: 'failure', operation: operation, status: responseStatus, durationMs: Date.now() - startedAt, bytes: responseBytes });
      if (caught instanceof GatewayError) throw caught;
      if (redirectBlocked) throw new GatewayError('网关地址发生跳转，请填写最终地址。', 502);
      throw new GatewayError('无法连接电脑，请检查网关地址、局域网或 Tailscale 连接。', 0);
    } finally {
      task.destroy();
    }
  }

  private parse(text: string): Object {
    try {
      const parsed = JSON.parse(text) as Object;
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('invalid');
      return parsed;
    } catch {
      throw new GatewayError('网关响应格式无效，请检查访问地址后重试。', 502);
    }
  }

  private responseText(response: http.HttpResponse): string {
    if (typeof response.result === 'string') return response.result;
    if (response.result instanceof ArrayBuffer) return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(response.result));
    return JSON.stringify(response.result);
  }
}
