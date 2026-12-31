# Background model calls

English | [简体中文](background-models.zh-CN.md)

[Author kit](README.md) · [Streams and managed services](transports.md) · [Plugin-managed sessions](managed-sessions.md)

A profile-scoped, in-process managed service can call the models the owner configured, with no session open. The plugin sends its own text and gets the answer back. It never sees an API key or an endpoint, and the cost goes to the owner's account. Added in Extension API 5.33.0.

Use this port when the plugin runs the work itself: it decides what to send, reads the answer and decides what comes next. Use a [plugin-managed session](managed-sessions.md) when the model should work with AGH's own tools, permissions and approvals. Tools and hooks have [their own port](tool-models.md).

## Declare it

Set `model: true` in the plugin row's `capabilities`.

```json
{ "capabilities": { "model": true, "managedServices": [{ "id": "engine", "scope": "profile", "artifact": { "kind": "in-process" }, "...": "..." }] } }
```

Trust review shows it as "Uses your configured models; the cost goes to your account". The capability hash covers the flag, so adding it to an installed plugin requires a new trust decision. Without the flag, every call on `init.models` is refused with `CAPABILITY_DENIED`.

## Use it

`start(init)` receives `init.models`, a [ProfileModelsPort](../../packages/extension-api/src/profile-models.ts).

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

`list()` returns the models configured now. An entry has `route`, `model` and `api`, and where known `contextWindow`, `maxOutputTokens`, `default: true` for the model a new conversation uses, and `unavailable: 'no-credential'` for a route without a key. A change to the model settings reaches the next call; the service does not restart.

`invoke(options, signal)` sends one request.

- The request holds only what the plugin passes: no conversation history, no AGH system prompt, no tools. For work in several rounds, the plugin keeps the messages and sends them again.
- `target` must name an entry of `list()`. There is no fallback to another model.
- `output: 'json'` parses the answer. The whole answer must be JSON; text around it, a Markdown code fence included, fails with `invalid-output`.
- `label` names the purpose, for example `report.summarize`.
- Abort `signal` to cancel. The call ends at once; tokens the provider already used still count.
- The Host never retries. Retry from the plugin when `retryable` is true, after `retryAfterMs` when it is present. When a provider asks for a longer wait, the plugin's other calls to that model end unsent with `RATE_LIMIT` and the time left.
- Leave `sampling.maxTokens` out unless you need it. Some routes, Amazon Bedrock today, refuse a call that sets it.

## Read the result

| `status` | Meaning |
| --- | --- |
| `ok` | `text`, and `json` for JSON output. `finishReason: 'length'` means the output limit cut the answer off. |
| `failed` | `reason` is `adapter-error`, `deadline`, `cancelled` or `invalid-output`. `dispatch: 'not-sent'` means nothing left the machine and nothing was charged. For `invalid-output`, `text` holds the answer that did not parse, and `finishReason` tells whether it was cut off. |
| `refused` | `usage-unrecorded`: the Host could not write its usage record, so it sent nothing. |

`usage.tokens` holds input, output, cache read and cache write tokens. When the provider reported none, for example after a cancel, they are an estimate; a request the provider rejected counts 0. `usage.unpriced: true` means the price is unknown; `credits` is then 0 and does not mean the call was free.

An option out of range is thrown before anything is sent, as `E_ENVELOPE` with `detail.reason`, and an unknown target as `E_MODEL_UNKNOWN`. After the plugin is disabled, updated or no longer trusted, calls throw `CAPABILITY_DENIED` and running calls are cancelled.

## Limits

| Limit | Value | Where it comes from |
| --- | --- | --- |
| Calls running at once | 16 for each plugin; more calls wait for a slot, none is refused | the number of child agents one conversation may run |
| Time without any output | 300 seconds to the first output, then 600 seconds between outputs | the timeouts of a conversation |
| Longest call | 30 minutes, not counting the wait for a slot | the longest model stream of a conversation |
| `deadlineMs` | optional, 100 to 1,800,000; counts the wait for a slot | your own deadline |
| `system`, `payload`, answer | 1 MiB each | the limits of session side calls |
| Output tokens | your `sampling.maxTokens`, at most `maxOutputTokens`; without it the default AGH has for the model | the model |

Input length is limited by the model's `contextWindow`. The Host does not cut your text; a provider that refuses it ends the call with `adapter-error`.

## What the owner sees

The plugin's detail page shows **Background model usage, last 30 days** by model: calls, tokens, cost, and how many calls have an unknown cost. These calls belong to no conversation, so no conversation shows them. If the process stops during a call, that call still counts once, with an estimated input and an unknown cost.

There is no separate budget for background calls. Keep the plugin's own limit on how much work it starts.
