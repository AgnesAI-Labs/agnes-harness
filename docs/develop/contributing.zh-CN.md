# 开发协作与问题反馈

[English](contributing.md) | 简体中文

[文档导航](../README.zh-CN.md) · [源码导航](source-map.zh-CN.md)

AGH 的发展需要真实场景中的使用体验。欢迎试用、研究源码，并按适用许可证在自己的项目中开发插件。

## 关注项目，分享你的场景

- **Star 收藏**：方便再次找到项目，也让更多开发者发现 AGH。
- **Watch 关注更新**：跟进你关心的项目动态。
- **试用与分享**：跑通一个示例，把经验分享给做 Agent 应用和业务集成的人。
- **反馈问题与需求**：通过 Issues 描述使用目标、遇到的问题或希望接入的场景。报告结构见[下方模板](#提供一个有用的问题报告)。

安全问题请按[安全报告政策](../../SECURITY.md)私密提交。

## 当前代码协作方式

**本仓库目前只接受受邀内部开发者提交代码和文档 PR，暂不接收外部 PR。** 使用、研究源码及在自己的项目中扩展 AGH，遵循相应许可证。下面的代码协作流程面向受邀开发者。

## 受邀开发者的工作入口

| 从哪里开始 | 准备什么 | 完成标准 |
| --- | --- | --- |
| 改善上手体验 | 记录卡住的步骤、环境和实际错误 | 修改后的说明能被另一个人跟着完成 |
| 提供插件示例 | 一个小场景、完整源码和配置方法 | 能安装、验证结果并清理；没有私有凭据或业务数据 |
| 修复运行时问题 | 最小复现、预期行为与实际行为 | 修改落在对应模块，相关行为和拒绝路径有验证 |
| 验证新环境 | OS/架构、Node、源码版本和执行命令 | 保留真实结果及失败项，不把一个环境推广到全部平台 |
| 探索行业或设备接入 | 明确需求、接口与验收条件 | 先提交可讨论的方案或只读模拟，不把设想当成交付 |

## 一个小而完整的内部改动

1. 按[源码构建](../guide/install.zh-CN.md)准备环境，用[演示](../guide/demo.zh-CN.md)理解现有行为。
2. 用[源码地图](source-map.zh-CN.md)找到所属模块，检查相邻示例和测试。
3. 写清准备解决的问题与范围，再修改实现或文档。新增公开合同、安全边界或跨模块行为时先讨论设计。
4. 按改动选择检查，记录失败项和未验证的环境，并同步受影响的使用指南。见[提交前验证](#提交前验证)。
5. 准备可审阅的差异：问题、改动后的行为、复现方法和验证结果。避免把多个无关改动放在一起。

项目自有代码采用 [Apache-2.0](../../LICENSE)，第三方和部分示例的独立声明见[许可说明](../maintainers/provenance.zh-CN.md)。受邀开发者有意提交纳入项目的贡献，适用 Apache-2.0 的贡献条款，除非明确另行声明；同时使用仓库现有协作和审查流程，不把私有仓地址、账号或内部任务记录复制进公开问题报告。开放外部 PR 是未来需要另行决定的政策变化。

## 提交前验证

在功能分支上，先跑当前改动涉及的用例。代码 PR 提请评审前，使用仓库工具链运行 `lint`、`typecheck` 和受影响模块的测试。对照 PR 的最终差异，执行下表中所有适用的验证项。[验证命令与环境准备](../maintainers/verification.zh-CN.md)

**如果改了调用方依赖的公共接口、状态、事件、工具输出或默认行为，至少要让一个已有调用方从正常入口跑通，并记录它如何处理结果。** 例如，服务新增一种状态时，要验证客户端收到该状态后采取的操作。

| 改动类型 | 需要验证的行为 |
| --- | --- |
| 功能或 Bug 修复 | 验证正常使用流程及相关的边界或失败场景。修 Bug 时，确认回归用例在修复前失败、修复后通过，优先扩展已有测试。 |
| 协议、SDK 或插件 API | 联测提供方和一个受支持的调用方。涉及可选能力时，用未实现该能力的受支持旧版本验证回退或拒绝行为。涉及 schema 或生成产物时运行 `gen:check`。 |
| 任务生命周期或并发 | 启动任务并从调用方收取结果。按改动覆盖重试、取消、暂停与恢复、重启等路径，检查最终状态和实际产生的副作用。 |
| 存储、记忆、缓存或权限 | 按实际顺序执行相关操作，例如删除条目后同名重建。涉及持久化、拒绝或隔离时，分别验证重启后保存的状态、拒绝后的数据或不同工作区之间的隔离。 |
| Web、CLI、daemon 或 worker | 从用户使用的入口操作并检查结果状态。Web 交互用 `e2e:web` 跑对应浏览器用例，CLI、daemon 或 worker 的行为用真实进程测试验证。 |
| 打包、依赖或版本 | 构建交付产物，在全新的 home 中加载并实际调用一项能力。内置插件要核对包清单、内置插件清单和构建产物中的版本号。改动升级流程时，从一个受支持的版本执行升级。 |
| 性能、成本或效果提升 | 使用相同输入和环境对比目标分支与本次提交，给出样本量、改动前后的指标值和单位。 |
| 纯文档 | 运行文档链接和示例检查。按读者的操作顺序实际执行有变化的命令或步骤。 |

将 PR 合并到 `develop` 或 `main` 前，确认最新提交的 `CI result` 和所有必需检查通过。更新快照或放宽断言时，说明预期行为具体发生了什么变化。

本次改动引入的回归由作者修复。如果怀疑失败在改动前就存在，在相同条件下对目标分支运行同一用例，并附上两次结果。意外跳过、任务取消和零用例命中都记为验证缺口。

## 提供一个有用的问题报告

仓库已准备[问题报告](../../.github/ISSUE_TEMPLATE/bug_report.yml)和[场景建议](../../.github/ISSUE_TEMPLATE/feature_request.yml)两类表单。从 Issues → New issue 选择，支持中文或英文；只需反馈体验，无需提交代码 PR。

也可以按下面的结构整理，删除无关字段即可：

```text
目标：我原本希望完成什么
版本：源码 commit、Node/pnpm、OS/架构
步骤：最少的复现命令和必要配置（脱敏）
预期：应该出现什么结果
实际：错误码、操作状态或相关日志片段
验证：是否在独立 home 中复现、已经排查什么
```

只附最小必要信息。会话正文、完整数据库、环境变量和截图可能包含业务数据；安全问题请按根目录的[安全报告政策](../../SECURITY.md)私密提交，GitHub 入口须在仓库公开时启用并核验。

## 日常命令

开发与 CI 的 Node 补丁版本只维护在 `.node-version`，由 mise 和所有 CI workflow 读取。
`package.json` 的 `engines.node` 是用户支持范围，不是开发固定版本；pnpm 只从 `packageManager` 取版本。
安装 mise 后，每个新 worktree 从仓库根目录准备：

```sh
mise trust
mise install
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs
mise exec -- node tools/toolchain/run.mjs typecheck
mise exec -- node tools/toolchain/run.mjs test:guards
mise exec -- node tools/toolchain/run.mjs exec vitest run packages/cli/test/args.test.ts --maxWorkers=1
```

统一使用 `mise exec -- node tools/toolchain/run.mjs` 构建和验证，后面追加原有 pnpm 参数，
例如 `--filter @agnes/cli build:local` 或 `e2e:web`。入口先核验 Node、pnpm 的精确版本和包管理器启动的
子进程，打印实际 `process.version` 与 `process.execPath`，并把运行时选择限定在构建/检查子进程内。
它用所选 Node 直接运行 pnpm/Corepack 的 JavaScript，避开 shell shim 漂移；无需改全局 Node、手动前置
PATH 或维护私有启动命令。已经配置正确的 shell 可运行 `pnpm run doctor:toolchain`；标准 typecheck、
test、guards 和 browser 入口也会先检查，版本不符即失败并给出修复命令。缺少 Corepack 时应在所选 Node
旁配置它，CI 可继续使用已有 pnpm setup。

每份验证报告必须记录实际 `process.version`。项目 lead 负责固定版本：定期检查补丁更新，安全修复及时
处理，每次通过独立维护变更交付；主版本升级单独评估。开发窗口和 AI 窗口不得修改全局环境或自行升级版本。
已运行 daemon 保留启动时的运行时；使用隔离 home 验证，只重启自己拥有的实例。用户项目命令与外部 MCP
服务器继续使用各自环境，不受开发版本固定规则约束。

运行下面的已有命令时，将开头的 `pnpm` 替换为上述统一入口。

```sh
pnpm install --frozen-lockfile
pnpm --filter @agnes/host build:native
pnpm --filter @agnes/system-node build:native
pnpm typecheck
pnpm lint
pnpm gen:check
pnpm test
```

两条 `build:native` 是包级脚本，与 [CI](../../.github/workflows/ci.yml) 的测试前置步骤一致。macOS 的进程身份测试需要 Host helper，Skill 安装的原子发布测试需要 system-node helper；源码测试前若缺少它们，会得到与产品缺陷不同的环境失败。默认插件构建为全新 home 的源码测试提供独立的后端与客户端资产；local/SEA 打包会构建各自产物中的副本。`pnpm test` 是根目录脚本，默认单 worker 执行快速层，包含 guards；真实 daemon、worker 与 CLI 进程测试命名为 `*.e2e.test.ts`，大账本或依赖真实计时的测试命名为 `*.slow.test.ts`，`pnpm test:heavy` 只跑这两类，`pnpm test:all` 全部执行；`pnpm exec vitest run <文件>` 可单独运行任一层的文件。测试所属层只由文件后缀决定：新测试命名为 `*.e2e.test.ts` 或 `*.slow.test.ts` 即归入重型层。包内自己的 `test` 脚本会运行该包的两层测试，而根目录 `pnpm test` 只运行快速层。本地只改一个模块时先选择该模块相关测试，再按风险决定是否扩大范围。纯文档变更通常不需要重跑模型或全仓端到端。

`pnpm test:story` 运行已审阅发布、执行中 generation 固定、丢失效果回执、不完整摘要、真实子代理回执与单轮记忆修订的维护夹具。`tools/ci/story-fixtures.json` 从已有合同测试中选择用例；命名用例必须真正通过，测试重试为零，选中用例不能 skip 或留 todo。脚本模型与隔离的 fixture 效果端口不会重放真实外部写入。[Web E2E CI](../../.github/workflows/e2e-web.yml) 的 Linux 合同 job 将此命令作为必需门禁，并保存 `.agnes-tmp/story-fixtures` 的逐夹具 JSON；同一用例仍属于原有 fast/heavy 层。

```sh
pnpm exec vitest run packages/cli/test/args.test.ts --maxWorkers=1
pnpm --filter @agnes/cli build:local
pnpm --filter @agnes/web build
node tools/public-docs/verify.mjs
pnpm exec vitest run tools/public-docs/examples.test.ts --maxWorkers=1
```

完整构建需要在源码或资源改变后重新执行；Web 单包构建不是完整 daemon/worker 分发。不要重建用户正在运行的目录。

迭代前端界面时，可先构建一次本地后台，退出普通 `node agnes.mjs serve` 的 Web 进程，再运行 `pnpm --filter @agnes/cli dev:web`。关闭 Web 进程不会停止共享 daemon。开发启动器会监听前端源码和共享 UI 文件，构建成功后自动刷新已打开的页面。刷新会重置页面临时状态；后台源码变更仍需重新执行本地完整构建。

## 合同与测试层级

Schema 手写源在 `packages/protocol/schema`，生成 TS 位于 `gen/ts`；不要直接改生成物绕开校验。API 改动同时检查提供方、SDK、CLI/Web 消费方与负例。`gen:check` 是一致性检查，不是运行行为证明。

| 证据 | 能证明 | 不能证明 |
| --- | --- | --- |
| lint/typecheck/link check | 语法、类型、引用与部分规则 | 真正启动、模型效果 |
| 单元/组件测试 | 指定输入下的局部行为与失败处理 | 所有真实平台/网络环境 |
| 本地进程集成 | 真实分发、daemon/worker/SQLite/回环通信 | 真实模型选择能力、远程部署 |
| 浏览器验收 | 指定浏览器的界面交互和调用链 | 所有浏览器/辅助技术/平台 |
| 外部模型/设备/部署验收 | 指定账户、环境、版本的结果 | 自动推广到其他环境 |

修改执行效果时覆盖权限拒绝、取消、重复请求、未知回执、恢复与清理。修改插件更新时验证旧行保留/撤下、失败候选清理、浏览器 stale revision 与依赖处置。只写一个与实现同构的 happy-path 断言不足以证明这些边界。

## 代码与审查

采用仓库 TypeScript strict、ESM 和 Biome 配置；使用公开 exports，维护依赖方向，避免在 UI 深导入 Host。副作用、定时器和监听器有明确 disposer/取消；错误和日志避免原始密钥及输入泄漏。第三方复用保留来源与许可，固定锁文件。

一份可评审变更应说明：具体问题、前后行为、修改范围、实际验证与失败项，以及外部验证缺口。新公开合同或安全边界变化需要设计先行；文档更新与代码一起交付，不事后猜测接口。

在独立临时 AGH_HOME 中测试。真实模型和系统权限验证需要明确环境与授权；禁止从个人默认配置自动取真实密钥填充测试。问题报告保留错误码、版本、复现步骤和脱敏最小输入，不附完整 home、数据库或私有 trace。

## 文档维护

用[模块映射](../maintainers/maintenance.zh-CN.md)找到需要更新的页面。新增命令时同时改参考、教程与验证；README 中文和英文入口含义一致，深度文档不强制机械翻译。修改后运行文档链接与源码锚点检查。
