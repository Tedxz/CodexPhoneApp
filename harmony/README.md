# Codex 随行 · HarmonyOS

面向 HarmonyOS 7 的 ArkTS / ArkUI 原生手机应用，通过已有网关的 HTTP 和 WebSocket 接口访问电脑上的 Codex 会话。界面、图片选择和凭据存储使用鸿蒙原生能力。

应用图标沿用 Codex 的花形与终端标记，并适配本 App 的绿色系；该图标不适用项目 MIT 许可，来源与资源位置见[图标说明](../docs/ICON-ASSETS.md)。

## 功能

- 保存多个 Server，分别命名、配对与管理；首页按 Server 分组展示本机和 SSH 远程机器。
- 输入局域网地址或 Tailscale Funnel HTTPS 地址，用一次性凭据配对；也可粘贴完整配对链接。
- 在「工作路径」与「全部会话」间切换，搜索目录或标题、加载更早的会话。
- 工作路径以无卡片背景的分组标题展示，默认折叠，展开后按需加载会话卡片和更多分页；会话卡片不重复显示工作目录。标题右侧的路径选项图标可查看、复制完整路径，置顶、仅置底当前路径，或「置底路径及子路径」。子路径规则也适用于以后出现的目录；应用时取消范围内已有置顶，之后可再单独置顶。取消规则保留其他独立排序设置，子路径菜单也可取消显示的上级规则；设置按网关和机器保存，搜索覆盖全部路径。
- 查看历史、流式回答、代码块与工具过程；支持文字、相册图片、运行中追加和停止。
- 选择项目新建会话，设置模型、推理强度与 Plan 模式；响应审批和交互式问题。
- 保存草稿、恢复登录、自动重连、查看和撤销已授权客户端。
- 在设置中开启系统通知：回复完成、新问题或批准请求到达时提醒，点击通知打开对应 Server、机器和会话。
- 随系统自动切换浅色与夜间模式，页面、消息、图标、输入区及透明系统栏同步适配。

每个 Server 的名称、地址和登录凭据使用独立系统 Asset Store SECRET 加密保存，不写入明文 Preferences；旧版连接自动迁移，不再限制为两个入口。草稿保存在应用私有 Preferences，历史图片经认证下载到应用私有缓存。只把认证头发送到当前网关。原生应用继续沿用电脑端的 Codex 权限与审批规则。

## 开发环境与构建

安装 DevEco Studio 26 及其 HarmonyOS API 26 工具链。仓库中的 macOS 构建脚本默认从 `/Applications/DevEco-Studio.app` 读取内置 Node、JDK、SDK、Hvigor、ohpm 和 HDC；实际版本由 `harmony:doctor` 输出。

在仓库根目录执行：

```sh
npm run harmony:doctor
npm run harmony:build
```

脚本使用 DevEco Studio 自带的 Node、JDK 和 SDK，仅修改本次构建进程的环境。自定义安装位置时设置 `HARMONY_STUDIO_HOME=/路径/DevEco-Studio.app`。另可在 DevEco Studio 中打开本目录进行调试。

默认产物：

```text
harmony/entry/build/default/outputs/default/entry-default-unsigned.hap
```

默认无签名构建可供本地模拟器验收。真实手机需要与 `AppScope/app.json5` 中的 `bundleName` 及目标设备匹配的开发者签名，不能直接把 unsigned HAP 当作真机可安装包。签名材料与私钥属于本地配置，不应提交到 Git。

建议在被 Git 忽略的本地副本中配置签名，保留其私有 `build-profile.json5`，仓库内的同名文件保持无签名。首次安装可通过 DevEco 的签名流程完成开发者登录，并为目标设备生成匹配的开发证书和 profile；不要将签名配置、证书或私钥复制回公开源码。

签名配置应保存在持久目录，例如项目中已被 Git 忽略的 `signing/`，并限制为当前用户可读写。不要把唯一副本放在 `/tmp` 或 `/private/tmp`；这些临时目录不能作为长期存储。保留原证书、密钥、profile 及对应的加密密码配置，避免后续更新时重新生成签名身份。

