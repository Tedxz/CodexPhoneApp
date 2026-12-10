# 网关接口 v1

网页与 HarmonyOS 原生客户端使用同一网关。接口类型以 [`shared/protocol.ts`](../shared/protocol.ts) 为准；客户端不直接连接 Codex control socket 或 agy ACP，也不接收后端登录凭据。

## Server 与目标机器

一个 Server 是一个已配对的网关入口，它可以管理本机和多个 SSH 目标。配对、设备授权、退出登录属于 Server；项目、会话、模型、图片和实时连接属于目标机器。已配对客户端可以访问该 Server 显式配置的全部目标。

`GET /api/v1/targets` 需要认证，返回 `{ data: TargetSummary[] }`。每个摘要包含 `id`、`name`、`kind`（`local` 或 `ssh`）、`connection`、`capabilities`。本机目标的 `name` 使用网关所在计算机的系统主机名，省略末尾的 `.local`；SSH 目标保留配置中的名称，目标 ID 不受显示名称影响。离线目标仍在列表中；`connection.stage`、`errorCode` 可用于区分 SSH、Codex 或 agy 的连接问题，目录查询不等待全部目标上线。

新客户端使用 `/api/v1/targets/:targetId` 作为会话接口前缀：

`Bootstrap.projects` 默认合并该目标的配置项目与后端已有会话的有效工作路径，按路径去重并保留配置项目的 ID 与名称。`projectsWarning` 为可选的目录发现失败或后端离线说明，此时仍返回配置项目。`thread.create` 接收互斥的 `projectId` 或 `cwd`。选择已有项目时，服务端重新核验其属于该目标的配置或发现目录；手动路径须为目标机器上的绝对路径，去除首尾空白后不超过 4096 字符，不含 C0 或 DEL 控制字符，不展开 `~` 或环境变量。网关确认手动路径存在且为目录：本机使用文件元数据，远端 Codex 调用该目标的 `fs/getMetadata`，agy 通过安全转义的 SSH `test -d` 检查；验证失败、不支持或目标离线均不创建会话。前端打开新建页面时刷新选项，旧请求不能覆盖切换机器后的列表，也不覆盖手动输入。

`GET /api/v1/targets/:targetId/bootstrap?projects=0` 使用轻量模式，仅在 `projects` 中返回该目标的配置项目，直接返回设备、连接、能力及目标摘要，不调用或等待工作路径扫描。主动省略目录发现不产生 `projectsWarning`；离线状态仍由 `connection` 返回。该参数也适用于旧路径 `/api/v1/bootstrap`。只有显式 `projects=0` 跳过发现，省略参数或使用其他值保留默认的完整发现及失败、离线提示。浏览会话和恢复连接可使用轻量模式，打开新建页面时使用默认请求获取完整工作区选项。

| 方法与路径                                                     | 作用                                                    |
| -------------------------------------------------------------- | ------------------------------------------------------- |
| `GET /api/v1/targets/:targetId/bootstrap`                      | 原 `Bootstrap` 加 `target` 摘要，项目和能力均来自该目标 |
| `GET /api/v1/targets/:targetId/workspaces`                     | 目标工作路径列表                                        |
| `GET /api/v1/targets/:targetId/threads`                        | 目标会话列表，查询参数不变                              |
| `GET /api/v1/targets/:targetId/threads/:id`                    | 目标会话快照与历史                                      |
| `GET /api/v1/targets/:targetId/threads/:id/permission-options` | 当前会话工作目录下，后端及管理策略允许选择的权限配置    |
| `GET /api/v1/targets/:targetId/models`                         | 目标可用模型                                            |
| `GET /api/v1/targets/:targetId/rate-limits`                    | 目标账户的归一化周剩余额度，不包含账户身份和凭据        |
| `GET /api/v1/targets/:targetId/diagnostics`                    | 当前客户端及目标的脱敏连接诊断                          |
| `POST /api/v1/targets/:targetId/uploads`                       | 上传图片，返回该目标作用域的图片 URL                    |
| `GET /api/v1/targets/:targetId/uploads/:id`                    | 读取该目标托管图片                                      |
| `/api/v1/targets/:targetId/ws`                                 | 固定绑定该目标的实时连接，命令与事件结构不变            |

工作路径摘要增加可选 `visibilityThreads`，包含该路径同次完整扫描的每个会话的 `id`、`status`、`activeTurnId?`、`updatedAt`、`lastActivityAt?`，成员数与 `threadCount` 一致；不包含标题、正文或消息。客户端据此应用本地隐藏偏好，仅在全部成员隐藏时隐藏路径；缺少或不完整的摘要不用于隐藏路径。搜索及显示隐藏时保留全部路径。

旧会话接口及 `/api/v1/ws` 始终指向 `local`，不会随其他客户端选择而改变。目标不存在返回 `404 TARGET_NOT_FOUND`，目标不可用不回退到本机。新客户端只有在旧网关的 `/targets` 明确返回 404 时才使用单机兼容模式；认证、网络或其他错误不触发回退。

