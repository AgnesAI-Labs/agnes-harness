import { fakeModel, stampFor } from '@agnes/ai/testkit'
import type { PersistenceMetadataNamespace, ProfileModelCall } from '@agnes/extension-api'
import type { BillingRow } from '@agnes/extension-api/seams'
import {
  type InferenceEvent,
  type ModelRecord,
  type Provider,
  type RequestBody,
  rpcError,
} from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginModelUsage } from '../../src/runtime/assemble/plugin-model-usage.js'
import { createPluginModels } from '../../src/runtime/assemble/plugin-models.js'

afterEach(() => vi.useRealTimers())

const DAY = 86_400_000
const denied = { code: rpcError('CAPABILITY_DENIED').code }
const NOW = Date.UTC(2026, 11, 24, 12)
const TARGET = { route: 'gw', model: 'm1' }
const tokens = { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 }
const usage: InferenceEvent = {
  type: 'usage',
  tokens,
  credits: 0.5,
  creditSource: 'estimated',
  billing: { usdMicros: 700, source: 'estimated', subscription: false },
}
const text = (delta: string): InferenceEvent => ({ type: 'text_delta', delta })
const done = (reason: 'stop' | 'length' = 'stop'): InferenceEvent => ({ type: 'done', reason })
const answer = (body: string, reason: 'stop' | 'length' = 'stop') => [text(body), usage, done(reason)]

function memoryNamespace(): PersistenceMetadataNamespace & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>()
  return {
    rows,
    get: (key) => structuredClone(rows.get(key)),
    set: (key, value) => void rows.set(key, structuredClone(value)),
    delete: (key) => void rows.delete(key),
    entries: () => [...rows].map(([key, value]) => ({ key, value: structuredClone(value) })),
    transaction: (fn) => fn(),
  }
}

type Reply = InferenceEvent[] | ((req: RequestBody, signal: AbortSignal) => AsyncIterable<InferenceEvent>)
/** A provider whose replies a test writes. Like the real one it says `sent` even before a refusal, and
 * reports the dispatch only of a request that left: every reply but a list that starts with an error. */
function scripted(reply: Reply, models: ModelRecord[] = [fakeModel({ id: 'm1', route: 'gw' })]) {
  const requests: RequestBody[] = []
  const provider: Provider = {
    models: () => models,
    async *infer(req, { signal, onPhysicalDispatch }) {
      requests.push(req)
      yield { type: 'sent', stamp: stampFor(req) }
      if (typeof reply === 'function' || reply[0]?.type !== 'error') onPhysicalDispatch?.()
      yield* typeof reply === 'function' ? reply(req, signal) : reply
    },
  }
  return { provider, requests }
}

function setup(
  reply: Reply,
  over: { store?: ReturnType<typeof memoryNamespace>; models?: ModelRecord[]; gone?: unknown[] } = {},
) {
  const store = over.store ?? memoryNamespace()
  const billed: BillingRow[] = []
  const gone = new Set<unknown>(over.gone)
  const clock = { now: NOW }
  const log = vi.fn()
  const usageStore = new PluginModelUsage({
    store,
    clock: () => clock.now,
    processOwner: async () => 'this-process',
    processGone: async (owner) => gone.has(owner),
    bill: async (row) => void billed.push(row),
    warn: log,
  })
  const state = { trusted: true, current: true, ...scripted(reply, over.models) }
  const models = createPluginModels({
    usage: usageStore,
    trusted: () => state.trusted,
    clock: () => clock.now,
  })
  const lifetime = new AbortController()
  const port = models.factory({
    packageId: '@acme/paa',
    integrity: 'sha256-x',
    rowId: 'ext:acme/paa/main',
    signal: lifetime.signal,
    assertCurrent() {
      if (!state.current) throw rpcError('CAPABILITY_DENIED')
    },
  })
  const bind = () =>
    models.bind({
      list: () => state.provider.models().map(({ route, id, api }) => ({ route, model: id, api })),
      run: (operation) => operation(state.provider),
    })
  const invoke = (options: Partial<ProfileModelCall> = {}, signal = new AbortController().signal) =>
    port.invoke({ label: 'paa.analyse', target: TARGET, messages: [user('hi')], ...options }, signal)
  const read = async (packageId = '@acme/paa') => (await usageStore.read(packageId)).models
  return { store, billed, gone, clock, log, state, port, bind, invoke, lifetime, read, usage: usageStore }
}
const user = (body: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text: body }] })
const pending = (store: { rows: Map<string, unknown> }) =>
  [...store.rows.keys()].filter((key) => key.startsWith('call:'))

