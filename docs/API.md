# 网关接口 v1

网页与 HarmonyOS 原生客户端使用同一网关。接口类型以 [`shared/protocol.ts`](../shared/protocol.ts) 为准；客户端不直接连接 Codex control socket，也不接收电脑端 Codex 登录凭据。

## Server 与目标机器

一个 Server 是一个已配对的网关入口，它可以管理本机和多个 SSH 目标。配对、设备授权、退出登录属于 Server；项目、会话、模型、图片和实时连接属于目标机器。已配对客户端可以访问该 Server 显式配置的全部目标。

`GET /api/v1/targets` 需要认证，返回 `{ data: TargetSummary[] }`。每个摘要包含 `id`、`name`、`kind`（`local` 或 `ssh`）、`connection`、`capabilities`。离线目标仍在列表中；`connection.stage`、`errorCode` 可用于区分 SSH 与 Codex 的连接问题，目录查询不等待全部目标上线。

新客户端使用 `/api/v1/targets/:targetId` 作为会话接口前缀：

| 方法与路径                                  | 作用                                                    |
| ------------------------------------------- | ------------------------------------------------------- |
| `GET /api/v1/targets/:targetId/bootstrap`   | 原 `Bootstrap` 加 `target` 摘要，项目和能力均来自该目标 |
| `GET /api/v1/targets/:targetId/workspaces`  | 目标工作路径列表                                        |
| `GET /api/v1/targets/:targetId/threads`     | 目标会话列表，查询参数不变                              |
| `GET /api/v1/targets/:targetId/threads/:id` | 目标会话快照与历史                                      |
| `GET /api/v1/targets/:targetId/models`      | 目标可用模型                                            |
| `GET /api/v1/targets/:targetId/diagnostics` | 当前客户端及目标的脱敏连接诊断                          |
| `POST /api/v1/targets/:targetId/uploads`    | 上传图片，返回该目标作用域的图片 URL                    |
| `GET /api/v1/targets/:targetId/uploads/:id` | 读取该目标托管图片                                      |
| `/api/v1/targets/:targetId/ws`              | 固定绑定该目标的实时连接，命令与事件结构不变            |

旧会话接口及 `/api/v1/ws` 始终指向 `local`，不会随其他客户端选择而改变。目标不存在返回 `404 TARGET_NOT_FOUND`，目标不可用不回退到本机。新客户端只有在旧网关的 `/targets` 明确返回 404 时才使用单机兼容模式；认证、网络或其他错误不触发回退。

同一会话 ID、审批 ID、上传 ID 在不同目标间不互通。事件 `epoch/seq`、发送锁及请求去重均按目标隔离。客户端使用 `(serverId, targetId, threadId)` 隔离草稿、附件与缓存，切换目标后丢弃旧上下文的迟到响应。实际部署见 [多 Server 与 SSH 机器配置](MULTI-SERVER.md)。

## 身份与 HTTP

入口须与 `publicUrl` 或 `allowedOrigins` 匹配。所有非 GET/HEAD 请求带 `Origin`、`X-Codex-Phone: 1`；JSON 请求带 `Content-Type: application/json`。配对成功后网关写入 30 天有效的 `codex_phone` HttpOnly、SameSite=Strict cookie；HTTPS 入口还设 Secure。客户端保留 cookie，并使用相同来源访问 HTTP/WS。原生客户端需使用 cookie jar 并携带配置入口的 Origin。

一次性配对凭据由电脑 CLI 生成，二维码 URL 将它放在 `#pair=...` 中。浏览器提取后通过 POST 兑换，不把凭据放入 HTTP 查询参数。服务端限流配对尝试。客户端撤销/退出后，其所有入口的登录与实时连接都失效。

客户端安装身份使用 32 字节安全随机数的无填充 base64url 值（43 字符），与会话 Cookie 分开保存。`clientKey` 与 `clientType`（`harmony` 或 `browser`）必须同时提供或同时省略；省略时兼容旧客户端，但每次配对仍是独立旧版授权。原生身份保存在禁止同步的 Asset Store 中，浏览器身份保存在当前站点 localStorage 中。浏览器不同 origin、不同浏览器和原生 App 分别识别；名称和 IP 不用于判定是否同一客户端。清除存储或卸载可能产生新身份。

