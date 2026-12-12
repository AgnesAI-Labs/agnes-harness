# 压缩引擎

[English](compaction-engines.md) | 简体中文

[作者工具包](README.zh-CN.md) · [测试](testing.zh-CN.md) · [插件管理](../guide/packages.zh-CN.md)

引擎决定何时压缩，以及怎样替换较早的对话上下文。默认引擎保留 AGH 原有的摘要计划、热缓存延迟、溢出恢复、摘要重试、费用记录与省略回退。固定系统段始终位于替换范围之外。

## 注册引擎

通过公开包出口实现 [CompactionEngine](../../packages/extension-api/src/compaction-engine.ts)。`create()` 返回实例，提供 `shouldCompact(budget)` 与异步的 `compact(input, { signal, model })`。在注入 `providers` 的普通 Cordis 插件中注册：

```ts
import { compactionKind, type ProviderPluginContext } from '@agnes/extension-api'
import { defineAgnesPlugin, type Context } from '@agnes/plugin-runtime'

export const main = defineAgnesPlugin({
  apply(ctx: Context & ProviderPluginContext) {
    ctx.providers.register(compactionKind, engine)
  },
})
```

这里的 `engine` 是你的实现。在 `package.json` 的 `agnes.plugins` 条目中一次性声明 `main` 及其 `providers` 注入（`inject`）；导出本身不再带清单。注册项属于插件 fiber；重复 id 会被拒绝，卸载会移除目录项并取消进行中的引擎操作。其他资源绑定插件 effect。`catalog()` 提供 id、版本与来源包；Host 也提供 `Assembled.compactionEngineCatalog()`。

`input.conversation` 包含可见节点、轮次、pin 标记、token 估计与事件 payload，不包含已被遮蔽的账本行。`input.system` 是不可替换的固定系统文本。budget 包含当前预留与近期保留 token 目标。`input.beforeCompact` 保留已有计划器词汇，包括触发原因和手动指令。

没有安全缩减方案时返回 `null`。直接替换返回 `{ kind: 'replacement', range: [startSeq, endSeq], text, mode: 'summary' | 'elision' }`；使用 Core 原有摘要执行器则返回 `{ kind: 'plan', plan }`。单次尝试的 `before_compact` hook 仍优先于引擎。

Core 拒绝跨越 pin、拆开工具调用与结果、删除整个对话或替换文本不比原片段更小的结果。替换和压缩事件在同一事务提交，原始账本行与 fork 投影行为保留。异步操作传递取消信号，并在返回前检查取消。

自定义摘要策略可调用 `model.summarize({ range, system, instruction, maxTokens }, optionalSignal)`。Core 安全派生请求，使用会话的 compaction 模型槽，校验窗口、预留树预算、对 reasoning 截断重试一次，并记录实际费用，即使引擎随后拒绝替换。错误与取消进入压缩失败路径。返回 plan 则还使用默认执行器的分类失败、退避和省略回退策略。

固定使用结构化异步压缩的会话可以在隔离的摘要路由上运行兼容引擎。Core 将工具调用和回执编码为引用数据后，对最终请求计数。准入失败时不会写入付费意图。前台采用摘要时复验同一授权及当前主请求窗口，包括权限变更和实际提供给模型的工具。

## 结构化摘要

Core 在同一 `modelSnapshot` 上比较替换前后的完整主请求。对于仅含一条助手消息的已授权计数请求，路由可以返回 `CountResult.contentTokens`。其中 `input` 按目标路由的归一化与文本块边界计量可见输入，`output` 按该路由的输出分词计量正文。Core 用主路由核算必保引句、包封、覆盖信息与可见引用，用压缩路由核算最短合法带引文答案和实际成品正文。缺少局部计数或快照时保留原范围。

前台每回合预加载一次技能，投影与正式组装复用技能结果和已解析的资源发现贡献。有副作用的请求钩子或尚未提交的不可信上下文需要前台组装。后台物理许可绑定最终侧调用请求及当前已授权的尾段、工具和窗口。替换的同批伴随记录保存主窗预期；首次主请求传输前会针对树预算调整后的最终请求计数，重开会话后也会复核。

