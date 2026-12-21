import { toolDescribeTool, toolSearchTool } from '@agnes/base'
import { presetDefaults, ToolRegistry } from '@agnes/core'
import {
  actor,
  fakeProvider,
  fakeSeams,
  offlineBounds,
  openSession,
  testModelRecord,
  textTurn,
  toolTurn,
} from '@agnes/core/testkit'
import type { ToolContext } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { expect, it, vi } from 'vitest'
import { createBridge } from '../src/extensions/code-mode/bridge.js'
import { createRunCodeTool } from '../src/index.js'
import { layeredSession } from './fixtures/layered-session.js'
import { tool } from './fixtures/sdk.js'

it('returns a nested tool structured result through the real core re-entry path', async () => {
  const registry = new ToolRegistry()
  const target = tool('structured_target')
  target.execute = async () => ({
    content: [{ type: 'text', text: 'human fallback' }],
    structured: { rows: 2, source: 'actual child result' },
  })
  const probe = tool('structured_bridge_probe')
  let reply: unknown
  probe.execute = async (_args, ctx) => {
    reply = await createBridge(ctx)({
      jsonrpc: '2.0',
      id: 'structured',
      method: 'bridge.tools.invoke',
      params: { name: 'structured_target', args: {} },
    })
    return { content: [{ type: 'text', text: JSON.stringify(reply) }] }
  }
  registry.add(target, { source: 'fixture/bridge', trust: 'trusted' })
  registry.add(probe, { source: 'fixture/bridge', trust: 'trusted' })
  const provider = fakeProvider([toolTurn('structured_bridge_probe', {}), textTurn('done')])
  const { session } = await openSession({ registry, provider })
  try {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'run structured probe' }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 'structured',
      result: { rows: 2, source: 'actual child result' },
    })
  } finally {
    await session.close()
  }
})

it('a real model tool call writes a plan through core and returns its actual depth refusal', async () => {
  const registry = new ToolRegistry()
  const def = tool('bridge_probe')
  const replies: unknown[] = []
  def.execute = async (_args, ctx) => {
    const bridge = createBridge(ctx)
    replies.push(
      await bridge({
        jsonrpc: '2.0',
        id: 'plan',
        method: 'bridge.plan.set',
        params: { items: [{ id: 'work', text: 'verified bridge plan', status: 'todo' }] },
      }),
    )
    replies.push(
      await bridge({
        jsonrpc: '2.0',
        id: 'depth',
        method: 'bridge.tools.invoke',
        params: { name: 'read', args: {} },
      }),
    )
    return { content: [{ type: 'text', text: JSON.stringify(replies) }] }
  }
  registry.add(def, { source: 'fixture/bridge', trust: 'trusted' })
  const preset = presetDefaults()
  preset.depthLimit = 0
  const provider = fakeProvider([toolTurn('bridge_probe', {}), textTurn('done')])
  const { session, log } = await openSession({ registry, preset, provider })
  try {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'run the bridge check' }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(log.latest('plan.items')).toEqual({
      items: [{ id: 'work', text: 'verified bridge plan', status: 'todo' }],
    })
    expect(replies[0]).toMatchObject({ jsonrpc: '2.0', id: 'plan', result: { seq: expect.any(Number) } })
    expect(replies[1]).toEqual({
      jsonrpc: '2.0',
      id: 'depth',
      error: { code: 1003, message: 'DEPTH_EXCEEDED' },
    })
    expect(provider.requests).toHaveLength(2)
    expect(JSON.stringify(provider.requests[1])).toContain('DEPTH_EXCEEDED')
  } finally {
    await session.close()
  }
})

const invokeFrame = (id: number, name: string) =>
  ({ jsonrpc: '2.0', id, method: 'bridge.tools.invoke', params: { name, args: {} } }) as const

it('refuses calls after a 1006', async () => {
  const invoke = vi.fn(async () => {
    throw Object.assign(new Error('parked'), { code: 'PARKED' })
  })
  const ctx = {
    signal: new AbortController().signal,
    tools: { invoke, list: () => [] },
  } as unknown as ToolContext
  const bridge = createBridge(ctx)
  expect(await bridge(invokeFrame(1, 'write'))).toMatchObject({ id: 1, error: { code: 1006 } })
  expect(await bridge(invokeFrame(2, 'read'))).toMatchObject({ id: 2, error: { code: 1006 } })
  expect(invoke).toHaveBeenCalledTimes(1)
  // Only the call that reached a tool is recorded, and as pending rather than error.
  expect(bridge.calls()).toEqual([{ name: 'write', status: 'pending', readOnly: false }])
})