覆盖升级已有真机安装时，应复用原签名材料，并在安装前核对签名公钥及其对应的完整 `appId` 与旧版一致。即使 `bundleName`、UID 和首次安装时间保持不变，新签名仍可能改变 `appId`，导致应用无法读取原 Asset Store 中的 Server 连接与登录凭据。独立分发自己的应用时，可在本地工程中设置自己的包名并重新配置签名；这将成为独立安装，不能当作原应用的覆盖升级。

可执行 `bash scripts/harmony-build.sh release` 构建 release 模式；发布分发还需相应签名与发布配置。本工程要求 HarmonyOS 7 / API 26，使用该版本的原生 WebSocket Origin 端口支持，不支持旧系统。

## 连接电脑

先确认电脑端网关已启动，手机可访问相同地址：

```sh
npm run doctor
npm start
```

保持网关终端运行，另开终端从仓库根目录执行 `npm run pair`。手机应用中填写网关地址和电脑生成的一次性凭据。Funnel 地址使用 `https://`；局域网可使用 `http://电脑局域网IP:8787`。地址不要包含 `/api/v1` 等路径。不同地址的登录凭据分别保存，不会将一个入口的凭据转发给另一个入口。

首页在前台每 10 秒刷新机器目录，最多并发查询 4 个 Server；进入会话或退到后台后暂停目录轮询。选中机器后只建立该机器的实时连接。Server 离线或登录失效会单独标注，不影响其他连接。旧网关仅在机器目录接口返回 404 时作为单一本机目标显示。

修改已有 Server 的地址必须完成新地址配对后才能替换原连接；单独保存名称不影响登录。移除 Server 只删除手机连接，退出登录才请求网关撤销当前客户端授权。草稿、附件和历史图片按 Server、机器与会话隔离，机器名称会持续显示在会话页。

应用退到后台或网关重连不会停止电脑任务。命令发送后若连接断开，应用会提示结果尚未确认，不自动重发生成或审批操作；恢复后核对会话即可。退出登录会撤销当前客户端在该网关中的全部入口授权，并清理本机当前入口的凭据。

系统通知需在设置页面点击「开启提醒」，并允许系统通知。可通过「发送测试通知」检查展示，通过「声音与系统设置」调整系统允许的铃声、振动和横幅；应用不绕过静音或勿扰。通知显示通用说明及会话名，不带会话正文、工作路径或登录凭据；去重状态保存在设备中，历史同步不通知。

