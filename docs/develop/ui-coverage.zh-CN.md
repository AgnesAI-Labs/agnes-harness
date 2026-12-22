# Web UI 能力覆盖

[English](ui-coverage.md) | 简体中文

本清单覆盖当前插件架构、共享工作台与设置控件，并将界面已暴露的操作与后端支持、浏览器验收证据区分记录。产品仍处于开发者预览阶段。参见[架构](architecture.zh-CN.md)、[provider 架构](architecture-plugins.zh-CN.md)、[源码导航](source-map.zh-CN.md)与 [Web 指南](../guide/web.zh-CN.md)。

一个设置外壳管理分组导航、布局、键盘标签页和 `?settings=<section-id>` 深链；`/admin/plugins` 重定向到同一外壳。日常页为通用、模型、权限和应用；模型下包含运行配置，作业从高级与诊断打开；插件和自动化使用各自页面。原账户与资源控制器通过注册桥接保留。参见[注册接口](ui-extension-registries.zh-CN.md)和[术语表](ui-glossary.zh-CN.md)。

| 架构能力 | 界面暴露与操作 | 边界与仍需的验收证据 |
| --- | --- | --- |
| 插件类型：`tool`、`loop`、`model-adapter`、`mcp`、`skills`、`ui`、`bundle`、`service`、`channel` | 插件页：类型标签与筛选、已安装/发现搜索、详情视图 | 类型来自包声明；运行时已注册的 provider 类型由 provider 目录单独描述。 |
| 真实生命周期：已安装、已启用、运行中、排空中、需重启、失败 | 插件页：后端状态标签、排空中的会话数、失败原因与修复提示；浏览器模块状态独立展示 | 不做乐观激活成功展示；通过操作轮询与对账确认变更。 |
| 安装前审阅 | 来源检查与目录审阅展示来源、完整性摘要、许可证、能力哈希、声明权限、警告和阻断项 | 安装与信任/启用保持独立确认闸门；后端插件运行受信代码。 |
| 安装 npm、路径/目录、tgz/归档、Git、HTTPS 归档与工作区扩展 | 插件 → 添加插件：按来源安装；目录使用 `path`，归档使用 `file`，Git 使用 `git` | 后端来源校验决定受支持的引用；严禁在来源中粘贴凭据；本地扫描引用由所有者生成。 |
| 信任审阅与启用/禁用、更新、回滚、移除 | 现有插件详情操作与确认流程 | 所有操作均受既有包管理权限和恢复检查约束。 |
| 运行时版本代数与会话固定（pin） | 高级 → 运行诊断 → 技术详情：运行时版本代数列出 ID、实际状态、包含包与绑定会话数；展示排空汇总与孤立 pin 释放 | 会话代码跨关闭和恢复保持固定；新默认值不会静默更改既有绑定。 |
| 逐容器发布状态 | 高级 → 运行诊断 → 技术详情：展示发布操作及各 composition 哈希的已应用/失败状态，并附重试同一输入的恢复提示 | 只读取脱敏后的 Host 发布事实，不暴露容器异常原文或凭据。 |
| 显式会话迁移 | 高级 → 运行诊断 → 技术详情 → 运行时版本代数：输入会话键、确认迁移到当前插件并查看新旧版本代数；后端拒绝时保留原绑定 | 接入 `PluginAdminApi.migrateSession(sessionId)`（`POST /admin/plugins/api/sessions/migrate`）；忙碌检查、兼容性、幂等回执与不重绑拒绝由后端负责。 |
| 本地插件目录与热重载 | 高级 → 运行诊断 → 技术详情：本地插件展示实际 home/工作区根目录；重新扫描本地插件触发既有监听器 | 扫描完成不等于激活成功，须检查最终插件状态；自动监听重载与历史会话共存仍需集成浏览器门禁验证。 |
| 插件生成器 | 插件页：让智能体构建插件会以可审阅提示词打开新任务 | 不会自动发送草稿；须在配置档启用生成器工具才可通过智能体生成脚手架。 |
| 全部 provider 类型：`loop`、`model-adapter`、`compaction`、`persistence`、`sandbox`、`tool-runtime`、`tool-policy`、`child-agent`、`memory` | 高级 → 运行诊断 → 技术详情 → 插件类型：每种类型均有独立分区（空时也保留），展示身份/版本、来源、能力、选择作用域、生命周期作用域与重启要求 | 读取真实的 Host 组合注册表；active 表示在所报作用域中被选中，不代表运行中会话数；仅启动期生效的类型通过 profile/bundle 合同配置。 |
| Agent Loop 管理默认值 | 模型 → 运行配置：选择精确 ID/版本或继承 profile，带修订号校验保存 | 缺失或有歧义的版本由后端拒绝。 |
| 新会话 Loop 与既有会话身份 | 输入区：新会话 Loop 选择器；会话信息展示持久化的 Loop | Loop 身份不可变；恢复保留原绑定版本，缺失身份的旧会话不会被当前默认值替换。 |
| 模型适配器默认项、模型目录、账户/路由选择 | 模型 → 运行配置：适配器/模型默认项；配置模型账户打开原账户设置；输入区提供单会话模型/思考/上下文控制 | Wire API 与凭据仍由模型配置后端拥有；账户变更遵循后端生效/重启状态。 |
| Bundle 组合与排序 | 高级与诊断 → 新会话默认组合：展示已安装 bundle 目录及来源包、有序开关、上移/下移与带修订号校验的保存 | 期望 bundle 变更需遵循后端报告的生效要求（当前需重启）；界面不宣称运行中的 Host 已改变。 |
| 新会话选择预设 | 高级与诊断 → 新会话默认组合 → 技术详情：查看预设的有效配置；在权限页选择默认权限或使用输入区权限控件 | 仅提供 Host 允许的预设；选中 bundle 贡献的预设在后端装配后生效。 |
| 单会话指定 Bundle | 输入区：智能体芯片内的有序 bundle 选择；bundle 设置页也可按所选 bundle 开启新任务 | `session.new({bundles})` 在部署、预设与管理层之后应用会话 bundle，显式 Loop 优先；Host 校验并固定组合，恢复时保持不变。 |
| 配置转储与来源溯源 | 高级与诊断 → 新会话默认组合 → 技术详情：按预设查看配置选择及来源表、安全 JSON 转储与实时会话绑定 | 明确区分静态期望配置与实时会话；不暴露密钥或私密配置快照。 |
| 权限级别：只读 / 工作区写入 / 完全访问 | 权限页：Host 可用性与发起会话入口；管理默认项包含独立于默认预设的默认权限；新草稿依次继承管理与 profile 默认值并显示继承结果 | 不允许只读时会直接拒绝，而不只是隐藏审批；旧的权限冒充预设别名被拒绝，须分别选择配方与权限；权限执行由后端安全层负责。 |
| 沙箱选择与状态 | 权限页：展示最新平台 L1 探测、权限要求，以及打开会话的规范工作区路径、提供者、就绪度、实测约束与策略摘要 | `Host.securityStatus()` 只读取已有探测与绑定事实，刷新不执行探测命令；关闭或未实测的工作区绝不暗示隔离成立。 |
| MCP 服务器：安装/创建、编辑、启停、状态、认证、工具与移除 | 插件 → 连接（MCP），原控制器保留工作区作用域 | 动态定义在下一轮生效并受 composition 过滤；按工作区的操作保留在现有资源界面。 |
| Skills：清单、安装/复制、信任、启停、刷新、移除与根目录诊断 | 插件 → 技能 | 动态资源行为由后端管理，独立于固定的插件代码。 |
| 智能体画廊与开发者示例 | 已打包的 showcase 应用在智能体页展示；五个教学 bundle 保留在插件目录，显式安装后才作为智能体出现 | 缺失 showcase 包时不显示占位项；仍遵循正常的来源审阅、信任、激活与启动准入。 |
| 共享会话、持久历史、流式输出、附件、取消、跟进/排队输入 | 现有对话工作台与工作区选择器 | 在会话工作台中可用。 |
| 审批、轨迹、恢复、诊断、会话搜索/归档/分叉/导出 | 现有工作台控件、轨迹与诊断面板 | 后端拥有授权、效果回执与会话事实。 |
| 前端插件面板、公开槽位、皮肤、主题/语言、Computer Use 管理 | 现有客户端模块对账、设置与工作台区域 | 保留共享 `@agnes/web-ui` 原语、令牌、CSP 与皮肤钩子。 |
| `ask_user_question` 卡片 | 回合结束、过程历史折叠后原生中英问题表单仍保持可见；保留选项/自由输入/提交 ID | 通过真实适配器与合成会话端口验证了多选提交和已答状态；真实会话验收仍待完成。 |
| 交付物卡片 | 经授权的文件链接留在折叠过程历史之外；保留打开/下载 ID 与产物哈希 | 已测试浏览器下载与原生卡片清理；真实产物授权仍由后端门禁把关。 |
| 后台作业卡片 | 现有 `job_list`、`job_output`、`job_kill` 结果卡片与后台 shell 回执保持可见；保留稳定卡片/详情 ID | 工具调用状态与详情中捕获的作业状态/输出分离；布局不伪造轮询、终止或生命周期状态。 |
| 计划模式卡片 | `/plan` 输入命令与共享实时审批区；计划预览和后端提供的允许/拒绝操作保留稳定 ID | 待审批项留在折叠过程历史之外；浏览器夹具覆盖允许/拒绝展示，真实写入/执行门禁仍由后端拥有。 |
| 子代理卡片 | 现有 `subagent_*` 结果卡片保持可见并保留稳定详情 ID；provider 元数据留在插件类型页 | 子代理身份与状态来自后端结果文本，工具完成不代表子代理完成；真实续接/中断/取消留待最终门禁。 |
| 无头运行、JSONL、回放、批处理 | 有意放在 Web UI 之外 | 参见[无头模式指南](../guide/headless.zh-CN.md)。 |

