# Web UI 能力覆盖

[English](ui-coverage.md) | 简体中文

一个设置外壳管理导航、布局、键盘标签页和 `?settings=<section-id>` 深链；`/admin/plugins` 转到同一外壳。日常页为通用、模型、权限和应用，插件和自动化使用各自页面。模型 → 运行配置提供运行方式。高级与诊断 → 新会话默认组合提供附加组合与预设技术详情。插件页管理已安装插件、市场与示例。技能和 MCP 各出现一次，原账户及资源控制器通过注册桥接保留。参见[注册接口](ui-extension-registries.zh-CN.md)和[术语表](ui-glossary.zh-CN.md)。

| 能力 | 界面 | 边界 |
| --- | --- | --- |
| 插件生命周期 | 来源检查、能力审阅、安装、信任并启用、更新、回滚、移除 | 保留权限与确认；操作完成和实际状态分别展示 |
| 插件实现与类型 | 插件页类型筛选；高级 → 运行诊断 → 技术详情查看 provider 类型、能力、版本、来源、作用域、重启要求 | 真实目录的描述，不授予执行权限 |
| 插件版本代数、发布、迁移 | 高级 → 运行诊断 → 技术详情中的绑定、发布状态、孤立绑定释放、迁移确认 | 后端决定兼容性及拒绝；不伪造成功 |
| 默认运行方式、模型、组合及预设 | 修订检查保存，继承结果和来源，友好名称与次级版本 | 新会话采用默认值，旧会话保持绑定；单项不重复下拉 |
| 输入区 | 智能体／运行方式芯片包含 Loop、有序组合及预设，权限单独选择 | 保留模型、工作区和权限行为 |
| 会话能力 | SessionToolsPanel 展示 SessionCapabilitySet 有效选择、启用/禁用项和 source/rule 来源 | 后端拥有数据形状；兼容旧 toolGroups，不改变授权 |
| 技能、MCP | 插件页的技能／连接（MCP）页签，保留原控制器及工作区作用域 | 信任、认证、启用和移除仍由后端处理 |
| 产品应用与开发者教学示例 | 智能体页推广已打包的 showcase 应用；五个教学包保留在插件目录，显式安装后才能在智能体页使用。 | 旗舰包缺失时无占位；仍走正常来源审阅、信任、启用和启动准入。 |
| 工具、上下文、自动化 | 搜索、上下文、作业、日程、终端使用共享卡片、字段及状态 | 服务缺失、失败、加载和只读状态明确 |
| 安全、诊断、历史、Computer Use | 沙箱事实、权限级别、历史和归档，原 Computer Use 控制器 | 不增加权限和探测，宽表内部滚动 |
| 对话卡片 | 问题、计划、交付物、作业、子代理、工作流、目标、日程、插件通过注册 API 渲染 | 保留槽位生命周期、文件授权及审批身份 |
| 主题与语言 | en/zh 目录、令牌、弹窗联动、区域化日期和安全失败提示 | 机器 ID 与诊断数据不翻译 |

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

## 浏览器验收

```sh
AGH_WEB_URL=http://127.0.0.1:PORT pnpm test:web-smoke
pnpm test:web-smoke --list
```

权限级别与配方独立：在输入区或“设置 → 权限”选择默认权限。旧的 `read-only`、`workspace-write`、`full-access` 配方别名已拒绝，不能当作 `standard` 的别名。

运行器使用仓库锁定的 Playwright 和已安装的 Chromium，不下载浏览器。`AGH_CHROMIUM_PATH` 指定浏览器，`AGH_WEB_TEST_OUTPUT` 指定跟踪目录。变更性用例仅用于隔离合成 home/server。

- `navigation.spec.ts`：双语导航、插件实现目录、旧路由、375px 和宽表键盘滚动。可选 `AGH_MIGRATION_SESSION` 启用迁移确认。
- `ui-quality.spec.ts`：1440×900、1280×800，浅色/深色，en/zh 共 8 个组合；覆盖空首页、真实 demo 会话及卡片、全部设置目的地、账户及来源安装弹窗。每屏检查未解析键、溢出和异常。
- `examples.spec.ts`：显式 `AGH_INSTALL_EXAMPLES=1` 才运行审阅、安装、信任启用、打开弹窗时切换语言、新会话 Loop 选择。
- `locale-catalogs.test.ts`：递归检查四个前端包的 en/zh 键一致、文案非空。

`AGH_UI_REPORT` 保存截图；`AGH_UI_WORKSPACE` 指向合成工作区；可选 `AGH_UI_DELIVERABLE` 指定合成文件。报告记录实际命令与结果；截图不能替代沙箱拒绝、更新/回滚、资源变更和业务集成验收。

设置 ID 和角色见[注册接口](ui-extension-registries.zh-CN.md)。输入区保留 `composer-agent`、`agent-options`、`new-session-loop` / `new-session-loop-readonly`、`new-session-bundles`、`new-session-preset` / `new-session-preset-readonly`。其他 ID 包括 `providers-*`、`security-*`、`plugin-generations`、`composition-publication`、`bundle-order`、`config-dump`、`config-choice-sources`。

## 对话布局验收

```sh
pnpm --filter @agnes/web build
node tools/e2e-web/serve-conversation-fixture.mjs
# 使用打印的回环地址
AGH_WEB_URL=http://127.0.0.1:PORT AGH_CONVERSATION_FIXTURE_URL=http://127.0.0.1:PORT pnpm test:web-smoke conversation.spec.ts
```

对话夹具使用生产组件及样式、合成 session/resource 端口，验证作业/子代理详情、过程折叠和计划允许/拒绝。`question-surfaces.spec.ts` 使用生产 surface 表单覆盖共享草稿、提交、待执行恢复、陈旧 revision 与拒绝。真实 daemon demo 回合另外覆盖问答/交付物 surface 及作业卡片。组件夹具不能证明后端授权。

稳定 ID：`ui-surface-<id>`、`ui-form-<id>`、`ui-action-<id>`、`ui-option-<field>-<index>`、`ui-free-<field>`、`background-job-card`、`child-agent-card`、`tool-detail-toggle`、`tool-detail-text`、`turn-process-toggle`、`plan-approval-card`、`approval-card`、`approval-preview`、`approval-action`。重复 ID 用 `[data-node-id]`、`[data-surface-id]` 或 `[data-tool-name]` 限定。审批保留 `data-approval-action`，不按位置选择。

设置 `AGH_UI_AXE=1` 后，截图矩阵会检查中英文、浅深色的每个 1440 像素页面及弹窗的 WCAG A/AA 问题。递归语言键集检查还覆盖资源设置包。测试使用仓库锁定的 Playwright 和本机已安装的 Chromium。

设置 `AGH_UI_ISOLATED=1` 后，每个矩阵用例会启动独立的真实 daemon 和合成工作区，并自动创建用于交付物卡片的文件。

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
