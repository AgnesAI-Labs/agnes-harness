# Compaction engines

English | [简体中文](compaction-engines.zh-CN.md)

[Author kit](README.md) · [Testing](testing.md) · [Plugin management](../guide/packages.md)

An engine chooses when to compact and how to replace older conversation context. The default engine preserves AGH's existing summary planner, warm-cache deferral, overflow recovery, summary retries, usage accounting and elision fallback. Fixed system sections remain outside every replacement range.

## Register an engine

Implement [CompactionEngine](../../packages/extension-api/src/compaction-engine.ts) through public package exports. Its `create()` returns an instance with `shouldCompact(budget)` and asynchronous `compact(input, { signal, model })`. Register it from an ordinary Cordis plugin that injects `providers`:

```ts
import { compactionKind, type ProviderPluginContext } from '@agnes/extension-api'
import { defineAgnesPlugin, type Context } from '@agnes/plugin-runtime'

export const main = defineAgnesPlugin({
  apply(ctx: Context & ProviderPluginContext) {
    ctx.providers.register(compactionKind, engine)
  },
})
```

Here `engine` is your implementation. Declare `main` and its `providers` injection once, in `package.json`'s `agnes.plugins` entry (`inject`); the export carries no list of its own. Registrations belong to the plugin fiber; duplicate ids are refused, unloading removes catalog entries and aborts pending engine operations. Bind other resources to the plugin's effects. `catalog()` exposes id, version and source package; Host also exposes `Assembled.compactionEngineCatalog()`.

`input.conversation` contains the visible nodes, turn numbers, pin flags, estimated tokens and event payloads. Masked ledger rows are excluded. `input.system` is the fixed system text; it cannot be replaced. The budget includes the live reserve and retained-token target. `input.beforeCompact` preserves the existing planner vocabulary, including the trigger reason and manual instructions.

Return `null` when no safe reduction exists, `{ kind: 'replacement', range: [startSeq, endSeq], text, mode: 'summary' | 'elision' }` for a completed replacement, or `{ kind: 'plan', plan }` to use Core's existing summary executor. The `before_compact` hook still takes precedence over an engine for that attempt.

Core refuses ranges that cross pins, split tool calls/results, remove the entire conversation, or produce text that is not smaller than the replaced span. It commits the replacement and compaction events together, retaining original ledger rows and the existing fork projection behavior. Pass cancellation signals to asynchronous work and check cancellation before returning.

For your own summary policy, call `model.summarize({ range, system, instruction, maxTokens }, optionalSignal)`. Core derives the safe summary request, uses the session's compaction model slot, checks its window, reserves tree budget, retries a reasoning cutoff once and records actual usage even when the engine later refuses a replacement. Errors and cancellation propagate to the compaction failure path. Returning a plan additionally uses the default executor's classified failure/backoff and elision policy.

Sessions pinned to structured asynchronous compaction can run a compatible engine on an isolated summary route. Core counts the final request after encoding tool calls and results as quoted data. A failed admission creates no paid intent. Adoption rechecks the same request authorization and the current primary window, including permission changes and the tools offered to the model.

## Structured summaries

Core compares complete primary requests before and after replacement on the same `modelSnapshot`. For an authorized count probe containing one assistant message, the route can return `CountResult.contentTokens`. Its `input` count measures the rendered message blocks with the route’s normalization and block boundaries. Its `output` count measures the text as generated output. Core uses the primary route for protected quotes, envelopes, coverage and visible references. It uses the compaction route for the shortest acceptable cited answer and the proposed answer. A missing scoped count or snapshot keeps the original range.

The foreground loads matching skills once per turn. Projection and inference reuse the skill result and resolved discovery contributions. Effectful request hooks or uncommitted untrusted context require foreground assembly. A background physical permit covers the final side-call request and the current authorized tail, tools and window. The replacement companion records the primary projection, and the first primary transport requires a count of its final request, including any tree-budget output adjustment, even after reopening the session.