## 工作区尺寸验证

本次桌面布局修改将输入区、消息内容和插件市场统一为 776px 上限，展开侧栏恢复为 288px，欢迎区至输入卡间距为 44px，对话导航高 56px，市场页头顶距为 60px。市场导航显示时采用浮层定位，侧栏折叠后仍保留该顶距。尺寸契约见 [UI 一致性规范](ui-consistency.zh-CN.md)。

验证使用 Node **v24.20.0**、pnpm **10.34.5**，统一通过 `mise exec -- node tools/toolchain/run.mjs` 执行：

- `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/empty-state-layout.test.ts packages/web/test/composer-meta-layout.test.ts --maxWorkers=1`：13 项通过。新增尺寸断言在 CSS 修改前失败、修改后通过。夹具输出 Notification API、React flushSync 和清理阶段 AbortError 诊断，未导致测试失败。
- `--filter @agnes/web build`：通过（tsx IPC 需要在沙箱外执行）。
- `exec node tools/public-docs/verify.mjs`：通过，零错误。
- `test:guards`：44 个套件通过，622 项测试通过、1 项跳过；两个套件在收集阶段被现有 `.agnes-scratch/desktop-user-data/SingletonCookie` 失效软链接阻断。未修改守卫豁免。

以上覆盖样式契约、DOM 集成和构建；未执行真实浏览器像素测量及原生桌面验收，不作为视觉验收记录。