同一身份再次兑换一次性凭据会复用客户端 ID，并仅轮换该 Origin 的授权，其他入口保持有效。已有有效 Cookie 可调用 identify 原地认领未绑定的旧记录；若同一身份已有另一入口记录，则合并并返回最终客户端 ID，当前 Cookie 保持有效。已绑定的 Cookie 不能改绑到另一个身份（409）。仅有 clientKey 不能登录，也不能绕过配对码或 Cookie 验证；服务端只保存其哈希，不在公开响应中返回身份或凭据哈希。旧记录无法仅凭同名恢复安装身份，需原客户端访问后迁移或手动撤销。

`Device` 增加可选 `clientType`、`lastSeenAt`（毫秒时间戳）和 `authorizationCount`（当前有效授权数量）。最近使用由已认证请求、WS 命令与心跳更新，每个授权最多每分钟落盘一次，不代表实时在线；旧记录没有数据时显示未知。`expiresAt` 为客户端仍有效授权中的最晚到期时间，各 Cookie 仍独立过期。

| 方法与路径                                          | 请求 / 响应                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /api/v1/health`                                | 无需配对；`{ ok: true }`，仅代表网关可响应                                                 |
| `POST /api/v1/pair`                                 | `{ token, name?, clientKey?, clientType? }` → `{ device }` + cookie；凭据 5 分钟、一次有效 |
| `GET /api/v1/bootstrap`                             | `Bootstrap`：设备、允许项目、后端连接、能力                                                |
| `GET /api/v1/threads?cursor=...&search=...&cwd=...` | `{ data: ThreadSummary[], nextCursor }`                                                    |
| `GET /api/v1/workspaces`                            | `{ data: WorkspaceSummary[] }`，全部会话分页按工作路径聚合                                 |
| `GET /api/v1/threads/:id?cursor=...`                | `ThreadSnapshot`：会话、消息、历史游标、待处理请求、设置、`eventCursor: { epoch, seq }`    |
| `GET /api/v1/models`                                | `{ data: ModelOption[] }`                                                                  |
| `GET /api/v1/diagnostics`                           | 本机目标的 `DiagnosticReport`，需要设备登录                                                |
| `POST /api/v1/devices/current/identify`             | `{ clientKey, clientType }` → `{ device }`；要求现有有效 Cookie，不轮换 Cookie             |
| `GET /api/v1/devices`                               | `{ data: Device[] }`，标记当前客户端                                                       |
| `DELETE /api/v1/devices/:id`                        | `{ ok: true }`，撤销客户端的全部入口授权                                                   |
| `POST /api/v1/logout`                               | `{ ok: true }`，撤销当前客户端全部入口并清理当前 cookie                                    |
| `POST /api/v1/uploads`                              | 原始图片字节，Content-Type 为实际图片 MIME → `201 { id, url }`                             |
| `GET /api/v1/uploads/:id`                           | 返回网关管理的图片，需要设备登录                                                           |

会话列表中的 `cwd` 为可选的完整工作路径精确筛选，可与标题搜索 `search` 和分页游标一起使用。省略表示全部路径，`cwd=` 表示没有记录路径的会话；切换筛选条件时从首页重新查询，不复用旧游标。`workspaces` 返回 `{ cwd, threadCount, activeCount, updatedAt }`，时间为毫秒时间戳，按最近更新时间倒序排列；汇总所有未归档、符合当前会话来源筛选的历史分页，同一会话去重计数。该接口需要配对，并且不限制在配置的新建项目列表中。

`ConversationItem.createdAt` 为可选的 Unix 毫秒时间戳，表示后端实际记录的消息发送或生成开始时间。历史消息从 item 分页条目的 `startedAtMs` 读取，实时消息从 `item/started` 读取；后续增量、完成事件和缺少时间的刷新不会清除已知时间。仅有完成时间、旧版轮次历史未记录逐条时间或时间值无效时，字段省略；客户端不应使用接收时间或会话、轮次时间代替消息时间。时间按客户端本地时区展示。

`ConversationItem.questions` 为可选的异步问题列表，使用 `InputQuestion` 格式，来自后端 `agentMessage` 的异步提问。每个问题的 `id` 是 `JSON.stringify(['request_user_input_async', 原消息ID, 原始问题序号])`；序号从 0 开始，过滤无效条目不会改变其他问题的序号。选项和自由文本回答均受支持。它们不属于 `pendingRequests`，也不通过 `request.respond` 提交。

客户端把未答问题的回答作为 `turn.send.text` 提交，格式与当前桌面客户端一致：

```text
<send_user_message_question_reply>
[{"questionItemId":"[\"request_user_input_async\",\"call_example\",0]","question":"选择颜色？","answer":"绿色"}]
</send_user_message_question_reply>
```

运行中的会话仍绑定 `expectedTurnId`，空闲会话启动下一轮；回答不会附带聊天输入框里的草稿、图片或尚未提交的模型设置。网关从已接受的用户回答中提取 `ConversationItem.answeredQuestionIds`，并将正文转换为可读的问题和回答；格式不符的文本保持原样。待处理或被拒绝的追加消息不能将问题标为已回答。客户端从加载的历史计算未答状态，刷新、分页和切换会话后仍可恢复；提交后等待历史确认，结果未知时先同步核对，不自动重复提交。只读、历史降级或未完成同步时禁用回答。

`ThreadSnapshot.contextUser` 是可选的 `ConversationItem`，为当前页第一条消息之前、已确认的最近一条用户消息，用于分页从回复中间开始时显示顶部上下文。它不计入 `items`，不改变历史游标。页首已经是用户消息时不需要此字段；同一轮中的追加指令也按实际消息顺序查找，不能用该轮第一条问题替代。网关最多追加扫描 16 页、合计 3 秒或 8 MiB，查找失败、超出预算或没有更早用户消息时省略字段。已确认结果按具体消息锚点缓存，扫描遇到已确认的锚点即停止；失败锚点 30 秒后可重试，后端重连清除上下文缓存。其图片使用与普通消息相同的认证 URL，未知本地路径不透传。

图片支持 PNG、JPEG、WebP，单张上限 10 MiB；服务端核对文件签名与 MIME。每次发送最多 8 张。API 不接受任意本地文件路径；上传返回的 ID 用于后续发送。未被消息引用的过期上传在网关启动时清理，已引用图片保留。

SSH 目标发送图片前，网关先经 SFTP 上传到配置的私有目录，成功后才向 Codex 提交远端路径。图片记录绑定目标，远端路径映射持久保存，历史回显使用网关保留的原文件。传输失败不会启动任务，发送结果不明时不会重放。未配置或无法使用 SFTP 时，目标可报告 `images: false`，其他能力独立可用；网关不会按历史内容任意读取远端文件。

错误响应为 `{ error: { code, message } }`。常见状态码：`400` 无效输入、`401` 未配对或凭据失效、`403` 来源不允许、`409` 身份冲突、`413` 内容过大、`429` 限流、`503` 后端不可用。后端离线时页面仍可显示连接状态。

## 连接诊断

`GET /api/v1/targets/:targetId/diagnostics` 返回当前已认证客户端在该目标的 HTTP/WS 指标，并合并该目标的后端连接状态；不包含其他客户端或目标的请求记录。旧路径 `GET /api/v1/diagnostics` 固定读取 `local`。接口不依赖后端在线，仍须通过网关认证和来源检查。

响应类型见 [`shared/diagnostics.ts`](../shared/diagnostics.ts)：

```json
{
  "version": 1,
  "client": "gateway",
  "exportedAt": 1792627200000,
  "events": [
    {
      "at": 1792627199000,
      "layer": "websocket",
      "action": "close",
      "outcome": "disconnected",
      "closeCode": 1006
    }
  ]
}
```

`layer` 仅为 `http`、`websocket`、`sync`、`backend`；`action`、`outcome`、可选 `operation` 使用固定允许列表，未知值变为 `other`。HTTP 操作仅保留 `bootstrap`、`threads`、`snapshot`、`workspaces`、`models`、`devices`、`targets`、`uploads`、`diagnostics` 等类别；不会保留原 URL 或查询参数。额外字段、消息正文、错误原文、路径、各类 ID、请求头和凭据均不进入报告。

事件的数值字段取整、下界为 0，并限制上界：

| 字段         | 含义与上限                                         |
| ------------ | -------------------------------------------------- |
| `at`         | Unix 毫秒时间，最大 `8640000000000000`；无效值为 0 |
| `durationMs` | 耗时，最大 `86400000` 毫秒                         |
| `bytes`      | 请求或响应大小，最大 `1073741824` 字节             |
| `closeCode`  | WebSocket 断线码，最大 `65535`                     |
| `attempt`    | 重试次数，最大 `1000000`                           |
| `status`     | HTTP 状态，最大 `599`；未收到响应时可为 0          |

除 `at` 外均可省略，非有限数值会被丢弃。每份报告最多保留最近 200 条事件；诊断只存内存。网关最多保留 128 个客户端/目标或后端作用域，空闲超过一小时的作用域在后续访问时清理，超过容量时淘汰最久未使用的作用域；撤销客户端会清理其记录。

Web 下载 JSON、HarmonyOS 复制 JSON，外层均为 `{ version: 1, client: DiagnosticReport, gateway: DiagnosticReport | null }`，客户端报告的 `client` 分别是 `web`、`harmony`。网关不可达或旧版没有此接口时，仍可导出客户端部分。导入的网关报告重新经过相同过滤，仅接收最后 200 条事件；输入超过 262144 个字符串字符或格式无效时使用空报告。诊断由用户主动导出，不自动上传报告。

## WebSocket

地址 `/api/v1/ws`，使用相同 cookie 与 Origin；HTTPS 入口使用 `wss://`。每帧一个 JSON 对象。

