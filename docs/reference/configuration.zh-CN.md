# 配置参考

[English](configuration.md) | 简体中文

[文档导航](../README.zh-CN.md) · [首次配置](../guide/quickstart.zh-CN.md)

用本页查找配置存在哪里、在哪一层生效，以及哪些字段由管理服务维护。首次配置模型可直接走[快速开始](../guide/quickstart.zh-CN.md)，无需先读完整配置表。

配置文件与模型凭据分离。优先使用 CLI `config` 或 Web 设置修改 Provider；不要手写含密钥的 YAML 或自行编辑配置服务的 revision。

本页与设置中的单位：“字节”指 UTF-8 字节；“字符”指 UTF-16 单位；“token”指 `estimateTokens` 估算或模型返回的用量。

## 部署网络

官方模型适配器、MCP HTTP/SSE、URL/npm/git 包下载和 OTLP HTTP 导出遵循 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`，小写名称优先。未配置 HTTPS 代理时使用 HTTP 代理；`NO_PROXY` 匹配的主机直连。显式为空的小写值覆盖大写值。修改进程环境后重启 daemon。`agnes doctor network` 仅报告有效代理的主机/端口及是否配置绕过规则，不显示用户名、密码或查询参数。工作区 `web_fetch` 保留独立的公网访问策略。

在 **设置 → 模型与账号 → 账户详情** 中继续用 Base URL 覆盖账户端点。由共享 schema 表单渲染的网络字段配置可选 `networkTimeouts.requestMs`、`connectMs`、`streamIdleMs`，均为 1–3600000 的整数毫秒。配置保存、OAuth 提交输入及 `provider.routes[]` 也支持这些字段。留空使用默认值：请求 300000、连接 10000、流空闲 600000 毫秒；现有更严格的模型/回合期限仍然生效。`{}` 重置已保存覆盖。变更作用于新装配会话，不会重定向在途请求。请求期限是首段输出前的等待上限；回合自身的模型请求在这段等待上最长 600000 毫秒，请求期限设得超过 600000 毫秒也不会延长它。事件流（`text/event-stream`）从调用开始另有 30 分钟的总时限。其他响应直到结束都受请求期限约束。流空闲限制首个输出到达之后的模型输出间隔；等待首个输出同时受首字期限约束（Bedrock 的 SDK 将流空闲作为全程的套接字超时）。Agnes 网关在工具调用完整生成后才下发，因此 Agnes 路由上不设首字期限，首个输出只由请求期限约束（同样不超过上述 600000 毫秒），输出之间允许的空闲不低于 600000 毫秒，请求期限更大时取请求期限。取消会清理定时器并中止在途操作。Codex 使用 SSE 传输，以应用相同的代理和超时设置。社区自定义适配器自行负责其传输行为。

## 位置与层级

| 位置/变量 | 含义 |
| --- | --- |
| `AGH_HOME` | 绝对 home 根，缺省 `~/.agh`；相对路径拒绝 |
| `AGNES_HOME` | 已移除，设置后会拒绝启动；取消该变量并用 `AGH_HOME` 指向新的空私有目录 |
| `AGNES_PROFILE` / `--profile` | Profile 选择，通常为 `local-dev` |
| `AGNES_WS_TOKEN` 或 `AGNES_CONNECT_TOKEN` | CLI 用 `--connect` 连接 WebSocket 时需要的令牌，优先使用前者。 |
| `AGNES_CONNECT_JWT` | 需要 JWT 认证的远端 WSS 服务使用的应用凭据。未设置时使用本地认证。 |
| `AGH_HOME/profiles/NAME/profile.yaml` | 用户 profile 层 |
| `AGH_HOME/profiles/NAME/configuration.json.models-{0,1}` | Host 管理的模型输入覆盖和媒体声明，按配置版本匹配。备份时请保留整个配置目录。 |
| `AGH_HOME/profiles/NAME/configuration.json` | Host 配置服务管理的账号、默认模型、辅助模型档位默认值与引用，不能当成手工配置模板 |
| `PROJECT/.agh/profile.local.yaml` | 工作区本地层；本版本只接受 `extensionIsolation`，其他任何键以 `E_DEP_MISSING` 拒绝 |
| `PROJECT/.agh/skills` / `PROJECT/.agh/hooks.json` | 工作区 Skill 与命令 hook 资源 |
| `AGH_HOME/data`、`cache`、`secrets`、`auth` | 数据、缓存、凭据与身份状态 |
| `AGNES_WEB_ORIGIN` | 精确 Web Origin，如 `http://127.0.0.1:4180`，与 serve 端口配对 |
| `AGNES_MHS_SITE_URL` / `AGNES_MHS_HUB_URL` | 内嵌 MHS 站点与 Hub 的明确主机地址（`https:`，或回环/私网 IPv4 `http:`）；拒绝带通配符的主机名 |
| `AGNES_CONNECT` | 默认显式 daemon 目标（等同于 `--connect`；拒绝 `--worktree` 与私有 host 等仅限本地的参数） |
| `AGNES_LOCALE` | CLI 与运行时语言（`en` 或 `zh-CN`） |
| `AGNES_POWERSHELL` | Windows PowerShell 选择（`auto`、`5.1`、`7` 或可执行文件绝对路径） |
| `AGH_TELEMETRY_DISABLED` | 设为真值（如 `1` 或 `true`）时按环境关闭遥测导出，与 `DO_NOT_TRACK=1` 及自动化/容器检测一并生效 |
| `AGNES_NODE_EXEC_PATH` | 启动托管本地 daemon 时使用的显式 Node.js 可执行文件路径覆盖 |