后续设置弹窗修改将 `#config` 从 980 × 700px 调整为 640 × 560px，移除 900/840/720px 断点下冲突的满屏覆盖。相同工具链下执行 `exec vitest run packages/web/test/admin-pane-layout.test.ts packages/web/test/settings.test.ts --maxWorkers=1`，34 项全部通过；尺寸断言在修复前失败。测试夹具访问网络需要在沙箱外执行。Web 构建和公开文档校验也通过；仍未执行真实浏览器视觉验收。

插件市场间距修改新增 `--s28`，将页面及正文区块堆叠、标签至面板间距和面板区块间距统一为一级间距 28px，当时卡片网格间隙保留 12px，后续卡片间距修改已统一为 16px（见下方记录）。执行 `exec vitest run packages/web/test/home-page-layout.test.ts --maxWorkers=1`，7 项通过，新增间距断言在修改前失败；Node v24.20.0、pnpm 10.34.5 下 `--filter @agnes/web build` 通过。公开文档校验和 `git diff --check` 通过，未执行真实浏览器像素测量。

二级间距修改将侧栏纵向边缘留白、品牌至导航分隔、后端切换区、会话分组及底部操作区分隔统一使用 `--s20`，Markdown 段落间距也调整为 20px。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web-ui/test/conversation-markdown.test.ts --maxWorkers=1`，18 项全部通过，新增侧栏间距断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，未执行桌面端或浏览器视觉验收。

三级间距修改将展开侧栏水平留白、输入区文字和附件留白、底部工具栏内边距及同级控件间距调整为 16px，输入提示同步对齐；保留折叠图标栏与窄屏工具栏的紧凑覆盖。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/composer-meta-layout.test.ts packages/web-units/test/composer-layout.test.ts --maxWorkers=1`，49 项通过，间距断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未执行浏览器像素验收。

