# 无界面运行与模型回放

[English](headless.md) | 简体中文

[文档](../README.zh-CN.md) · [CLI 参考](../reference/cli.zh-CN.md) · [使用本地模型](local-model.zh-CN.md)

每次创建新会话，不启动 TUI、浏览器、Web listener 或共享 daemon：

```sh
agh run --bundle PACKAGE_ID#BUNDLE_ID --input prompt.txt --json > events.jsonl
cat prompt.txt | agh run --bundle ./bundle.json --input - --json
agh run --bundle ./bundle.json --input ./prompts --batch --json > batch.jsonl
```

`agh` 指源码构建出的 CLI，见[安装](install.zh-CN.md)。所选 profile 必须已经包含 bundle 需要的已安装、可信插件和模型路由。bundle ID 来自 Host 的已安装目录；文件路径指 JSON **BundleDocument**，与包内 `agnes.bundles` 条目的 `extends`、`profile`、`presets` 格式相同。例如只读补丁：

```json
{ "profile": { "toolPolicy": { "readOnly": true } } }
```

CLI 将临时 profile inputs 交给 Host composition 和常规验证，不保存 admin bundle selection。未知 ID、缺失依赖在会话开始前失败，不自动安装插件。不支持 bundle composition 的 Host 会拒绝 `--bundle`。