`ThreadSummary.preview` 在 Codex 与 Antigravity 目标中统一表示最后一条已确认用户消息的纯文本摘录，合并换行和多余空白，最多 240 个 Unicode 字符；图片消息没有文字时使用「[图片]」。预览与会话名称独立，助手回复、工具输出、未确认发送和被拒绝的追加不替换预览。没有用户消息或暂时无法读取时为空，不用标题或第一条提问冒充。

列表按当前返回页补齐缺失预览，限制查询并发、扫描预算和缓存容量；较慢的历史读取在后台完成，通过 `thread.changed` 补送，不为补齐预览修改会话的活动时间。两个客户端都保留晚到列表响应之后的新预览，按工作路径展开的列表也立即更新。打开会话及实时接受用户消息会更新同一预览；后端连接变化、历史更新和缓存过期会重新核对。

Codex 列表预览只使用有界历史分页；较旧后端若既不支持条目分页也不支持轮次分页，不会为了列表自动读取完整会话。此时预览暂为空，用户主动打开会话后可复用已经读取的历史。暂时读取失败或超出扫描预算不会清除已知预览。后端连接健康检查、诊断与工作区目录扫描不触发预览正文读取。

同一会话 ID、审批 ID、上传 ID 在不同目标间不互通。事件 `epoch/seq`、发送锁及请求去重均按目标隔离。客户端使用 `(serverId, targetId, threadId)` 隔离草稿、附件与缓存，切换目标后丢弃旧上下文的迟到响应。实际部署见 [多 Server 与 SSH 机器配置](MULTI-SERVER.md)。

## Antigravity ACP 适配

配置为 `backend: "agy"` 的 SSH 目标沿用上述 HTTP/WS 接口。网关把 ACP 的 `session/list`、`session/load`、`session/new` 和 `session/prompt` 映射为会话列表、历史、新建及发送，把 `session/update` 转成统一的消息、工具与会话事件。历史加载使用 ACP 回放，回放阶段不发出完成或待处理系统提醒；分页游标属于当前适配器历史视图，失效时应重新同步。

模型与思考选项优先使用 ACP 返回的 `configOptions`；尚未打开会话时，通过只读 `agy models` 读取目录，最多缓存 60 秒，不为获取目录创建会话。实际发送前仍按当前会话的 ACP 选项核验。运行中追加指令和取消分别通过 ACP 提示与 `session/cancel` 完成。客户端不能将某一账户或编辑器的模型列表当作其他目标的可用列表，也不能把缺少的用量字段补成 0。当前适配的手动重命名返回 `RENAME_UNAVAILABLE`；使用限额重置次数未提供；权限配置列表返回 `unavailable`，不会把 Codex 权限配置用于 agy。Plan 模式与单次批准分别按已提供的 ACP 能力处理。

ACP 没有独立的提示接收确认。AGY 发送先保存原文并发布 `userMessage`，其 `delivery` 为 `sending`；写入连接后更新为 `submitted`，立即返回 `{ turnId, itemId, status: "submitted", delivery }`，不等待整轮执行结束。完整且可唯一归属的纯文本用户回显或本条 `session/prompt` 最终响应才设为 `confirmed`；图片、重复正文及并发歧义依赖本条响应。普通助手输出、工具事件及 SSH 写入成功不证明后端确认。明确拒绝为 `failed`，真正断线或写入不确定为 `unknown`，不再仅因超过 30 秒未结束而误报未知。正常提交后允许继续人工发送新指令；相同请求 ID 的重试仍由网关去重，不自动重发任何写操作。停止和审批在生成期间保持可用。

`ConversationItem.delivery` 的值同步写入 `status`，继续使用 v1 历史指纹的既有 `status` 字段，旧客户端仍能验证快照；新客户端拒绝二者不一致的缓存。用户原文始终独立显示，未确认条目不更新已确认提问预览、不消除异步问题。真正的未知结果要求用户核对，核对仅解除本地发送提示，不把该条消息变成已确认，也不自动重发。

网关将 AGY 发送记录原子保存在 `agy-sent-messages-v1`，按目标连接配置隔离，容量有限且不按时间过期。每次发送前保存失败则不调用 ACP；后续确认状态串行保存，优雅关闭等待落盘。进程恢复时旧 `sending/submitted` 记录降为 `unknown`，不会恢复运行态或执行权限；原生回放遗漏本机输入时保留原文，未知或失败条目不能凭相同正文覆盖独立桌面消息。普通打开仍复用同代次已加载历史；观看中的会话后台核对已保存步骤的内容指纹，变化后重读。显式 `forceRefresh` 保留运行中或待审批状态，旧分页游标不能用于新历史。