it('records a parked call as pending, whether it threw or returned its code', async () => {
  const invoke = vi.fn(async (name: string) => {
    if (name === 'shell') throw Object.assign(new Error('parked'), { code: 'PARKED' })
    return {
      content: [{ type: 'text', text: 'waiting' }],
      isError: true,
      details: { code: 'APPROVAL_PENDING' },
    }
  })
  const list = () => [{ name: 'read', meta: { isReadOnly: true } }]
  const ctx = { signal: new AbortController().signal, tools: { invoke, list } } as unknown as ToolContext
  const shell = createBridge(ctx)
  expect(await shell(invokeFrame(1, 'shell'))).toMatchObject({ error: { code: 1006 } })
  expect(shell.calls()).toEqual([{ name: 'shell', status: 'pending', readOnly: false }])
  const read = createBridge(ctx)
  expect(await read(invokeFrame(1, 'read'))).toMatchObject({ error: { code: 1006 } })
  expect(read.calls()).toEqual([{ name: 'read', status: 'pending', readOnly: true }])
})

it('records each nested call with its outcome and read-only flag', async () => {
  const invoke = vi.fn(async (name: string) => {
    if (name === 'shell') throw Object.assign(new Error('failed'), { code: 'APPROVAL_REJECTED' })
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const list = () => [
    { name: 'read', meta: { isReadOnly: true } },
    { name: 'write', meta: { isReadOnly: false } },
  ]
  const ctx = { signal: new AbortController().signal, tools: { invoke, list } } as unknown as ToolContext
  const bridge = createBridge(ctx)
  for (const [id, name] of [
    [1, 'write'],
    [2, 'read'],
    [3, 'shell'],
    [4, 'mystery'],
  ] as const) {
    await bridge(invokeFrame(id, name))
  }
  expect(bridge.calls()).toEqual([
    { name: 'write', status: 'ok', readOnly: false },
    { name: 'read', status: 'ok', readOnly: true },
    { name: 'shell', status: 'error', readOnly: false },
    { name: 'mystery', status: 'ok', readOnly: false },
  ])
})

it('binds code-mode reentry to the offered Base discovery result and the live MCP registration', async () => {
  const name = 'mcp__notes__read'
  const registry = new ToolRegistry()
  const owner = { source: 'fixture/catalog', trust: 'builtin' as const }
  const index = { get: () => undefined, search: () => [], discoverySources: () => [] }
  registry.add(toolSearchTool(index), owner)
  registry.add(toolDescribeTool(index), owner)
  const probe = tool('bridge_probe')
  const replies: unknown[] = []
  probe.execute = async (_, ctx) => {
    replies.push(await createBridge(ctx)(invokeFrame(1, name)))
    return { content: [] }
  }
  registry.add(probe, owner)
  let runs = 0
  const target = tool(name, Type.Object({}), true)
  target.meta.deferLoading = 'auto'
  target.modelParameters = Type.Object({
    selector: Type.Optional(Type.String({ description: 'x'.repeat(17000) })),
  })
  target.execute = async () => {
    runs++
    return { content: [], structured: { observed: true } }
  }
  const probeTurn = toolTurn(probe.name, {})
  const end = textTurn('done')
  const describe = toolTurn('tool_describe', { name: 'read' })
  const fake = fakeProvider([
    end,
    toolTurn('tool_search', { query: 'notes' }),
    probeTurn,
    describe,
    probeTurn,
    end,
    probeTurn,
    end,
    describe,
    probeTurn,
    end,
    probeTurn,
    end,
  ])
  const { session, close } = await layeredSession({
    registry,
    provider: {
      models: () => [testModelRecord({ contextWindow: 128000 })],
      localBounds: offlineBounds,
      physicalSendGate: true,
      async *infer(req, opts) {
        const check = await opts.beforePhysicalSend!({
          attemptId: crypto.randomUUID(),
          route: req.route,
          model: req.model,
          sentHash: req.derivedHash,
        })
        check?.()
        opts.onPhysicalDispatch?.()
        yield* fake.infer(req, opts)
      },
    },
  })
  const run = async () => {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
  }
  try {
    await run()
    const remove = registry.add(target, owner)
    await run()
    expect(replies).toMatchObject([{ error: {} }, { result: { observed: true } }])
    expect(runs).toBe(1)
    expect(JSON.stringify(fake.requests[2]!.messages)).toContain('Deferred in this request')
    const original = registry.resolve(name)!.definitionFingerprint
    remove()
    const replace = registry.add(target, owner)
    await run()
    expect(replies.at(-1)).toMatchObject({ error: {} })
    await run()
    expect(runs).toBe(2)
    replace()
    registry.add(
      {
        ...target,
        modelParameters: Type.Object({
          newSelector: Type.Optional(Type.String({ description: 'y'.repeat(17000) })),
        }),
      },
      owner,
    )
    expect(registry.resolve(name)!.definitionFingerprint).toBe(original)
    await run()
    expect(replies.at(-1)).toMatchObject({ error: {} })
    expect(runs).toBe(2)
    expect(fake.requests.map((r) => r.tools.some((t) => t.name === name))).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
      false,
      false,
      false,
      true,
      true,
      false,
      false,
    ])
  } finally {
    await close()
  }
})