当前实现使用 [Notification Kit 本地通知](https://github.com/openharmony/docs/blob/master/en/application-dev/notification/notification-overview.md)，只处理当前机器连接接收到的实时事件。短时切到后台时，只要进程仍能运行和收取事件即可提醒；长时间锁屏、系统挂起或关闭 App 后不保证送达。这里没有申请与业务无关的长期后台任务来维持连接；可靠离线提醒需要配置 [华为 Push Kit](https://developer.huawei.com/consumer/cn/hms/huawei-pushkit)，由网关经系统推送通道送达。

客户端身份使用 Crypto Architecture Kit 生成的 32 字节安全随机数，存放于独立 Asset Store SECRET，禁止同步。在签名身份不变的前提下，身份跨重启、退出登录和覆盖安装保持稳定；它不是硬件标识，也不能替代登录凭据。同一 App 的局域网与 Funnel 授权可归到同一客户端，但浏览器是独立客户端。旧版有效登录会在启动时认领身份，迁移失败保留登录并提示重试；旧网关没有识别接口时继续兼容。旧记录仅有同名标签时不能自动合并。列表显示客户端类型、首次配对时间、最近使用时间和多入口授权数量，最近使用时间不表示在线状态。

## 工程结构

| 路径                                    | 职责                                         |
| --------------------------------------- | -------------------------------------------- |
| `entry/src/main/ets/pages/Index.ets`    | 配对、工作路径、对话、新建与设备管理页面     |
| `entry/src/main/ets/components/`        | 消息、Markdown、模型选择及审批问题组件       |
| `entry/src/main/ets/state/AppStore.ets` | 页面状态、草稿、相册上传、图片缓存与会话控制 |
| `entry/src/main/ets/transport/`         | 原生 HTTP/WSS、连接校验与系统凭据存储        |
| `entry/src/main/ets/model/`             | 网关协议类型、事件游标与快照合并             |
| `../tests/harmony-model.test.ts`        | 执行实际 ArkTS 逻辑的协议与状态回归测试      |

网关协议见 [API 文档](../docs/API.md)，网页与原生应用共用同一后端。原生类型保留 `shared/protocol.ts` 的字段名，协议变更时须同步更新。

## 验证

机器总览使用单行标题，刷新与复制诊断收进更多菜单；连接以小标题分组，地址和管理保留在设置入口。机器卡片仅显示名称与简短状态，离线视为正常状态，不展示原始错误或全局提醒；当前机器的会话列表及消息页保留连接异常与恢复反馈。

页面顶部按钮统一为 44vp 圆形、22vp 图标和 10vp 间距。添加连接、新建会话使用深绿色底与白色图标；更多、设置、刷新和返回使用白底细边与绿色图标。添加/管理连接页使用左侧返回及固定标题。新建页将连接和工作区刷新合并到顶部入口，手动路径模式不额外读取目录；设置页只保留顶部刷新。标题旁的改名铅笔、筛选图文按钮与系统弹层关闭按钮保留各自层级。

夜间模式跟随系统设置，使用 `base/dark` 同名颜色与图标资源，不增加独立主题开关，也不因主题变化重建页面或重新连接。夜间页面采用深绿灰底、浅色文字；主要按钮及选中项保留深绿色底和白色前景，辅助按钮变为深色卡片底。消息、代码、表格、问题与批准卡片、输入框高光和阴影均有深色资源；系统光感材质及输入框毛玻璃随系统切换。启动背景和透明系统栏的文字同步适配，用户附件保持原图。资源适配参考[华为应用深浅色适配](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/ui-dark-light-color-adaptation/)。

会话行使用原生动态进度环标识运行中、静态圆点和加重标题标识未读，两者可以同时显示。已读记录仅保存在这台手机，按连接与机器隔离；首次启用的历史会话默认已读，前台读到最新消息后清除对应未读，不增加网络轮询。未读根据会话活动时间变化判断，流式输出逐字更新不单独推进未读状态，轮次完成等新活动会更新标记。

界面沿用绿色强调色，聊天正文与代码区优先保证可读性。API 26 的沉浸光感用于半模态面板、选择器、下拉菜单和会话列表的底部悬浮切换栏：面板使用 `ULTRA_THICK`，选择器使用 `REGULAR`，菜单使用 `THICK`，底部原生 TabBar 使用 `THIN`，强度跟随系统设置。会话列表顶部保留机器名、返回和操作图标；搜索旁的筛选菜单承载隐藏开关与规则，浏览模式按网关和机器记忆。浮动栏不设置底部遮罩，列表末尾留白可随内容滚动，保证末条可滚到栏上方。自定义聊天输入区沿用薄背景模糊，没有增加主题调节入口或持续光效动画。设计参考：[沉浸光感规范](https://developer.huawei.com/consumer/cn/doc/doccenter-ux-design/immersivelight-0000002612101053)。

```sh
npm run check
npm run harmony:build
```

`npm run check` 包含原有网页/网关测试和原生协议、状态测试；其中原生网络与安全存储通过系统 API 替身运行，以覆盖错误和竞态。真正的 ArkTS 类型检查、资源编译和 HAP 打包由 `harmony:build` 完成。

在 DevEco 中创建与工程 API 级别匹配的模拟器，安装未签名构建进行界面检查；真实手机使用自己的签名包。按[原生验收清单](../docs/HARMONYOS-ACCEPTANCE.md)分别记录模拟器、真机和不同网络的结果，原始材料保存在本地忽略目录。

官方参考：[DevEco Studio 下载](https://developer.huawei.com/consumer/cn/download/)、[命令行工具](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/ide-commandline-get)、[Network Kit HTTP](https://developer.huawei.com/consumer/en/doc/harmonyos-references-V5/js-apis-http-V5)、[Asset Store](https://developer.huawei.com/consumer/en/doc/harmonyos-references/js-apis-asset)。
