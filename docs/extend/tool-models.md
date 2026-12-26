# Model calls from tools and hooks

English | [简体中文](tool-models.zh-CN.md)

[Author kit](README.md) · [Background model calls](background-models.md) · [Side model calls from a loop](../develop/plugins.md#side-model-calls-from-a-loop)

A tool or hook of an installed plugin can call the models the owner configured, through `ctx.sideCall`. The plugin sends its own text and never sees an API key or an endpoint. The call belongs to the conversation that runs the tool, and its cost is part of that conversation. Installed plugins can use it since Extension API 5.34.0.

For work without an open conversation, use [background model calls](background-models.md). To let the model work with tools of its own, use a [plugin-managed session](managed-sessions.md).

## Declare it

The plugin row needs both halves in `package.json`:

```json
{ "inject": ["tools", "self", "sideCall"], "capabilities": { "model": true } }
```

Trust review shows "Uses your configured models; the cost goes to your account", and trusting the plugin is the owner's consent. The first call does not ask again. With only one half, `ctx.sideCall` and `ctx.self.sideModels` are `undefined`; the install check warns about a row that injects `sideCall` without declaring `model`. The row must run in process.

## Use it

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

`failure` and `success` stand for the tool's own result helpers. A hook uses `ctx.sideCall` of its handler context in the same way, but has little time: by default 0.2 to 3 seconds, depending on the event. Ask for more when you register it. The limit is 15 seconds for `turn_stopping` and `tool_result` and 3.5 seconds for `tool_call`; other events keep their default, too short for most models.

```ts
ctx.hooks.register('turn_stopping', handler, { timeoutMs: 15_000 })
```

`tool_call` fails closed: when its handler throws or runs out of time, the tool does not run. If the tool should run without the model's answer, catch the error, give the call a shorter deadline than the hook has, and return a decision of your own:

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

`judge` stands for your own function that makes the call and turns its result into a decision.

[Side model calls from a loop](../develop/plugins.md#side-model-calls-from-a-loop) describes every option, result and error; tools and hooks use the same port.

- `deadlineMs` is 10 seconds by default and 120 seconds at most. The tool's or hook's own time limit applies as well.
- `finishReason: 'length'` on a result means the output limit cut the answer off. An `invalid-output` failure carries the unparsed `text`. A replayed result has no `finishReason`.
- The request holds only what the plugin passes: no conversation history, no AGH system prompt, no tools. The Host never retries and never switches to another model.
- A call belongs to the tool or hook invocation that prepared it. When the invocation ends, Core cancels its calls. Await them.
- The conversation's budget applies. A call is refused when its estimate is above the per-request cap, or when a tree budget has no room left. The calls of one step are not added up, so limit how many you start. Once a per-request cap is set, a model without a catalog price is always refused. The result is `refused` with reason `budget`.

## When the owner withdraws the plugin

A conversation keeps the plugin version it opened with, so its tools may still run after the owner disables or updates the plugin or withdraws its trust. Model calls stop at once in every conversation: running calls end as `cancelled`, and new ones throw `E_CLOSED` with `detail.reason` `plugin-inactive`. A hook of such a plugin that fails no longer blocks anything. Enabling the same version again restores model calls in every conversation.

`detail.reason` `plugin-state-unknown` means the Host could not read whether the plugin is still enabled. Only that call is refused; try again.

## Test it

`createPluginTestHost` takes stand-ins for the owner's models. As in the Host, the plugin gets them only when its `package.json` declares both halves.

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

The reply function returns the model's text, or a whole `SideCallResult` to test a failure. For a hook, pass `fakeSideCall(...)` in the handler context yourself. The fake checks no option ranges, prices or budgets.
