/** Identical package bytes in both revisions; Host resolves the ordinary public author import. */
export function pluginSource(
  runtime = '@agnes/plugin-runtime',
  modelSchema = '@agnes/protocol/gen/model',
  typebox = '@sinclair/typebox',
): string {
  return `import { setTimeout as delay } from 'node:timers/promises'
import { defineAgnesPlugin, defineModelAdapter, defineTool, modelAdapterKind, readOnlyTool } from ${JSON.stringify(runtime)}
import { InferenceEvent } from ${JSON.stringify(modelSchema)}
import { Type } from ${JSON.stringify(typebox)}
const supportsObservation = Object.hasOwn(InferenceEvent.$defs ?? {}, 'TokenObservation')
const tokens = { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, reasoning: 5 }
const usage = () => ({ type: 'usage', tokens: { ...tokens }, credits: 0, creditSource: 'gateway', ...(supportsObservation ? { tokenObservation: { input: { state: 'reported' }, output: { state: 'reported' }, cacheRead: { state: 'reported' }, cacheWrite: { state: 'reported' }, reasoning: { state: 'reported' } } } : {}) })
export const echo = defineTool({
  name: 'observer_bench_echo', description: 'Return synthetic benchmark text without external effects.',
  parameters: Type.Object({ message: Type.String() }, { additionalProperties: false }),
  meta: readOnlyTool,
  async execute({ message }, ctx) { ctx.signal.throwIfAborted(); return { content: [{ type: 'text', text: message }] } }
})
export const adapter = defineModelAdapter({
  id: 'observer-bench', version: '1.0.0', wireApi: 'observer-bench',
  capabilities: { imageInput: false, tools: true, streaming: true },
  create(config) {
    const lifetime = new AbortController()
    const routes = structuredClone(config.routes.filter((r) => r.api === 'observer-bench'))
    return {
      id: 'observer-bench', routes: () => structuredClone(routes),
      models: (route) => structuredClone(routes.find((r) => r.route === route)?.models ?? []),
      async *stream(route, request, options) {
        const signal = AbortSignal.any([lifetime.signal, options.signal])
        signal.throwIfAborted()
        if (route !== 'observer-bench' || request.route !== route || request.model !== 'fixed') throw new Error('Unknown benchmark route/model')
        let hasResult = false
        for (let i = request.messages.length - 1; i >= 0; i--) {
          if (request.messages[i].role === 'user') break
          if (request.messages[i].role === 'tool_result') hasResult = true
        }
        if (hasResult) { yield usage(); yield { type: 'done', reason: 'stop' }; return }
        if (!options.toolNames.includes('observer_bench_echo')) throw new Error('Benchmark tool unavailable')
        await delay(20, undefined, { signal })
        for (let i = 0; i < 32; i++) {
          if (i) await delay(2, undefined, { signal })
          signal.throwIfAborted()
          yield { type: 'text_delta', delta: '0123456789abcdef0123456789abcdef' }
        }
        yield { type: 'toolcall_end', call: { toolUseId: 'bench-' + request.derivedHash.slice(0, 24), name: 'observer_bench_echo', args: { message: 'synthetic' }, ordinal: 0 } }
        yield usage()
        yield { type: 'done', reason: 'toolUse' }
      },
      dispose() { lifetime.abort() }
    }
  }
})
export const main = defineAgnesPlugin({ apply(ctx) { ctx.providers.register(modelAdapterKind, adapter); ctx.tools.register(echo) } })
`
}
export function pluginManifest() {
  return {
    name: 'observer-bench-fixture',
    version: '1.0.0',
    type: 'module',
    license: 'Apache-2.0',
    exports: './index.mjs',
    files: ['index.mjs'],
    agnes: {
      provides: ['model-adapter', 'tool'],
      hostProvidedExternals: { '@agnes/plugin-runtime': '0.0.0', '@sinclair/typebox': '0.34.33' },
      plugins: [
        {
          id: 'ext:observer-bench-fixture/main',
          export: 'main',
          apiRange: '^5.0.0',
          inject: ['providers', 'tools'],
          capabilities: { tools: { prefix: 'observer_bench_', names: ['observer_bench_echo'] } },
        },
      ],
    },
  }
}
export function profilePatch() {
  const model = {
    id: 'fixed',
    name: 'Synthetic benchmark model',
    api: 'observer-bench',
    route: 'observer-bench',
    baseUrl: 'https://unused.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 2048,
    toolCallFormats: [],
    thinkingReplay: 'drop',
    contract_id: null,
  }
  return {
    name: 'local-dev',
    provider: {
      routes: [
        {
          route: 'observer-bench',
          api: 'observer-bench',
          baseUrl: 'https://unused.invalid',
          keyless: true,
          models: [model],
        },
      ],
    },
    providers: { 'model-adapter': { provider: 'observer-bench' } },
  }
}
