import { readFileSync } from 'node:fs'
import type {
  AvailableSessionModel,
  OwnedStore,
  PrimaryModelSnapshot,
  ServiceContext,
  ServiceDef,
  ToolContext,
  ToolDef,
} from '@agnes/plugin-runtime'
import { inspectJsonData, type JsonValue } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fusionProjection } from '../src/projection.js'
import { registerServices } from '../src/services.js'
import { registerTools } from '../src/tools.js'
import type {
  FusionPlugin,
  FusionPreview,
  FusionRoleTarget,
  FusionSelection,
  FusionState,
} from '../src/types.js'

const priced = (input: number, output: number, cacheRead = input / 10) => ({
  input,
  output,
  cacheRead,
  cacheWrite: cacheRead,
})

function model(
  overrides: Partial<AvailableSessionModel> & Pick<AvailableSessionModel, 'route' | 'id'>,
): AvailableSessionModel {
  return {
    route: overrides.route,
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    ...(overrides.provider === undefined ? {} : { provider: overrides.provider }),
    ...(overrides.authType === undefined ? { authType: 'api-key' } : { authType: overrides.authType }),
    ...(overrides.isAccountPrimary === undefined ? {} : { isAccountPrimary: overrides.isAccountPrimary }),
    reasoning: overrides.reasoning ?? true,
    input: overrides.input ?? ['text'],
    thinkingLevels: overrides.thinkingLevels ?? ['low', 'medium', 'high', 'xhigh'],
    ...(overrides.defaultThinking === undefined ? {} : { defaultThinking: overrides.defaultThinking }),
    contextWindow: overrides.contextWindow ?? 200_000,
    cost: overrides.cost ?? priced(5, 15, 0.5),
    ...(overrides.pricingUnknown === undefined ? {} : { pricingUnknown: overrides.pricingUnknown }),
  }
}

function roleTarget(overrides: Partial<FusionRoleTarget>): FusionRoleTarget {
  return {
    route: 'planner-route',
    model: 'planner-model',
    selector: 'planner-route/planner-model',
    canonicalId: 'planner-model',
    reasoning: true,
    input: ['text', 'image'],
    supportedThinking: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultThinking: 'high',
    costKnown: true,
    ...overrides,
  }
}

function selection(workerInput: ('text' | 'image')[] = ['text']): FusionSelection {
  return {
    schemaVersion: 1,
    snapshotId: 'test-snapshot',
    mode: { planner: 'auto', worker: 'auto' },
    planner: roleTarget({}),
    worker: roleTarget({
      route: 'worker-route',
      model: 'worker-model',
      selector: 'worker-route/worker-model',
      canonicalId: 'worker-model',
      input: workerInput,
      supportedThinking: ['off', 'low', 'medium'],
      defaultThinking: 'medium',
    }),
    rationale: { strategy: 'benchmark-priced', warnings: [] },
  }
}

function fusionState(overrides: Partial<FusionState> = {}): FusionState {
  return {
    ...fusionProjection.init(),
    role: 'main',
    selection: selection(),
    ...overrides,
  }
}

type PluginHarness = {
  plugin: FusionPlugin
  tools: ToolDef[]
  services: ServiceDef[]
  events: { name: string; data: JsonValue }[]
}

function pluginHarness(): PluginHarness {
  const tools: ToolDef[] = []
  const services: ServiceDef[] = []
  const events: { name: string; data: JsonValue }[] = []
  const plugin = {
    tools: {
      register(def: ToolDef) {
        tools.push(def)
        return () => undefined
      },
    },
    services: {
      register(def: ServiceDef) {
        services.push(def)
        return () => undefined
      },
    },
    eventLog: {
      append(name: string, data: JsonValue) {
        events.push({ name, data: structuredClone(data) })
        return Promise.resolve(events.length)
      },
    },
  } as unknown as FusionPlugin
  return { plugin, tools, services, events }
}