命令：

```json
{
  "id": "客户端生成的唯一请求ID",
  "method": "turn.send",
  "params": { "threadId": "会话ID", "text": "继续完成测试", "imageIds": [], "mode": "default" }
}
```

回复为 `{ id, result }` 或 `{ id, error: { code, message } }`。

| method             | params                                                                   | 成功结果                                             |
| ------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------- |
| `thread.subscribe` | `{ threadId, retryWrite? }`                                              | `ThreadSnapshot`，连接并同步会话                     |
| `thread.create`    | `{ projectId, model?, effort?, mode? }`                                  | `ThreadSnapshot`                                     |
| `turn.send`        | `{ threadId, text, imageIds?, expectedTurnId?, model?, effort?, mode? }` | 新轮次 `{ turnId, status }`；运行中追加 `{ turnId }` |
| `turn.interrupt`   | `{ threadId, turnId }`                                                   | Codex 停止结果                                       |
| `request.respond`  | `{ requestId, decision? , answers? }`                                    | 审批/交互结果                                        |

`mode` 为 `default` 或 `plan`。审批 decision 为 `accept`、`decline` 或 `cancel`；交互 answers 为 `{ [questionId]: string[] }`。客户端按 `PendingRequest.kind` 和允许选项绘制控件，不提交无法识别的审批。