四级间距修改将侧栏导航、搜索、新对话及底部控件内部留白和间距设为 12px，品牌行间距为 12px，输入卡下方工作区行上下留白均为 12px。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/composer-meta-layout.test.ts packages/web-units/test/composer-layout.test.ts --maxWorkers=1`，51 项通过，新增断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未执行浏览器视觉验收。

细节间距修改补齐 8/4/2px 层级：工作区、权限、智能体控件及用量指示内部间距为 8px，输入区操作按钮右侧和底部留白为 8px，保留已有 4px 微间距和 2px 导航间隔；侧栏微型工具、窄屏输入控件间距和分段控件留白改用对应变量。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/composer-meta-layout.test.ts packages/web-units/test/composer-layout.test.ts --maxWorkers=1`，53 项通过，更新的断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未执行浏览器视觉验收。

对话间距修改将消息区上下留白及消息列表行间距设为 28px，用户至助手间距计入复制工具栏高度，隐藏空散落消息宿主；已有对话信息行隐藏时，输入区底部留白为 28px。窄屏消息区覆盖同步采用该留白。执行 `exec vitest run packages/web/test/composer-meta-layout.test.ts packages/web/test/home-page-layout.test.ts packages/web-ui/test/conversation-messages.test.ts --maxWorkers=1`，64 项通过，新增间距断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，未执行真实浏览器像素验证。

助手正文间距修改将身份行底部外边距、操作栏顶部外边距设为 20px，并移除最后一个 Markdown 区块的尾部外边距以避免叠加。执行 `exec vitest run packages/web/test/composer-meta-layout.test.ts packages/web-ui/test/conversation-messages.test.ts packages/web-ui/test/conversation-markdown.test.ts --maxWorkers=1`，65 项通过，新增断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未进行浏览器视觉验收。

插件市场卡片间距修改将网格横纵间距及卡片四周内边距统一为 16px。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/plugin-market.test.tsx --maxWorkers=1`，23 项通过，加强后的网格间距断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未进行浏览器视觉验收。

插件搜索间距修改将搜索图标放到尾部并保留 12px 边缘留白，预留文字空间并使用胶囊圆角，限定在插件页工具栏；搜索行为继续由共享 SearchBar 承担。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/plugin-market.test.tsx --maxWorkers=1`，24 项通过，新增样式断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未进行浏览器视觉验收。

