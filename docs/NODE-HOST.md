# Node Host 节点接入服务

Node Host 是运行在后端机器上的单个 Go 二进制服务。主网关仍负责手机协议、认证、消息转换和业务状态；子节点不安装完整网关、Node.js 或 npm 依赖。

```mermaid
flowchart LR
    Phone[手机 / Web] --> Gateway[主网关]
    Gateway -->|SSH bridge| Host[Node Host]
    Host -->|ACP stdio| ACP[Host 新建的 agy ACP]
    CLI[电脑原有 agy CLI] --> Store[AGY 保存的会话]
    ACP --> Store
    Gateway -->|现有 Unix socket / SSH 转发| Codex[独立 Codex app-server]
```

第一阶段由 AGY 使用 Host。Codex 保留现有共享 socket 接入，Host 提供只读 socket 文件诊断能力，不创建 Codex 后端、不合并客户端连接，也不改变原生会话写权限。后续可以按需共用诊断、上传和事件缓存；这些能力不因多一层代理而自动获得。

## 安装与更新

在主网关构建发行包，需要 Go 编译器；子节点不需要编译器：

```sh
npm run host:build
```

产物与 SHA-256 清单位于被 Git 忽略的 `node-host/dist/`。部署主网关时必须一起保留该目录，或在主节点重新构建。版本号由构建脚本读取；同版本不同二进制拒绝覆盖，发布 Host 变更时须提高版本号。网关仅上传本地校验通过的固定产物，不让远端下载或执行来源不明的安装脚本。

AGY 目标默认使用 `transport: "node-host"`。主网关启动后自动探测 Linux amd64/arm64、用户级 systemd 和 linger，上传所需平台的二进制、安装并启用服务。已安装的兼容新版本直接复用，旧主网关不会将其降级。非 Linux 或没有用户服务保活的节点会显示明确错误；程序不使用 sudo，也不擅自修改 linger。

```json
{
  "id": "agy-remote",
  "name": "AGY 节点",
  "backend": "agy",
  "transport": "node-host",
  "sshHost": "my-agy-host",
  "agy": { "executable": "/home/me/.local/bin/agy", "cwd": "/home/me/Code" },
  "projects": [{ "name": "Code", "path": "/home/me/Code" }]
}
```

服务使用 `/var/tmp/codex-phone-node-host-<uid>` 下的 `0700` 本地目录和 `0600` Unix socket。服务名称包含机器 ID，避免共享 Home 的多台机器互相覆盖配置。不会监听公网 TCP 端口，认证和加密继续由已有 SSH 完成。

安装与更新在节点持有同一把锁，覆盖上传、校验、切换、健康检查与回滚全过程。发行目录不可变，`current` 符号链接原子切换；失败尝试恢复旧版本。升级前先停止接收新的请求，并检查 Host 自己持有的在途请求和待审批。忙碌时保留兼容旧版本并延后升级；不会为了更新网关而停止电脑原有的 AGY 或 Codex。

## 断线与进程边界

| 情况                              | 行为                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| 手机断开                          | 主网关与 Host 连接保持，后端继续执行。                                                 |
| SSH 短暂断开                      | Host 保持 ACP；原网关通过通道 ID、Host 代次和事件序号恢复，只补收输出。                |
| 网关进程退出                      | 只关闭 SSH bridge；Host 上已经接收的任务继续执行。新网关建立新通道，不冒用旧请求状态。 |
| Host 异常或被重启                 | 它新建的 ACP 与任务可能结束；不向电脑原有 CLI 或独立 Codex 进程发送信号。              |
| Host 缓存缺口、通道过期或代次改变 | 明确报告状态待确认并重新加载会话，不自动重发消息或审批。                               |

事件缓存只用于同一网关进程的短暂重连，不是永久消息数据库。完整网关重启不会恢复旧进程的审批上下文；旧通道有未完成请求时继续保留，`health` 的 `orphanedBusy` 可用于诊断。程序不自动批准或取消这些请求。保存历史与电脑原 CLI 的实时任务也不等价；AGY 原生的跨进程回放、实时同步和审批转交限制仍然存在。

每条通道仅允许一个 bridge，审批按原始请求 ID 路由，不跨通道共享。同一 AGY 可执行路径下，一个会话在某条 Host 通道还有未完成 prompt 时，另一条通道的 prompt 会明确被拒绝；该互斥不涵盖 Host 之外的电脑 CLI。连接数量、在途请求、单帧和回放内存均有限制；缓存溢出会明确报告缺口，不伪造完整同步。只回收没有请求或审批的断开通道。

Host bridge 和旧 stdio 模式均显式启用 SSH 压缩。ACP 会回放完整历史，大量重复的 JSON 与工具文本在跳板链路上若不压缩，可能超过手机和网关的同步时限；这项设置只作用于本项目启动的 SSH 进程，不修改用户的 SSH 配置。

若压缩后仍长时间同步，应分别测量节点本机 ACP、SSH 跳板和直连的历史加载时间。目标可以通过 `sshHost` 选择独立的 SSH 别名：在直连已验证可用且更快时，为网关配置专用直连别名，保留交互终端原有跳板配置及主机密钥验证。仅增加请求时限不能解决链路吞吐瓶颈。

`transport: "ssh-stdio"` 保留旧接入方式，供不具备 Host 条件的机器显式使用。它仍由网关持有 ACP，停止网关或 SSH 中断可能结束任务；Host 安装失败时不会悄悄退回该模式。

## 维护与验证

`npm run doctor -- --target <目标ID>` 对 Host 配置进行只读检查，不部署、升级或重启服务。Host 的 `version`、`health --state-dir <目录>` 可分别查询二进制版本与运行状态；输出不包含消息正文或认证凭据。

```sh
npm run host:test
npm run check
```

Host 测试使用隔离的假 ACP 和进程，不接触用户会话。真实 AGY 验收必须使用明显标注测试用途的会话，验证完成后通过官方命令按准确 ID 清理。自动化测试不代表已经证明所有版本的 AGY 都能完整跨端接管。