describe('background plugin model calls', () => {
  it('sends the plugin text alone and records the call once', async () => {
    const t = setup(answer('done'))
    t.bind()
    const result = await t.invoke({ system: 'Be brief.', sampling: { maxTokens: 9_999_999 } })
    expect(result).toMatchObject({
      status: 'ok',
      text: 'done',
      finishReason: 'stop',
      usage: { tokens, credits: 0.5, creditSource: 'estimated', billing: { usdMicros: 700 } },
      replayed: false,
    })
    expect(result).not.toHaveProperty('usage.unpriced')
    const model = t.state.provider.models()[0]!
    expect(t.state.requests).toHaveLength(1)
    expect(t.state.requests[0]).toMatchObject({
      system: 'Be brief.',
      messages: [user('hi')],
      tools: [],
      sampling: { maxTokens: Math.min(model.maxTokens, model.contextWindow) },
    })
    expect(pending(t.store)).toEqual([])
    expect(await t.read()).toEqual([{ ...TARGET, ...tokens, calls: 1, usdMicros: 700, unpricedCalls: 0 }])
    expect(await t.read('@acme/other')).toEqual([])
    expect(t.billed).toEqual([
      expect.objectContaining({
        sessionKey: 'plugin:ext:acme/paa/main',
        purpose: 'side-call',
        tokens,
        credits: 0.5,
        interrupted: false,
      }),
    ])
  })

  it('says when the output limit cut the answer off, for text and for JSON', async () => {
    const t = setup(answer('{"a": 1', 'length'))
    t.bind()
    expect(await t.invoke()).toMatchObject({ status: 'ok', finishReason: 'length' })
    expect(await t.invoke({ output: 'json' })).toMatchObject({
      status: 'failed',
      reason: 'invalid-output',
      finishReason: 'length',
      text: '{"a": 1',
      retryable: false,
      dispatch: 'may-have-sent',
      usage: { tokens },
    })
  })

  it('returns parsed JSON, or the raw text of an answer that is not JSON', async () => {
    const good = setup(answer('{"a":1}'))
    good.bind()
    expect(await good.invoke({ output: 'json' })).toMatchObject({ status: 'ok', json: { a: 1 } })
    const fenced = setup(answer('```json\n{"a":1}\n```'))
    fenced.bind()
    expect(await fenced.invoke({ output: 'json' })).toMatchObject({
      status: 'failed',
      reason: 'invalid-output',
      finishReason: 'stop',
      text: '```json\n{"a":1}\n```',
    })
  })

  it('refuses an answer over 1 MiB without returning it, and still records it', async () => {
    const t = setup([text('x'.repeat(1_048_576)), text('y'), text('z'), usage, done()])
    t.bind()
    const result = await t.invoke()
    expect(result).toMatchObject({ status: 'failed', reason: 'invalid-output', usage: { tokens } })
    expect(result).not.toHaveProperty('text')
    expect((await t.read())[0]).toMatchObject({ calls: 1, usdMicros: 700 })
  })

  it('counts an error after the request left, not one before', async () => {
    const error: InferenceEvent = {
      type: 'error',
      reason: 'error',
      code: 'RATE_LIMIT',
      message: 'slow down',
      retryable: true,
      retryAfterMs: 1500.2,
    }
    const before = setup([error])
    before.bind()
    const refused = await before.invoke()
    expect(refused).toMatchObject({
      status: 'failed',
      reason: 'adapter-error',
      code: 'RATE_LIMIT',
      retryable: true,
      retryAfterMs: 1501,
      dispatch: 'not-sent',
    })
    expect(refused).not.toHaveProperty('usage')
    expect(before.store.rows.size).toBe(0)
    expect(before.billed).toEqual([])

    const after = setup([text('par'), error])
    after.bind()
    expect(await after.invoke()).toMatchObject({
      reason: 'adapter-error',
      dispatch: 'may-have-sent',
      usage: { credits: 0, unpriced: true },
    })
    expect(await after.read()).toMatchObject([{ calls: 1, unpricedCalls: 1 }])
  })

  it('marks the cost of a model without a price as unknown instead of failing the call', async () => {
    const t = setup([text('ok'), { type: 'usage', tokens, creditSource: 'unknown' }, done()])
    t.bind()
    expect(await t.invoke()).toMatchObject({ status: 'ok', usage: { tokens, credits: 0, unpriced: true } })
    expect(await t.read()).toMatchObject([{ calls: 1, usdMicros: 0, unpricedCalls: 1 }])
  })

  it('estimates a cut call from its payload and its thinking, not only from its text', async () => {
    const payload = { rows: 'word '.repeat(4000) }
    const t = setup(async function* () {
      yield { type: 'thinking_delta', delta: 'considering '.repeat(1000) }
      await new Promise(() => {})
    })
    t.bind()
    expect(await t.invoke({ messages: [], payload, deadlineMs: 100 })).toMatchObject({ reason: 'deadline' })
    const [row] = await t.read()
    expect(row?.input).toBeGreaterThan(3000)
    expect(row?.output).toBeGreaterThan(900)
  })

  const hanging: Reply = async function* () {
    yield text('par')
    await new Promise(() => {})
  }
  it.each([
    ['its deadline', 'deadline'],
    ['the caller', 'cancelled'],
    ['the plugin being disabled', 'cancelled'],
  ])('ends a call cut by %s and records it once', async (by, reason) => {
    const t = setup(hanging)
    t.bind()
    const caller = new AbortController()
    const call = t.invoke(by === 'its deadline' ? { deadlineMs: 100 } : {}, caller.signal)
    await vi.waitFor(() => expect(t.state.requests).toHaveLength(1))
    if (by === 'the caller') caller.abort()
    if (by === 'the plugin being disabled') t.lifetime.abort()
    expect(await call).toMatchObject({
      status: 'failed',
      reason,
      retryable: reason === 'deadline',
      dispatch: 'may-have-sent',
    })
    expect(await t.read()).toMatchObject([{ calls: 1, unpricedCalls: 1 }])
    expect(pending(t.store)).toEqual([])
  })

  it('has no ten second default, and ends a call after 30 minutes', async () => {
    vi.useFakeTimers()
    const t = setup(hanging)
    t.bind()
    let settled = false
    const call = t.invoke().finally(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(29 * 60_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await call).toMatchObject({ reason: 'deadline', code: 'TIMEOUT' })
  })

  it('runs at most 16 calls of a plugin at once and finishes the rest', async () => {
    let running = 0
    let peak = 0
    const gates: (() => void)[] = []
    const t = setup(async function* (req) {
      peak = Math.max(peak, ++running)
      yield { type: 'sent', stamp: stampFor(req) }
      await new Promise<void>((resolve) => gates.push(resolve))
      running--
      yield* answer('ok')
    })
    t.bind()
    const calls = Array.from({ length: 20 }, () => t.invoke())
    await vi.waitFor(() => expect(gates).toHaveLength(16))
    // A call that waits for a slot counts that time, and leaves nothing behind.
    expect(await t.invoke({ deadlineMs: 100 })).toMatchObject({ reason: 'deadline', dispatch: 'not-sent' })
    expect(gates).toHaveLength(16)
    const settle = Promise.all(calls)
    while (running || gates.length) {
      gates.shift()?.()
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect((await settle).every((result) => result.status === 'ok')).toBe(true)
    expect(peak).toBe(16)
    expect(await t.read()).toMatchObject([{ calls: 20 }])
  })

  it('refuses calls once the plugin is no longer current or trusted', async () => {
    const t = setup(answer('ok'))
    t.bind()
    t.state.trusted = false
    await expect(t.invoke()).rejects.toMatchObject(denied)
    await expect(t.port.list()).rejects.toMatchObject(denied)
    t.state.trusted = true
    t.state.current = false
    await expect(t.invoke()).rejects.toMatchObject(denied)
    expect(t.state.requests).toHaveLength(0)
  })

  it('refuses wrong options before anything is sent or recorded', async () => {
    const t = setup(answer('ok'))
    t.bind()
    const reason = (name: string) => ({ code: 'E_ENVELOPE', detail: { reason: name } })
    await expect(t.invoke({ label: 'Not Valid' })).rejects.toMatchObject(reason('label'))
    await expect(t.invoke({ deadlineMs: 1_800_001 })).rejects.toMatchObject(reason('deadline'))
    await expect(t.invoke({ messages: [{ role: 'system' }] as never })).rejects.toMatchObject(
      reason('messages'),
    )
    await expect(t.port.invoke({ label: 'a', target: TARGET }, undefined as never)).rejects.toMatchObject(
      reason('signal'),
    )
    await expect(t.invoke({ target: { route: 'gw', model: 'nope' } })).rejects.toMatchObject({
      code: 'E_MODEL_UNKNOWN',
    })
    expect(t.state.requests).toHaveLength(0)
    expect(t.store.rows.size).toBe(0)
  })

  it('waits for the models of a starting Host and follows a later change of them', async () => {
    const t = setup(answer('first'))
    const early = t.invoke()
    await new Promise((resolve) => setImmediate(resolve))
    expect(t.state.requests).toHaveLength(0)
    t.bind()
    expect(await early).toMatchObject({ status: 'ok', text: 'first' })
    Object.assign(t.state, scripted(answer('second'), [fakeModel({ id: 'm2', route: 'gw' })]))
    expect(await t.port.list()).toMatchObject([{ route: 'gw', model: 'm2' }])
    await expect(t.invoke()).rejects.toMatchObject({ code: 'E_MODEL_UNKNOWN' })
    expect(await t.invoke({ target: { route: 'gw', model: 'm2' } })).toMatchObject({ text: 'second' })
  })

  it('does not send a call it cannot write down', async () => {
    const store = memoryNamespace()
    store.set = () => {
      throw new Error('disk full')
    }
    const t = setup(answer('ok'), { store })
    t.bind()
    expect(await t.invoke()).toMatchObject({ status: 'refused', reason: 'usage-unrecorded' })
    expect(t.state.requests).toHaveLength(0)
  })
})

describe('background plugin model usage', () => {
  const call = { packageId: '@acme/paa', rowId: 'ext:acme/paa/main', ...TARGET, tokens }

  it('counts a call of a dead process once, with an unknown cost, and leaves a live one alone', async () => {
    const t = setup(answer('ok'))
    await t.usage.begin(call)
    await t.usage.sweep()
    expect(pending(t.store)).toHaveLength(1)
    t.gone.add('this-process')
    await Promise.all([t.usage.sweep(), t.usage.sweep()])
    expect(pending(t.store)).toEqual([])
    expect(await t.read()).toEqual([{ ...TARGET, ...tokens, calls: 1, usdMicros: 0, unpricedCalls: 1 }])
    expect(t.billed).toMatchObject([{ creditSource: 'unknown', interrupted: true }])
  })

  it('counts and bills a call of a dead process only once billing is ready', async () => {
    const store = memoryNamespace()
    await setup(answer('ok'), { store }).usage.begin(call)
    const t = setup(answer('ok'), { store, gone: ['this-process'] })
    await new Promise((resolve) => setImmediate(resolve))
    expect(pending(store)).toHaveLength(1)
    t.bind()
    await vi.waitFor(() => expect(t.billed).toHaveLength(1))
    expect(pending(store)).toEqual([])
  })

  it('counts a call whose process cannot be identified once no call can still run', async () => {
    const t = setup(answer('ok'))
    await t.usage.begin(call)
    t.clock.now += 61 * 60_000
    expect(await t.read()).toMatchObject([{ calls: 1, unpricedCalls: 1 }])
  })

  it('shows 30 days and keeps 90', async () => {
    const t = setup(answer('ok'))
    const spend = { tokens, creditSource: 'unknown' as const, interrupted: false }
    t.usage.settle(await t.usage.begin(call), spend)
    t.clock.now += 29 * DAY
    t.usage.settle(await t.usage.begin(call), spend)
    expect(await t.read()).toMatchObject([{ calls: 2, input: 20 }])
    t.clock.now += DAY
    expect(await t.read()).toMatchObject([{ calls: 1 }])
    expect(t.store.rows.size).toBe(2)
    t.clock.now += 61 * DAY
    expect(await t.read()).toEqual([])
    expect(t.store.rows.size).toBe(1)
  })
})
