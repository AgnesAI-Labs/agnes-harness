# 官方默认工具

[English](default-tools.md) | 简体中文

标准预设通过官方 `defineTool` 插件披露以下工具。部署能力和文件系统策略仍然生效。新的 local-dev 和 enterprise 模板允许问答与交付物需要的投影能力；现有托管配置需要显式允许该能力。

每轮可用工具取决于插件注册、预设的 `tools.allow`、权限和模型能力。`standard.yaml` 的 `tools.core` 不能用作实际工具清单。用 `agh tools --session ID` 查看具体会话。标记为 `auto` 的内置工具（如日程和终端工具）与 MCP 工具共同参与[延迟加载判断](../guide/mcp.zh-CN.md#mcp-工具如何提供给模型)。

标准预设直接提供 `ui_render`、`ui_update`、`ui_close` 和 `ui_guide`。构造界面前调用 `ui_guide` 获取完整组件 schema、数据契约和示例；render/update 的模型参数采用精简结构，服务仍在发布前执行完整协议、动作和数据校验。`generate_image` 和 `generate_video`（`agnes/media-gen`）由媒体插件注册（`deferLoading: false`、`requiresApproval: 'never'`），由 Host 在每轮按已配置媒体模型和凭据的实时可用性控制是否提供。插件/Skill 创作、Skill 管理、MCP 连接管理、文档读取与 Computer Use 通过 `tool_search` 与 `tool_describe` 按意图加载。创作指引由版本匹配的指南工具返回，不再注入普通会话。`ui_submit` 是内部界面动作目标，不进入模型工具 schema 或发现目录。7 个历史会话工具（`agnes/session-query`：`session_search`、`session_recall`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read`、`session_ref_read`）、MCP 资源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）、记忆工具（`memory_recall`、`memory_delete`）、子代理工具（`subagent_*`、`list_subagent_models`）、工作流工具（`workflow`、`workflow_status`）与延迟加载的 harness 精调工具（`harness_inspect`、`harness_propose`）均按需加载。MCP 服务器的工具遵循该服务器的工具加载方式（见 [MCP](../guide/mcp.zh-CN.md#mcp-工具如何提供给模型)）。延迟工具在每次请求的 `available_deferred_tools` 提示段中按名称排序，每项一句话，或每个 `discoveryGroup` 一行并附工具数量；描述最多 250 个字符，目录最多 8 KiB，省略项通过 `tool_search` 查找。通过 `tool_describe` 加载匹配工具后，schema 会进入后续模型请求；加载状态跨压缩和会话重开保留，工具调用仍受会话目录、模型能力、参数验证和授权约束。`ask_user_question` 和四个界面工具声明了 `requiresUser`，无人值守的轮次（`agh -p`、`agh run`）不提供它们（见[无人值守的轮次](../guide/headless.zh-CN.md#无人值守的轮次)）。业务 Loop 可通过 `prepareRequest({ tools: [...] })` 选择模型工具，或通过受控工具端口执行。

把独立的读取、搜索和状态查询放在同一模型回复中；只读调用并发执行，其他调用保持给定顺序。依赖前一步结果的工作须先检查结果。见[程序化批处理](../guide/code-workflows.zh-CN.md#批量调用独立工具)。

| 工具 | 输入与行为 |
| --- | --- |
| `read` | 读取受工作区权限约束的文本、会话附件及原图。模型支持视觉时，可从工作区或 `session-file://` 附件读取单帧 PNG、JPEG、WebP 和 GIF。WebP 和 GIF 会转为 PNG 发送。多帧文件须先导出单帧。输入上限为 20 MiB、6400 万像素与 256 MiB 解码采样内存；渐进或隔行输入限制为 1600 万像素与 64 MiB 解码采样内存。进程最多同时解码两张图片，整个准备流程共享 30 秒时限；可选的原生 codec 只在读取图片时加载。按当前模型/运行时的字节、尺寸及像素限制等比例缩小，并去掉元数据。Web 沿用工具图片卡片；非视觉模型收到明确未检查像素的文字说明。`max_edge`（8–1456）可进一步降低输出尺寸。对单个 session-file/session-image 原件使用 `save_to`，可在正常写授权下通过独占、不跟随符号链接的创建能力复制到新的工作区相对路径，禁止覆盖。每份最多 100 MiB，每会话同时一份、每进程两份；更大的原件需客户端按字节窗口下载。其他格式需相应工具。 |
| `web_search` | 传入一至四条非空查询，例如 `{"queries":["主题"]}`。宿主配置的搜索服务返回标题、链接和摘要。只有选定了搜索提供方且所需密钥已配置时才提供给模型；会话中途配置的提供方从下一轮开始提供。没有可用提供方却仍被调用时返回 `WEB_SEARCH_UNAVAILABLE`。搜索不可用或失败时停止搜索。不要猜测搜索引擎或站内搜索地址，也不要改用 `web_fetch`、`curl` 或 shell 搜索。`web_fetch` 只用于读取用户给出的链接、有效的搜索结果链接，或抓取这些链接时由 `web_fetch` 返回的确切重定向地址。如果已有上下文足以作答，直接按用户要求的格式回答。仅在需要实时核实时说明搜索受限。 |
| `ask_user_question` | `{"questions":[{"id":"route","question":"请选择路线","options":["A","B"]}]}`。省略 options 使用自由文本；`multiple:true` 允许多选，`allowFreeText:true` 允许补充答案；可选的 `label`（最多 32 个字符）用于在步骤卡和回答摘要中标识该问题。一至四个问题，id 必须唯一。Web 端在输入框上方以步骤卡展示问题，并在对话中显示已提交的回答；工具结果会提示模型不要重复复述这些回答。`timeoutMs` 默认为 0（立即继续），1–60000 可选择等待至持久化截止时间。同批其他工具仍可执行；晚答作为新输入送达。 |
| `present` | `{"files":[{"path":"report.pdf","name":"Report.pdf","description":"供审阅"}]}`。注册已存在、可读取的普通文件，将内容复制为会话产物。新登记的展示及下载名称保留源文件后缀：`name: "报告"` 会登记为 `报告.pdf`；已有相同后缀时忽略大小写、不重复添加，名称超过 256 字符时裁剪主体并保留后缀。不重命名工作区文件，已有登记记录保留原名称。普通文件最多 16 个，单个和总量都不超过 32 MiB；视频文件（`video/*`、`.mp4`、`.webm`）单个和单次调用不超过 100 MiB；设置 `bundle: true` 可将首个文件所在目录下显式列出的最多 64 个文件打包为单个不超过 100 MiB 的 ZIP。surface 列出名称、说明及产物身份；工具结果保留需授权读取的 artifact 引用。 |
| `generate_image` / `generate_video` | 由 `agnes/media-gen` 提供（`deferLoading: false`、`requiresApproval: 'never'`），由 Host 每轮按已配置媒体模型与凭据的实时可用性控制是否提供。`generate_image` 用于生成或编辑图片（`prompt`、可选最多 4 张 `referenceImages`、`aspectRatio`、`size`、`model`、`outputPath`）；`generate_video` 用于生成短视频（`prompt`、可选 `referenceImage`、`aspectRatio`、`size`、`durationSec` 1 到 60、`model`、`outputPath`）。结果自动保存为会话产物并在对话中内联展示，无需再调用 `present` 或 `ui_render`。 |
| `shell` | `{"command":"npm run build","background":true}` 立即启动后台会话任务。`timeoutMs` 设置前台等待时间（随包预设默认 2 分钟）。默认情况下，前台等待超时后会终止该任务及进程组并返回退出码 `124`（`SHELL_TIMEOUT`），不受 5 分钟上限限制。传入 `timeoutToBackground: true`（前台等待上限 5 分钟）或在预设中配置 `tools.shell_observation_ms`（1000–30000 毫秒，除非 `timeoutToBackground: false` 请求终止）时，超时后同一个进程会转为后台任务继续运行，并在结果中给出任务 ID。结果只提及该次请求中完整提供的任务工具。在有时间上限的回合（`agh -p --timeout`）中，前台等待还会在回合截止前结束，预留 15 秒与上限 5% 中的较大者；此时结果会说明回合时间即将用完以及还剩多少。后台任务不受此限制。在 POSIX 上，单条 `grep`、`rg`、`diff`、`cmp`、`test` 或 `[` 命令，参数都是字面量，退出码为 1 且没有输出错误时，表示它已给出答案（没有匹配、内容不同、文件不存在）：结果照样显示 `[exit 1]`，但不标记为失败。用在管道或多条命令里、带替换、未加引号的通配符或重定向、带隐藏错误的选项，或退出码是其他非零值时，仍算失败。在 macOS（Seatbelt）或 Linux（bubblewrap）沙箱中运行的命令以非零状态退出、且输出含 `Operation not permitted`、`Permission denied` 或 `Read-only file system` 时，结果会附一条说明：沙箱可能拦截了会话允许范围之外的路径，并建议改用工作区内的路径；只有本轮能向用户提问时（`agh -p` 不能）才建议请用户授予访问权限，否则建议说明这一限制。`Permission denied (publickey)` 这类 ssh 或登录拒绝不会触发该说明；没有可用的操作系统沙箱后端时运行的命令也不会触发，因为此时 shell 不受任何限制。 |
| `job_list` | `{}` 列出当前会话与分支的任务，每个任务一行：先列所有仍在运行的，再列最近结束的 5 个后台任务。传入 `{"includeHistory":true}` 可展开当前会话与分支仍保留的全部已结束任务，包括前台命令。输出仍受常规长度限制。每行包含任务 ID、状态、已运行时长或退出码，以及最多 120 个字符的命令预览。列表和收尾提醒会先遮盖识别出的凭据，再截短命令。不是普通命令的任务还会写明类型（`shell-session`、`pty`、`child`）；常驻终端的 ID 就是继续使用它时要填的 `sessionId`。用户自己开的任务会标明 `(opened by the user)`。默认视图的最后一行给出未列出的已结束任务数，结果已经返回过的前台命令都只计入这个数；仍可用 `job_output` 按 ID 读取。没有任务时返回 `No jobs.`。结构化结果仍包含全部任务。 |
| `job_output` | `{"jobId":"返回的任务ID","waitMs":1000}` 读取输出和状态，可选等待最多 5 分钟，任务一结束即返回；等待受工具期限限制（随包 base 预设给 `job_output` 310 秒），在有时间上限的回合中，等待也像前台 `shell` 一样在回合截止前结束。运行中的任务状态会写明已运行时长（`[running for 4m20s; exit pending]`），因此反复查询无新输出的任务不会被当作循环。长输出存为可读取产物。 |
| `job_kill` | `{"jobId":"返回的任务ID"}` 终止当前会话拥有的任务及进程组。命令放入独立会话的进程不会被终止；若它仍占用输出，结果会说明。 |
| `lsp_diagnostics` | `{"paths":["src/a.ts"],"severity":"error"}` 向语言服务器查询最多 20 个文件的错误（TypeScript/JavaScript、Python、Go；Rust 仅限受信任的工作区）；`severity` 为 `error`、`warning` 或 `all`。按需加载。只读：服务器以不执行工作区代码的静态分析模式启动。`write` 和 `edit` 也会把被修改文件的错误附在结果后。详见[代码诊断](../guide/lsp.zh-CN.md)。 |
| `schedule_create` | 创建定时任务。`after_seconds`、`at`、`every_seconds`、`daily`、`weekly`、`cron` 只能提供其中一项，并用 `target` 选择在哪里运行：`new_session` 每次运行都在当前会话的工作区开一个新会话（适合重复的工作）；`current_session` 把提示发到当前会话，空闲时开始一轮，运行中则并入（适合一次性提醒）。结果里的 `runsIn` 说明在哪里运行。 |
| `schedule_list` | 列出当前会话创建或接收的有效定时任务、运行位置、下次运行和最近的运行记录。 |
| `schedule_update` | 修改当前会话创建或接收的定时任务。`after_seconds` 只能在创建时使用；不传 `target` 则保持不变。运行过程中修改提示、日程或运行位置返回 `schedule_conflict`。 |
| `schedule_delete` | 归档定时任务。未知或已归档的 id 返回 `deleted: false`。已经排队的消息不会撤回。 |
| `grep` / `find` / `ls` | `grep` 和 `find` 使用固定版本的内置 ripgrep，跳过依赖、构建目录、禁止路径和符号链接；`ls` 列出受工作区约束的目录条目。超过请求行数的输出存为 `artifact://…?size=…`；将完整定位符交给 `read`，使用 `offset`/`limit` 分页。`ls`、`find` 和 `grep` 还会把它们显示的工作区路径（最多 100 条）作为给循环的 `structured` 数据返回（schema 为 `agh.path-references/1`）；文本不变。 |
| `web_fetch` | 抓取用户给出的链接、有效的搜索结果链接或抓取期间返回的确切重定向地址（`base.yaml` 默认超时 30 秒，使用独立公网访问策略）。 |
| `todo` / `update_plan` | 管理会话待办列表与结构化执行计划。 |
| `compact` / `exit_plan_mode` / `harness_refine` | 来自 `agnes/compaction`、`agnes/plan-mode` 与 `agnes/refine` 的直接加载生态工具，分别用于由 Agent 触发会话压缩、带着计划退出规划模式等待批准，以及启动工作区 harness 精调。 |
| `skill_read` / `skill_read_file` | 来自 `agnes/skills` 的直接加载工具，用于读取已准入 Skill 的说明及其随附文件。 |
| 插件创作 | `plugin_creator_guide`、`plugin_scaffold`、`plugin_candidate_read`、`plugin_candidate_write`、`plugin_test` 和 `plugin_install_local` 按需发现，提交候选后仍需人工评审。 |
| 桌面操作 | 已获准的环境可通过工具发现查找 `computer_use`。可用操作受宿主能力和权限限制。 |
| 工具发现 | 通过 `tool_search` 和 `tool_describe` 按需加载：记忆（`memory_recall`、`memory_delete`）、子代理（`subagent_fork`、`subagent_spawn`、`subagent_collect`、`subagent_cancel`、`subagent_list`、`subagent_send_message`、`subagent_interrupt`、`subagent_pause`、`subagent_resume`、`subagent_close`、`subagent_recap`、`list_subagent_models`）、工作流（`workflow`、`workflow_status`）、harness 精调（`harness_inspect`、`harness_propose`）、历史会话检索（7 个 `session_*` 工具）与 MCP 资源（3 个 `*_mcp_resource*` 工具）。 |

搜索路径可以直接指定一个文件，包括可读取的文件符号链接；显式指定文件时 grep 不应用 glob。目录遍历不跟随符号链接。无法启动搜索程序时，使用同一工作区策略下的有界文件系统回退。结果会列出有限数量的不可读路径及原因，并统计跳过的二进制文件；无法搜索任何可读文本时返回错误，正常的无匹配仍是成功结果。

<a id="path-references"></a>

`structured` 里的路径相对于工作区根目录、以 `/` 分隔，只取自文本显示出来的内容：`ls` 在 `limit` 之内列出的条目、`find` 显示的文件、`grep` 显示的行里有匹配的文件。显示出来但在工作区之外的路径、写成 JSON 字符串后超过 1024 字节的路径，以及在分隔符是 `/` 的系统上名字里含反斜杠的路径不会列入；`total` 计入工具找到的每条路径，包括这些路径和超出行数限制后找到的路径。因策略拒绝而跳过的路径既不列入也不计数，也不会让列表标记为 truncated。列表比 `total` 短、搜索本身不完整，或输出防护截断了文本时，`truncated` 为 true；截断之后，只有完整名字仍显示在文本里的路径保留引用。失败的结果和对已存产物的 `grep` 不带 `structured`。任何工具的结果只要 `structured` 带这个 schema，`run_code` 脚本拿到的就是它的文本。`structured` 里只有给循环用的附注时，脚本同样拿到文本：`read` 和 `memory_recall` 的来源观测、产物分页标记或游标，以及输出防护的截断字段。`read` 的文本是带行号的行，每次一页。

用 `write` 可以直接新建文件或填充空文件。覆盖非空文件前，须先在本会话读取文本或成功修改该文件。缺少观察记录的覆盖会返回 `FS_NOT_OBSERVED`。观察记录有数量上限，仅在当前进程有效；二进制读取、失败读取和产物读取均不能建立工作区文本观察记录。文件自上次观察后发生变化时，首次覆盖返回 `FS_STALE_VERSION`。如果同会话近期运行过 shell，拒绝结果可能以 JSON 字符串展示完整的当前文本。核对后可直接提交合并后的内容。期间若文件再次变化，须再次核对。文件过大或需要脱敏时，请使用 `read` 或根据唯一匹配的文本调用 `edit`。

新内容不足原长度的 40% 且有截断迹象时，可能触发 `FS_TRUNCATION_GUARD`，例如清空文件、只保留原文件开头一小段，或以省略占位符结尾。确实需要这样的删减时，用 `allowShrink: true` 确认。较短改写新增未闭合的定界符，或文件末尾留下未闭合的双引号字符串，仍须修正内容；双引号检查也适用于增长的改写。`write` 为 `.bat` 和 `.cmd` 使用 CRLF，并保留已有文件一致的 CRLF。两种工具均保留已有 UTF-8 BOM。版本记录、字节数和审阅回执均对应实际写入的字节。

`edit` 替换当前 UTF-8 文本中唯一命中的片段。支持条件写入的提供方允许通过其他工具查看后直接编辑，其他提供方仍要求本会话先观察文件。`edits` 的每一项接受 `oldText` 和 `newText`，也接受别名 `old_string` 和 `new_string`；单次替换时可将一对别名与 `path` 放在同一层。这两处也接受 `old_text`/`new_text` 和 `oldString`/`newString`，但给模型看的参数说明里不列出。每项编辑均在前一项的结果上继续匹配。工具优先精确匹配，然后按整行检查行尾空白、换行和缩进差异。容错替换沿用目标区域的缩进和换行风格。

以上都找不到时，`edit` 再试两种写法。查找文本的每一行都以 `read` 输出的连续行号开头时，先去掉行号；去掉后的文本必须从某一行的行首开始，替换文本可以不带行号，也可以带从同一行起的行号，行号同样会去掉。否则，弯引号、长短破折号和特殊空格按对应的普通字符匹配，但查找文本里至少要有一个字母或数字。替换文本中与查找文本相同的部分保留文件里原来的字符，匹配范围以外的内容不会改动。任何一种写法命中多处，都按歧义匹配拒绝。通过标点或空格变体匹配后，若替换不会改变原文，返回 `FS_EDIT_NOT_FOUND`。

本地工作区的文件系统在打开文件写入前拒绝请求时，`write` 和 `edit` 返回 `FS_OS_WRITE_FAILED`，包含请求路径和操作系统错误码（如 `EACCES` 或 `EROFS`）。写入前版本不匹配时返回 `FS_STALE_VERSION`。截断后磁盘空间不足，或校验时目录项发生变化，`write` 会报告 `FS_WRITE_OUTCOME_UNKNOWN`。重试前请检查当前路径及可能已移名的文件。

查找文本未命中时，`FS_EDIT_NOT_FOUND` 最多返回三个候选区域、从 1 开始的行号与 JSON 转义的短摘录；可检测时说明空白/缩进、换行、引号/Unicode 差异、同次调用中前项已替换，或读取后文件已变更。候选扫描上限为文件 256 Ki 字符/20,000 行、查找块 8,192 字符/80 行；超限时建议先 grep，再读取小范围。歧义匹配返回 `FS_AMBIGUOUS_EDIT` 及前 20 个匹配起始行号。任一编辑失败，整批均未写入；修正后须重新发送整批。失败摘录先脱敏，再经过既有输出防护。文件系统拒绝返回稳定错误码及恢复动作，不回显底层原始异常。

Web 问答使用同一个预设 surface 表单，提供单选、多选与自由文本控件。TUI 读取同一批 surface：单个问题可输入标签或编号，多选使用逗号分隔标签或编号，多个问题使用以问题 id 为键的 JSON 对象。两者均通过 `ui.action` 进入普通 deferred `ui_submit` 收集工具。无效、陈旧回答及普通工具策略拒绝保留表单；成功回答关闭表单，经 SC1 保留认证 actor 与 untrusted 内容送达 Agent。回答不授予工具权限。`timeoutMs` 只限制等待，晚答仍有效。重新加载从账本恢复表单与动作回执。渠道显示编号选项，通过需认证的 Web 链接回答；`outbound.webUrl` 应配置为可访问的 Web 基址。

Shell 命令默认获得 `PYTHONUNBUFFERED=1`、`PYTHONUTF8=1`，以及均指向 `ctx.cwd` 的 `WORKSPACE` 和 `AGH_WORKSPACE`。PowerShell 使用 Host 选定的解释器；5.1 以命令文本启动，避免序列化 CLIXML。非 UTF-8 输出按行回退到受支持的实测控制台代码页。超时结果说明空输出和重复超时次数，不猜测原因；命令自己放到后台的进程（`server &`、`nohup server &`、`setsid server &`）作为该命令的任务继续运行：命令本身结束时调用即返回，带上它的退出码，并说明任务仍在运行。任务的 shell 退出时，进程组中其余仍在运行的进程（例如子 shell 启动的）会被停止，结果会说明停止了几个并提示改用 `background: true`。Linux 上从 `/proc` 计数，因此没有 `ps` 的镜像同样会报告。离开进程组的进程（自行守护化的程序）不会被停止；它若仍占用命令的输出，AGH 会在命令的 shell 退出约一秒后停止收集该输出，调用和任务随即结束而不再等它；该进程继续运行（之后的输出仍被读取并丢弃，因此不会因管道关闭而退出，但不再收集），结果、`job_output` 和 `job_kill` 会说明这一点。命令的 shell 被并非 AGH 发出的信号终止时，结果会说明；命令里用了 `pkill -f` 或 `killall` 时，还会说明它们会匹配到自己所在 shell 的命令行。输出中出现 apt 的 `E: Unable to locate package` 行时，结果会附一条说明，提示先运行 `apt-get update` 再重试：新建的容器往往还没有软件包列表。

后台任务跨轮次保留，宿主重启后任务记录丢失。会话关闭时终止并清理所属任务，[无人值守运行保留的后台任务](../guide/headless.zh-CN.md)除外。若宿主无法启动接收后续输出的进程，关闭时仍会停止该任务。活跃进程句柄会阻止会话因空闲而休眠。清理失败保持可见，并保留句柄供后续重试关闭。每个任务最多捕获 4 MiB 输出，达到上限时会提示。每个会话与分支最多保留 128 个任务，优先淘汰已完成项。进程由选定沙箱提供方负责；缺失交互进程入口时明确拒绝，不回退本地执行。前台调用取消会终止任务；成功返回后台任务的工具调用结束不会终止任务。

Cron 范围的两个端点都必须是数字，列表中的范围也一样。可写 `0-5`、`*/5` 或 `0-10/2`，不能写 `*-5`。步长必须是正整数，且不能超过 `9007199254740991`。如果旧任务的表达式不合法，调度器会暂停任务而不执行。请在运行历史中查看失败原因，编辑规则后再恢复任务。

五段 cron 遵循 Vixie。日或星期字段的文本以 `*` 开头时不受限制；两者都受限制时，日期只要满足其中一项即匹配。星期 `7` 是星期日。带时区时，不存在的本地时间会被跳过，重复的本地时间只在较早的瞬间触发一次。停机之后，重复提醒只补上最近一次错过的运行。删除提醒不会撤回已经排队的消息。搜索范围是 366 天。

文件搜索对进程捕获量和累计匹配文本设有上限，累计匹配文本最多 4 MiB。达到捕获上限会明确标记结果不完整；产物包含全部已捕获行，不包含未捕获数据。文件访问仍通过公开上下文与受约束执行器检查。发行包携带固定版本的平台可执行文件及许可声明，无须系统安装 `rg`。

本地 artifact 存储接受零到 100 MiB 的配置读取上限，硬上限为 100 MiB。daemon 授权最多 100 MiB 的原件下载；交付物和工具输出读取仍保留各自的 32 MiB 上限。有界窗口读取先按 64 KiB 窗口核验整份原件摘要，再返回请求的响应范围。ripgrep 保留独立的捕获输出上限。历史 Computer Use 图片仍单独受 4 MiB 上限约束，RPC 响应分块也有独立限制。

自动反馈工具图片时，每次请求最多检查 8 个候选，原件单张最多 20 MiB，累计最多 40 MiB、6400 万像素。
默认最多向模型发送 4 张工具图片，合计最多 16 MiB、8,479,744 像素。如果某一步用 `read` 读取了图片文件，这一步的图片会一起发送，
最多 8 张、16,959,488 像素，字节上限仍是 16 MiB。放不下时，先发这一步的最后一个结果，再发之前上传的图片，
然后从后往前发这一步的其他结果。模型回复过这一步之后，之前上传的图片排在最前。
其他结果只在模型的上下文窗口放得下文字和输出时才发送；每条消息的图片上限按一步的图片合计。缺少图片的那条工具结果末尾会写明
`[image omitted: …]` 和它在该结果中的位置；如果连这一行也放不下，链接会从 `[resource …]` 改为 `[no image …]`。
模型和截图限制可进一步收紧这些上限。
详见[会话中的工具图片](../guide/sessions.zh-CN.md)。

问题、提醒和工作流表格通过 Intelligent UI 展示。启用 `@agnes/deliverables-ui` 后，`artifact-file` 卡片可显示文件预览和下载操作。可用操作取决于文件类型和已保留的产物。

产物消费方使用已有的会话与分支授权产物 RPC，按有界分块读取。客户端校验大小与 SHA-256 后创建临时 URL。HTML 等主动内容格式按普通字节下载。注册文件不会授予访问任意宿主路径或 URL 的权限。

部署方通过公开宿主依赖嵌入搜索：

```ts
import type { SearchProvider } from '@agnes/extension-api'

const searchProvider: SearchProvider = {
  async search(queries, { signal, timeoutMs }) {
    return deploymentSearch.search(queries, { signal, timeoutMs })
  },
}
// 在已有 createHost(profile, dependencies) 参数中加入 searchProvider。
```

提供方负责凭据、传输和厂商选择。工具不接收密钥，也不选择厂商。「插件 → 内置 → 网页搜索」可配置 Brave、Tavily、Exa、Perplexity 或自建 SearXNG。端点、结果上限、超时和速率限制保存在配置档数据目录。保存启用的连接或新密钥前，会先用候选配置进行一次最小搜索；验证失败会保留原配置和密钥。停用或移除密钥不需要联网。验证、工具调用和设置页测试共用同一速率窗口，也可能消耗服务商额度。API 密钥只写入 `secret://search/<provider>`，位于主目录的 secrets（`<home>/secrets`）。配置档未指定其他路径时，文件适配器也读取该目录。没有就绪的默认提供方时，不向模型提供该工具。部署方传入的 `SearchProvider` 会替换该注册表。规范化摘要包含 Citations 列表。页面区分“已配置，尚未验证”和本次页面中“测试通过”的状态。失败按认证、权限、付费、限流、超时和连接问题显示固定提示，不在日志中泄露凭据。官方结果行通过可选的 `SearchResult.provider` 字段声明实际使用的服务；全部结果都标明同一服务时，工具会在 `Search service` 标题和 `details.provider` 中明确返回。空结果、混合服务结果或未声明身份的自定义提供方不推断服务名称。

POSIX 下的前台 `shell` 调用（未设 `background: true`、`timeoutToBackground: true` 或预设 `tools.shell_observation_ms`）默认复用持久会话解释器（`persistent !== false`，默认 `bash`，缺少 `bash` 时回退到新 shell），跨调用保留 `cwd`、导出的环境变量、shell 选项与目录栈。传入 `persistent: false` 则在全新 shell 中运行，不保留 `cd` 等状态。未指定 `shell` 时，这类命令和后台命令同样用 `bash`，没有安装 `bash` 时才用 `sh`。在非 POSIX 宿主或转后台场景下，可为 `shell` 设置 `persistent: true` 并选择 `shell: "bash" | "zsh" | "pwsh"`。返回命令的 `jobId` 与解释器的 `sessionId`，可传 `sessionId` 选择现有解释器；忙碌时拒绝另一条命令，终止命令会关闭解释器。交互式 stdin 请使用 PTY。

PTY 工具：`pty_open/read/send/signal/resize/list/close` 分别负责打开、读取、发送原始文本、发信号、调整尺寸、列出和关闭。所有操作按返回的 `jobId` 定位。统一 `job_list/output/kill` 也支持 PTY、持久解释器和子代理（`child:<id>`），任务结束后，模型的下一次请求会带一条 `Jobs completed: ID: STATUS (exit CODE)` 实时上下文提示，每个任务只提示一次；工具结果已显示结束的任务（前台命令、对已结束任务的 `job_output` 读取、`job_kill`）不再提示。Web 作业面板列出全部完成记录。任务跨轮次保留，Host 重启不恢复。

macOS 和 Linux 构建原生助手后支持本地 PTY。Windows 本地后端通过 ConPTY 运行已授权的 PTY，`pwsh` 使用 Host 选定的 PowerShell。`read-only` 权限级别（`permission-read-only`）拒绝 `pty_open`。Shell 必须已安装。远端和其他沙箱提供方必须实现公共 process 入口，缺失时明确拒绝，不回退本地执行。捕获上限 4 MiB，每会话/分支最多保留 128 个作业。

## 给模型的工具反馈

- 连续三个成功步骤都按精确名称查找同一个已提供的工具，且期间用过 `tool_search` 和 `tool_describe`，第三次结果可能附加提醒。并行的一批合格查找计为一步。仅重复一种查找时，参数和结果相同的连续调用仍可在第 3、5、8 次收到通用提醒。查找提醒省略参数内容，并受工具结果预算限制。
- 可重试的参数错误可能提示去掉与工具同名的外层对象键。只有参数全部包在这一个对象键下、且封闭的验证 schema 未声明该字段时，才给出这条提示。被拒绝的调用保留原参数供诊断。模型须重新提交修正后的参数，才能进入审批或执行。
- 在常规工具发现模式下，调用尚未提供的延迟工具可能被拒绝，同时为下次请求加载 schema。对于内置、非开放世界且使用封闭参数 schema 的工具，拒绝结果可附带最多 2 KiB 的模型端参数 schema 预览。预览保留完整 UTF-8 字符，可能截在 JSON 中间。模型再次调用时仍执行完整的参数验证和授权检查。

这些反馈通过工具结果传给模型。系统提示和工具列表的排序规则独立于这些反馈。

## 持久目标工具

goal_get {} 读取会话目标、续轮与额度用量。没有目标时，它回复当前未设置目标、只有用户能创建目标、可用 `todo` 规划模型自己的步骤；其 details 仍为 `{ goal: null }`。goal_update 接受 status "complete" 或 "blocked" 和非空 reason。模型不能创建或恢复目标。通过 Web 目标卡片或 [会话指南](../guide/sessions.zh-CN.md#persistent-goals) 中的 /goal 命令控制。

已存附件在 inbox 和消息中保留 artifact 引用。Core 在接纳前核验精确的 session/lane 授权、MIME、大小和摘要；fork 只能读取父会话的可见前缀。普通 CAS 对象至少保留 24 小时，只有在持锁核验完整 ledger 与回执根、确认不可达后才可回收。原件、缩略图与派生产物引用都作为根保留；索引损坏或不完整时禁止删除。

编辑失败保留原错误码，并附结构化 `category`、`index`、`written` 和 `hint`。相同的短 JSON 也放入 content，让标准模型请求与程序调用方都能读取。分类为 `not_read`、`not_found`、`ambiguous`、`invalid_args`、`write_failed`；`index` 从 0 开始，文件或整批失败时为 `null`。匹配失败不会落盘，即使前面的编辑已在内存中匹配成功；写入后端失败且不能排除部分写入时，返回 `written: "unknown"`，重试前须重新读取。意外 I/O 错误仍向上传播，在错误结果文本中携带这些安全 JSON 反馈。执行前的 schema 拒绝使用 `invalid_args` 和首个失败数组项索引（或 `null`）；嵌套调用的错误文本也包含相同反馈的 JSON。

内置 `write` 在写入前通过同一文件描述符校验版本，创建新文件时使用独占模式。文件系统提供方不支持条件写入时，工具会拒绝操作。在 POSIX 上，其他已经持有同一 inode 的进程仍可能在写入期间修改内容。