当接入会话遇到该会话已有 active writer 的确切错误时，`thread.subscribe` 改为读取历史，并返回 `ThreadSnapshot.readOnly: true`。只读状态下仍可读取、刷新及分页查看历史，网关拒绝发送、停止任务和审批回复，返回 `THREAD_READ_ONLY`。未提供 `readOnly` 的旧响应按原有行为处理。客户端应保留草稿，并禁用写入控件。

只读会话的普通订阅、刷新和后端重连不会再次尝试取得写入权限。用户点击「尝试恢复编辑」时，客户端显式发送 `retryWrite: true`；若仍被占用则继续只读，接入成功后返回可编辑快照。`retryWrite` 必须为布尔值，重试不会发送消息、停止其他客户端的任务或自动提交草稿。只读内容来自已保存历史，刷新可读取新内容，不保证提供原客户端的实时流。

运行中发送用 `expectedTurnId` 绑定当前轮次，通过后端追加指令；空闲时启动新轮次。发送结果仅返回网关规范化后的轮次标识与可选状态，不透传完整 Codex 轮次对象。两个并发发送不能悄悄覆盖。过期、已由其他端处理的审批应重新同步。

事件帧：

```json
{
  "type": "event",
  "epoch": "网关运行实例ID",
  "seq": 42,
  "event": { "type": "resync", "threadId": "会话ID" }
}
```