function requireTool(tools: readonly ToolDef[], name: string): ToolDef {
  const tool = tools.find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`missing registered tool ${name}`)
  return tool
}

function requireService(services: readonly ServiceDef[], name: string): ServiceDef {
  const service = services.find((candidate) => candidate.name === name)
  if (!service) throw new Error(`missing registered service ${name}`)
  return service
}

type ToolHarness = {
  ctx: ToolContext
  readOwn: ReturnType<typeof vi.fn>
  setPrimary: ReturnType<typeof vi.fn>
  current(): PrimaryModelSnapshot
}

function toolContext(state: FusionState, initial: PrimaryModelSnapshot): ToolHarness {
  let current = initial
  const readOwn = vi.fn(async () => ({
    status: 'available',
    name: 'fusion',
    asOfSeq: 1,
    stateVersion: fusionProjection.stateVersion,
    value: state,
  }))
  const setPrimary = vi.fn(
    async (input: { route: string; model: string; thinking?: PrimaryModelSnapshot['thinking'] | null }) => {
      current = {
        route: input.route,
        model: input.model,
        ...(input.thinking ? { thinking: input.thinking } : {}),
      }
      return current
    },
  )
  const ctx = {
    projections: { readOwn },
    sessionModel: {
      current: () => current,
      setPrimary,
      catalog: () => [],
    },
  } as unknown as ToolContext
  return { ctx, readOwn, setPrimary, current: () => current }
}

type Backing = {
  values: Map<string, JsonValue>
  transactions: number
}

function memoryStore(backing: Backing): OwnedStore {
  return {
    scan(input) {
      const entries = [...backing.values.entries()]
        .filter(([key]) => key.startsWith(input.prefix) && (input.cursor === undefined || key > input.cursor))
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      const rows = entries
        .slice(0, input.limit)
        .map(([key, value]) => ({ key, value: structuredClone(value) }))
      const last = rows.at(-1)
      return {
        rows,
        ...(entries.length > rows.length && last ? { nextCursor: last.key } : {}),
      }
    },
    get(key) {
      const value = backing.values.get(key)
      return value === undefined ? undefined : structuredClone(value)
    },
    set(key, value) {
      backing.values.set(key, structuredClone(value))
    },
    delete(key) {
      backing.values.delete(key)
    },
    transaction(work) {
      backing.transactions += 1
      return work()
    },
  }
}

function serviceContext(input: {
  catalog: readonly AvailableSessionModel[]
  store?: OwnedStore
  operationId?: string
}): ServiceContext {
  return {
    sessionModel: {
      catalog: () => input.catalog,
      current: () => ({ route: 'unused', model: 'unused' }),
      setPrimary: async () => ({ route: 'unused', model: 'unused' }),
    },
    ...(input.store ? { store: input.store } : {}),
    ...(input.operationId
      ? {
          admission: {
            operationId: input.operationId,
            subjectDigest: 'digest',
            prepared: { input: {}, presentation: {} },
          },
        }
      : {}),
  } as unknown as ServiceContext
}

function catalog(): AvailableSessionModel[] {
  return [
    model({
      route: 'anthropic',
      provider: 'anthropic',
      id: 'claude-opus-4-6',
      input: ['text', 'image'],
      cost: priced(15, 75, 1.5),
    }),
    model({ route: 'openai', provider: 'openai', id: 'gpt-5-mini', cost: priced(1, 4, 0.1) }),
  ]
}

const manualInput = {
  sessionKey: 'session-1',
  planner: 'anthropic/claude-opus-4-6',
  worker: 'openai/gpt-5-mini',
}

afterEach(() => {
  vi.useRealTimers()
})