A registered model adapter can declare `physicalSendGate: true` when it awaits `beforePhysicalSend`, invokes the returned check on the dispatch stack and calls `reportDispatch` as the transport takes ownership. Its optional `localBounds(route, prefixedRequest)` supplies conservative input-token and encoded-body byte bounds for the complete contract-prefixed request. Priced calls require a verifiable output cap in local admission and at physical dispatch. Pi bounds the serialized bytes of text and inline images on its gated HTTP routes, including Google Generative AI and Vertex, and checks the final body before sending. Image token counts require independent evidence. An unused historical takeover escrow can acquire a dispatch claim once its original intent, ownership and absence of physical attempts are verified.

Later compactions expand verified replacement edges back to their physical sources. If the combined protected evidence exceeds the ledger row limit, the foreground planner can retain the earlier summaries and compact a newer range on its own. If that range is also too large, Core checks shorter ranges starting after the retained summaries. A tool receipt without a bindable evidence span keeps its range on the surface.

When a foreground structured summary reaches its output cap and its physical usage is reconciled, Core can admit one new request for a shorter cited summary. Both attempts record usage separately. After a transient summary failure at the threshold, Core recounts the original primary request against the model window and its actual output allowance. If that request is too large, Core can use a partial replacement that preserves protected quotes and receipts, subject to the same projection and authorization checks.

For guarded Pi text routes, Core can compare the original and replacement prompts using a deterministic local token estimate. The estimate includes the rendered model contract, tool schemas and serializer settings. Credit reservations use the conservative transport bound when available. Images, files and Bedrock require their existing fallback or another counting capability.

In sessions pinned to structured compaction, a provider overflow permits one resend for the current input. A pending resend survives a restart as a spent attempt. A subsequent tool result starts a new recovery unit. When a background producer uses strict admission, the final summary request needs an authorized token count after tool-result wrapping, including the model contract and the output reserve. A route with a request-byte limit also needs an offline upper bound for its transport format.

Catalog-priced synchronous, takeover and background receipts use the rates and deployment credits per dollar frozen for the physical attempt. A nonuniform cache tariff requires observed input, cache-read, cache-write and output buckets. Missing pricing evidence keeps the tree reservation open for reconciliation. Core quotes the final authorized input at the most expensive input tariff, reserves the effective output limit, and accounts for the foreground takeover before opening the background effect. Every structured primary request must fit the smaller of the configured and physical windows after adding its effective output limit. The authorized count or adapter bound includes the model contract. A route with a request byte cap also requires an adapter bound on the encoded request. A bounded primary or catalog-priced summary requires an explicit deployment `creditsPerUsd`. The primary transport checks that its price still matches the reservation immediately before dispatch. Recovery releases an old writer’s synchronous or background reservation when its durable intent has no physical attempt.

A structured session watches the Host receipt spool from creation. A delayed physical receipt can supply a missing cost row or correct estimated credits, USD and token buckets. Core acknowledges the receipt after committing the cost and settling its original tree reservation. Recovery releases a claimed takeover reservation when the original effect ended with proof that it never crossed the transport boundary.

## Select an engine

Install and enable the engine package through [plugin management](../guide/packages.md), then select its registered id in the runtime profile:

```json
{ "packages": [{ "id": "@agnes-example/compaction-sliding-window", "source": "file:./examples/compaction/sliding-window" }], "providers": { "compaction": { "provider": "sliding-window" } } }
```

Omitting this field selects `default`. An explicit missing id fails Host startup with `compaction engine is not registered: <id>`. Selection happens during Host assembly; reassemble after changing it. Existing preset controls such as `compaction.enabled`, reserve size and agent-callable compaction continue to apply.

Custom loops use the same selected engine through `await ctx.compaction?.run(signal)` at an accepted-input step boundary. This port is present only when a runnable engine is available; custom loops decide when to invoke it.

## Try sliding-window

The independent [sliding-window example](../../examples/compaction/sliding-window/) retains the last N turns, keeps pinned system context and makes no model call. Its default is four turns; set its plugin row config to `{ "keepTurns": 2 }` to change retention. It conservatively retains extra context around conversation pins and tool/result boundaries. Elided facts remain in the ledger but leave future model requests.

The package has standalone build/test scripts and no workspace imports. For this source preview, build the SDK declarations, copy the example outside the workspace, and use the same [local linking workflow](quickstart.md) before building/testing it. Its small test supplies a model port that throws if called.
