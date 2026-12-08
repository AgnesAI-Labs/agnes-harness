import type { ContextBreakdownDiag } from '@agnes/core-common/context-diagnostics'
import type { ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { expect, it, vi } from 'vitest'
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

it.each([
  ['offered', true, false],
  ['absent', false, false],
  ['revoked', true, true],
] as const)(
  'checks delayed Loop calls against the selecting fast request (%s)',
  async (_mode, offered, revoked) => {
    let reads = 0
    const { session, revoke, log } = await fixture([toolTurn('read', {}), textTurn('second')], {
      tool: readTool(async () => {
        reads++
        return { content: [{ type: 'text', text: 'private receipt' }] }
      }),
    })
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
    await session.acceptInput()
    const ctx = await createLoopContext(session)
    const signal = new AbortController().signal
    const first = await ctx.model.complete(
      await ctx.prepareRequest({ slot: 'fast', tools: offered ? ['read'] : [] }),
      signal,
    )
    const selected = first.find((e) => e.type === 'toolcall_end')!
    if (revoked) revoke()
    await ctx.model.complete(await ctx.prepareRequest({ tools: offered && !revoked ? [] : ['read'] }), signal)
    for (const announce of [false, true]) {
      const id = 'read-' + announce
      const response = await ctx.tools.execute(
        { ...selected.call, invocationId: id },
        signal,
        announce ? { announce: true } : undefined,
      )
      expect(response.isError === true).toBe(!offered || revoked)
    }
    expect(reads).toBe(offered && !revoked ? 2 : 0)
    const diagnostics = (
      await log.scan({ type: 'x/core/context-breakdown', toSeq: session.lastSeq })
    ).flatMap((row) => (row.data as ContextBreakdownDiag).diagnostics ?? [])
    expect(cacheReadTotals(diagnostics).all.attempts).toBe(1)
    expect(cacheReadTotals(diagnostics, 'fast').all.attempts).toBe(1)
    if (offered && !revoked) {
      expect(await ctx.effects.status('read-false')).toMatchObject({
        status: 'responded',
        result: { content: [{ text: 'private receipt' }] },
      })
      revoke()
      expect(await ctx.effects.status('read-false')).toMatchObject({ status: 'may-have-sent' })
    }
  },
)

it('refuses a delayed Loop call selected by two distinct physical requests', async () => {
  const { session } = await fixture([toolTurn('read', {}), toolTurn('read', {})])
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
  await session.acceptInput()
  const ctx = await createLoopContext(session)
  const signal = new AbortController().signal
  for (const tools of [['read'], []]) await ctx.model.complete(await ctx.prepareRequest({ tools }), signal)
  for (const announce of [false, true]) {
    const invocationId = 'ambiguous-' + announce
    await expect(
      ctx.tools.execute(
        { name: 'read', args: {}, invocationId },
        signal,
        announce ? { announce } : undefined,
      ),
    ).rejects.toThrow('one original request')
    expect((await ctx.effects.status(invocationId)).status).toBe('not-sent')
  }
})

it.each(['adjacent', 'late'] as const)(
  'rechecks read permission on a recovered %s tool response',
  async (branch) => {
    const { session, log, revoke } = await fixture([toolTurn('read', {})], {
      tool: readTool(async () => ({
        content: [{ type: 'text', text: 'adjacent body' }],
        structured: { source: 'adjacent' },
      })),
    })
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
    await session.acceptInput()
    const ctx = await createLoopContext(session)
    const signal = new AbortController().signal
    await ctx.model.complete(await ctx.prepareRequest(), signal)
    // Simulate a crash after the author receipt but before the Loop driver records it.
    const append = log.append.bind(log)
    const interrupted = vi.spyOn(log, 'append').mockImplementation((rows, opts) => {
      if (
        rows.some(
          (r) => r.type === 'x/core/loop-invocation' && (r.data as { status: string }).status === 'responded',
        )
      )
        throw new Error('driver stopped')
      return append(rows, opts)
    })
    await expect(
      ctx.tools.execute({ name: 'read', args: {}, invocationId: 'lookup' }, signal),
    ).rejects.toThrow('driver stopped')
    interrupted.mockRestore()
    if (branch === 'late') {
      const intents = await log.scan({ type: 'effect/intent', toSeq: session.lastSeq })
      const intent = intents.find((r) => (r.data as { kind: string }).kind === 'tool')!
      const data = intent.data as { effectId: string; tool: { toolUseId: string } }
      await log.append([
        session.ev(
          'x/core/late-effect-receipt',
          {
            version: 1,
            effects: [{ effectId: data.effectId }],
            receipts: [
              {
                type: 'x/core/tool-response',
                data: {
                  version: 1,
                  toolUseId: data.tool.toolUseId,
                  result: { content: [{ type: 'text', text: 'late body' }] },
                },
              },
            ],
          },
          { ignorable: true, sourceEventSeqs: [intent.seq] },
        ),
      ])
    }
    expect(await ctx.effects.status('lookup')).toMatchObject({
      status: 'responded',
      result: { content: [{ text: branch + ' body' }] },
    })
    revoke()
    expect(await ctx.effects.status('lookup')).toEqual({
      status: 'may-have-sent',
      invocationId: 'lookup',
      checkpoint: null,
    })
  },
)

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