事件包含连接变化、会话变化、消息更新/增量、待审批/审批完成与 resync，具体字段见共享类型。`epoch` 随网关重启改变，`seq` 在当前实例中递增。会话快照附带 `eventCursor`，用于与正在接收的事件对齐。事件是实时通知，不是持久事件日志；客户端重连、发现序号缺口或收到 resync 时，重新获取会话快照与待处理请求。

## 恢复与兼容

每个操作使用随机唯一 ID。网关在当前进程内按设备、目标机器和请求 ID 缓存一小时的操作结果；相同作用域内的 ID 但不同参数会拒绝。这不提供跨网关重启的持久去重保证。发送后掉线且未收到确认时，客户端先核对历史，不自动重发生成操作。

手机断线不会停止电脑任务。WebSocket 重连后需重新订阅当前会话并同步快照。草稿由客户端保存；已发送消息以服务器历史和当前轮次为准。

### 客户端同步状态

Web 和原生使用 [`shared/sync.ts`](../shared/sync.ts) 的同一套状态说明，优先级从上到下：

| `phase`      | 条件与展示                                                       |
| ------------ | ---------------------------------------------------------------- |
| `confirming` | 操作结果未知，显示「操作结果待确认」                             |
| `syncing`    | 当前快照正在同步                                                 |
| `offline`    | 网关与后端未连接                                                 |
| `error`      | 当前快照同步失败；已有内容属于上次成功同步                       |
| `history`    | 实时订阅因连接/超时失败后，通过 HTTP 成功读取历史                |
| `offline`    | 实时连接未建立或已断开                                           |
| `connecting` | 实时连接已建立，尚无当前会话快照                                 |
| `live`       | 当前快照已同步；若 `readOnly` 为真，另说明其他客户端占用写入权限 |

普通实时订阅的传输失败可以回退到 HTTP；后端业务错误及显式 `retryWrite` 失败不会触发此回退。HTTP 降级是独立的客户端状态，不改写 `ThreadSnapshot.readOnly`，也不代表 active writer 占用。降级刷新失败会展示同步失败，不能继续声称历史已更新。

「最近同步」仅在最新快照成功读取并合并后更新，使用客户端本地日期时间及 UTC 偏移；历史分页、实时增量和失败请求不会更新此时间，也不表示全部历史已经加载。切换会话后重新计时。写入要求实时连接、后端连接及当前快照均就绪，且不在同步、失败、HTTP 降级或 writer 只读状态；单条会话失败不会禁用会话列表的新建操作。

连接恢复不证明此前操作成功。结果未知的提示由用户核对后清除；确定的业务拒绝不会误报为未知。发送、停止、审批回复和新建会话都不会自动重放，新建结果未知时需先核对会话列表再确认是否重试。重连、事件重复/缺口、网关 epoch 变化、迟到快照及更早历史页面使用两端共用测试场景验证。

`ConnectionState.connected` 只表示网关与后端连接状态；`sharedBackend: true` 表示使用既有 socket 的架构，不代表所有电脑客户端已经过共享控制验收。能力或版本不支持时，应保留明确限制。部署后的真实能力依照 [验收清单](ACCEPTANCE.md) 记录。
