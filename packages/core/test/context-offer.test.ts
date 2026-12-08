import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import type { ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { expect, it } from 'vitest'
import { cacheReadTotals } from '../src/execution/request-composition.js'
import { createLoopContext } from '../src/loop/ports.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { cleanup, fixture } from './helpers/context-pipeline.js'
import { sentFor, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, readTool } from './helpers/open-session.js'

it('serializes two prebuilt schemas at the commit head, including a stable retry after reopen', async () => {
  const { session, open } = await fixture([textTurn('ok')])
  const accept = async (s: typeof session) => {
    await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
    await s.acceptInput()
    return createLoopContext(s)
  }
  const signal = new AbortController().signal
  const ctx = await accept(session)
  const a = await ctx.prepareRequest({ tools: [] })
  const b = await ctx.prepareRequest({ tools: ['read'] })
  await ctx.model.complete(a, signal)
  await ctx.model.complete(b, signal)
  await ctx.events.finish('completed')
  await session.close()
  const { session: resumed } = await open()
  cleanup.push(() => resumed.close())
  const fresh = await accept(resumed)
  await fresh.model.complete(await fresh.prepareRequest({ tools: ['read'] }), signal)
  const rows = await resumed.scan({ type: 'x/core/context-breakdown', toSeq: resumed.lastSeq })
  expect(
    rows
      .flatMap((r) => (r.data as ContextBreakdownDiag).diagnostics ?? [])
      .filter((d) => d.decision === 'auth-epoch')
      .map((d) => d.prefixEpoch),
  ).toEqual([1, 2, 2])
})

it('invalidates an already selected read when its original disclosure authority changes', async () => {
  let executed = 0
  const { session, revoke, log } = await fixture([toolTurn('read', {}), textTurn('fresh')], {
    tool: readTool(async () => {
      executed++
      return { content: [] }
    }),
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
  for (let i = 0; i < 8 && session.op()?.phase.kind !== 'tools'; i++) await session.step()
  expect(session.op()?.phase.kind).toBe('tools')
  revoke()
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(executed).toBe(0)
  const [row] = await log.scan({ type: 'tool/result', limit: 1 })
  expect(row?.data).toMatchObject({ code: 'TOOL_NOT_DISCLOSED' })
})

it('settles automatic disclosure at the filtered catalog threshold and with a denied discovery partner', async () => {
  const registry = new ToolRegistry()
  const base = readTool() as ToolDef
  const names = Array.from({ length: 16 }, (_, i) => 'auto_' + i)
  for (const name of ['tool_search', 'tool_describe', ...names])
    registry.add(
      { ...base, name, meta: { ...base.meta, deferLoading: names.includes(name) ? 'auto' : false } },
      { source: 'catalog', trust: 'builtin' },
    )
  const sizes: number[] = []
  for (const deny of [[], [names[0]!], ['tool_describe']]) {
    const { session, fake } = await fixture([textTurn('ok')], { deps: { registry } })
    if (deny.length) await session.setToolFilter({ deny })
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    sizes.push(fake.requests[0]!.tools.filter((t) => names.includes(t.name)).length)
  }
  expect(sizes).toEqual([0, 15, 16])
})

it('reconciles a late raw usage receipt after cancelling a public model iterator', async () => {
  let terminal: import('../src/request/context-send.js').SendOptions['observeTerminal']
  const { session, log } = await fixture([], {
    deps: {
      provider: {
        models: () => [],
        physicalSendGate: true,
        async *infer(req, transport) {
          const check = await transport.beforePhysicalSend!({
            attemptId: 'late',
            route: req.route,
            model: req.model,
            sentHash: req.derivedHash,
          })
          check?.()
          transport.onPhysicalDispatch?.()
          terminal = transport.observeTerminal
          yield sentFor(req)
          yield { type: 'text_delta', delta: 'first' }
          yield { type: 'done', reason: 'stop' }
        },
      },
    },
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
  await session.acceptInput()
  const ctx = await createLoopContext(session)
  const controller = new AbortController()
  const req = await ctx.prepareRequest({ invocationId: 'late' })
  const stream = ctx.model.stream(req, controller.signal)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toMatchObject({ type: 'sent' })
  controller.abort()
  await stream.return?.()
  const totals = async () =>
    cacheReadTotals(
      (await log.scan({ type: 'x/core/context-breakdown', toSeq: session.lastSeq })).flatMap(
        (e) => (e.data as ContextBreakdownDiag).diagnostics ?? [],
      ),
    ).all
  expect(await totals()).toMatchObject({ attempts: 1, missing: 1, rate: null })
  await terminal!({
    attemptId: 'late',
    provider: 'local',
    account: 'fixture',
    inputTotal: 20,
    output: 1,
    finishReasons: ['stop'],
    cachedRead: 5,
  } as Parameters<NonNullable<typeof terminal>>[0])
  expect(await totals()).toMatchObject({ attempts: 1, missing: 0, rate: 0.25 })
})

it.each([4000, 4001])('uses the admitted model schema at %i estimated auto tokens', async (tokens) => {
  const registry = new ToolRegistry()
  const base = readTool() as ToolDef
  const owner = { source: 'fixture', trust: 'builtin' as const }
  registry.add({ ...base, name: 'tool_search' }, owner)
  registry.add(
    {
      ...base,
      name: 'tool_describe',
      parameters: Type.Object({ name: Type.String() }),
      execute: async (_args, ctx) => {
        await ctx.tools.disclose?.('auto_read')
        return { content: [] }
      },
    },
    owner,
  )
  const modelParameters = Type.Object({ id: Type.String({ description: '' }) })
  const tool = {
    ...base,
    name: 'auto_read',
    description: 'auto',
    modelParameters,
    meta: { ...base.meta, deferLoading: 'auto' as const },
  }
  const overhead = (tool.name + tool.description + JSON.stringify(modelParameters)).length
  modelParameters.properties.id.description = 'x'.repeat(4 * tokens - overhead)
  registry.add(tool, owner)
  const { session, fake } = await fixture([toolTurn('tool_describe', { name: tool.name }), textTurn('ok')], {
    deps: { registry },
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(fake.requests.map((r) => r.tools.some((t) => t.name === tool.name))).toEqual([tokens === 4000, true])
})

it('permits the fixed builtin renderer only from its offered parent attempt', async () => {
  const registry = new ToolRegistry()
  const base = readTool() as ToolDef
  const targets: string[] = []
  for (const name of ['ask_user_question', 'arbitrary'])
    registry.add(
      {
        ...base,
        name,
        execute: async (_, ctx) => {
          const result = await ctx.tools.invoke('ui_render', {}, { signal: ctx.signal })
          return { content: [{ type: 'text', text: String(result.isError === true) }] }
        },
      },
      { source: 'builtin', trust: 'builtin' },
    )
  registry.add(
    {
      ...base,
      name: 'ui_render',
      meta: { ...base.meta, isReadOnly: false, isPresentational: true, replay: 'idempotent' },
      execute: async () => {
        targets.push('render')
        return { content: [] }
      },
    },
    { source: 'builtin', trust: 'builtin' },
  )
  const { session } = await fixture([textTurn('ready')], { deps: { registry } })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
  await session.acceptInput()
  const ctx = await createLoopContext(session)
  const signal = new AbortController().signal
  const req = await ctx.prepareRequest({ tools: ['ask_user_question', 'arbitrary'] })
  await ctx.model.complete(req, signal)
  for (const name of ['arbitrary', 'ask_user_question']) {
    const result = await ctx.tools.execute({ name, args: {} }, signal)
    expect(result.content).toMatchObject([{ text: String(name === 'arbitrary') }])
  }
  expect(targets).toEqual(['render'])
})