builtin 模板是基础，用户 profile 与 Host configuration overlay 合并，再按工作区信任处理 local 层；部署与锁文件也影响最终解析。配置服务负责的键在用户层具有自己的覆盖规则，不是任意 YAML 深合并。只改变 cwd 不选择另一个 daemon。

修改已有账户的端点后，保存或测试时必须显式提供凭据：重新输入 API key，或为决策模型、语音模型重新选择凭据引用。否则返回 `CONFIG_CREDENTIAL_REQUIRED`，已保存的修订保持不变。保存和测试均按实际适配器的规则校验有效 Base URL，并将非法 URL 错误定位到 `baseUrl`；已有的非法 URL 会在下次保存或测试时被拒绝。

## Profile 可配置面

| 字段 | 内容与约束 |
| --- | --- |
| `name`、`schemaVersion`、`extends` | 配置身份/版本/继承；现有模板 schemaVersion 为 1 |
| `bundles` | 最多 256 个不重复的已启用 bundle 标识列表（如 `包名#ID`），用于提供预设、插件或组合补丁 |
| `composition` | Profile 级组合补丁（`providers`、`packages`、`plugins`、`toolPolicy`、`tools`、`mcp`、`skills`、`uiModules`、`surfaces`、`shell`）；provider 选择仍写在 `providers.<kind>`，不得写在 `composition.<kind>` |
| `packages` | 包来源、启用与配置；实际安装/信任仍由 PackageManager 管理 |
| `packages[].config` | 包自己的配置，不承担任何选择 |
| `providers` | 唯一的选择表：每个 provider 种类一个 `<kind>: { provider, version? }`。七个 seam 种类必填，见 [Seam](../extend/seams.zh-CN.md)。`persistence`（默认 `sqlite`）只能由用户配置档设置，它和 `sandbox`（默认 `local`）更改后需要重启，见[沙箱提供者](../guide/sandbox-providers.zh-CN.md) |
| `provider` | package/routes/catalog/contract；route 名 `default` 是保留 sentinel |
| `adapters` | storage/fs/exec/platform/secrets 选择 |
| `transports` | stdio/unix/ws-tls，远程配置另需证书与认证 |
| `dataDir`, `cacheDir` | 数据/缓存位置；规范化 home 的运行中 daemon 拒绝不兼容的配置档或数据目录配置 |
| `presets` | 默认与允许的配方；默认必须在允许集合中。旧的权限配方名（`read-only`、`workspace-write`、`full-access`）已拒绝；使用 `standard` 等配方并独立选择权限 |
| `permissions` | 默认与允许的权限级别（`read-only`、`workspace-write`、`full-access`）；默认必须在允许集合中。缺少此项时只允许 `workspace-write`；配方与权限白名单互相独立，见[权限与预设](../guide/security.zh-CN.md#permissions-and-presets) |
| `approvals.mode` | manual/off/auto-review |
| `reconcile` | immediate/turn/step；maxWaitMs 仅适用 turn/step |
| `policy.capabilityCeiling` | 能力上限；当前 local-dev 与 enterprise 模板包含 services |
| `policy.workspacePackages` | deny 或 require-project-trust |
| `computerUse` | 启用、应用访问范围、捕获与保留限制 |
| `commandHooks` | 命令 hook 信任策略（`trustedUnconfined` 授权按 `source` 为 `data` 或 `workspace`、`configDigest` 与 `workspaceRoot` 限定；工作区层不生效） |
| `extensionIsolation` | 隔离请求与不可用处置，不能凭声明证明真实保护 |
| `limits` | daemon/worker/jobs/shutdown 等受支持的点分键 |
| `sandbox.options` | 所选沙箱提供者的字符串选项 |


配置档在一张表里选择所有 provider：`providers.<kind>: { provider, version? }`，覆盖七个 seam 种类以及 `loop`、`compaction`、`model-adapter`、`persistence`、`sandbox`、`tool-runtime`、`tool-policy`、`child-agent`、`memory`。配置档里没有别的选择位置：`seams`、顶层 `persistence` / `sandbox.provider` / `memory` / `child-agent`、配置档的 `composition.<kind>` 和包的 `config.<kind>` 都会被拒绝，报错会指向这张表。`model-adapter.provider` 可选单个注册/来源包或唯一列表。Preset、bundle patch 以及 admin、session 层使用同一张 `providers.<kind>` 表，Loop 要求精确版本；preset 的表还接受 `tool-runtime` 和 `tool-policy`。`model.system_prompt.provider` 是唯一例外，因为它位于与用户设置共用的提示词配置对象中。

完整字段以[Profile Schema](../../packages/protocol/schema/profile.json)、[实际类型](../../packages/host-common/src/profile/types.ts)、[local-dev 模板](../../packages/package-manager/templates/local-dev.yaml)及[enterprise 模板](../../packages/package-manager/templates/enterprise.yaml)核对。Schema 合法只是第一步，策略与装配可能进一步拒绝。

`limits` 中的 `worker.generation_idle_close_ms` 控制没有打开会话的旧插件容器在内存中保留多久（默认 60,000 毫秒）。它接受非负整数，0 表示立即回收，不会使持久 pin 或磁盘快照过期。

## 模型与密钥

启用账号的凭据丢失或无法读取时，启动会排除该账号的路由，同时保留设置入口。账号仍出现在列表中，返回 `credentialConfigured: false`，以及原因码 `credentialIssue: CONFIG_CREDENTIAL_REQUIRED`（缺失或不可用）或 `CONFIG_CREDENTIAL_UNREADABLE`（存储读取失败）。设置 → 模型与账号显示**需要重新填写 API key**和重新填写操作；模型选择器不提供不可用账号，doctor 报告警告。有效默认账号改为下一个可用且已配置的对话账号，已保存的默认偏好及已有会话的 pin 不变。全部账号不可用时不会替换为其他外部 Provider 或 Demo：产品仍可启动，打开模型会话或执行推理时明确拒绝并提示配置模型账号。全新、未配置的 local-dev 显式 Demo 回退保持原状。在账号详情重新填写并保存 key，配置刷新或重启后的新会话即可使用恢复的账号。新 key 可以替换无法读取的旧凭据，但不安全的存储权限仍须修复。

现行配置服务支持账号列表、每账号 route 和默认账号，账号路由可能为 `account-...`。选择界面返回的 route/model，不假设所有 DeepSeek 账号共享同一路由。Provider/模型能力来自目录和合同，保存时还校验所选项；修改默认值不追溯改写旧会话。

Web 账户设置可为所选模型保存 `defaultSettings`：`thinking` 只能选择已安装 adapter 声明的档位，`contextWindow` 表示本会话的上下文预算，单位为 Token，不能超过模型目录容量。新保存的预算必须是至少 2,048 Token 的安全整数；模型容量不足 2,048 时，允许使用其完整容量。新会话保存这些默认值的快照，会话中的后续修改单独持久化，重开与分叉后仍保留；修改账户默认值不会覆盖它们。会话预算控制 Harness 的用量统计和压缩，与 `model.max_tokens` 分开，不能扩大 Provider 的实际容量。较小预算下，预留量最多占会话预算的四分之一，预留量与近期记录都不再按会话预算与模型容量的比例缩小；整理时保留的近期记录，最多占阈值之下扣除估算的固定指令和工具定义后剩余空间的一半，使整理后的第一个请求落在阈值之下；自动模式在能容纳预设策略时保留原策略。摘要请求使用压缩模型自身的容量和输出上限，不继承主模型会话较小的预算。发起请求或摘要前，会检查较小预算能否容纳估算的固定指令、工具定义和预留量；容纳不下则停止并提示调大预算或恢复自动。旧会话的已保存预算仍可读取和修改。

整理阈值为会话预算减去预留量，因此上下文尚未超过完整预算也可能触发整理。找不到可安全压缩的较早消息时，预算审批会说明实际整理阈值，并提示调大预算或恢复自动。若摘要请求本身无法工作（凭据无效、额度用尽、压缩模型配置有误），自动整理会按递增的回合数（最多 8 个回合）间隔重试；上下文距预算不足预留量一半时，本回合以 `COMPACTION_UNAVAILABLE` 和原因停止，而不是继续增长。

API 客户端可通过 `_agnes/v1/session.setModel` 传入可选的 `thinking`、`contextWindow`。同一模型下省略字段会保留会话当前值；`thinking: null` 恢复 Provider 自动思考，`contextWindow: null` 恢复目录容量。`_agnes/v1/config.save` 和 OAuth `commit` 接收 `defaultSettings`，省略时保留已保存默认值，传 `{}` 清除。配置与模型列表接口返回能力和默认值，会话用量投影返回当前生效配置。

如果多个客户端都能切换模型，可以在调用 `Session.setModel` 或 `_agnes/v1/session.setModel` 时传入 `ifModelSwitch`，避免覆盖别人的选择。传入 `null` 时，系统会检查当前会话自身的历史。只有目标槽位的模型和会话预设都未切换过，才会执行这次切换。要在上次选择的基础上继续调整，请传入该槽位上次返回的 `modelSwitch`（`{ seq, id }`）。再次切换同一槽位或更换预设都会使这个标识失效。切换其他槽位不会影响它。

条件切换成功后，接口会返回 `effectiveFromSeq` 和本次切换事件的标识 `modelSwitch`。省略 `ifModelSwitch` 时，接口仍按原方式直接切换，只返回 `effectiveFromSeq`。

只有错误为 `SEMANTIC_REJECTED`（`-32011`）且 `data.code` 为 `MODEL_SWITCH_CONFLICT` 时，才表示发生了切换冲突。请先刷新会话，再决定是否重试。旧版 daemon 或 worker 可能不支持条件切换。如果请求失败或响应缺少事件标识，请勿去掉条件重试。

凭据形式为 `secret://namespace/name`；文件/env/vault adapter 是不同部署面。不要将演示配置里的假 token 复制到真实服务，也不要在 browser `publicConfig`、工具输出或环境 dump 中暴露真实值。

包导出的 [preset 定义](../../packages/protocol/schema/preset.json) 可用正安全整数配置 `model.max_tokens`，例如 `model: { max_tokens: 32768 }`。它设置主模型单次请求的输出额度，与模型目录容量分开。省略时，DeepSeek 直连使用受目录容量约束的 32768，Agnes 路由使用目录额度，其他路由沿用 Provider 默认值。请求 hook 可覆盖它，任务树预算仍可压低额度，应使用所选 Provider 支持的值。该字段属于 preset 定义，不属于 profile 的 `presets` 选择字段或 profile 顶层 `model` 字段。现有会话保留创建时解析的 preset。

预设的 `tools.output_max_bytes`（整数，4096 到 1048576，默认 32768）决定模型最多能看到一条工具结果的多少，超过就由输出守卫截断：保留首尾预览；每份保存的文本产物最多保留 16 MiB（更大的输出保留前 3 MiB、省略说明和尾部），被截断的结果会给出 `read` 与 `grep` 都认的 `artifact://…` 路径，用来读回其余部分。说明只提及本次请求能用的工具：已提供的、代码模式预设中由 `run_code` 调用的，以及请求无法判断时的两者；延迟加载的工具会提示先用 `tool_describe` 加载。两者都不能用时（例如没有分配这两个工具的子代理），说明会指出本会话无法读回完整内容，应根据已显示的部分作答。保存产物时，结果的 `structured` 还会携带按字节计的 `artifact_uri`、`total_bytes`、`offset`、`length` 和 `next_cursor`（把 `&cursor=<next_cursor>` 拼到 `artifact_uri` 后交给 `read` 读取下一页 UTF-8 内容，游标为 `null` 表示结束；原始 URI 也继续支持按行 `read` 和 `grep`）。截断也写给程序读取：结果的 `structured`（即 `tool/result` 事件的 `structured` 字段）在工具自己的字段旁增加 `truncation: { totalBytes, totalLines, shownBytes, shownLines, storedBytes, uri }`，适用于 `shell`、`job_output`、`web_fetch` 及其他返回经守卫文本的内置工具；`structured` 为路径引用列表的结果（`ls`、`find`、`grep`）和 MCP 结果除外。`totalBytes` 与 `totalLines` 即说明里的数字，`shownBytes` 与 `shownLines` 统计截断说明前后显示的文本，包括额外展示的 stderr 预览，`storedBytes` 与 `uri` 描述另存的副本（未能另存时 `storedBytes` 为 0 且无 `uri`）；未截断的结果没有 `truncation`。进程任务分别保留最多 3 MiB 的 stdout 和 1 MiB 的 stderr。某个流超限时，保留前缀和滚动尾部，各占该流预算的一半。结果被截断时，`truncation.capture` 标明超限的流及其字节上限，`captureLimitBytes` 给出这些上限之和。子任务保留转录文本最后的 65,536 个 UTF-16 码元，超限时用 `capture.limitCodeUnits` 报告上限。`job_output` 按游标读取或仅读取滚动尾部时，`truncation.cursorSlice` 分别给出本次读取的 stdout 和 stderr 实际字节数。产物保存本次读取生成的工具文本。`read` 按 `tools.output_max_bytes` 分页。值越大，模型每条结果看到的越多，上下文和会话账本里留到压缩前的内容也越多，调大要慎重；调小最低到 4096。已经打开的会话沿用开始时解析的值。

`tools.collapse_repeated_output`（布尔值，默认 `false`）可为 `shell` 和 `job_output` 折叠连续相同的输出行，或仅数字字段（包括计数、百分比和时间戳）不同的连续行。每种错误行的首次出现、状态与退出码行、不同内容的行和末尾 40 行保持原样。以下输出不折叠：stdout 或 stderr 整体是完整的 JSON 对象或数组，或首行是完整的 JSON 对象或数组；`job_output` 从 `cursor` 读取的内容；采集上限已丢掉一部分的输出。折叠前将原文保存到结果中的 `artifact://…?size=…` 路径，一次 `read` 即可打开（大 artifact 仍按常规分页）。存储失败、原文超过 16 MiB、当前请求排除了 `read`，或启用无法提供原文地址的类型化结果处理时，均跳过折叠。现有字节／行数首尾截断在折叠后执行，可能进一步缩短显示内容。省略或设为 `false` 保持原输出。

`tools.edit_echo`（布尔值，默认 `false`）让 `edit` 成功后的结果带上改动的行：按文件现在的内容显示，行号与 `read` 一致，每处改动前后各三行。以下情况不附加：超过 2 KB；编辑后文件为空或没有变化；其中某一行含有 `read` 会遮盖的值；隐藏了段落的记忆文件。该字段跟随会话的预设。内置预设都不开启；省略或设为 `false` 时结果不变。

`job_output` 始终返回 `structured.cursor` 和 `structured.gap`。对同一 `jobId` 传入 `cursor` 后仅返回新增 stdout/stderr，仍返回状态；不传则返回当前捕获的输出。游标经认证并绑定会话、lane、job 和 registry 实例；跨所有者、篡改或重启前的游标会被拒绝，可不传游标重新读取。UTF-8 字符保持完整。缓冲区丢弃未读数据时明确提示输出缺口并返回 `gap: true`；捕获上限标记仍反映整个 job 的捕获情况。

预设的 `tools.timeout_ms`（整数，至少 1000，默认 120000）约束普通工具调用，`tools.timeouts` 按工具名覆盖；随包 base 预设为 `web_fetch` 设置 30000 毫秒、`skill_helper_import` 设置 240000 毫秒、`shell` 设置 600000 毫秒、`job_output` 设置 310000 毫秒（使一次 `job_output` 等待可用满 5 分钟）、`generate_image` 设置 180000 毫秒、`generate_video` 设置 900000 毫秒。Shell 的 `timeoutMs` 在已准入期限内选择前台等待时长。同时省略 `tools.shell_observation_ms` 和 `timeoutToBackground` 时，前台超时会终止整个进程组并返回退出码 `124`（`SHELL_TIMEOUT`），不受 5 分钟上限限制；需要超时后继续作为后台作业运行，必须显式传入 `timeoutToBackground: true`（前台等待上限 5 分钟）或在预设中启用 `tools.shell_observation_ms`。`background: true` 立即后台运行；即使设置了 `tools.shell_observation_ms`，传入 `timeoutToBackground: false` 仍请求终止。通过 `job_output` 核对返回的作业身份与实际状态；工具返回不证明后台进程已结束。取消与会话关闭会终止所属进程。已有会话保留解析后的预设，见[默认工具](default-tools.zh-CN.md)。

使用 Agnes 中国官方网关时，若请求未覆盖额度，adapter 会明确将内置模型的目录额度 65536 作为 `max_tokens` 发送。[3.0 Flash](https://agnes-ai.com/zh-Hans/docs/agnes-30-flash)、[2.5 Pro](https://agnes-ai.com/zh-Hans/docs/agnes-25-pro)和 [Pro Alpha](https://agnes-ai.com/zh-Hans/docs/agnes-25-pro-alpha) 的官方规格为 65536，[3.0 Pro](https://agnes-ai.com/zh-Hans/docs/agnes-30-pro) 官方公布 1M 上下文窗口与 256K 最大输出（此处保留 1M 窗口并沿用 65536 单次请求额度）；[Pro Beta](https://agnes-ai.com/en/docs/agnes-25-pro-beta) 与 [Pro Theta](https://agnes-ai.com/zh-Hans/docs/agnes-25-pro-theta) 按 Pro 同系额度配置为 65536；[2.5 Flash](https://agnes-ai.com/zh-Hans/docs/agnes-25-flash) 和 [2.0 Flash](https://agnes-ai.com/zh-Hans/docs/agnes-20-flash) 的官方说明使用约数 65.5K，此处按 65536 配置。已废弃模型保留注册以兼容现有配置，其可用性取决于网关。请求中明确设置的额度仍优先。仅修改目录元数据不会设置底层 OpenAI 兼容流请求的额度。大文件仍应通过多次小型 write/edit 调用分段构建；默认额度不能保证任意大的单次调用都能完成。

额外完成核对已移除。旧 `completion_gate.contract_review` 配置键仅为兼容保留，值为 true 也不再生效；不会注入额外核对轮或启用专属预算、能力限制。历史核对错误码与结果仍可查看。升级前，含核对记录且仍未结束或待协调的旧会话须用原运行时收尾；新运行时拒绝恢复这类会话，避免静默丢失原限制。新工作请另开会话。

原计划完成门仍由 `completion_gate.enabled` 与 `completion_gate.min_items` 控制；普通验证、修复、取消与副作用协调保持。

两个独立的预设字段，预设不写就是关闭：`tools.logical_changes: true` 在代码指导中加一条规则：按跨编辑、跨文件的逻辑变更整体验证，允许一次回复发起独立读取、搜索与检查，并为 `edit` 启用对应的顺序批量编辑说明；省略或设为 `false` 保持原提示词和编辑工具描述。`standard`、`standard-windows` 和 `minimal` 设为 `true`，其中 `minimal` 仍用自己的简短编辑描述；`ptc`、`channel`、`claw` 以及内置 Superagent、Fusion 插件的预设设为 `false`。继承 `standard` 的预设会一并继承；会话切换预设后，下一次请求就换成新预设的文字。`tools.shell_observation_ms: 10000`（整数，1000–30000）让前台 shell 调用在达到观察窗口后转为后台作业继续运行（除非显式传入 `timeoutToBackground: false` 请求终止）；省略时保持默认的前台超时终止行为（退出码 `124`、`SHELL_TIMEOUT`，不受 5 分钟上限限制），而显式传入 `timeoutToBackground: true` 时保留 300 秒上限。10 秒让普通命令有机会完成并尽早交付长命令的反馈，30 秒上限约束单次观察而不改变工具执行预算。显式更短的 `timeoutMs` 与 turn 期限仍优先；`timeoutToBackground: false` 保留终止约定，没有 jobs 后端的执行器保留原超时行为。运行中结果始终通过现有有界首尾输出守卫带回已捕获的 stdout/stderr，必要时含截断标记与 artifact；这只提前交付 `job_output` 已能读取的内容，不改变所有权、寿命或服务存活规则。

`model.untrusted_envelope: false` 让工具输出、文件内容、抓取的网页和其他系统发来的消息不带 `<untrusted …>` 标签直接发给模型，原来的长规则换成一段短规则。哪些结果不可信仍照常记录，依赖它的审批仍会询问。请求会变短，但藏在这类文字里的指令更容易被当真，处理来路不明的仓库和网站时请保留标签。省略时保留标签。预设来自工作区本身时，写这个字段会报 `E_PRESET_UNSUPPORTED`：工作区 `.agh/plugins` 里的插件，或工作区内的 `agh run --bundle` 文件。

`model.unattended: result` 让没人看着的运行（`agh -p`、`agh run`、无人值守策略为 `refuse` 的定时任务和 webhook，以及它们打开的子智能体）只交结果。最后答复只用几句话写结果、没做成或没验证的部分，以及影响结果的假设。模型照请求和材料里写明的步骤做，不自己加步骤。有时限时，提醒会要求先交出能用的版本，再用剩下的时间检查。不再请求模型起标题或建议下一句话。会话列表显示提示的第一句话，识别出的凭据会被遮盖。该标题记录不再另存提示原文，手动改名照常。没有任何审批会出现时，即 `full-access` 且没有命令规则，`shell` 不向模型展示 `description` 参数，传了仍然接受。有人看着的对话不变，省略这个键时也都不变。

字段写在导出的预设中，包括 [bundle 提供的预设](../extend/bundles-and-profiles.zh-CN.md)，不放在 profile 顶层。包通过 `exports` 或 `main` 指向的入口导出 `presets` 来提供预设，不需要再声明 `agnes.plugins`。在 `agnes.bundles` 中声明且不含 `agnes.plugins` 的静态 bundle 不会执行代码。无界面运行时，在 profile 的 `bundles` 选择该 bundle，设 `presets: { default: trial, allowed: [trial] }`，再运行 `AGNES_PROFILE=trial agh --preset trial -p '你的请求'`。`trial` 定义使用 `extends: standard`，每次只开启要测的字段；修改后新建会话。没有控制这些开关的环境变量。

### 恢复 Superagent 会话的角色模型跟随

旧版 Superagent 选择角色模型时没有保存写入回执。会话账本记录了模型切换，旧版自动切换与手动切换的记录格式相同。需由管理员明确要求恢复跟随后，Superagent 才接管当前选择。已标记为外部管理的会话同样适用。

1. 在同一个 AGH 主目录和 Profile 下，通过本地所有者客户端运行 `agh export SESSION_ID --format agnes -o session.jsonl`。找到最新一条受信任的系统 `x/core/model-switch` 事件，其中 `data.slot` 为 `primary`。核对选择，并查看此后是否有 `x/core/preset-switch`。若预设切换更新，或没有主模型切换事件，请先在会话中明确选择所需的主模型，再次导出并使用新产生的模型切换事件。
2. 在 Superagent **Deployment** 页面显示的 `stateDir` 中，为该会话保存 `follow-role-model.json`。主会话使用 `orchestrator`，工单会话使用 `worker`。原样复制事件的 `seq` 和 `id`。

   ```json
   { "sessionId": "superagent:orchestrator", "role": "orchestrator", "modelSwitch": { "seq": 42, "id": "EVENT_ID" } }
   ```

3. 重启 Superagent。下次使用该注册会话时，它会应用角色配置的模型，角色未配置时则应用 AGH 默认模型。工单会话也可通过重新保存 **Executor** 的模型设置来同步。重新导出并核对新的主模型切换事件，然后移除恢复文件。新回执会跨重启保留。如果期间再次手动选模或切换预设，冲突的恢复请求会被拒绝。提交新回执前请重新核对当前会话。

### 模型重试和回合时限

模型请求超时限制单次请求。出现可重试错误后，Core 取服务端 `Retry-After` 与预设重试退避中的较大值作为等待时长，并受配置的尝试次数约束。取消或回合截止可结束等待。超过 2,147,483,647 毫秒的等待会被拒绝并保留服务端错误。如果还有尝试次数，Pi 会把超出请求内重试窗口的有效服务端等待交回 Core。

## 任务步数限制

普通任务默认不设累计执行步数上限。Core 默认值及内置 `base`、`standard`、`claw` preset 均使用 `budget.max_steps: null`，不会再因为达到 50、80 或 200 步而截停。一“步”是主模型的一轮执行，可包含多个工具调用。任务完成、用户取消、模型请求失败、单次请求超时、费用预算和循环检查仍然生效。冻结的 `minimal-rl` 评测 preset 保留其明确配置的 100 步上限。

包导出的 preset 定义可用 `budget: { max_steps: null }` 关闭上限，包括覆盖继承来的上限；只有明确设置正整数，例如 `budget: { max_steps: 80 }`，才启用每轮任务的步数限制，耗尽后仍以 `max_steps` 结束。零、负数、小数和字符串均不合法。省略该字段会继承父 preset 的设置；没有继承值时默认不设上限。它属于 preset 定义，不是 profile 的 `limits` 键。

已打开的会话继续使用内存中解析好的 preset；重启服务后重新打开会话，或新建会话，会按更新后的默认值重新解析。自定义 preset 若明确配置数字上限，仍保留该限制。替换 Budget 段的扩展需要将 `maxSteps: null` 视为没有步数上限。内部执行循环仅限制程序计数器连续没有提交变化的状态转移，不按整个任务的累计步数计算，因此正常推进的长任务不会消耗这项保护额度。

进度检查（见[无界面运行](../guide/headless.zh-CN.md#进度检查)）默认关闭。`loop: { progress_check_steps: 20 }` 为无人值守或带提示词上限的回合打开它，两次检查之间相隔这么多个模型步；省略或为 `0` 时关闭。它对普通交互回合没有影响。

## Skills 同名优先级覆盖

默认来源优先级为 workspace 500、runtime 450、AGH user 400、agents 300、claude 200、codex 100、package 50。用户可对非 runtime 候选设置 50–500 的整数覆盖，或传 `null` 恢复来源默认；该数据按 profile/resourceId 保存在资源控制 journal，并随 worker control 快照应用。它不是新 profile YAML 字段，不应手改 journal。

保存同时比较内容 `expectedRevision` 与当前 `expectedPriority`，不会自动修改 trust/desired。同名 winner 先按优先级解析，再按自身授权判定可用；没有“高位禁用就自动启用低位”的保证。操作见[Skills](../guide/skills.zh-CN.md#调整同名候选优先级)，合同见[资源 Schema](../../packages/protocol/schema/resource-control.json)。

## 插件配置不是 profile 顶层任意键

普通插件默认配置来自 `agnes.plugins[].config`，由导出的 `Config` 校验。部署/用户/工作区普通行覆盖由装配接口处理；不要猜一个未被当前解析器接受的顶层 `plugins:` 就会生效。包入口、配置与 inject/provide 的精确形状见[插件教程](../develop/plugins.zh-CN.md)。

源码依据：[输入合并](../../packages/host/src/runtime/profile/inputs.ts)、[解析](../../packages/host-common/src/profile/resolve.ts)、[配置存储](../../packages/host-infrastructure/src/configuration.ts)、[后台身份](../../packages/daemon/src/supervisor/scope.ts)、[daemon limits](../../packages/daemon/src/supervisor/config.ts)。
