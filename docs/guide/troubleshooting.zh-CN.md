# 排错：找到下一步可以检查的事

[English](troubleshooting.md) | 简体中文

[文档导航](../README.zh-CN.md) · [已知限制](../reference/limitations.zh-CN.md)

先分辨问题发生在构建、连接、模型配置还是插件运行，再选对应的检查。表格中的步骤尽量保留现场，方便定位原因。

先记下当前 commit、Node 版本、命令、错误码与所用 home/profile；不输出整个环境或凭据。下面的诊断默认仍使用你选定的隔离 AGH_HOME。

```sh
node agnes.mjs --version
node agnes.mjs daemon status
node agnes.mjs doctor platform --json
node agnes.mjs doctor storage --json
node agnes.mjs doctor provider --json
```

`doctor storage` 会建立并清理临时探测数据库；它不修复现有数据。`doctor provider --probe` 则会调用模型，排错时不要无意添加。

`doctor credentials` 只检查 home、secrets、auth 和 locks 目录的元数据，不读取凭据值、不修改权限。它显示 POSIX 当前与所需权限，仅为当前用户拥有的普通文件或目录给出已转义的 `chmod` 建议。执行前核对目标；符号链接和其他用户拥有的路径需要单独排查。

Web 诊断 ZIP 勾选日志后，`logs/daemon-runtime.jsonl` 包含当前及上一代轮转文件的有界运行输出，与 `logs/daemon-request-audit.jsonl` 请求审计及 Host 日志分开保存。缺失日志会明确标出；只有旧 daemon 拒绝 runtime 参数时，才会用旧参数重试。

Web 会话诊断 ZIP 会遮盖云 Key 和云连接路径里的票据段，导出文件与离线查看页仍保留路由和接口信息。完整的 JSON 记录会先解析，再脱敏并写回为 JSON，保留原文中的数字写法。

