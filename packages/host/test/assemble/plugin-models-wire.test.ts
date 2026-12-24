import { createProvider, NullContractStore } from '@agnes/ai'
import { PiAdapter } from '@agnes/ai/model-adapter'
import { fakeModel } from '@agnes/ai/testkit'
import type { PersistenceMetadataNamespace, ProfileModelCall } from '@agnes/extension-api'
import { afterEach, expect, it, vi } from 'vitest'
import { PluginModelUsage } from '../../src/runtime/assemble/plugin-model-usage.js'
import { createPluginModels } from '../../src/runtime/assemble/plugin-models.js'

// The real provider and adapter over a scripted `fetch`: what counts as sent, what a refusal costs
// and when to retry all come from them.

afterEach(() => vi.restoreAllMocks())

type Adapter = ConstructorParameters<typeof PiAdapter>[0]
function setup(over: { api?: string; credential?: false; model?: object; adapter?: Partial<Adapter> } = {}) {
  const { api = 'openai-completions' } = over
  const credential = over.credential === false ? {} : { credentialRef: 'fixture' }
  const baseUrl = 'http://127.0.0.1:1/v1'
  const target = { route: 'gw', model: 'm1' }
  const model = fakeModel({ id: 'm1', route: 'gw', api, baseUrl, ...over.model })
  const provider = createProvider({
    adapters: [
      new PiAdapter({
        manualRoutes: [{ route: 'gw', baseUrl, api, models: [model], ...credential }],
        ...over.adapter,
      }),
    ],
    routes: { primary: target, compaction: target },
    contract: new NullContractStore(),
    secrets: () => 'fixture-key',
    parserVersion: '1',
    clock: Date.now,
    pricing: { creditsPerUsd: 1 },
  })
  const rows = new Map<string, never>()
  const store: PersistenceMetadataNamespace = {
    get: (name) => structuredClone(rows.get(name)),
    set: (name, value) => void rows.set(name, structuredClone(value) as never),
    delete: (name) => void rows.delete(name),
    entries: () => [...rows].map(([name, value]) => ({ key: name, value })),
    transaction: (fn) => fn(),
  }
  const usage = new PluginModelUsage({
    store,
    clock: Date.now,
    processOwner: async () => 'this-process',
    processGone: async () => false,
    bill: async () => {},
    warn: () => {},
  })
  const models = createPluginModels({ usage, trusted: () => true, clock: Date.now })
  models.bind({ list: () => [], run: (call) => call(provider) })
  const port = models.factory({
    packageId: '@acme/paa',
    integrity: 'sha256-x',
    rowId: 'ext:acme/paa/main',
    signal: new AbortController().signal,
    assertCurrent() {},
  })
  const invoke = (options: Partial<ProfileModelCall> = {}) =>
    port.invoke(
      {
        label: 'paa.ask',
        target,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'word '.repeat(2000) }] }],
        ...options,
      },
      new AbortController().signal,
    )
  return { invoke, read: async () => (await usage.read('@acme/paa')).models }
}

const failing = (status: number, headers: Record<string, string> = {}) =>
  vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () =>
      Response.json({ error: { message: `status ${status}` } }, { status, headers }),
    )

it('leaves the output limit to the adapter unless the plugin sets one', async () => {
  const bodies: Record<string, unknown>[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    bodies.push(JSON.parse(await new Request(input as Request, init).text()))
    return Response.json({ error: { message: 'no' } }, { status: 401 })
  })
  const t = setup({ model: { reasoning: true, maxTokens: 200_000, contextWindow: 400_000 } })
  await t.invoke()
  await t.invoke({ sampling: { maxTokens: 500 } })
  const limits = bodies.map((body) => body.max_completion_tokens ?? body.max_tokens)
  expect(limits).toEqual([65_536, 500])
})

it('reaches a wire that refuses an explicit output limit', async () => {
  const streamImpl = vi.fn(() => {
    throw new Error('reached the wire')
  })
  const t = setup({ api: 'bedrock-converse-stream', adapter: { streamImpl: streamImpl as never } })
  const result = await t.invoke()
  expect(streamImpl).toHaveBeenCalledOnce()
  // Nothing tells whether this wire sent the request before it broke, so it counts.
  expect(result).toMatchObject({ code: 'TRANSPORT', dispatch: 'may-have-sent' })
  expect(await t.read()).toMatchObject([{ calls: 1 }])
})

it('does not count a call the adapter refused before sending', async () => {
  const fetch = failing(500)
  const t = setup({ credential: false })
  const result = await t.invoke()
  expect(fetch).not.toHaveBeenCalled()
  expect(result).toMatchObject({ status: 'failed', reason: 'adapter-error', dispatch: 'not-sent' })
  expect(result).not.toHaveProperty('usage')
  expect(await t.read()).toEqual([])
})

it('counts a rejected request with no tokens', async () => {
  failing(401)
  const t = setup()
  expect(await t.invoke()).toMatchObject({ code: 'AUTH', retryable: false, dispatch: 'may-have-sent' })
  expect(await t.read()).toMatchObject([{ calls: 1, input: 0, output: 0 }])
})

it('lets the plugin retry the calls that a rate limit of another call held back', async () => {
  const fetch = failing(429, { 'retry-after': '20' })
  const t = setup()
  expect(await t.invoke()).toMatchObject({ code: 'RATE_LIMIT', retryable: true, dispatch: 'may-have-sent' })
  const held = await t.invoke()
  expect(fetch).toHaveBeenCalledOnce()
  expect(held).toMatchObject({ code: 'RATE_LIMIT', retryable: true, dispatch: 'not-sent' })
  if (held.status !== 'failed') throw new Error('expected a failure')
  expect(held.retryAfterMs).toBeGreaterThan(15_000)
  expect(held.retryAfterMs).toBeLessThanOrEqual(20_000)
  expect(await t.read()).toMatchObject([{ calls: 1, input: 0 }])
})