describe('registerTools', () => {
  it('registers the two manifest control tools as static, eager and approval-free', () => {
    const harness = pluginHarness()
    registerTools(harness.plugin)
    expect(harness.tools.map((tool) => tool.name)).toEqual(['fusion_set_thinking', 'fusion_switch_tier'])
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      agnes: { plugins: { capabilities: { tools: { names: string[] } } }[] }
    }
    expect(manifest.agnes.plugins[0]?.capabilities.tools.names).toEqual(
      harness.tools.map((tool) => tool.name),
    )
    for (const tool of harness.tools) {
      expect(tool.meta.deferLoading).toBe(false)
      expect(tool.meta.requiresApproval).toBe('never')
      // TypeBox's Static schema type loses the additionalProperties flag the manifest asserts.
      const parameters = tool.parameters as { additionalProperties?: boolean }
      expect(parameters.additionalProperties).toBe(false)
    }
    const thinking = requireTool(harness.tools, 'fusion_set_thinking')
    const schemaText = JSON.stringify(thinking.parameters)
    for (const level of ['restore', 'default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(schemaText).toContain(`"const":"${level}"`)
    }
  })

  it('rejects non-main roles for the control tools', async () => {
    const harness = pluginHarness()
    registerTools(harness.plugin)
    const thinking = requireTool(harness.tools, 'fusion_set_thinking')
    const child = toolContext(fusionState({ role: 'child' }), {
      route: 'planner-route',
      model: 'planner-model',
    })
    const rejected = await thinking.execute({ level: 'low' }, child.ctx)
    expect(rejected.isError).toBe(true)
    const block = rejected.content[0]
    if (block?.type !== 'text') throw new Error('control-tool refusal must be text')
    expect(block.text).toContain('only in the main Fusion session')
    expect(child.setPrimary).not.toHaveBeenCalled()
  })

  it('applies every supported thinking level, records exact thinking events, and resets default with null', async () => {
    const harness = pluginHarness()
    registerTools(harness.plugin)
    const tool = requireTool(harness.tools, 'fusion_set_thinking')
    const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
    const base = selection()
    const pair: FusionSelection = {
      ...base,
      worker: { ...base.worker, supportedThinking: ['low', 'high', 'max'], defaultThinking: 'low' },
    }
    for (const level of levels) {
      harness.events.length = 0
      const main = toolContext(fusionState({ selection: pair }), {
        route: 'planner-route',
        model: 'planner-model',
      })
      const result = await tool.execute({ level, reason: `use ${level}` }, main.ctx)
      expect(result.isError).not.toBe(true)
      expect(main.setPrimary).toHaveBeenCalledWith({
        route: 'planner-route',
        model: 'planner-model',
        thinking: level,
      })
      const receipt = result.content[0]
      if (receipt?.type !== 'text') throw new Error('thinking change must have a text receipt')
      if (level === 'medium') expect(receipt.text).toContain('fusion_set_thinking({level:"restore"})')
      if (pair.worker.supportedThinking.includes(level)) {
        expect(receipt.text).not.toContain('cannot inherit')
      } else {
        expect(receipt.text).toContain(`New worker children cannot inherit "${level}"`)
        expect(receipt.text).toContain(pair.worker.selector)
      }
      expect(harness.events).toEqual([
        { name: 'thinking', data: { from: null, to: level, tier: 'planner', reason: `use ${level}` } },
      ])
    }

    harness.events.length = 0
    const main = toolContext(fusionState(), {
      route: 'planner-route',
      model: 'planner-model',
      thinking: 'high',
    })
    await tool.execute({ level: 'default' }, main.ctx)
    expect(main.setPrimary).toHaveBeenCalledWith({
      route: 'planner-route',
      model: 'planner-model',
      thinking: null,
    })
    expect(harness.events[0]?.data).toEqual({ from: 'high', to: null, tier: 'planner' })
    const restored = await tool.execute({ level: 'restore' }, main.ctx)
    expect(restored.structured).toEqual({ from: null, to: 'high', tier: 'planner', unchanged: false })
    expect(main.current().thinking).toBe('high')
  })

  it.each([
    ['planner', 'xhigh', 'medium'],
    ['worker', 'medium', 'low'],
    ['planner', null, 'high'],
  ] as const)(
    'restores the locked %s level %s without switching models or repeating writes',
    async (tier, normal, from) => {
      const harness = pluginHarness()
      registerTools(harness.plugin)
      const tool = requireTool(harness.tools, 'fusion_set_thinking')
      const pair = selection()
      const target = { ...pair[tier], defaultThinking: normal }
      const state = fusionState({ currentTier: tier, selection: { ...pair, [tier]: target } })
      const main = toolContext(state, { route: target.route, model: target.model, thinking: from })
      const result = await tool.execute({ level: 'restore' }, main.ctx)
      expect(result.structured).toEqual({ tier, from, to: normal, unchanged: false })
      expect(main.current()).toEqual({
        route: target.route,
        model: target.model,
        thinking: normal ?? undefined,
      })
      const again = await tool.execute({ level: 'restore' }, main.ctx)
      expect(again.structured).toEqual({ tier, from: normal, to: normal, unchanged: true })
      expect(again.content).toMatchObject([{ text: expect.stringContaining(normal ?? 'provider default') }])
      expect(harness.events).toEqual([{ name: 'thinking', data: { tier, from, to: normal } }])
    },
  )

  it('is idempotent for an unchanged thinking level and refuses unsupported levels without writes', async () => {
    const harness = pluginHarness()
    registerTools(harness.plugin)
    const tool = requireTool(harness.tools, 'fusion_set_thinking')
    const same = toolContext(fusionState(), {
      route: 'planner-route',
      model: 'planner-model',
      thinking: 'medium',
    })
    const unchanged = await tool.execute({ level: 'medium' }, same.ctx)
    expect(unchanged.isError).not.toBe(true)
    expect(unchanged.structured).toMatchObject({ unchanged: true })
    expect(same.setPrimary).not.toHaveBeenCalled()
    expect(harness.events).toEqual([])

    const unsupportedState = fusionState({
      selection: {
        ...selection(),
        planner: { ...selection().planner, supportedThinking: ['low', 'medium'] },
      },
    })
    const unsupported = toolContext(unsupportedState, {
      route: 'planner-route',
      model: 'planner-model',
      thinking: 'low',
    })
    const rejected = await tool.execute({ level: 'max' }, unsupported.ctx)
    expect(rejected.isError).toBe(true)
    const unsupportedBlock = rejected.content[0]
    if (unsupportedBlock?.type !== 'text') throw new Error('thinking refusal must be text')
    expect(unsupportedBlock.text).toContain('"default" always works')
    expect(unsupported.setPrimary).not.toHaveBeenCalled()
    expect(harness.events).toEqual([])
  })

  it('switches tiers with exact events and is idempotent on the current tier', async () => {
    const harness = pluginHarness()
    registerTools(harness.plugin)
    const tool = requireTool(harness.tools, 'fusion_switch_tier')
    const main = toolContext(fusionState(), {
      route: 'planner-route',
      model: 'planner-model',
      thinking: 'high',
    })
    const result = await tool.execute({ tier: 'worker', handoff: 'continue' }, main.ctx)
    expect(result.isError).not.toBe(true)
    expect(main.setPrimary).toHaveBeenCalledWith({
      route: 'worker-route',
      model: 'worker-model',
      thinking: 'medium',
    })
    expect(harness.events).toEqual([
      {
        name: 'tier-switch',
        data: { fromTier: 'planner', toTier: 'worker', cause: 'tool', handoffChars: 8 },
      },
    ])

    harness.events.length = 0
    const already = toolContext(fusionState(), {
      route: 'worker-route',
      model: 'worker-model',
      thinking: 'medium',
    })
    const unchanged = await tool.execute({ tier: 'worker' }, already.ctx)
    expect(unchanged.structured).toMatchObject({ unchanged: true })
    expect(already.setPrimary).not.toHaveBeenCalled()
    expect(harness.events).toEqual([])
  })

  it('refuses image sessions when the worker lacks image input and allows an image-capable worker', async () => {
    const harness = pluginHarness()
    registerTools(harness.plugin)
    const tool = requireTool(harness.tools, 'fusion_switch_tier')
    const visual = fusionState({ sessionHasImages: true })
    const refused = toolContext(visual, { route: 'planner-route', model: 'planner-model' })
    const rejection = await tool.execute({ tier: 'worker' }, refused.ctx)
    expect(rejection.isError).toBe(true)
    const rejectionBlock = rejection.content[0]
    if (rejectionBlock?.type !== 'text') throw new Error('image refusal must be text')
    expect(rejectionBlock.text).toContain('contains images')
    expect(rejectionBlock.text).toContain('fusion_set_thinking')
    expect(refused.setPrimary).not.toHaveBeenCalled()

    const capable = fusionState({ sessionHasImages: true, selection: selection(['text', 'image']) })
    const allowed = toolContext(capable, { route: 'planner-route', model: 'planner-model' })
    const result = await tool.execute({ tier: 'worker' }, allowed.ctx)
    expect(result.isError).not.toBe(true)
    expect(allowed.setPrimary).toHaveBeenCalled()
  })
})