注册的模型适配器只有在等待 `beforePhysicalSend`、于物理派发的同一调用栈执行其返回的检查，并在传输接管后调用 `reportDispatch` 时，才可声明 `physicalSendGate: true`。可选的 `localBounds(route, prefixedRequest)` 须给出完整契约前缀请求的输入 token 与编码后正文的字节上界。按目录定价的调用必须在本地准入和物理发送时都能验证输出上限。Pi 在支持门控的 HTTP 路由（含 Google Generative AI 和 Vertex）上计算文本和内联图片的编码字节上界，并在发送前核对最终正文。图片 token 数需要独立计量。旧版接管预留须确认原始意图、所有权和没有发送尝试，才能获得一次派发许可。

再次压缩时，Core 沿已验证的替换关系展开到物理原件。合并后的必保证据超过账本单行上限时，前台可以保留已有摘要，单独压缩后续区间。若该区间仍超限，Core 会从保留摘要之后开始检查更短的区间。无法绑定证据区间的工具回执会将其范围保留在对话中。

前台结构化摘要触及输出上限且物理用量已对账时，Core 可以再准入一次请求，生成更短的带引用摘要。两次请求分别记录用量。阈值压缩遇到临时故障时，Core 按模型窗口和实际输出额度重新计数原主请求。原请求超限时，可以采用保留必保引句和回执的部分摘要，仍需通过投影与授权检查。

对于支持发送前校验的 Pi 文本路由，Core 可以用确定性的本地令牌估算比较原始提示和替换后的提示。估算涵盖已渲染的模型契约、工具模式及序列化设置。预留额度时优先采用可用的保守传输上界。图像、文件及 Bedrock 仍需使用各自的回退机制或其他计数能力。

在固定为结构化压缩的会话中，一次 Provider 越窗为当前输入保留一次重发。重发进入待结算状态后，重启仍视为已用。后续工具结果形成新的恢复单元。后台生产器启用严格准入时，须在工具结果包封后对含模型契约的最终摘要请求执行授权计数，并核对输出预留。配置了请求字节上限的路由还须给出本地可证的传输大小上界。

按目录计价的同步、接管和后台回执使用物理请求当时冻结的费率和美元到部署 credits 的换算因子。缓存费率不同时，结算需要实际观测的输入、缓存读取、缓存写入和输出四桶 usage。缺少计价依据时，树预算预留保持待对账。后台 effect 建立前，Core 按最贵输入费率为最终授权输入报价，计入有效输出上限，并核实前台接管预留。每个结构化主请求的授权计数或适配器上界均涵盖模型契约，加上有效输出上限后须同时满足配置窗口与物理窗口。配置字节上限的路由还需提供编码后请求的字节上界。受树预算约束的主请求及按目录限价的摘要需要显式的部署换算因子 `creditsPerUsd`。主请求在物理派发前核对预留报价。恢复时，如果原写者的同步或后台预留意向没有对应物理尝试，Core 会释放该预留。

结构化会话从创建起监听 Host 回执队列。迟到的物理回执可为原 effect 补写成本行，或更正估算的 credits、美元和 token 分桶。Core 在会话成本与原树预留均持久结算后确认回执。若恢复时已有证据证明原 effect 终结前没有物理派发，Core 会释放已领取的接管预留。

## 选择引擎

按[插件管理](../guide/packages.zh-CN.md)安装并启用引擎包，再在运行时 profile 中选择已注册的 id：

```json
{ "packages": [{ "id": "@agnes-example/compaction-sliding-window", "source": "file:./examples/compaction/sliding-window" }], "providers": { "compaction": { "provider": "sliding-window" } } }
```

省略字段时选择 `default`。显式指定不存在的 id 会使 Host 启动失败，错误为 `compaction engine is not registered: <id>`。选择发生于 Host 组装时；修改后重新组装。已有 preset 控制项，包括 `compaction.enabled`、预留量与 agent 可调用设置，继续生效。

自定义循环在已接受输入的 step 边界调用 `await ctx.compaction?.run(signal)`，使用相同选定引擎。只有存在可运行引擎时该端口才出现；自定义循环自行决定调用时机。

## 试用 sliding-window

独立的 [sliding-window 示例](../../examples/compaction/sliding-window/)保留最近 N 轮、固定系统上下文，不调用模型。默认保留四轮；将插件行 config 设为 `{ "keepTurns": 2 }` 可调整。遇到对话 pin 和工具配对边界时保守地多保留上下文。被省略的事实仍在账本中，但不再进入后续模型请求。

该包提供独立构建与测试脚本，没有 workspace 导入。源码预览阶段先构建 SDK 声明，将示例复制到工作区外，再按[本地连接流程](quickstart.zh-CN.md)构建和测试。小测试提供一个被调用就抛错的模型端口。