市场微间距修改将底部元信息间距设为 4px，移除版本摘要额外水平内边距；保留原有版本与箭头 4px 间距及侧栏相邻导航项 2px 间隔。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/plugin-market.test.tsx --maxWorkers=1`，25 项通过，新增底部间距断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未进行浏览器视觉验收。

共享弹窗间距修改在 web-ui 引入 `--agh-dialog-inset`，共享 Dialog 边缘、设置内容留白和关闭按钮统一使用 20px；共享设置导航项内边距为 16px、间距为 2px，设置行及值与箭头间距为 8px，设置弹窗外的复用处也继承规则。设置标题栏高度为关闭按钮的 20px 留白预留空间。执行 `exec vitest run packages/web-ui/test/settings-control-width.test.ts packages/web-ui/test/settings-layout.test.tsx packages/web-ui/test/admin-dialogs.test.tsx packages/web-ui/test/settings-account-dialog.test.tsx packages/web/test/admin-pane-layout.test.ts --maxWorkers=1`，31 项通过，新增共享契约断言在修改前失败；CSS 分层和文件大小守卫 6 项通过。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过，尚未进行浏览器视觉验收。

限宽复查修复了 900px 以下响应式规则覆盖输入区宽度却未保留上限的问题，并移除主页、管理内容和设置列表更大的上限。共享上限改为明确的 776px，输入区、信息行和欢迎区独立声明 max-width。执行 `exec vitest run packages/web/test/home-page-layout.test.ts packages/web/test/composer-meta-layout.test.ts packages/web-ui/test/settings-control-width.test.ts --maxWorkers=1`，27 项通过，限宽断言在修改前失败。Node v24.20.0 / pnpm 10.34.5 下 Web 构建、公开文档校验和 `git diff --check` 通过。Playwright 使用加载构建后 style.css、antd.css、tokens.css 的隔离夹具，在 1600/900/820/720/390px 窗口测量：输入区、信息行、消息区、主页、管理内容及设置列表均不超过 776px，720/390px 窗口输入区分别收缩为 704/374px；20px 根字号下输入区及欢迎区仍为 776px。此结果验证编译后的布局 CSS，未验证用户当前运行的桌面实例。

随后检查桌面实际运行链路，确认开发态 Electron 读取 packages/cli/dist/local/web，该目录旧样式仍声明 57.5rem；此前仅构建 Web，更新的是 packages/web/dist/web。通过仓库工具链执行 `--filter @agnes/cli build:local --distribution desktop` 成功（Node v24.20.0 / pnpm 10.34.5）。桌面分发目录样式与实际运行的 127.0.0.1:4182/style.css 随后均已声明 776px，未停止用户 daemon 或会话。已打开的渲染页面仍需重新加载以读取新资源；未测量当前桌面渲染器的像素尺寸。

## 维护中的合并门禁

`pnpm e2e:web` 构建或校验可复用的本地构建，从仓库根目录启动真实 daemon/Web launcher，使用全新隔离 home 和缓存 Chromium 离线运行 SDK 与基于角色/test ID 的 UI 规格。UI 矩阵覆盖 en/zh-CN、浅色/深色及所有设置分区；变更流程通过公开 SDK/CLI 核验持久化结果。未解析翻译键、axe 违规、console error 和 pageerror 均使门禁失败。任何操作系统上都没有像素门禁，也不保存基线：macOS 与 Linux 运行相同的功能、无障碍与布局断言，每个页面（包括插件类型行间距及 Discover 分组版本选择）的截图只作为证据随运行上传。覆盖范围、产物路径与 CI 必需状态见[门禁说明](../../tools/e2e-web/README.md)。

## 管理胶水层

启动器的私有 Node SDK 连接提供以下固定 HTTP 路由，附带精确的 Origin/Host 检查、服务端确立的授权以及 `no-store` 响应：

- `GET /admin/api/runtime → RuntimeAdminSnapshot`：仅含描述信息的 `providers`、允许的 `presets` 与 `localPluginFolders`，以及可选的脱敏 `publication`，不包含 provider 工厂、预设配置、源码字节或凭据。可选 `workspaceDeployments` 列出 `packages.trustWorkspace` 为当前 profile 接受的部署目录，结构为 `{ deployDir, path, manifestId, trustHash, state }`：即位于 profile 目录下 1 至 2 层、带有当前构建有效部署清单的真实目录。`deployDir` 是提交用的绝对路径，`trustHash` 是作为 `expectedHash` 提交的当前目录哈希，`state` 为 `untrusted`、`trusted`，或在已信任目录的文件不再匹配签名哈希时为 `changed`。策略拒绝工作区包时该列表为空。信任部署目录时会拒绝与其他来源重复的扩展 ID；传入 `expectedHash` 时须与目录当前哈希一致，否则以 `E_PACKAGE_PREVIEW_STALE` 拒绝。
- `POST /admin/api/reload-local {}`：执行激活权限与恢复检查，请求既有所有者配置的监听器重新扫描。响应确认扫描请求已结束，插件状态仍以实际激活结果为准。
- 私有 daemon 方法为 `_agnes/v1/sessionSelection.runtime({})` 与 `_agnes/v1/sessionSelection.reloadLocal({})`。浏览器 SDK 的控制面阻断与 daemon 授权检查覆盖整个 `sessionSelection` 方法族。
- 既有的 Loop/模型默认值、bundle 选择、按预设的 composition 转储、包生命周期与资源端点直接复用，不新增 Core/Host provider 实现。适配器目录要求提供 `wireApi`，并按已注册的 wire API 匹配已配置模型。

官方示例使用只读随包目录，本地工作区发现保持独立。运行时目录需要生产 supervisor；未装配该管理端口的嵌入式宿主会收到不可用状态，而不会伪造目录。

## 浏览器验收

显式 smoke 层在 Vitest 之外运行：

```sh
AGH_WEB_URL=http://127.0.0.1:PORT pnpm test:web-smoke
pnpm test:web-smoke --list
```

运行器使用仓库锁定的 Playwright 和已安装的 Chromium，不下载浏览器。`AGH_CHROMIUM_PATH` 可指定已有 Chromium 可执行文件；输出默认写入临时目录，可用 `AGH_WEB_TEST_OUTPUT` 覆盖。变更性用例仅用于隔离合成 home/server。

`navigation.spec.ts` 覆盖双语导航、provider 类型、旧路由别名及窄屏键盘可滚动表格。`ui-quality.spec.ts` 在 1440×900 与 1280×800、浅色/深色与 en/zh 组合下覆盖首页、真实 demo 会话与卡片、全部设置目的地以及账户/来源安装弹窗，并检查每屏的未解析翻译键、视口溢出与未捕获错误。`locale-catalogs.test.ts` 递归校验四个前端包与资源设置包的 en/zh 键一致。

设置 `AGH_UI_AXE=1` 可在两种主题与语言下对每个 1440 像素截屏执行 WCAG A/AA 审计。`AGH_UI_REPORT` 保存截图，`AGH_UI_WORKSPACE` 指定合成工作区，可选 `AGH_UI_DELIVERABLE` 指定合成文件。`examples.spec.ts` 需设置 `AGH_INSTALL_EXAMPLES=1` 针对一次性真实 daemon 运行，覆盖审阅、安装、信任启用、弹窗语言切换与新会话 Loop 选择。`AGH_MIGRATION_SESSION` 开启迁移验收。

稳定导航 ID 与角色见[注册接口](ui-extension-registries.zh-CN.md)。既有的 provider、安全、版本代数、发布、迁移与 composition ID 保持不变。输入区 ID：`composer-agent`、`agent-options`、`new-session-loop` 或 `new-session-loop-readonly`、`new-session-bundles`、`new-session-preset` 或 `new-session-preset-readonly`。仅有一个已安装选项时采用只读展示；继承选项展示解析后的名称/版本与来源。

会话信息隔离在 `SessionToolsPanel` 中，消费后端拥有的 `SessionCapabilitySet`：展示有效选择、启用/禁用能力与 source/rule 来源；旧响应通过兼容的 `toolGroups` 回退支持。界面不修改该数据结构或授权决策。沙箱拒绝、更新/回滚、资源变更与业务集成验收仍属后端门禁。

会话创建 SDK 新增 `bundles?: readonly string[]`，经由 ACP `ai.agnes.harness` 元数据传递，最多包含 64 个来自可用 bundle 目录的唯一 ID，不携带包来源或配置；未知 bundle 由 Host 拒绝。运行时目录新增可选 `bundles: {id,sourcePackage}[]`。

运行时管理目录新增可选 `security: RuntimeSecurityStatus`，跨 composition 容器与代码版本代数聚合，暴露最近一次平台探测、允许预设的规范化沙箱/审批/网络要求以及工作区约束快照，不含 seam、工厂、执行权限、配置或凭据。

对话夹具使用生产组件与样式及合成会话/资源端口。真实 daemon demo 回合另外覆盖问答/交付物 surface 与作业卡片。对话夹具验证作业/子代理展开与计划允许/拒绝展示；`question-surfaces.spec.ts` 挂载生产 surface 表单以覆盖共享草稿、提交、待执行恢复、陈旧 revision 与拒绝，但不代表后端授权。每次交付报告均记录实际命令与结果。

## 对话布局验收

构建 Web 资源后启动隔离组件夹具：

```sh
pnpm --filter @agnes/web build
node tools/e2e-web/serve-conversation-fixture.mjs
# 两个环境变量均使用打印的回环地址：
AGH_WEB_URL=http://127.0.0.1:PORT AGH_CONVERSATION_FIXTURE_URL=http://127.0.0.1:PORT pnpm test:web-smoke conversation.spec.ts
```

稳定 ID：`ui-surface-<id>`、`ui-form-<id>`、`ui-action-<id>`、`ui-option-<field>-<index>`、`ui-free-<field>`、`background-job-card`、`child-agent-card`、`tool-detail-toggle`、`tool-detail-text`、`turn-process-toggle`、`plan-approval-card`、`approval-card`、`approval-preview`、`approval-action`。重复 ID 用 `[data-node-id]`、`[data-surface-id]` 或 `[data-tool-name]` 限定。审批操作在 `data-approval-action` 中保留后端身份，不按位置选择。原生作业与子代理 surface 仅展示既有工具结果，不引入新的管理协议。

增量共享展示合同包括 `ConversationMessagesProps.keepNodeVisible?: (node: UINode) => boolean` 与 `ApprovalView.kind?: 'plan'`。既有消费方保持默认的过程折叠行为；协议、provider 与授权 API 均未改动。

设置 `AGH_UI_ISOLATED=1` 可为每个矩阵用例启动全新真实 daemon 与合成工作区，并自动提供合成交付物。

## Schema 配置合同

参见 [schema 配置 UI](../extend/configuration-ui.zh-CN.md)。搜索和子代理控件保留原有 ID、操作和保存接口；MCP 管理表单复用共享的引用校验。沙箱、压缩和持久化表单声明取自公开生成 schema，接受调用方提供的权威值与适配器；目录不公开私有配置。配置页面声明负责加载、重试、修订号保留和资源切换取消。

稳定 ID：`<declaration.testId>`、`<declaration.testId>-form`、`search-edit-provider`、`search-endpoint`、`search-max-results`、`search-timeout`、`search-rate`、`child-engine-<engine>-<field>`、`provider-<kind>-config`。发现页每包一张卡片；`plugin-other-versions` 和 `plugin-version-picker` 按 `.plugin-row[data-plugin-id]` 定位。版本切换改变正常审查安装时使用的来源；已安装版本仍独立展示。

## 首次运行验收

`first-run.spec.ts` 从根目录 `agnes.mjs` 启动真实 daemon 与全新私有 home；八组语言、主题、窗口尺寸完成欢迎、原有账户对话框的本地 loopback 测试与保存、默认模型选择、注册的示例页、首个任务和重载。另验证目录检查失败、非阻塞提示、诊断页首部的自检区块、刷新及关闭。`first-run-guide` 提供 `data-step`；稳定 ID 包括 `first-run-add`、`first-run-account`、`first-run-model`、`first-run-next`、`first-run-skip`、`first-run-examples`、`doctor-notice`、`doctor-panel`、`diagnostics-doctor-run`、`doctor-probe-accounts`、`doctor-check-<id>`。新增截图只作为证据，仍使用零重试门禁、未解析键检查和 WCAG A/AA 检查。

截图助手归一化会变化的磁盘空间数值和 checkout 名称，保留本地化句子、可见文件夹标签、控件与布局。

运行自检统一位于“高级 → 运行诊断”页首部，通用页没有重复子页。首次引导使用暗化模糊遮罩，保存提示位于引导内。截图归一化保留可见工作区名称。

## 文件记忆验收

通用 → 个性化 → 记忆提供关闭/询问/自动模式、Markdown 编辑器、精确版本检查、上限与最后写入来源。`memory.spec.ts` 通过真实 daemon 与支持的 SDK 验证普通工具写入、新会话上下文、人工编辑、编辑器冲突、关闭后的 read/write/edit 拒绝及 shell/符号链接隔离。四组语言/主题使用两平台的概览和编辑器基线，并检查 axe 与未解析键。稳定 ID：`memory-panel`、`memory-workspace`、`memory-mode`、`memory-open`、`memory-content`、`memory-save`、`memory-reload`、`memory-error`、`memory-size`、`memory-writer`。审批与隐私边界见[文件记忆](../guide/memory.zh-CN.md)。

记忆设置独立于运行目录加载。容量句子使用本地化数字、KB 与行上限；`memory-actions` 将保存/重新载入放在共享响应式操作栏。

只有消费运行目录的设置页显示目录刷新操作；独立加载的设置沿用各自服务的状态。设置、搜索、记忆与 MCP 字段共用 `--agnes-input-surface`。既有 `ui-gate.spec.ts` 矩阵在字段一致性和空候选区块检查之外，还检查独立设置页的操作及 MCP 凭据引用提示的纯文本显示。

工作区注册从规范目录生成显示名称，根目录或纯空白 basename 使用完整路径。浏览器共享目录选择器与 SDK runtime 夹具断言注册有名称；候选创作流程同时检查目录与侧栏。目录解析器、目录持久化与导航测试覆盖对应合同，包括 POSIX 和 Windows 名称回退。截图归一化保留工作区名称。