| 现象 | 核对与处理 |
| --- | --- |
| Node 太旧/SQLite 模块错误 | 确认 Node >=24.10；默认 shell 与构建使用的 Node 可能不同 |
| `E_HOME_VERSION` | home 布局不受支持：保留原目录，另选新的私有空 `AGH_HOME` |
| `E_DATA_DIR_STALE` | 停止 AGH，备份错误指出的数据目录，只删除 `sessions.db`、其 `-wal`/`-shm` 文件及 `tables/`，保留 `profiles/`。会丢失会话、日程、工作区绑定和插件设置，自装插件须重装；不迁移数据，见[恢复步骤](install.zh-CN.md#数据格式与升级) |
| `E_DATA_DIR_NEWER` | 升级 AGH 以支持该格式；拒绝不会修改数据 |
| 缺少 `dist/local/agnes.mjs` | 在仓库根运行完整 `build:local`；不是 daemon stop 能修复的问题 |
| native helper 缺失/不兼容 | 保留完整分发，按当前 OS/架构/Node 重建；Linux 开发构建使用宿主编译器，便携分发须显式设置 `AGNES_NATIVE_BUILDER=glibc228` 并准备 Docker，参见 [Linux 构建](install.zh-CN.md#linux-build)；system-node 的 GLIBC 加载失败会指出原生模块原因，应安装兼容构建 |
| `listen EPERM` | 执行环境禁止 socket/回环监听；测试需允许相应权限，不通过修改产品安全策略绕过 |
| daemon 启动后马上退出 / `E_DAEMON_SOCKET_PATH` | 核对 helper、版本及 home/profile。可用短 `/tmp/agh-*` 实验 home 排除路径因素；当前源码对过长默认 socket 路径有短目录回退，但过长显式路径、目录身份或权限不合格仍会拒绝 |
| 端口占用 | 先确认哪个实验 Web listener 持有它，再结束自己启动的服务或换端口 |
| Origin/Host 不匹配 | 地址与 `AGNES_WEB_ORIGIN` 严格一致，不混用 localhost/127.0.0.1；旧后台不同配置时显式停止对应实例 |
| 页面问 token/文档要求复制 token | 检查是否混用旧 build/旧说明；当前本地 Web 打印普通 URL |
| 缺 Provider / 非法 route/model | 运行 config 或 Web 设置，测试保存后从当前目录选模型；新默认不修改旧会话 |
| 升级后 Qwen 账户没有可用模型 | 如果该账户仍选用 `qwen4-max-preview`，请在**设置 → 模型与账号**中重新测试已保存的账户。选择测试列出的可用模型（例如 `qwen4-max`），然后保存。AGH 会保留账户和 API Key，不会调用已退役的模型或自动替换它。旧会话如果仍固定在该模型，请先换成可用模型，再发起下一轮。 |
| `--model` 返回 `E_MODEL_UNSUPPORTED` | 运行中的配置没有该 route/model。若错误说明改动需重启后台才生效，说明账户或模型改动以 `restart-required` 保存：运行 `agh daemon stop` 后重试，下一条命令会以已保存的配置启动后台。否则运行 `agh doctor provider` 并选择列出的路由 |
| `COMPACTION_UNAVAILABLE` / 压缩后仍提示上下文已满 | 核对 `cost/ledger` 中 `purpose: compaction` 的实际模型与凭据；切换对话模型不会替换已经固定的压缩模型。当前内置预设未单独选择压缩模型时会跟随会话主模型；旧会话保留已有选择，可用 `session.setModel` 将 `compaction` 槽位改为可用的文本模型后重试，或修正默认模型后新建会话。诊断包里的 `TRANSPORT` 本身不能确定 HTTP 错误原因 |
| `TOOL_ARGS_INVALID` | 按错误中的参数路径补齐符合工具定义的参数再重试。`write` 必须同时传入 `path` 和 `content`；被拒绝的调用不会写文件 |
| 输出以 `max_tokens` / `OUTPUT_LIMIT` 结束 | Core 保留已有回复并丢弃未完成的调用。仅有文字或思考时，若上下文、预算和时间充足，且末尾仍有进展，可自动续写一次。若最终仍达上限，可要求分步继续，或调整 preset 的 `model.max_tokens`。 |
| `RATE_LIMIT` / HTTP 429 | 模型服务返回限流错误，稍后重试；若持续出现，检查账号的服务限制或联系 Provider。该错误不能证明输入上下文或输出 token 超限 |
| `CONFIG_CREDENTIAL_REJECTED` / 推理 HTTP 401 或 403 | 已保存的凭据被拒绝。已保存 API Key 的鉴权失败属于永久错误，不会自动重试或退避。点击**修复模型账户**进入对应账户，更正凭据或重新授权，测试并保存后，在同一会话发起新一轮即可，无需重启 daemon |
| 读取文件后显示通用后台错误 | 保留诊断编号并匹配 daemon 审计记录。仅凭通用提示不能判定是 token 超限 |
| `SANDBOX_UNAVAILABLE` | Linux 检查 bwrap 的真实执行及 user namespace，macOS 检查系统沙箱可用性；不可用时保留拒绝 |
| 插件安装成功却没有工具 | 看 trusted、desired、actual、行错误、依赖和 manifest；单独旧 `agnes.extensions` 不是现行普通后端插件入口 |
| 前端 v2、后端仍旧或 unavailable | 核对同包 anchor、web row、services ceiling/allow-list、当前会话与 runtime revision |
| package/resource 操作超时 | 用返回的 operation ID 查询；超时不代表已取消 |
| Skill 找不到或被 shadow | 看来源根、会话工作区、修订、trust/desired/actual、winner/stale；刷新相应根 |
| 找不到 Skills 删除或优先级操作 | 使用 Web 管理页或 Node SDK；shell/TUI 没有对应命令。若管理页也缺少入口，核对前端与后台是否来自同一份完整构建 |
| Skill 优先级已保存却不可用 | 检查 winner 的自身 trust/desired；数值改变不授予权限，保存冲突需刷新 revision 与 expectedPriority |
| Skill 删除失败/不能重新启用 | 检查 operation 与 SKILL_REMOVAL_PENDING；可能已有部分文件删除，排除占用后显式重试，不能靠重启/刷新当作撤销 |
| MCP 目录为空或不能调用 | 检查定义 revision、信任、期望启用、连接状态、tool allow-list 与可执行程序策略；OAuth 服务没有可用的登录时报 `MCP_OAUTH_NEEDS_RECONNECT`，用 `agh mcp login ID` 或在网页 MCP 页登录 |
| 工具报 E_LEASE_EXPIRED | 检查当前行是否已卸载、撤权或被新版本替换，并核对运行产物版本；旧版本曾有默认 24 小时到期问题，详见[支持范围](../reference/limitations.zh-CN.md)。保留会话与错误，按实际状态重新加载 |
| 浏览器断线/停止后仍运行 | 关闭客户端与取消/停止后台不同；根据后台历史确认最终状态 |
| 导入失败 | 保留输入和错误，用脱敏最小夹具复现；不要直接改数据库 |

主模型返回可重试的 `RATE_LIMIT` 且提供有效的正数等待提示时，AGH 取服务商要求与指数退避中的较长时间。每次等待的上限为当前会话 preset 的 `model.timeout_ms`，默认为 600,000 毫秒。等待恰好等于上限时，只要下一次请求能在回合截止前发出，就可以等待。等待超过上限时，回合以 `RATE_LIMIT` 结束，错误会说明所需等待和上限。如果软或硬回合截止先到或恰好到达所需等待与上限中较短的一项，则截止优先，回合以 `TIMEOUT` 结束。服务商给出的最早重试时间仍然有效。

目录中的输出容量与单次请求的输出额度不同。[DeepSeek Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/) 在非思考模式省略 `max_tokens` 时默认 8K。因此 AGH 为 DeepSeek 直连路由（根路径、`/v1` 或 `/beta`）显式发送默认 32768 tokens，并受模型目录容量约束。AGH 已知模型表中的模型（DeepSeek V4 flash 和 pro，以及 `deepseek-v4.1-flash-1017` 这类 V4.1 flash 版本）经其他 OpenAI 兼容端点提供时，会发送表中的输出上限 256,000 tokens（DeepSeek 公布的最大输出为 384K），同样受目录容量约束，字段为 `max_tokens`，除非模型的 `compat.maxTokensField` 指定了其他字段：网关收到不带额度的请求时会套用自己的默认值，并且可能忽略 `max_completion_tokens`。preset 的明确 `model.max_tokens`、request hook、tree permit 或压缩请求额度仍然优先。此变更不提高目录容量、子任务保守预算持有额或压缩预留。其他额度应在 [preset 定义](../reference/configuration.zh-CN.md)中明确设置，并须在服务商支持范围内。

macOS daemon identity 使用内核 boot-session UUID、PID 和进程保存的启动时间；calendar clock 校时不会改变该 identity。旧 owner/discovery 记录仍可读取。旧 identity 精确匹配时，系统写入私有、绑定 boot 的迁移证明，不改写仍在运行的旧 daemon 的记录。完成验证后，status 和 stop 可跨校时继续工作。若旧记录在首次验证前已经漂移，则无法确认所属 boot：status 保守报告 running，discovery/stop 拒绝 unknown identity。不使用 PID-only 匹配、时间容差或锁绕过。

子进程能写入私有启动诊断时，本地 launcher 会在 early-exit 错误中附上真实拒绝原因，例如 `daemon or package mutation lock is held`。启动成功或失败后均清理诊断文件。

在当前版本上无法继续的会话会返回 `E_SESSION_VERSION_NEWER`（升级 AGH）、`E_SESSION_VERSION_OLDER`（新开会话，或由管理员用 `agh sessions migrate <key> <kind> ...` 切换）或 `E_SESSION_CORRUPT`，并给出会话 id 和原始账本位置。此类拒绝不会改动账本和固定记录；见 [Seam](../extend/seams.zh-CN.md)。Web 界面仍会基于已记录的行以只读方式展示这样的会话（对话、轨迹和交付物），顶部横幅说明原因，输入框被禁用；背后的方法是 `_agnes/v1/session.view`。账本损坏时只显示能安全解码的行，并附上完整性提示。

`E_SEAM_INIT` 会话初始化失败返回 `INTERNAL_ERROR`，其 `data.code` 为稳定的 `E_SEAM_INIT`；若 Provider 注册或初始化失败，则保留具体的 `E_PROVIDER_*` 原因码。daemon 审计记录该码，不记录异常消息或请求参数。缺少 loop 时，检查其精确 id/version 是否已安装、启用，并被会话 bundle 选中。

如果 worker 在 `hello` 前连续三次因相同的确定性启动错误退出，daemon 停止拉起该 worker。请求返回 `INTERNAL_ERROR`，包含 `data.code: WORKER_BOOT_BLOCKED`、`bootCode`、`failures` 和 `retryable: false`。并发请求共用一次启动。修正配置或发布变更后的插件 target 会重置熔断；重启 daemon 可显式重试。临时退出仍保留有上限的退避重试。

意外 daemon 错误可能附 `diagnosticId`；用它匹配所选 dataDir 下 `audit/daemon.jsonl` 的记录。审计写入失败时可能返回 `diagnosticUnavailable`，不能因此声称不存在错误。记录应只含安全的 method/code/时间等，分享前仍检查私有上下文。

布局不受支持时，请通过 AGH_HOME 选择新的私有空目录。已有文件不会被修改。

<a id="linux-diagnostics"></a>

## Linux 诊断

`doctor` 区分 bubblewrap 是否安装与 L1 完整边界是否验证，并报告 Landlock ABI（零表示不可用或已禁用，`unknown` 表示无法确认）。Landlock 可用本身不赋予隔离能力。应检查实际 sandbox 拒绝原因，不能仅凭 `bwrap --version` 判断可用。受限制的容器若不能建立完整边界，拒绝命令是预期行为；明确选择 full-access 时仍无操作系统隔离。

Linux daemon 身份绑定 `/proc/sys/kernel/random/boot_id`、PID 与 `/proc/<pid>/stat` 启动 tick，日历时钟调整不影响身份，PID 复用或重启会改变身份。不可读或格式异常的记录保持 unknown。僵尸或死亡任务保留 PID，但不能运行 daemon，因此报告为 dead。不得仅匹配 PID 或删除锁来修复 unknown 身份。

缺少原生 helper 时，需要针对当前 Node 和架构使用匹配的头文件与 C 工具链重建。Linux 开发构建使用宿主编译器，便携构建须显式设置 `AGNES_NATIVE_BUILDER=glibc228` 并准备 Docker，参见 [Linux 构建](install.zh-CN.md#linux-build)。`system-node` 的 GLIBC 加载失败表明原生模块不兼容，应安装兼容构建，不要就地升级系统 libc。浏览器启动失败时，在 gate 之前运行 `playwright install --with-deps chromium` 准备依赖，不要在测试中下载浏览器。当前 Computer Use 会拒绝 Linux 平台准入；仅安装桌面不能建立驱动证据，不应注入虚假的桌面能力。

## 首次运行检查

详见[首次运行指南](getting-started.zh-CN.md)：`agh home info` 只读检查唯一支持的布局；`agh doctor --json` 不连接模型，`--probe` 才主动测试。

## 延迟调用链损坏

带有 `kind: deferred-invocation-chain` 的 `E_LEDGER_INTEGRITY` 表示保存的延迟调用队列无法安全重建。错误包含 `sessionKey`、`lane`、`invocationId`、出错的 `seq` 和 `reason`：`previous-seq-mismatch`（前序记录断链）、`invocation-changed`（调用绑定变化或会话/分支不符）、`not-queued-first`（缺少最初的 queued 记录）、`terminal-reset`（已完成/失败的调用被再次使用）。队列会停止，绝不会静默跳过。

停止使用受影响会话。保留错误并[导出会话记录](sessions.zh-CN.md)，停止本地服务并备份数据目录，再交由维护者诊断。查看该调用的工具回执，在人工向新会话提交工作前，先核对任何结果不明的外部操作。不要编辑或删除 ledger 行、重置终态调用或反复重试损坏队列。此版本没有自动修复命令；维护者指导下的恢复必须保留原始证据。

## 恢复已隔离的 SQLite 数据库

打开数据库时若提示需要离线恢复，先停止使用该数据目录的全部 daemon 和 worker。保全数据库、现有的 `-wal` 和 `-shm` 文件，以及同目录下对应的 `.fault-*` 取证副本。隔离标记位于数据库旁，文件名为 `.agnes-quarantine-` 加上规范路径中文件名的 UTF-8 字节的 SHA-256 小写十六进制值。

将可信备份还原至独立目录，或在单独副本上恢复。对恢复的副本执行 SQLite 的 `PRAGMA integrity_check`，确认唯一结果为 `ok`，并核实会话历史和最后一次已提交写入。保持所有写入方停止，安装已验证的数据库及匹配的附属文件，仅移除对应的隔离标记，再启动一个写入方。保留原始取证材料以备调查。

## 检查运行状态与版本

打开 **设置 → 高级与诊断 → 状态检查**。四宫格顶部的通栏行仅显示当前构建内嵌提交号与版本检查状态，并沿用四宫格的状态灯样式，不显示检查时间，不再提供独立版本卡片和检查更新按钮。修改源码工作目录不会改变已运行 daemon 的构建身份；缺少 Git 元数据的构建明确显示提交未知。

点击 **检查**，同时执行状态检查，并将完整运行提交号与官方 `AgnesAI-Labs/agnes-harness` 的 `main` 提交比较。本机后端通过 Git 的 HTTPS 引用发现协议匿名读取分支信息，检查无需安装 Git 或配置 GitHub Token，也不调用 GitHub REST API；网络故障和 Git 服务侧限制仍可能发生。两项检查独立执行，一项失败不会遮住另一项结果，统一按钮等待两项结束后恢复可点击。版本结果直接显示在顶部通栏行；仅提交不同、提交未知或检查失败时，在提示同一行显示 **前往官方仓库** 链接，未检查和检查一致时隐藏。不再提供更新说明弹窗或凭据选择框。不同只提示版本不同，不识别开发分支或判定升级方向。

GitHub 引用查询总超时为 15 秒，响应上限 1 MiB，拒绝重定向和异常协议响应。失败不会被显示为“已是最新”；每次检查后会重新读取本地运行快照，只展示与该快照绑定的观察，不额外请求 GitHub。两次请求间服务或观察变化时，提示重新检查；本地运行信息读取失败时，点击 **检查** 先重试本地读取，不展示未核对的版本结果。检查失败时只展示本次异常，避免将历史成功观察显示为当前检查状态。打开设置不请求 GitHub，并发检查合并为一次查询；不增加结果缓存窗口或冷却机制。

单次前端管理请求的上限为 60 秒，覆盖 daemon 重连、SDK 握手、本地 RPC 与响应传输，不延长 GitHub 查询期限。关闭页面会取消前端等待。

本地读取重试会保留原检查编号或失败原因，直到运行快照完成核对；不会再次请求 GitHub，也不会把历史成功显示成本次检查成功。切换连接时，清除原连接尚未完成核对的检查上下文。

此功能只检查元数据，不改变官方 main 的推送与发布流程。请参考[安装指南](install.zh-CN.md)手动更新；检查不会拉取源码、构建、停止或重启服务。