it.each(['inline', 'resumed'] as const)(
  'executes a run_code cell with %s approval and its request-scoped helpers',
  async (approval) => {
    const registry = new ToolRegistry()
    const owner = { source: 'agnes/code-mode', trust: 'builtin' as const }
    const replies: unknown[] = []
    const runCode = createRunCodeTool({
      language: 'typescript',
      acquire: async () => ({
        language: 'typescript',
        state: 'stateless',
        isolation: 'process',
        start: async () => {},
        shutdown: async () => {},
        interrupt: async () => {},
        kill: async () => {},
        probe: async () => ({ ok: true, version: 'fixture' }),
        run: async ({ bindings }) => {
          replies.push(
            await bindings(invokeFrame(1, 'allowed_read')),
            await bindings(invokeFrame(2, 'deferred_read')),
          )
          if (approval === 'inline' && replies.length === 2) {
            const frame = invokeFrame(3, 'tool_describe')
            const result = await bindings({
              ...frame,
              params: { name: 'tool_describe', args: { name: 'deferred_read' } },
            })
            expect(result).toHaveProperty('result')
          }
          return { status: 'ok', stdout: '', stderr: '', durationMs: 1, subcalls: 2 }
        },
      }),
      bridge: (ctx) => createBridge(ctx, { toolsOnly: true }),
      limits: () => ({ language: 'typescript', wallMs: 1000, maxOutputChars: 4096, maxParallelSubCalls: 2 }),
    })
    registry.add(runCode, owner)
    registry.add(toolDescribeTool({ get: () => undefined, search: () => [] }), owner)
    for (const name of ['allowed_read', 'deferred_read'])
      registry.add(
        {
          ...tool(name, Type.Object({}), name === 'deferred_read'),
          execute: async () => ({ content: [], structured: { read: true } }),
        },
        owner,
      )
    const cell = toolTurn('run_code', { code: 'inspect()' })
    const fake = fakeProvider([
      cell,
      ...(approval === 'inline' ? [cell] : []),
      textTurn('ok'),
      cell,
      textTurn('ok'),
    ])
    const preset = presetDefaults()
    preset.disclosure = 'code'
    const approved: string[] = []
    const { session, close } = await layeredSession({
      registry,
      preset,
      seams: fakeSeams({
        approval: {
          ask: async (request) => {
            if (request.tool) approved.push(request.tool.name)
            if (approval === 'resumed') return { verdict: 'unavailable', reason: 'no-handler' }
            return { verdict: 'allowed-once', answeredBy: actor }
          },
        },
      }),
      provider: {
        models: () => [testModelRecord({ contextWindow: 128000 })],
        localBounds: offlineBounds,
        physicalSendGate: true,
        async *infer(req, opts) {
          const check = await opts.beforePhysicalSend!({
            attemptId: crypto.randomUUID(),
            model: req.model,
            route: req.route,
            sentHash: req.derivedHash,
          })
          check?.()
          opts.onPhysicalDispatch?.()
          yield* fake.infer(req, opts)
        },
      },
    })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Read status' }] })
      const run = () => session.run({ until: 'turn-end', signal: new AbortController().signal })
      const first = await run()
      if (approval === 'resumed') {
        expect(first.reason).toBe('parked')
        expect(replies).toEqual([])
        const [pending] = await session.decisions.list()
        await session.decisions.answer(
          {
            handle: pending!.handle,
            revision: 1,
            commandId: 'approve-cell',
            response: { option: 'allowed-once', value: null },
          },
          { actor, category: 'human', authorize: () => {} },
        )
        await run()
      }
      expect(approved).toContain('run_code')
      expect(fake.requests[0]?.tools.map((t) => t.name)).toEqual(['run_code'])
      expect(replies.slice(0, 2)).toMatchObject([{ result: { read: true } }, { error: {} }])
      if (approval === 'inline') {
        expect(replies.slice(2)).toMatchObject([{ result: { read: true } }, { result: { read: true } }])
        await session.setToolFilter({ deny: ['deferred_read'] })
        await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Read status' }] })
        await run()
        expect(replies.slice(4)).toMatchObject([{ result: { read: true } }, { error: {} }])
      }
    } finally {
      await close()
    }
  },
)
