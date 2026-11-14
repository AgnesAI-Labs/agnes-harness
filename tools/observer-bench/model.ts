/** Identical package bytes in both revisions; Host resolves the ordinary public author import. */
export function pluginSource(
  runtime = '@agnes/plugin-runtime',
  modelSchema = '@agnes/protocol/gen/model',
  typebox = '@sinclair/typebox',
  timing = { timers: 'node:timers/promises', clock: 'node:perf_hooks' },
): string {
  return `import { setTimeout as delay } from ${JSON.stringify(timing.timers)}
import { performance } from ${JSON.stringify(timing.clock)}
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
    const episodes = new Map()
    const until = async (target, signal) => {
      for (let remaining = target - performance.now(); remaining > 0; remaining = target - performance.now()) await delay(Math.ceil(remaining), undefined, { signal })
      signal.throwIfAborted()
    }
    const routes = structuredClone(config.routes.filter((r) => r.api === 'observer-bench'))
    return {
      id: 'observer-bench', routes: () => structuredClone(routes),
      models: (route) => structuredClone(routes.find((r) => r.route === route)?.models ?? []),
      async *stream(route, request, options) {
        const startedAt = performance.now()
        const signal = AbortSignal.any([lifetime.signal, options.signal])
        if (route !== 'observer-bench' || request.route !== route || request.model !== 'fixed') throw new Error('Unknown benchmark route/model')
        const key = options.sessionKey
        if (typeof key !== 'string' || !key || key.length > 512) throw new Error('Benchmark session identity unavailable')
        let hasResult = false
        for (let i = request.messages.length - 1; i >= 0; i--) {
          if (request.messages[i].role === 'user') break
          if (request.messages[i].role === 'tool_result') hasResult = true
        }
        if (hasResult) {
          const episode = episodes.get(key)
          if (!episode || episode.phase !== 'awaiting-result') throw new Error('Unexpected benchmark inference without an active episode')
          episode.phase = 'finishing'
          try {
            signal.throwIfAborted()
            await until(episode.startedAt + 82, signal)
            yield { type: 'text_delta', delta: '0123456789abcdef0123456789abcdef' }
            yield usage()
            yield { type: 'done', reason: 'stop' }
          } finally { episode.clear() }
          return
        }
        signal.throwIfAborted()
        if (!options.toolNames.includes('observer_bench_echo')) throw new Error('Benchmark tool unavailable')
        if (episodes.size) throw new Error('Unexpected benchmark inference while an episode is active')
        const episode = { startedAt, phase: 'first', clear: () => { signal.removeEventListener('abort', episode.clear); if (episodes.get(key) === episode) episodes.delete(key) } }
        episodes.set(key, episode)
        signal.addEventListener('abort', episode.clear, { once: true })
        let handedOff = false
        try {
          for (let i = 0; i < 31; i++) {
            await until(startedAt + 20 + 2 * i, signal)
            yield { type: 'text_delta', delta: '0123456789abcdef0123456789abcdef' }
          }
          yield { type: 'toolcall_end', call: { toolUseId: 'bench-' + request.derivedHash.slice(0, 24), name: 'observer_bench_echo', args: { message: 'synthetic' }, ordinal: 0 } }
          yield usage()
          episode.phase = 'awaiting-result'
          handedOff = true
          yield { type: 'done', reason: 'toolUse' }
        } finally { if (!handedOff || signal.aborted) episode.clear() }
      },
      dispose() { lifetime.abort(); episodes.clear() }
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
