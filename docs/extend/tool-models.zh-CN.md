# 在工具和钩子里调用模型

[English](tool-models.md) | 简体中文

[作者工具包](README.zh-CN.md) · [后台模型调用](background-models.zh-CN.md) · [循环的旁路模型调用](../develop/plugins.zh-CN.md#循环的旁路模型调用)

已安装插件的工具和钩子可以通过 `ctx.sideCall` 调用主人配置好的模型。插件发送自己的文本，看不到 API 密钥和接口地址。调用属于正在运行该工具的会话，费用也计入这个会话。已安装插件从 Extension API 5.34.0 起可以使用。

不依赖会话的工作请用[后台模型调用](background-models.zh-CN.md)。需要模型自己使用工具时，用[插件托管会话](managed-sessions.zh-CN.md)。

## 声明

插件行要在 `package.json` 里写齐两处：

```json
{ "inject": ["tools", "self", "sideCall"], "capabilities": { "model": true } }
```

信任审核会显示“使用你配置的模型，费用记在你的账户”，主人信任插件即表示同意，首次调用时不再询问。只写一处时，`ctx.sideCall` 和 `ctx.self.sideModels` 都是 `undefined`；注入了 `sideCall` 却没有声明 `model` 的，安装检查会给出警告。插件行必须在进程内运行。

## 使用

```ts
async execute({ text }, call) {
  const models = (await ctx.self.sideModels?.list()) ?? []
  const target = models.find((m) => m.default && !m.unavailable) ?? models.find((m) => !m.unavailable)
  if (!call.sideCall || !target) return failure('No usable model is configured')
  const prepared = await call.sideCall.prepare({
    label: 'review.score',
    target: { route: target.route, model: target.model },
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    output: 'json',
    deadlineMs: 60_000,
  })
  const result = await call.sideCall.invoke(prepared, call.signal)
  if (result.status !== 'ok') return failure(result.status === 'failed' ? result.reason : result.status)
  return success(result.json)
}
```

`failure` 和 `success` 代表工具自己的结果函数。钩子用处理函数上下文里的 `ctx.sideCall`，用法相同，但时间很短：默认只有 0.2 到 3 秒，因事件而异。注册时要申请更长的时限。`turn_stopping` 和 `tool_result` 最长 15 秒，`tool_call` 最长 3.5 秒；其他事件保持默认值，对多数模型来说不够用。

```ts
ctx.hooks.register('turn_stopping', handler, { timeoutMs: 15_000 })
```

`tool_call` 失败时按拒绝处理：处理函数抛错或超时，工具就不会运行。如果没有模型的回答也应放行，请捕获错误，让调用的时限短于钩子的时限，并返回自己的决定：

```ts
ctx.hooks.register(
  'tool_call',
  async (payload, hook) => {
    try {
      return await judge(payload, hook.sideCall, { deadlineMs: 2_500 })
    } catch {
      return { allow: true }
    }
  },
  { timeoutMs: 3_500 },
)
```

`judge` 代表你自己的函数，它发起调用，并把结果变成决定。

全部选项、结果和错误见[循环的旁路模型调用](../develop/plugins.zh-CN.md#循环的旁路模型调用)，工具和钩子用的是同一个端口。

- `deadlineMs` 默认 10 秒，最长 120 秒。工具或钩子自己的时限同时生效。
- 结果里的 `finishReason: 'length'` 表示达到输出上限，回答被截断。`invalid-output` 失败会带上没能解析的原文 `text`。重放的结果没有 `finishReason`。
- 请求里只有插件传入的内容：没有对话历史，没有 AGH 系统提示，也没有工具。宿主从不重试，也不会换成别的模型。
- 调用属于准备它的那一次工具或钩子执行。执行结束时 Core 会取消它的调用，所以要等待调用完成。
- 会话的预算同样生效。预估费用超过单次请求上限，或任务树预算已经用完时，调用会被拒绝。同一步里的多次调用不会累加，所以要自己限制调用次数。设置了单次请求上限后，模型目录里没有价格的模型一律被拒绝。结果是 `refused`，原因是 `budget`。

## 主人停用插件之后

会话会固定它打开时的插件版本，所以主人停用、更新插件或撤销信任之后，旧会话里的工具仍可能运行。但模型调用会在所有会话里立即停止：进行中的调用以 `cancelled` 结束，新调用抛出 `E_CLOSED`，`detail.reason` 为 `plugin-inactive`。这时插件的钩子即使失败，也不再拦下任何操作。重新启用同一版本后，所有会话都恢复模型调用。

`detail.reason` 为 `plugin-state-unknown` 表示宿主读不到插件是否仍启用。只拒绝这一次调用，可以重试。

## 测试

`createPluginTestHost` 可以接收模型替身。与宿主一致，只有 `package.json` 写齐两处声明，插件才能拿到它们。

```js
import { createPluginTestHost, fakeSideCall } from '@agnes/host/author-testkit'

const sideCall = fakeSideCall((options) => '{"score":1}')
const host = await createPluginTestHost(plugin, {
  models: { sideCall, list: [{ route: 'gw', model: 'm1', api: 'openai-completions', default: true }] },
})
await host.invoke('score', { text: 'hello' })
console.log(sideCall.calls)
await host.dispose()
```

回复函数返回模型的文本；要测试失败时，返回完整的 `SideCallResult`。测试钩子时，自己把 `fakeSideCall(...)` 放进处理函数的上下文。替身不检查选项范围、价格和预算。