ACP 的 `session/request_permission` 映射为 `PendingRequest`。仅将后端明确提供的 `allow_once`、`reject_once` 选项映射为允许本次或拒绝，取消使用 ACP 的取消结果；不把永久允许选项替换成单次允许。请求 ID 与 ACP 连接代次绑定，断线、取消或已处理的请求不能重放。支持的 `elicitation/create` 表单转成问题；未知或无法安全映射的表单保留拒绝/取消，不自动授权。

服务端支持表单的回答、拒绝和取消；现有只显示「提交回答」的手机客户端可填答，取消需使用停止任务，完整表单操作入口依赖客户端后续适配。审批回复只确认已发出，不把断线或请求消失当作操作执行成功。

账户周额度独立通过 SSH 调用官方 `agy usage --json`（CLI v1.5.22+），不发送提示或读取会话正文。只采纳明确的 `weekly` 窗口，将合法的 `remaining_fraction` 转成百分比；5 小时窗口、付费积分和会话 Token 数不冒充周额度。`gemini-weekly` 与 `3p-weekly` 分别关联实际模型目录中的 `gemini-`、`claude-` / `gpt-` 模型；未知模型不借用其他组。有效重置时间转换为 Unix 毫秒，1970 年纪元占位不展示。返回数据只包含归一化字段，不透传 CLI 原始响应、账户身份或凭据。使用 Gemini API key 登录时，该命令不可用；参见[官方说明](https://antigravity.google/docs/cli/commands/usage/)。

额度按目标缓存 30 秒、合并并发请求，连接变化时清空；已到重置时间的缓存会提前刷新。连接就绪后后台预热，读取/刷新会话也触发异步刷新，以兼容现有客户端的用量面板。单次 HTTP 最多等待约 2 秒，较慢时先返回正在读取的 `unavailable`，后台查询完成后用 `rateLimits.updated` 更新已连接客户端。SSH 查询本身有 30 秒超时和输出大小限制；失败不影响 ACP 会话，也不把旧数据伪装成新读数。

ACP `usage_update` 的 `used` 和 `size` 用于会话上下文读数，`session/prompt` 完成响应中的 `usage` 映射到统一 Token 字段；未提供的数据保持未知。下文的 Codex `thread/tokenUsage/updated`、`account/rateLimits/read`、`permissionProfile/list` 等方法只说明 Codex 适配，不是 agy 的后端请求。

`connection.sharedBackend` 对 agy 为 `false`：它表示网关托管的 ACP 进程，不表示无法由多个已配对手机客户端共同访问该网关。手机断线不关闭这个进程；网关停止或 SSH 中断可能中止其任务。加载已保存会话不保证接管其他 CLI、桌面或 IDE 进程的实时任务。仅检查列表或额度不会启动模型轮次；读取正文可能加载会话到 ACP，但不会发送提示或自动回答审批。

## 身份与 HTTP

入口须与 `publicUrl` 或 `allowedOrigins` 匹配。所有非 GET/HEAD 请求带 `Origin`、`X-Codex-Phone: 1`；JSON 请求带 `Content-Type: application/json`。配对成功后网关写入 180 天有效的 `codex_phone` HttpOnly、SameSite=Strict cookie；HTTPS 入口还设 Secure。客户端保留 cookie，并使用相同来源访问 HTTP/WS。原生客户端需使用 cookie jar 并携带配置入口的 Origin。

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
| `POST /api/v1/threads/:id/history`                  | `{ history?: HistorySyncCursor }` → 最近最多 80 项的只读增量历史缓存                       |
| `GET /api/v1/models`                                | `{ data: ModelOption[] }`                                                                  |
| `GET /api/v1/rate-limits`                           | 本机目标的 `RateLimitsSnapshot`                                                            |
| `GET /api/v1/diagnostics`                           | 本机目标的 `DiagnosticReport`，需要设备登录                                                |
| `POST /api/v1/devices/current/identify`             | `{ clientKey, clientType }` → `{ device }`；要求现有有效 Cookie，不轮换 Cookie             |
| `GET /api/v1/devices`                               | `{ data: Device[] }`，标记当前客户端                                                       |
| `DELETE /api/v1/devices/:id`                        | `{ ok: true }`，撤销客户端的全部入口授权                                                   |
| `POST /api/v1/logout`                               | `{ ok: true }`，撤销当前客户端全部入口并清理当前 cookie                                    |
| `POST /api/v1/uploads`                              | 原始图片字节，Content-Type 为实际图片 MIME → `201 { id, url }`                             |
| `GET /api/v1/uploads/:id`                           | 返回网关管理的图片，需要设备登录                                                           |

会话列表中的 `cwd` 为可选的完整工作路径精确筛选，可与标题搜索 `search` 和分页游标一起使用。省略表示全部路径，`cwd=` 表示没有记录路径的会话；切换筛选条件时从首页重新查询，不复用旧游标。`workspaces` 返回 `{ cwd, threadCount, activeCount, updatedAt }`，时间为毫秒时间戳，按最近更新时间倒序排列；汇总所有未归档、符合当前会话来源筛选的历史分页，同一会话去重计数。该接口需要配对，并且不限制在配置的新建项目列表中。

`GET /api/v1/targets/:targetId/workspaces?indexed=1` 和 `GET /api/v1/targets/:targetId/threads?indexed=1` 提供目录预览，也适用于本机兼容路径。已知查询优先返回持久目录，后端重连期间也可读取；仍需当前授权，目标和筛选条件隔离。没有副本时，Codex 使用原生索引查询，AGY 使用同一目录缓存。普通目录请求短期复用结果，过期重新校验；`force=1` 可显式绕过网关及 AGY 目录缓存。预览可能不完整或过时，不能据此确认会话删除。客户端先显示本地或索引预览，随后用完整目录校正，迟到预览不得覆盖新结果。该参数不改变新建会话时的工作区核验。

`POST /api/v1/targets/:targetId/threads/:id/history` 用于列表页后台预加载，本机兼容路径同上表。请求体最多 128 KiB，仅接受可选的 `history` 消息指纹，不接受查询参数、`forceRefresh` 或 `retryWrite`。接口只读取历史，不订阅或请求写权限；返回 `readOnly: true`、`cache.savedAt`、最近最多 80 项及 `history`，可附带用于补齐前文的 `contextUser`。不返回待批准请求、权限元数据、实时事件游标或分页权限，`pendingRequests` 为空且 `nextCursor` 为 `null`。有效基线可得到与订阅相同格式的 `delta`；无效提示降级为完整末页，客户端重建校验失败最多再无提示读取一次。AGY 预取等待当次已节流的来源校验，内容变化才重读，正在执行或等待审批的会话仍遵循原有保护。

客户端仅在前台列表空闲时依次预取最近 3 个未隐藏会话。后台结果只写显示缓存，必须隔离目标、授权和导航代次，并避免覆盖读取期间的新实时内容；预取成功后，保留的旧聊天视图也不能反向覆盖新缓存。预加载失败不替换页面错误，不重放用户操作，失败后至少退避 30 秒；端点不支持时停用该连接的预加载。

`ConversationItem.createdAt` 为可选的 Unix 毫秒时间戳。Codex 历史消息从 item 分页条目的 `startedAtMs` 读取，实时消息从 `item/started` 读取；后续增量、完成事件和缺少时间的刷新不会清除已知时间。仅有完成时间、旧版轮次历史未记录逐条时间或时间值无效时，字段省略；客户端不应使用自己的接收时间或会话、轮次时间代替消息时间。时间按客户端本地时区展示。

agy 的 ACP 历史回放未提供逐条时间，网关在载入后异步只读查询该会话已保存的 `metadata.created_at`。完整用户/助手序列的类型、原样文本摘要和顺序均匹配时才补齐原始时间；重复文本仍按完整序列核对，不做模糊匹配。当前实时消息沿用网关首次观察到消息的时间，能够补齐原始创建时间时优先使用原始值。相同完整对话刷新，或明确的上游稳定 ID 对应同类型、同内容时，保留已知时间；缺少、无效、超出读取预算或无法对应的记录保持未知，不使用同步时间兜底。

时间补齐不阻塞首次快照、不改变会话活动时间，也不触发系统提醒。有新的可靠时间时只发送一次现有 `resync`，客户端按原有流程刷新快照并保留已加载消息与阅读位置；相同结果不会循环触发。时间更新不广播旧页 `item.updated`，避免不同客户端的分页内容或页外 `contextUser` 被插入对方列表。新版客户端按 `resync.threadId` 筛选，只刷新对应会话；AGY 时间补齐后的读取复用已经更新的历史，不再触发完整回放；已加载旧页的时间随再次读取补齐，并发旧页请求可能需使用新游标重试。读取失败不影响正文，刷新与连接代次变化会丢弃过期结果。

`ConversationItem.questions` 为可选的异步问题列表，使用 `InputQuestion` 格式，来自后端 `agentMessage` 的异步提问。每个问题的 `id` 是 `JSON.stringify(['request_user_input_async', 原消息ID, 原始问题序号])`；序号从 0 开始，过滤无效条目不会改变其他问题的序号。选项和自由文本回答均受支持。它们不属于 `pendingRequests`，也不通过 `request.respond` 提交。

忽略异步问题是客户端本地偏好，按 Server、目标、会话与原问题 ID 隔离保存，不产生网关命令，不写入 `answeredQuestionIds`。忽略后不计入待处理列表，原题可恢复；部分问题忽略后，只提交仍可回答的问题。发送中、已发送等待确认或结果未知时禁止忽略，防止把未确认提交隐藏为已处理。阻塞式问题和审批保持原有协议，不作为本地忽略处理。

客户端把未答问题的回答作为 `turn.send.text` 提交，格式与当前桌面客户端一致：

```text
<send_user_message_question_reply>
[{"questionItemId":"[\"request_user_input_async\",\"call_example\",0]","question":"选择颜色？","answer":"绿色"}]
</send_user_message_question_reply>
```

运行中的会话仍绑定 `expectedTurnId`，空闲会话启动下一轮；回答不会附带聊天输入框里的草稿、图片或尚未提交的模型设置。网关从已接受的用户回答中提取 `ConversationItem.answeredQuestionIds`，并将正文转换为可读的问题和回答；格式不符的文本保持原样。待处理或被拒绝的追加消息不能将问题标为已回答。客户端从加载的历史计算未答状态，刷新、分页和切换会话后仍可恢复；提交后等待历史确认，结果未知时先同步核对，不自动重复提交。只读、历史降级或未完成同步时禁用回答。

`ThreadSnapshot.contextUser` 是可选的 `ConversationItem`，为当前页第一条消息之前、已确认的最近一条用户消息，用于分页从回复中间开始时显示顶部上下文。它不计入 `items`，不改变历史游标。页首已经是用户消息时不需要此字段；同一轮中的追加指令也按实际消息顺序查找，不能用该轮第一条问题替代。网关最多追加扫描 16 页、合计 3 秒或 8 MiB，查找失败、超出预算或没有更早用户消息时省略字段。已确认结果按具体消息锚点缓存，扫描遇到已确认的锚点即停止；失败锚点 30 秒后可重试，后端重连清除上下文缓存。其图片使用与普通消息相同的认证 URL，未知本地路径不透传。

图片支持 PNG、JPEG、WebP，单张上限 10 MiB；服务端核对文件签名与 MIME。每次发送最多 8 张。API 不接受任意本地文件路径；上传返回的 ID 用于后续发送。未被消息引用的过期上传在网关启动时清理，已引用图片保留。

Codex SSH 目标发送图片前，网关先经 SFTP 上传到配置的私有目录，成功后才向 Codex 提交远端路径。图片记录绑定目标，远端路径映射持久保存，历史回显使用网关保留的原文件。传输失败不会启动任务，发送结果不明时不会重放。未配置或无法使用 SFTP 时，目标可报告 `images: false`，其他能力独立可用；网关不会按历史内容任意读取远端文件。agy 目标根据 ACP 图片能力发送经过同样校验的图片内容块，不使用 SFTP 或 `uploadDir`，也不接受客户端传入任意本地路径。

错误响应为 `{ error: { code, message } }`。常见状态码：`400` 无效输入、`401` 未配对或凭据失效、`403` 来源不允许、`409` 身份冲突、`413` 内容过大、`429` 限流、`503` 后端不可用。后端离线时页面仍可显示连接状态。

## 会话名称

WebSocket `thread.rename` 接收 `{ threadId, name }`，成功返回 `{ thread: ThreadSummary }`，并通过 `thread.changed` 更新其他客户端。名称去除首尾空白后必须为 1–200 个 UTF-16 代码单元，原始输入不能包含 C0 或 DEL 控制字符；无效输入返回 `INVALID_THREAD_NAME`。名称保存在所选目标的 Codex 会话中，不是设备本地别名。

网关只调用该目标的 `thread/name/set { threadId, name }`，不启动轮次或通过 resume 修改其他设置。重命名不主动改写最近活动时间。后端版本不支持时返回 `RENAME_UNAVAILABLE`；超时或断线后的结果未知遵循现有写操作规则，不自动重放。命令去重和授权按当前客户端、目标与请求 ID 隔离。

## 周剩余额度

`GET /api/v1/targets/:targetId/rate-limits` 需要配对。Codex 目标读取已有后端的 `account/rateLimits/read`；Antigravity 目标使用上文的官方 CLI 查询。返回 `RateLimitsSnapshot`，包含 `status: 'ready' | 'unavailable'`、可选的 `updatedAt`（Unix 毫秒）、`message` 和 `buckets`。每个桶包含 `id`、`label`、可选 `model`，以及可选 `weekly: { remainingPercent, resetsAt? }`；重置时间也是 Unix 毫秒。

仅将 `windowDurationMins: 10080` 识别为周窗口，可以位于后端的 `primary` 或 `secondary`。剩余百分比按 `100 - usedPercent` 计算；后端没有周窗口时省略 `weekly`，不得把未知额度显示为 100%。额度与所选目标绑定，客户端优先选择与模型精确对应的桶，再使用通用 Codex 桶。失联、数据过期或跨目标切换时不能沿用旧数据作为当前额度。

后端缓存读数 30 秒并合并并发读取；收到 `account/rateLimits/updated` 后重新读取完整额度，再发送 `rateLimits.updated` 事件，避免把部分通知误当完整结果。接口不返回账户邮箱、访问凭据或付费积分余额字段。

`resetCredits?: { availableCount, expirations?: [{ count, expiresAt? }] }` 展示账户获得的使用限额重置额度，与付费积分和周窗口的自动重置时间分开。读取时传 `excludeResetCreditDetails: false`，以 `rateLimitResetCredits.availableCount` 为权威剩余次数；仅汇总 `codexRateLimits` 类型且状态为 `available` 的明细，按到期时间分组，不向客户端转发额度 ID、标题或描述。`expiresAt` 使用 Unix 毫秒，`null` 表示明确无到期时间，省略表示未知；省略 `expirations` 表示服务未提供明细。明细可能截断或部分缺失，不能按明细条数推算余额。后端未提供重置额度时省略该字段，不能当作 0。

两端在“使用限额重置”中显示剩余次数及每批到期时间，采用设备本地时区。断线、账户失效、目标切换或超过 5 分钟的旧数据不作为当前余额展示；已知额度到期后显示待刷新，不自行扣减次数。此接口及界面只读，不调用消费重置额度的方法。

## 会话用量与权限

`ThreadSnapshot.metadata` 和 `thread.metadata.updated` 事件携带同一 `ThreadMetadata` 结构；事件中的 `metadata` 是完整替换，`{}` 明确表示没有可用观测值。数据绑定当前 Server、目标和会话，后端断线时清空，不跨会话复用。客户端分页不能用旧页元数据覆盖当前快照，快照读取期间发生的更新仍按 `eventCursor` 回放。

`metadata.tokenUsage` 来自后端 `thread/tokenUsage/updated`，包含采集时间 `updatedAt`、可选 `turnId`、`total`（会话累计）和 `last`（最近一次后端报告）。两组计数的字段是 `totalTokens`、`inputTokens`、`cachedInputTokens`、`cacheWriteInputTokens`、`outputTokens`、`reasoningOutputTokens`；未知字段省略，不把未提供的计数当作 0。网关不按消息字符数估算 Token，不使用累计 Token 充当当前上下文。

`contextWindow` 来自后端的 `modelContextWindow`。同时知道 `last.totalTokens` 时，按桌面客户端相同算法计算 `contextUsedTokens = min(last.totalTokens, contextWindow)`、`contextRemainingTokens = contextWindow - contextUsedTokens`。这些值代表最近报告的上下文，不是对正在生成中的消息实时估算。当前运行后端的 `thread/read`、`thread/resume` 没有历史 Token 读数；新网关连接尚未收到用量通知时，详情显示未知。

`metadata.permissions` 来自无覆盖参数的 `thread/resume` 响应及 `thread/settings/updated` 通知。字段包括 `updatedAt`、`approvalPolicy`、`approvalsReviewer`、`sandboxMode`、`networkAccess`、`writableRoots`、`permissionProfile: { id, extends? }`；按后端实际提供的值返回，未知值省略。`granular` 策略另提供命名明确的布尔项。`approvalPolicy: 'never'` 表示不发起审批，不能解读为所有操作均被允许；沙箱边界和审批策略分别展示。当前可批准的操作及按钮仍由 `pendingRequests[].decisions` 决定。

`GET /api/v1/targets/:targetId/threads/:id/permission-options`（本机兼容路径 `/api/v1/threads/:id/permission-options`）返回 `PermissionOptions: { status, updatedAt?, profiles, message? }`。每项是 `{ id, label, description? }`。网关以该会话真实工作目录调用 `permissionProfile/list` 完成全部分页，要求配置项的 `allowed: true`，并额外执行 `configRequirements/read` 中的配置名单和已知内置沙箱模式限制。缺少这些验证数据、版本不支持或分页不完整时返回 `unavailable`，不生成默认可选项。当前模式仅按 `metadata.permissions.permissionProfile.id` 标记，不能根据沙箱类型猜测配置 ID。

用户选择后，通过 WebSocket `thread.permissions.update` 发送 `{ threadId, profileId }`。网关再次读取允许列表、会话状态和当前轮次，要求空闲、可写、授权仍有效；只调用 `thread/settings/update { threadId, permissions: profileId }`，拒绝额外的审批策略、沙箱对象及任意 RPC 参数。运行中会话返回 `TURN_ACTIVE`，配置不允许返回 `PERMISSION_PROFILE_NOT_ALLOWED`。此操作只影响所选会话，不修改全局设置，也不通过发送消息或覆盖 resume 参数来间接切换。

成功响应为 `{ metadata: ThreadMetadata }`，必须同时收到 RPC 成功和新有效设置中匹配的配置 ID。运行后端的 RPC 响应实际是 `{}`，网关会继续等待 `thread/settings/updated`，不会提前宣称成功。跨客户端与发送操作共享会话锁；结果未知返回 `OUTCOME_UNKNOWN`，不重发，未确认期间阻止新权限切换和发送。迟到的匹配设置通知可解除锁；如果通知已确认而 RPC 回应超时，返回结果未知供用户核对，但不保留永久锁。版本不支持时关闭切换能力，不尝试其他修改途径。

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

| method                      | params                                                                   | 成功结果                                             |
| --------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- |
| `thread.subscribe`          | `{ threadId, retryWrite? }`                                              | `ThreadSnapshot`，连接并同步会话                     |
| `thread.create`             | `{ projectId?, cwd?, model?, effort?, mode? }`                           | `ThreadSnapshot`                                     |
| `thread.rename`             | `{ threadId, name }`                                                     | `{ thread: ThreadSummary }`                          |
| `thread.permissions.update` | `{ threadId, profileId }`                                                | 已确认的 `{ metadata: ThreadMetadata }`              |
| `turn.send`                 | `{ threadId, text, imageIds?, expectedTurnId?, model?, effort?, mode? }` | 新轮次 `{ turnId, status }`；运行中追加 `{ turnId }` |
| `turn.interrupt`            | `{ threadId, turnId }`                                                   | Codex 停止结果                                       |
| `request.respond`           | `{ requestId, decision? , answers? }`                                    | 审批/交互结果                                        |

`mode` 为 `default` 或 `plan`。审批 decision 为 `accept`、`decline` 或 `cancel`；交互 answers 为 `{ [questionId]: string[] }`。客户端按 `PendingRequest.kind` 和允许选项绘制控件，不提交无法识别的审批。

`PendingRequest.kind: 'guardian'` 表示后端自动审查拒绝后可申请的一次重试批准。请求来自后端真实的自动审查通知，显示被拒绝的操作及原因；`accept` 调用后端的单次批准接口，`decline` 关闭该提醒。客户端只发送请求 ID 和选择，不能传入或改写待批准操作。批准成功表示已记录一次重试许可，不表示该操作已执行成功，也不会由网关自动发送新任务。连接失效、请求过期和结果未知时不自动重复批准。

`PendingRequest.kind: 'elicitation'` 表示已验证的 Computer Use 工具访问确认，来自 `cua_repl` 的 `mcpServer/elicitation/request` 空表单，且带有 `codex_approval_kind: 'mcp_tool_call'`。手机提供“允许本次／拒绝／取消”；网关转换为 `{ action, content, _meta }`，批准时 `content: {}`，拒绝或取消时 `content: null`，`_meta` 始终为 `null`，不设置会话或永久授权。详情只包含请求消息、服务和工具的展示字段，不透传内部调用及工作区元数据。需要输入的表单、URL 授权和其他尚未验证的确认类型仍提示在电脑处理。

Guardian 请求只来自网关当前后端连接实际收到的通知，最多保留每个会话最近十条；后端未重放的旧拒绝无法从普通消息恢复。`PendingRequest.responding` 表示操作已经提交，客户端禁用重复操作。`request.resolved.reason: 'expired'` 表示请求已失效，不证明先前的批准成功；正在发送或结果未知的操作仍须等待明确响应或由用户核对。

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

事件包含连接变化、会话变化、会话用量/权限元数据、账户额度、消息更新/增量、轮次结束、待审批/审批完成与 resync，具体字段见共享类型。`epoch` 随网关重启改变，`seq` 在当前实例中递增。会话快照附带 `eventCursor`，用于与正在接收的事件对齐。事件是实时通知，不是持久事件日志；客户端重连、发现序号缺口或收到 resync 时，重新获取会话快照与待处理请求。

`turn.completed` 携带 `{ threadId, turnId, status: 'completed' | 'failed' | 'interrupted' }`，来自 Codex 实际 `turn/completed` 通知或 ACP 当前提示的完成/取消结果。客户端可据成功完成状态发送系统提醒，不能把 `thread.changed` 的空闲状态、重命名或读取历史当作回复完成。问题提醒来自包含异步问题的 `item.updated` 或 `request.pending`，批准提醒也使用 `request.pending`。通知去重按 Server、目标机器、会话和稳定的轮次/消息/请求 ID 隔离，快照只用于记录已见状态，不触发历史通知。客户端通知不更改任务、问题和批准的实际状态，也不保证 App 被挂起或关闭后的推送送达。

`ThreadSummary.isSubagent` 按后端 `parentThreadId` 或 `source.subAgent` 元数据标记自动派生会话；手动 fork 不因此视为子代理。上述提醒事件另带 `notificationEligible`：仅来源已确认的主会话为 `true`，子代理或来源尚未确定为 `false`，不会删除或阻止实时消息本身。客户端对静默事件仍消费去重键，避免稍后补发；旧网关可回退使用 `isSubagent` / `source: 'subAgent'`。打开且实际显示会话时清除同 Server、机器、会话的全部系统提醒；前台正在查看的会话保持静默，后台仍按正常规则提醒。

## 恢复与兼容

每个操作使用随机唯一 ID。网关在当前进程内按设备、目标机器和请求 ID 缓存一小时的操作结果；相同作用域内的 ID 但不同参数会拒绝。这不提供跨网关重启的持久去重保证。发送后掉线且未收到确认时，客户端先核对历史，不自动重发生成操作。

手机断线不会停止仍有后端进程持有的任务。WebSocket 重连后需重新订阅当前会话并同步快照。网关停止不影响独立的 Codex 后端；默认 Node Host 模式下，网关或 SSH 断开不停止 Host 持有的 AGY 任务。显式旧 ssh-stdio 模式仍受网关进程生命周期影响。草稿由客户端保存；已发送消息以服务器历史和当前轮次为准。

### 历史增量同步

新版 `thread.subscribe` 接受可选 `history: { revision, items: [{ id, hash }] }`。`hash` 是规范消息字段的 SHA-256，`revision` 是有序条目指纹清单的 SHA-256；它与运行期 `eventCursor` 分离，不因网关重启而失效。服务器返回完整当前操作状态和新的 `history`，有有效基线且增量更小时附 `delta: { baseRevision, order }`，`items` 仅包含新增或变化条目；客户端按 `order` 重建窗口、删除已不在窗口中的 ID，并验证结果摘要。没有变化时不传正文。旧客户端不提交指纹，继续收到完整快照。

客户端保留不可变、校验过的基线，流式 UI 更新不直接改写它。增量不能还原、摘要不匹配时只补读一次不带指纹的普通订阅，不重试 `retryWrite`、用户消息或审批。显式 `forceRefresh: true` 请求上游完整恢复；普通重连不携带此标志。完整规范结果先做命令去重，再按当前连接生成增量或兼容路径响应，避免跨路由重试丢失正文。

磁盘只保存显示内容，网关副本按目标后端配置隔离，客户端副本按授权与节点隔离。后端分页游标只在当前运行期使用；已加载旧页仅在可证明分页版本兼容时保留。持久目录、内容摘要和 Host 的短期事件回放承担不同作用，摘要同步不宣称保存了所有历史运行事件或恢复了旧审批上下文。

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

首次打开会话先恢复持久预览：两端保存最近约 10 个会话的末尾 80 项及轻量目录，正文没有 TTL；按容量和最近访问淘汰，切换目标保留各自分区。普通订阅超过约 400 ms 时尝试 `GET /threads/:id?preview=1`；网关有已保存末页时立即返回 `cache: { savedAt }`、`readOnly: true`、空待审批，不附当前权限、事件游标或旧分页游标。没有副本时走后端读取。预览可以编辑本地草稿，不能发送、审批、改名、权限切换或历史分页。完整订阅始终重新取得当前操作状态。授权失效、退出或移除连接时清理相应客户端副本。

同一会话选中版本及连接代次内的普通在途订阅合并，断线、重同步、显式恢复编辑不会复用旧读取。网关也合并后端世代、会话自身状态版本及分页游标均相同的在途快照；同会话的消息、审批、权限和元数据更新，以及全局连接变化或 resync 使后续读取独立执行，其他会话或账户额度更新不打断合并。Codex 的原生读取仍依其分页与版本机制；AGY 保存同一连接内的完整历史，并按容量淘汰空闲会话，保护在途任务和审批。相同历史页的并发读取也按会话版本、游标和分页大小合并，各调用方独立保留超时预算；最后一个调用方退出后清理本地等待，不继续回退或分页，不代表已经发出的后端请求被物理取消。原生已连接的聊天页直接同步消息，避免每次先等待 bootstrap；草稿保存和恢复仍按顺序执行，但不阻塞正文读取。

后端重连最多并发恢复 3 个已观察会话的接入，保留后台事件和审批重放；恢复接入本身不读取无人使用的正文快照，正文由实际订阅请求读取。原生 WebSocket 断线时仅用轻量 bootstrap 探测授权，同一在途探测复用，认证成功的新连接使旧探测结果失效。

原生通知直达会话在认证和目标检查完成后读取目标正文，不等待工作路径发现或模型列表。原生界面最多等待 32ms 合并当前会话的文本增量，原始事件顺序和快照重放记录保持不变；最终消息、问题、审批等非增量事件到来时先应用此前文本，不延迟处理这些事件。

「最近同步」仅在最新快照成功读取并合并后更新，使用客户端本地日期时间及 UTC 偏移；历史分页、实时增量和失败请求不会更新此时间，也不表示全部历史已经加载。切换会话后重新计时。写入要求实时连接、后端连接及当前快照均就绪，且不在同步、失败、HTTP 降级或 writer 只读状态；单条会话失败不会禁用会话列表的新建操作。

连接恢复不证明此前操作成功。结果未知的提示由用户核对后清除；确定的业务拒绝不会误报为未知。发送、停止、审批回复和新建会话都不会自动重放，新建结果未知时需先核对会话列表再确认是否重试。重连、事件重复/缺口、网关 epoch 变化、迟到快照及更早历史页面使用两端共用测试场景验证。

`ConnectionState.connected` 只表示网关与后端连接状态；`sharedBackend` 是布尔值，Codex 的 `true` 表示连接既有 socket，agy 的 `false` 表示 ACP 接入不等同于 Codex 共享控制后端。该字段不能证明所有电脑客户端已经过共享控制验收。能力或版本不支持时，应保留明确限制。部署后的真实能力依照 [验收清单](ACCEPTANCE.md) 记录。