describe('registerServices', () => {
  it('registers service capabilities byte-for-byte consistent with the package manifest', () => {
    const harness = pluginHarness()
    registerServices(harness.plugin, {})
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      agnes: { plugins: { capabilities: { services: unknown[] } }[] }
    }
    const registered = harness.services.map((service) => {
      const { prepare: _prepare, handler: _handler, ...capability } = service
      return capability
    })
    expect(registered).toEqual(manifest.agnes.plugins[0]?.capabilities.services)
  })

  it('previews automatic and manual selections through the authorized model catalog', async () => {
    const harness = pluginHarness()
    registerServices(harness.plugin, {})
    const preview = requireService(harness.services, 'fusion.previewSelection')
    const ctx = serviceContext({ catalog: catalog() })
    const automatic = (await preview.handler({}, ctx)) as unknown as FusionPreview
    expect(automatic.eligible).toBe(true)
    expect(automatic.resolvedSelection?.planner.selector).toBe('anthropic/claude-opus-4-6')

    const manual = (await preview.handler(
      { planner: manualInput.planner, worker: manualInput.worker },
      ctx,
    )) as unknown as FusionPreview
    expect(manual.eligible).toBe(true)
    expect(manual.resolvedSelection?.mode).toEqual({ planner: 'manual', worker: 'manual' })
    expect(manual.rationale?.strategy).toBe('manual')
  })

  it('keeps oversized catalogs inside the 32768-byte preview result with an explicit warning', async () => {
    const harness = pluginHarness()
    registerServices(harness.plugin, {})
    const preview = requireService(harness.services, 'fusion.previewSelection')
    const longCatalog = Array.from({ length: 500 }, (_, index) =>
      model({
        route: 'anthropic',
        provider: 'anthropic',
        id: `custom-model-${index}-${'x'.repeat(80)}`,
      }),
    )
    const output = (await preview.handler(
      {},
      serviceContext({ catalog: longCatalog }),
    )) as unknown as FusionPreview
    expect(inspectJsonData(output, 32768).ok).toBe(true)
    expect(output.models.length).toBeLessThan(longCatalog.length)
    expect(output.rationale?.warnings).toContain('models_truncated_to_fit_32768_byte_service_result')
  })

  it('stages a manual selection once in owner storage and consumes it across store instances', async () => {
    const harness = pluginHarness()
    const consume = registerServices(harness.plugin, {})
    const stage = requireService(harness.services, 'fusion.stageSelection')
    const backing: Backing = { values: new Map(), transactions: 0 }
    const firstStore = memoryStore(backing)
    const secondStore = memoryStore(backing)
    const ctx = serviceContext({ catalog: catalog(), store: firstStore, operationId: 'operation-1' })

    const firstPrepare = await stage.prepare?.(manualInput, ctx)
    const secondPrepare = await stage.prepare?.(manualInput, ctx)
    expect(firstPrepare).toEqual(secondPrepare)
    expect(firstPrepare?.presentation).toMatchObject({
      sessionKey: manualInput.sessionKey,
      planner: manualInput.planner,
      worker: manualInput.worker,
    })

    const output = (await stage.handler(
      { ...manualInput, plannerThinking: 'xhigh', workerThinking: 'low' },
      ctx,
    )) as unknown as {
      staged: boolean
      resolvedSelection: FusionSelection
    }
    expect(output.staged).toBe(true)
    expect(output.resolvedSelection.mode).toEqual({ planner: 'manual', worker: 'manual' })
    expect(output.resolvedSelection.planner.defaultThinking).toBe('xhigh')
    expect(output.resolvedSelection.worker.defaultThinking).toBe('low')
    expect(backing.values.size).toBe(1)
    const stored = [...backing.values.values()][0] as { sessionKey?: string; operationId?: string }
    expect(stored.sessionKey).toBe(manualInput.sessionKey)
    expect(stored.operationId).toBe('operation-1')

    expect(consume(manualInput.sessionKey, secondStore)).toEqual(output.resolvedSelection)
    expect(backing.values.size).toBe(0)
    expect(consume(manualInput.sessionKey, firstStore)).toBeUndefined()
    expect(backing.transactions).toBeGreaterThan(0)
  })

  it('expires staged selections after twenty-four hours and cleans all expired rows in the same transaction', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const harness = pluginHarness()
    const consume = registerServices(harness.plugin, {})
    const stage = requireService(harness.services, 'fusion.stageSelection')
    const backing: Backing = { values: new Map(), transactions: 0 }
    const store = memoryStore(backing)
    const ctx = serviceContext({ catalog: catalog(), store, operationId: 'operation-1' })
    await stage.handler(manualInput, ctx)
    await stage.handler(
      { ...manualInput, sessionKey: 'session-2' },
      serviceContext({ catalog: catalog(), store, operationId: 'operation-2' }),
    )
    expect(backing.values.size).toBe(2)

    vi.setSystemTime(1_000_000 + 24 * 60 * 60 * 1000 + 1)
    expect(consume(manualInput.sessionKey, store)).toBeUndefined()
    expect(backing.values.size).toBe(0)
  })

  it('rejects invalid manual staging and never falls back when store or operation authority is missing', async () => {
    const harness = pluginHarness()
    const consume = registerServices(harness.plugin, {})
    const stage = requireService(harness.services, 'fusion.stageSelection')
    const backing: Backing = { values: new Map(), transactions: 0 }
    const store = memoryStore(backing)

    await expect(
      stage.handler(
        { ...manualInput, planner: 'missing/model' },
        serviceContext({
          catalog: catalog(),
          store,
          operationId: 'operation-1',
        }),
      ),
    ).rejects.toThrow('manual_planner_not_eligible')
    await expect(
      stage.handler(
        { ...manualInput, workerThinking: 'max' },
        serviceContext({
          catalog: catalog(),
          store,
          operationId: 'operation-1',
        }),
      ),
    ).rejects.toThrow('unsupported_worker_thinking')
    expect(backing.values.size).toBe(0)

    await expect(
      stage.handler(manualInput, serviceContext({ catalog: catalog(), operationId: 'operation-1' })),
    ).rejects.toThrow('staged-selection store is unavailable')
    await expect(stage.handler(manualInput, serviceContext({ catalog: catalog(), store }))).rejects.toThrow(
      'operation id is unavailable',
    )
    expect(() => consume(manualInput.sessionKey)).toThrow('staged-selection store is unavailable')
    expect(consume('never-staged', store)).toBeUndefined()
  })
})
