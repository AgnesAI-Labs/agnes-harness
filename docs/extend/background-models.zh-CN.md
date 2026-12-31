# 后台模型调用

[English](background-models.md) | 简体中文

[插件作者工具包](README.zh-CN.md) · [插件流与受管理服务](transports.zh-CN.md) · [插件托管会话](managed-sessions.zh-CN.md)

profile 级、进程内的托管服务可以调用主人配置好的模型，不需要打开任何会话。插件发送自己的文本，拿回回答。它看不到 API key 和接口地址，费用记在主人的账户上。Extension API 5.33.0 新增。

由插件自己编排的工作用这个接口：发什么、怎么读回答、下一步做什么，都由插件决定。需要模型使用 AGH 自带的工具、权限和审批时，改用[插件托管会话](managed-sessions.zh-CN.md)。工具和钩子用[它们自己的端口](tool-models.zh-CN.md)。

## 声明

在插件行的 `capabilities` 里写 `model: true`。

```json
{ "capabilities": { "model": true, "managedServices": [{ "id": "engine", "scope": "profile", "artifact": { "kind": "in-process" }, "...": "..." }] } }
```

信任审核会显示「使用你配置的模型，费用记在你的账户」。能力哈希包含这一项，所以给已安装的插件加上它之后，需要重新信任。没有声明时，`init.models` 的每次调用都以 `CAPABILITY_DENIED` 拒绝。

## 使用

`start(init)` 会收到 `init.models`，类型是 [ProfileModelsPort](../../packages/extension-api/src/profile-models.ts)。

```ts
const models = await init.models.list()
const model = models.find((m) => m.default && !m.unavailable) ?? models.find((m) => !m.unavailable)
if (!model) throw new Error('No usable model is configured')

const result = await init.models.invoke(
  {
    label: 'report.summarize',
    target: { route: model.route, model: model.model },
    system: 'Answer in one paragraph.',
    messages: [{ role: 'user', content: [{ type: 'text', text: source }] }],
    sampling: { maxTokens: 4000 },
  },
  controller.signal,
)
if (result.status === 'ok') {
  if (result.finishReason === 'length') console.log('The answer was cut off')
  console.log(result.text, result.usage.tokens)
}
```

`list()` 返回当前配置的模型。每一项有 `route`、`model`、`api`；已知时还有 `contextWindow`、`maxOutputTokens`，新会话默认使用的模型带 `default: true`，没有 key 的路由带 `unavailable: 'no-credential'`。模型设置改动后，下一次调用就会用上，服务不需要重启。

`invoke(options, signal)` 发送一次请求。

- 请求里只有插件传入的内容：没有会话历史，没有 AGH 的系统提示词，也没有工具。多轮工作由插件自己保存消息，并在下一次一起发送。
- `target` 必须是 `list()` 里的一项，不会回退到别的模型。
- `output: 'json'` 会解析回答。整段回答必须是 JSON；前后有其他文字（包括 Markdown 代码围栏）时以 `invalid-output` 失败。
- `label` 说明用途，例如 `report.summarize`。
- 中止 `signal` 即可取消。调用立即结束；服务商已经用掉的 token 仍然计入。
- 宿主从不重试。`retryable` 为 true 时由插件自己重试；带有 `retryAfterMs` 时先等待这段时间。服务商要求等待较久时，该插件对同一模型的其他调用不会发出，以 `RATE_LIMIT` 结束，并带上剩余时间。
- 没有必要时不要传 `sampling.maxTokens`。有些线路（目前是 Amazon Bedrock）会拒绝带它的调用。

## 读取结果

| `status` | 含义 |
| --- | --- |
| `ok` | 有 `text`；JSON 输出还有 `json`。`finishReason: 'length'` 表示回答被输出上限截断。 |
| `failed` | `reason` 是 `adapter-error`、`deadline`、`cancelled` 或 `invalid-output`。`dispatch: 'not-sent'` 表示没有发出任何内容，也没有费用。`invalid-output` 时，`text` 是无法解析的原文，`finishReason` 说明它是否被截断。 |
| `refused` | `usage-unrecorded`：宿主写不了用量记录，所以没有发送。 |

`usage.tokens` 包含输入、输出、缓存读取和缓存写入的 token。服务商没有报告时（例如取消之后）是估算值；被服务商拒绝的请求记 0。`usage.unpriced: true` 表示价格未知；这时 `credits` 是 0，不代表免费。

选项超出范围时，在发送之前抛出 `E_ENVELOPE`，原因在 `detail.reason`；目标不存在时抛出 `E_MODEL_UNKNOWN`。插件被停用、更新或不再受信任之后，调用抛出 `CAPABILITY_DENIED`，正在进行的调用会被取消。

## 限制

| 限制 | 值 | 来源 |
| --- | --- | --- |
| 同时进行的调用 | 每个插件 16 个；更多的调用排队等待，不会被拒绝 | 一个会话可同时运行的子代理数 |
| 没有输出的时间 | 首次输出 300 秒，之后两次输出之间 600 秒 | 会话的超时规则 |
| 单次调用最长 | 30 分钟，不含排队时间 | 会话里一次模型输出的最长时间 |
| `deadlineMs` | 可选，100 到 1,800,000；包含排队时间 | 由插件自己定 |
| `system`、`payload`、回答 | 各 1 MiB | 会话内附加调用的限制 |
| 输出 token | 你传的 `sampling.maxTokens`，不超过 `maxOutputTokens`；不传时用 AGH 对该模型的默认值 | 模型 |

输入长度由模型的 `contextWindow` 决定。宿主不会截断你的文本；服务商拒绝时，调用以 `adapter-error` 结束。

## 主人能看到什么

插件详情页显示**后台模型用量（近 30 天）**，按模型列出调用次数、token、费用，以及有多少次费用未知。这些调用不属于任何会话，所以会话里看不到它们。进程在调用途中退出时，这次调用仍然计一次，输入为估算值，费用为未知。

后台调用没有单独的预算。请在插件里自行限制启动的工作量。