可选参数为 `--profile`、`--preset`、`--permission LEVEL`（`read-only`、`workspace-write`、`full-access` 或 `default`，见[权限与预设](security.zh-CN.md#permissions-and-presets)）、`--loop ID@VERSION`、`--model primary=ROUTE/MODEL`、`--cwd`，均放在 `run` 后。输入为 UTF-8 文本，最大 4 MiB；bundle JSON 最大 1 MiB。`--batch` 按文件名顺序处理目录第一层普通文件，每个文件一个会话，不递归、不跟随符号链接。每条记录带输入路径，可按 input 和 runId 分组。符合完全访问条件的权限请求会自动获准并记录。无界面客户端会拒绝送达它的权限请求。

退出码：completed 为 0，错误或事件未完整排空为 1，用法/启动失败为 2，parked 为 3，blocked/budget 为 4，max steps 为 5，SIGINT/SIGTERM/SIGHUP 分别为 130/143/129。batch 在单项失败后继续，返回首个非零状态。信号取消当前 prompt 并停止后续输入，关闭宽限期为五秒。每次 `agh -p` 运行都会保存一个新会话；基准测试或批量循环之后用不到这些会话时，加上 `--ephemeral`，运行就不会留下会话。

在 `json` 和 `stream-json` 模式下，CLI 只确定一条 `agnes-cli-result/v1` 终态。CLI 在确定终态前处理信号时，会将原因设为 `aborted`，退出码取该信号对应的值。此后到达的信号保留已确定的结果和退出码。启动期间会话 ID 可能为空。

在 `stream-json` 模式下，观察中断时，每个已观察到且仍在等待结果的工具调用都会收到一条 `agnes-cli-interruption/v1` 回执。其 `event.type` 为 `tool/result`，`sourceEventSeqs` 指向原调用。这条回执描述 CLI 的观察状态，远端操作可能已经生效。终态结果跟在回执之后。即使尚未收到新事件，`lastSeq` 也会包含 attach 时服务端确认的游标。因信号退出时，CLI 会在输出送达后同步已重定向的常规文件。收到第二个信号或关闭宽限期结束后，所有待写帧共用 250 毫秒。到期时输出可能不完整，CLI 会尽可能在 stderr 报告。

定时任务与 Webhook 会话沿用有效权限级别。完全访问的权限请求自动允许并记录证据，不转交人工审批；其他权限级别继续遵循无人值守的交接或拒绝设置。明确选择的计划／只读模式保持原有行为。

默认情况下，`agh -p` 新建独立会话。用 `agh -p --session ID "提示"` 或 `--resume ID` 复用指定会话，用 `--continue` 延续上一会话。本地所有者可以在恢复未加载的空闲会话时传入 `--permission read-only`，为当前一轮降权。daemon 记录实际权限，并在本轮结束时释放会话。带权限恢复返回的 SDK 句柄只能在当前连接提交一次提示，等待 60 秒未使用即过期。下一轮需要重新加载句柄。中断的任务先在原降权限制下取消，随后普通恢复沿用会话的初始权限。会话忙、权限升级或 daemon、沙箱不支持时，命令会在发送提示前报错退出。

## 无人值守的轮次

打印模式达到墙钟超时时返回退出码 124。每次 `agh -p` 都会显式请求 `unattendedApproval: 'refuse'`。Core 先应用符合条件的完全访问自动答复，再立即拒绝其余由 Core 发起的工具审批和领域决策（包括对外检查点），即使配置已启用 `limits."approval.park"` 也是如此。被拒绝的工具调用会向模型返回 `UNATTENDED_APPROVAL_REFUSED`，轮次可以继续。父轮次预约的子会话即使在父轮次结束或崩溃恢复后启动，也继承该策略。

SDK 调用方可在 `runHeadless` 中显式请求相同策略。请求无人值守拒绝或服务端硬超时时，SDK 会在每次提交前核对当前连接声明的能力。转发客户端可以按值复制提示选项和引用数组。守护进程缺少相应能力时，SDK 会在轮次开始前报告兼容性错误。

`agh run`、默认配置下的 `runHeadless` 和 `agh -p`（任何 `--mode`）把提示作为无人值守提示发送（SDK 中为 `session.prompt(input, { unattended: true })`）：运行结束前没有人能回答问题。由该提示开启的轮次不向模型提供需要有人在场、会等待或面向在场用户的工具（`ToolMeta.requiresUser`）：`ask_user_question` 以及界面工具 `ui_render`、`ui_update`、`ui_close`、`ui_guide` 不出现在该轮的工具 schema 和发现结果中，对它们的调用按未知工具拒绝。

SDK 调用方可向 `runHeadless` 传入 `onClarification({ questions, context }, signal)` 回调。回调返回以问题 ID 为键的对象，值为字符串，多选题为字符串数组。该轮向模型提供内置 `ask_user_question`。会话记录提问和通过校验的回答，然后工具将回答交回模型。权限请求继续按无人值守策略处理。

默认情况下，`runHeadless` 发送 `unattended: true`，并注册处理器拒绝送达它的权限请求。对于仍然无人回答的审批，Core 默认拒绝。启用 `limits."approval.park"` 会关闭这项兜底策略，未获答复的审批可以挂起，等待稍后处理（退出码 3）。插件自行发起的 `business.confirm` 在完全访问无法提供符合响应 schema 的签名时，也遵循这项兜底策略。启用挂起后，这类确认会保持待处理状态。

应用向会话追加的输入也可以这样声明：SDK 中为 `session.steer(input, { unattended: true })` 和 `session.followUp(input, { unattended: true })`，守护进程方法为 `_agnes/v1/submit`（kind 为 `steer` 或 `followUp`）并带 `unattended: true`。Superagent 发给其会话的每条输入都这样声明。轮次是否无人值守由开启该轮次的输入决定：开启新轮次的后续输入使该轮次无人值守，而插入正在运行轮次的 steer 不改变该轮次开启时的值守状态。这类轮次同样遵循上述兜底策略：无人回答的审批或决策（例如崩溃中断的调用是否已执行）会被拒绝并交回模型，除非启用了 `limits."approval.park"`。

目标或范围不明确、缺少必要的收件人信息、凭据或审批时，无人值守的上下文说明要求模型只做安全的只读检查。如果任务涉及未经明确授权的外部操作或不可逆操作，也同样处理。缺少必要的工具时，模型会停止执行。最终回复会逐项列出需要确认的具体选项、假定的范围和缺少的前提条件。

对于目标明确、可独立完成且改动可撤销的任务，模型会按说明完成工作、验证结果，并在最终回复中说明已执行的操作和所作的假设。例如，如果你要求在指定目录下新建一份摘要，并允许模型自选尚未使用的文件名，它就可以自行命名并新建文件，避免覆盖已有文件。

值守状态只适用于当前提示。在 TUI 或 Web 中恢复交互轮次时，面向在场用户的工具会重新可用。Core 拒绝核实结果未知的调用时，模型会收到结果未知的说明，轮次继续执行，不会重放该调用。超出本轮额度预算的请求被拒绝后，轮次以 `budget` 结束（退出码 4）。插件也可以通过 `before_step` hook 挂起轮次。

这类轮次委派出去的工作同样如此：从无人值守轮次开启的子智能体或子会话（无论通过子智能体工具、工作流还是角色委派）也是无人值守的，同样不能向人提问。从有人值守轮次开启的子会话仍保留全部工具，与以前一致。

这类轮次启动的后台任务会在回答之后继续运行，也没有人去停止它们。因此，轮次即将结束而它启动的任务（`shell` 任务和终端）仍在运行时，模型会看到每个任务的 ID 和命令，每个只列一次，然后才能结束：用 `job_kill` 停掉任务不需要的，保留任务要求继续运行的（例如服务器）。不会自动停止任何任务，因为从任务本身看不出它是否属于这类服务。这样列出过的任务在会话关闭时会被放手而不是停止，因此模型保留的任务在 `agh -p` 退出后继续运行；之后的输出不再捕获。列出之后才启动的任务在关闭时仍会停止。放手需要本地 POSIX 非 PTY 进程：PTY/终端、Windows 以及不支持放手的沙箱提供方，在关闭时仍像以前一样停止列出过的任务。插件 hook 通过 `HookContext.unattended` 获得同一事实；例如内置浏览器在无人值守轮次中不再重复“失败”或“已关闭”的提示，因为那里没有人能重新启用它。

无人值守策略为 **直接拒绝**（`--unattended refuse`）的计划任务或 Webhook 触发器表示不会有人回答，因此它们的轮次同样按无人值守处理。默认的 **转人工并通知** 下，owner 可以稍后在 Web 或已绑定频道中回答，这些轮次保持有人值守，保留 `ask_user_question` 和界面工具。

使用 daemon 会话时，`agh -p --keep-background-jobs` 在输出终态前请求 detach。若 daemon 拒绝或在一秒内没有确认，CLI 将诊断写入 stderr。终态记录和进程退出码都取自本轮执行结果。

## 回合上限

提示词自带上限时，模型会通过一条上下文说明得知这一回合的上限，以便安排在上限内完成。提示词可带的上限包括：墙钟时间上限（`agh -p --timeout`、`session.prompt(input, { timeLimitMs })`）、步数上限（`--max-turns`、`maxSteps`）和额度上限（`--max-budget`、`creditLimit`）；只要设了其中一项，说明里就列出生效的步数上限，其中包括 preset 的 `budget.max_steps`。回合的第一次请求列出所有已设置的上限，截止时间以 UTC 时间给出。最接近用尽的那项上限用掉约 50%、75%、90% 时，这条说明各更新一次，写明该上限还剩多少，并依次要求先把核心需求做出来并验证、然后收尾、最后用简短总结结束。开头的说明和前两条阈值说明还会写明：提前结束是预期结果，一旦所要的结果可用且其检查通过，模型就结束这一回合；上限中剩余的部分是天花板，不是用来做额外信心检查、更大范围测试或请求未要求的打磨的预算。开头的说明还写明：从未运行过的结果不算通过检查，模型在结束前要把它运行一次。有时限的回合用掉至少一半时间且剩余不超过 60 秒时，每次请求还附一条简短的 `[turn time]` 说明，给出组装该请求时实测的时间：上限已用多少、还剩多少（精确到 10 秒），并说明这个数字取代之前的任何时间数字，模型不应凭自己的估算断定时间已到。由于它是请求中最新的一条消息，这条说明放在 `<system-reminder>` 块中，标明是运行框架的上下文、不是用户发来的消息，这样模型不会把它当作用户的最新一轮来回应。这条说明全文随每次请求写入独立的 `x/core/turn-time` 事件。它不进入对话历史，后续请求不会积累过时的数字。模型适配器会把提示词缓存断点放在这条说明之前的对话上，缓存的前缀保持不变。恢复的回合从账本读回截止时间，在下一次请求时据此重新测量。之后没有时间上限的回合不带这条说明。这类回合中的前台 `shell` 命令以及 `job_output` 的等待也会在截止前结束（见[默认工具](../reference/default-tools.zh-CN.md)）。触发条件只看时间、步数和额度。上限说明是实时上下文说明：系统提示及其缓存不变；恢复的回合从账本（`x/core/turn-time-limit`、`x/core/turn-step-cap`）重建上限，不会重复已经发过的说明。提示词没有设置任何上述上限的回合（例如普通的交互回合）不会收到说明（仅有 preset 的步数上限不会触发说明），之后这样的回合会注明先前那条已不再适用。对于 `agh -p --timeout`，Core 会在截止时取消回合并记录 `aborted` 和 `TIMEOUT`。普通限时回合在步间到期时可发一次禁用工具的收尾请求。`agh -p --max-turns` 用完步数后可额外发一次禁用工具的总结请求，照常计费，退出码仍为 5。这些 Core 说明使用英文；其中凡是要求模型去做或去写什么的（上限说明、时间说明、进度检查、无人值守说明和子会话回执说明），末尾都带一行写明本回合提示词所用语言的话，例如 `The user writes in English; keep working and replying in English.`，这样模型回应说明时不会改换工作语言。语言只按提示词的文字书写系统判断（中文、日文、韩文或英文，代码部分不计）；提示词为空、混合多种语言或使用其他语言时，这一行是 `Keep working and replying in the language the user and the task use.`。

使用内置提示词无人值守运行 `minimal-code` 时，已有的时间提醒会引导交付。时间用到 50% 时，提醒模型为要求交付的文件保存可运行版本。用到 75% 时，提醒模型给后续修改留足验证时间。用到 90% 时，提醒模型保留最后一个已验证的结果，说明尚未满足的要求。提醒会写入会话记录，不额外发起请求，不改变期限，也不会自动保存或恢复文件。步数和费用提醒的措辞保持不变。

当模型触及输出上限，由 Core 发起续写时，`agh -p` 会先拼接可见的答复文本，再打印、写入 `--output-file` 或验证 `--output-schema`。

### 进度检查

进度检查默认关闭。preset 用 `loop: { progress_check_steps: N }` 打开（N 为正整数；省略或为 0 即关闭）。打开后，无人值守或带提示词上限（时间、步数或额度）的回合会不时被要求复盘进度，让原地打转的模型察觉到这一点。模型在下一步行动前收到一条 `[progress check]` 说明，要求写三行简短内容：证明请求已完成的检查是什么、现在是否通过；自上次检查以来这项结果有什么变化；以及决定 FINISH（结束）、CONTINUE（继续，并写出下一个具体步骤）或 SWITCH（换成更直接的做法）并说明理由。每 N 个模型步检查一次；在距上次检查至少三步之后，若官方写入工具已新建 8 个文件、连续 5 个工具结果失败，或 loop-hygiene 的步级检查发现同一改动反复进行、或回复没有带来新结果，则会提前检查；这类回合中的步级检查会读取本回合最近几步。触发条件只看账本中的事实，不看模型的措辞。检查既不会结束回合，也不会拦截工具调用。时间上限说明进入收尾阶段后不再发出检查；恢复的回合会在账本中找到已发过的检查，不会重复发送。普通交互回合不会收到检查。

### 核对无界面运行日志

新会话使用 `--mode stream-json` 时，开头事件包含预设，以及可用的构建提交、运行平台和模型设置。循环采样和请求钩子执行后，交给模型提供方的推理档位与预设不同时会写入 `x/core/request-thinking`。外部代理可能另行调整。系统提示词原文保存在私有请求快照中。日志的 `request/header.prompt_prefix_hash` 对应 `turn`、一个 LF 和原始系统文本，包含所有空白。

`x/core/summary-bridge` 记录摘要后的衔接语，`x/core/closing-request` 记录收尾文本，`x/core/tool-image-label` 记录工具图片标签。适配器添加的图片标题可见于 `request/sent` 的 `wireText`。这些审计事件不作为新用户指令。工具数据仍不可信。

`minimal-code` 把 `model.background_requests` 设为 `off`，跳过回合结束后的标题生成和下一句建议。其他预设不配置该字段时保持原有行为。

## SDK

使用公开的 `@agnes/sdk` helper，连接到经 Host 组装的 profile/bundle。调用方负责启动 client、workspace admission 和 `client.close()`；helper 负责新会话、订阅、权限拒绝和 detach。

```ts
import { runHeadless } from '@agnes/sdk'

await client.workspace.add(cwd)
try {
  const result = await runHeadless(client, {
    cwd,
    input: '解释结果。',
    signal: controller.signal,
    write: async (record) => output.write(JSON.stringify(record) + '\n'),
  })
  if (result.reason !== 'completed' || !result.eventsComplete) throw new Error('run failed')
} finally {
  await client.close()
}
```

`write` 按流顺序等待；应返回一个在 sink 接受记录后才完成的 Promise。写入失败会取消 turn 并使 run reject。`preset`、`permission`、`loop`、`model`、`runId` 可选。`drainMs` 默认 1000；prompt RPC 完成后，终止 ledger 通知若在该时间内未抵达，result 会标明 `eventsComplete: false`。

## JSONL schema v1

公开 TypeScript 合同为 [`HeadlessRecord`](../../packages/sdk/src/headless.ts)。会话记录都有 `schemaVersion: 1`、`runId`、`sessionId`，以及下列 type：

| Type | Payload |
| --- | --- |
| `start` | 新会话身份 |
| `event` | `event` 为原始持久化 `LedgerEvent`，含 seq、ts、type、data、可选 lane 与 SDK `_meta`；payload 遵循现有 session-v1 协议 |
| `turn-metrics` | `metrics` 含 turn、lane（string 或 null）、reason、durationMs（number 或 null）、toolCalls、tokens（object 或 null）、usageRecords |
| `result` | reason、lastSeq、eventsComplete、可选 error；reason 为协议的 turn-end reason 或 failed |

CLI 额外添加 `input`。SDK 尚未生成会话 result 时的单项失败会输出 `error` 行，含 schemaVersion、runId、input、error，不伪造 sessionId。命令级启动/用法错误输出到 stderr，并以非零码退出。

指标覆盖各 lane 已观察到的 `turn/start` 至 `turn/end`。耗时为 ledger 时间戳之差，最小为零，不代表 adapter 原始回放耗时。toolCalls 计数 `tool/call` 行。tokens 累加同一 lane/turn 中非 adjustment 的 `cost/ledger`，包括 inference、compaction；字段为 input、output、cacheRead、cacheWrite、reasoning。usageRecords 表示纳入统计的行数；没有 usage 时 tokens 为 null。turn 结束后的延迟/后台行仍在 event stream 中，不回填指标。子会话成本见原始 `subagent/cost` 行，不自动汇总。文本 preview 非持久化事件，不包含在此流中。

CLI 按顺序写出标准输出帧。如果标准输出连续 10 秒没有写入进展，命令会以错误状态退出。回合超时或收到信号时，CLI 会给待写数据短暂的宽限期，并保留超时或信号对应的退出码。如果标准错误仍可写入，CLI 会报告输出不完整。退出时两个输出流共用一个等待期限，即使它们指向同一管道。

Linux 管道和 FIFO 输出需要当前运行时自带的原生模块。如果 CLI 提示模块缺失或过旧，请更新运行时或重新构建 `@agnes/system-node` 后再试。

## 录制、回放与教学

可选 [`@agnes/model-adapters`](../../packages/model-adapters/README.zh-CN.md) 插件用 `defineModelAdapter` 注册 local-openai、replay、scripted。录制位于模型 adapter 边界，保留 text/thinking delta、工具调用、媒体、usage 和终止事件，不从 UI preview 重建回复。

包装已有 adapter 实例：

```ts
import { recordModelResponses } from '@agnes/model-adapters'
const recording = await recordModelResponses(instance, '/absolute/responses.jsonl')
// 用 recording 替代 instance；结束时 await recording.dispose()。
```

本地兼容路由也可配置 `compat.recordFile`，见[本地模型](local-model.zh-CN.md)。文件以独占方式创建，权限为 0600，不覆盖已有文件。JSONL 行含 schemaVersion: 1、sessionKey、调用 index、request、原始 adapter events、complete。提示词和模型内容可能敏感；不录制 adapter 凭证或鉴权 header。中断调用记录 complete: false，回放会拒绝。读取上限 64 MiB。

模型路由选择 `api: replay`，配置 `compat: { file: /absolute/responses.jsonl }`，保留模型容量和工具声明。默认 `match: strict` 比较 kind、slot、system、messages、tools、sampling，忽略 route/model ID、session ID、派生 hash。显式 `match: sequence` 将相同回复用于修改后的 loop/compaction 提示词；这是固定回复条件下的策略比较，不表示真实模型会对新上下文给出相同回复。耗尽、不匹配、并发调用返回不可重试模型错误，不回退到真实模型，不模拟原始延迟。回放复现模型回复；工具和其他 effect 仍按正常后端策略执行。比较完整会话时，需要受控 workspace 和这些 effect 的 fixture。

一份 transcript 只含一个模型路由。每个新会话从第零条回复开始；文件含多个会话时设置 compat.recordedSession。同一路由的辅助调用也占用调用顺序；其他路由需要独立录制。

教学时使用 `api: scripted`，compat.file 指向：

```json
{
  "schemaVersion": 1,
  "replies": [[
    { "type": "text_delta", "delta": "Hello, class." },
    { "type": "usage", "tokens": { "input": 1, "output": 3, "cacheRead": 0, "cacheWrite": 0 }, "creditSource": "estimated" },
    { "type": "done", "reason": "stop" }
  ]]
}
```

课程作者显式填写 usage，并标为 estimated。成功回复需要一个 usage 和一个终止 done；错误可以用 error 结束。该 adapter 属于 runtime 包，不导入 testkit。

以临时权限恢复单轮会话时，客户端会收到一次性收据。调用 `_agnes/v1/session.promptWithPermission` 时，通过 `_meta["ai.agnes.harness"].permissionReceipt` 传入收据。SDK 句柄可以取消正在执行的这一轮。该轮结束、收据过期或连接重建后，客户端需要重新申请。
