# Agnes Harness 文档

[English](README.md) | 简体中文

使用支持云端连接的部署时，请参阅[云端工作台对接预览](guide/remote-frontend.zh-CN.md)。

> **从桌面版 0.1.0 升级？** 请先备份，再[手动安装 0.1.1](guide/install.zh-CN.md#数据格式与升级)，保留现有数据目录。只有插件内核推出前的旧环境才需要按[旧版升级指南](guide/upgrade-from-previous.zh-CN.md)另建运行目录。

**AGH 把业务能力交付为可安装的插件、可启动的智能体和可采纳的应用。**

- **插件**是安装、分发与信任单位，可以提供工具、运行方式（Loop）、模型、界面、技能、连接或服务。
- **智能体**是带显式 `launch` 的 Bundle，引用为 `package#bundle`；它选择运行方式和预设，开始一个任务。
- **应用**在插件中声明品牌、展示默认值与默认／可见智能体，由部署管理员预览后显式采纳。安装不会自动切换应用。

**FDE（前线部署工程）就是为企业构建应用**：把业务工具、智能体和工作界面交付给实际使用者。会话执行与授权仍由原有后端维护。

最小工具插件：从已构建的源码仓运行以下命令，把一个回显工具加入隔离环境；无需声明智能体或应用。

```sh
export AGH_SOURCE="$PWD"
export AGH_HOME="$(mktemp -d /tmp/agh-hello.XXXXXX)"
export AGH_HOME="$(cd "$AGH_HOME" && pwd -P)"
export AGNES_PROFILE=local-dev
AGH_WORKSPACE="$(mktemp -d /tmp/agh-hello-workspace.XXXXXX)"
cd "$AGH_WORKSPACE"
mkdir -p .agh/plugins
node "$AGH_SOURCE/templates/create-agh-plugin.mjs" tool hello-tool .agh/plugins/hello-tool --local
node "$AGH_SOURCE/agnes.mjs" dev .agh/plugins/hello-tool
node "$AGH_SOURCE/agnes.mjs" --new -p 'call plugin_hello_tool {"message":"hello"}'
```

[五步工具教程](extend/quickstart.zh-CN.md) · [四步 Loop 教程](extend/first-loop.zh-CN.md) · [Acme 参考应用](../examples/acme/README.zh-CN.md) · [产品演示](guide/demos.zh-CN.md)

## 选择你的起点

| 角色 | 从这里开始 | 目标 |
| --- | --- | --- |
| **使用者** | [安装](guide/install.zh-CN.md) → [首次运行](guide/getting-started.zh-CN.md) → [会话](guide/sessions.zh-CN.md) | 选择智能体、完成任务、查看记录 |
| **部署管理员** | [部署](guide/deployment.zh-CN.md) · [安全](guide/security.zh-CN.md) · [插件管理](guide/packages.zh-CN.md) · [应用](extend/applications.zh-CN.md) | 审阅能力、配置模型、采纳应用并掌握恢复 |
| **插件作者** | [首个工具](extend/quickstart.zh-CN.md) → [首个 Loop](extend/first-loop.zh-CN.md) → [能力选择](extend/choose-a-plugin-type.zh-CN.md) | 通过公开合同交付可安装能力 |
| **应用构建者** | [Acme](../examples/acme/README.zh-CN.md) → [应用合同](extend/applications.zh-CN.md) → [界面作者指南](develop/ui-author-guide.zh-CN.md) | 组合智能体、品牌、页面与导航 |

<a id="使用-agh"></a>

## 使用者

[快速开始](guide/quickstart.zh-CN.md) · [无需模型账号的演示](guide/demos.zh-CN.md) · [社区项目](community/hackathons/README.zh-CN.md)

| 主题 | 你会学到 |
| --- | --- |
| [CLI 与 TUI](guide/cli.zh-CN.md) | 运行终端任务、使用交互会话、处理审批 |
| [Fusion 双模型协作](guide/cli.zh-CN.md#fusion) | 在 CLI、TUI 和 Web 中为单个会话组合 Planner 与 Worker 模型 |
| [输入框引用](extend/references.zh-CN.md) | 选择工作区文件和可读历史会话，注入有界上下文 |
| [默认上下文](guide/context.zh-CN.md) | 查看实时仓库规则、时间上下文与自定义 Skill 目录 |
| [反馈与人工评审成长](guide/feedback.zh-CN.md) | 评价消息并起草待人工评审的 Skill |
| [学习记忆](guide/memory.zh-CN.md) | 管理文件偏好、审批与隐私 |
| [任务经验（RSI）](guide/refinement.zh-CN.md) | 让后台复盘为会话之后的轮次留下经验，撤回经验，查看费用 |
| [官方默认工具](reference/default-tools.zh-CN.md) | 搜索、问答、计划模式、媒体生成、交付文件、管理后台任务及修改已读取文件 |
| [Web 工作台](guide/web.zh-CN.md) | 创建任务、查看历史、管理模型与扩展 |
| [桌面端](guide/install.zh-CN.md#desktop) | 构建、启动和打包 Windows、macOS 与 Linux 桌面工作台 |
| [内置浏览器](guide/browser.zh-CN.md) | 与 AGH 共用网页、测试本地项目和人工接管 |
| [程序化工具与工作流](guide/code-workflows.zh-CN.md) | TypeScript cell 与持久并行子任务工作流 |
| [代码诊断（LSP）](guide/lsp.zh-CN.md) | 编辑后的语言服务器错误；需要安装的服务器与安全限制 |
| [会话与恢复](guide/sessions.zh-CN.md) | 继续任务、导出记录、处理中断 |
| [插件生命周期](guide/packages.zh-CN.md) | 安装、信任、启用、更新与移除插件 |
| [MCP 接入](guide/mcp.zh-CN.md) | 添加、信任、启用和隔离外部 MCP 工具服务 |
| [Skills](guide/skills.zh-CN.md) | 发现、安装、创建与管理可复用的 Skill 指令 |
| [MCP 与 Skills 支持](guide/mcp-skills-support.zh-CN.md) | 查看协议兼容性、导入来源与当前支持边界 |
| [通用凭据](guide/credentials.zh-CN.md) | 保存只写 API key 并管理配置引用 |
| [自动化](guide/web.zh-CN.md#定时任务) | 创建定时任务、查看运行历史并收取结果 |
| [Webhook 触发器](guide/webhooks.zh-CN.md) | 通过认证的业务事件创建普通业务 Agent 会话 |
| [无界面运行与回放](guide/headless.zh-CN.md) | JSONL 事件、固定模型回复比较和批量输入 |
| [使用本地模型](guide/local-model.zh-CN.md) | 本地 OpenAI-compatible endpoint 和模型发现 |
| [配置 Agnes Sys1 判断模型](guide/judgment.zh-CN.md#配置判断模型再打开检测) | 配置 AGH 默认的判断决策模型，按需开启判断功能 |
| [使用 TypeSafe Jev 做决策模型调用](guide/typesafe-jev.zh-CN.md) | 配置内置的只接受 payload 的适配器，供循环插件在对话之外调用 |
| [使用 Jev Agent Loop](guide/jev-loop.zh-CN.md) | 安装并配置由 TypeSafe Jev 选择每一步的可选循环 |
| [使用知识库](guide/knowledge.zh-CN.md) | 安装可选插件，按版本保存来源和论断，供 Agent 检索并引用 |
| [判断插件](guide/judgment.zh-CN.md) | 手动开启意外收工检测，了解发送内容及限制 |
| [和智能体说话](guide/voice.zh-CN.md) | 通过语音设置里的语音账户，用话筒听写、进行语音对话并让回复被朗读出来 |
| [SkyPilot 桌面伴侣](guide/skypilot.zh-CN.md) | 在 Mac 上配置并测试实时语音、屏幕共享和执行模型 |
| [安全与信任](guide/security.zh-CN.md) | 选择工作目录，理解授权和执行边界 |
| [沙箱提供者](guide/sandbox-providers.zh-CN.md) | 在启动时选择进程沙箱，并阅读声明的能力 |
| [可观测性与诊断](guide/observability.zh-CN.md) | 开启 OTLP 遥测并导出脱敏问题包 |
| [系统提示词与请求轨迹](guide/system-prompt-trace.zh-CN.md) | 自定义角色并查看本地模型请求 |
| [执行证据](guide/fact-chain.zh-CN.md) | 从请求、工具、产物与起草来源检查事实及缺口 |
| [会话工作台](guide/workbench.zh-CN.md) | 文件面板、工作流回执与停靠面板 |
| [候选审阅](extend/agent-built-plugins.zh-CN.md) | 核对 Agent 草稿、测试与权限后发布 |
| [来源与 MCP 隔离](guide/security.zh-CN.md#package-provenance-and-source-policy) | 安装来源、完整性与本地 MCP 进程边界 |
| [网络部署与 Linux](guide/deployment.zh-CN.md) | 出站代理、超时与 Linux 准备 |
| [Superagent 部署](guide/superagent.zh-CN.md) | 配置内置的 GitHub 与飞书智能体作为服务运行：账号、launchd 与 systemd 单元、停用、清除数据与安全边界 |
| [App Server stdio](reference/app-server.zh-CN.md) | 通过共享后台集成自己的客户端 |
| [排错](guide/troubleshooting.zh-CN.md) | 从错误码和运行状态定位下一步 |

## 部署管理员

[数据格式恢复](guide/install.zh-CN.md#数据格式与升级) · [应用与界面选择](extend/applications.zh-CN.md) · [有状态作者测试](extend/testing.zh-CN.md)

[插件生命周期](guide/packages.zh-CN.md) · [模型与账号](guide/getting-started.zh-CN.md) · [网络部署](guide/deployment.zh-CN.md) · [安全与信任](guide/security.zh-CN.md) · [应用采纳与恢复](extend/applications.zh-CN.md)

## 插件作者

[工具五步](extend/quickstart.zh-CN.md) → [Loop 四步](extend/first-loop.zh-CN.md) → [作者工具包](extend/README.zh-CN.md) · [测试](extend/testing.zh-CN.md) · [公开导入](extend/imports.zh-CN.md)

## 应用构建者

[Acme 参考应用](../examples/acme/README.zh-CN.md) → [应用合同](extend/applications.zh-CN.md) · [智能体与组合](extend/bundles-and-profiles.zh-CN.md) · [界面作者指南](develop/ui-author-guide.zh-CN.md) · [工作台面板](extend/workbench-panels.zh-CN.md)

## 构建与深入了解

- 插件开发示例 · [后端](develop/backend.zh-CN.md) · [前端](develop/frontend.zh-CN.md) · [全栈](develop/fullstack.zh-CN.md) · [开发夹具](guide/demo.zh-CN.md)
- 运行时 · [状态归属](develop/state-ownership.zh-CN.md) · [配置档服务](develop/profile-services.zh-CN.md) · [延迟调用](develop/deferred-invocations.zh-CN.md) · [消息渠道](develop/channel-plugins.zh-CN.md)
- 工作台实现 · [智能界面](develop/intelligent-ui-web.zh-CN.md) · [侧栏菜单](develop/sidebar-action-menu-ui.zh-CN.md)

- **场景与方法**：[FDE 与应用场景](guide/why-agh.zh-CN.md)。
- **架构与合同**：[系统架构](develop/architecture.zh-CN.md) · [插件架构](develop/architecture-plugins.zh-CN.md) · [源码地图](develop/source-map.zh-CN.md) · [v0.1 合同](develop/contracts-v0.1.zh-CN.md)。
- **精确接口**：[命令参考](reference/cli.zh-CN.md) · [配置参考](reference/configuration.zh-CN.md) · [API 与 Schema](reference/api.zh-CN.md) · [插件作者 API](reference/plugin-author-api.zh-CN.md) · [协议分层](reference/protocol-tiers.zh-CN.md)。
- **决策模型调用**：[Agnes Sys1 判断](guide/judgment.zh-CN.md#配置判断模型再打开检测) · [TypeSafe Jev 适配器](guide/typesafe-jev.zh-CN.md) · [Jev Agent Loop](guide/jev-loop.zh-CN.md) · [语音输入与朗读](guide/voice.zh-CN.md) · [编写循环插件](develop/plugins.zh-CN.md)。
| [SkyPilot 桌面伴侣](guide/skypilot.zh-CN.md) | 在 Mac 上配置并测试实时语音、屏幕共享和执行模型 |
- **支持与反馈**：[支持范围](reference/limitations.zh-CN.md) · [反馈与开发协作](develop/contributing.zh-CN.md) · [安全报告](../SECURITY.md)。
- **更多开发主题**：[皮肤开发](develop/skins.zh-CN.md) · [主题](develop/ui-theme.zh-CN.md) · [构建恢复](guide/build-recovery.zh-CN.md) · [能力清单](reference/capabilities.zh-CN.md)。

## 阅读约定

当前为 pre-alpha 源码预览。命令默认从源码仓库根目录执行，构建入口为 `node agnes.mjs`；`SESSION_ID`、`REVISION` 等大写参数需替换为当前实例返回的值。示例的 `1.0.0` / `2.0.0` 表示示例包版本。

文档随源码维护，请选择与运行产物一致的版本。教程给出前提、步骤与预期结果；检查命令和验收范围见[验证与复现](maintainers/verification.zh-CN.md)，具体版本的执行结果随发布说明记录。

`docs/` 下每篇文档都提供英文与简体中文版本。通过页首语言切换可进入同一主题的另一种语言；源码文件与包内生成参考由两种语言共用。

## 维护与许可

[文档维护](maintainers/maintenance.zh-CN.md) · [发布检查](maintainers/release.zh-CN.md) · [桌面端打包与发布](maintainers/desktop-release.zh-CN.md) · [首次 npm 发布](maintainers/first-npm-release.zh-CN.md) · [版本管理](maintainers/versioning.zh-CN.md) · [验证记录](maintainers/verification.zh-CN.md) · [许可说明](maintainers/provenance.zh-CN.md) · [Apache-2.0](../LICENSE) · [NOTICE](../NOTICE)

前端维护：[UI 一致性](develop/ui-consistency.zh-CN.md)、[UI 注册接口](develop/ui-extension-registries.zh-CN.md)、[UI 能力覆盖](develop/ui-coverage.zh-CN.md)、[术语表](develop/ui-glossary.zh-CN.md)。

开发者合同：[Intelligent UI 合同](develop/intelligent-ui.zh-CN.md)，其中包括 [UI 数据源](develop/ui-data-source.zh-CN.md)。
