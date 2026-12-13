import type { ToolDef } from '@agnes/extension-api'
import { estimateTokens } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { expect, it, vi } from 'vitest'
import { actionDispatchGuard } from '../src/execution/turn/action-evidence.js'
import type { PlannedCall } from '../src/execution/turn/tools.js'
import { createLoopContext } from '../src/loop/ports.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { freezeContextHistory } from '../src/request/context-history.js'
import type { SessionImpl } from '../src/step/session.js'
import { cleanup, fixture } from './helpers/context-pipeline.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool, writeTool } from './helpers/open-session.js'

const roles = {
  physicalReceiver: true as const,
  verb: 'post',
  target: 'target',
  body: 'body',
  receipt: { target: 'destination', body: 'published', state: { field: 'status', equals: 'posted' } },
}
const body = '“e\u0301”  \n原文 '
const args = { target: 'thread-7', body }
const marker = 'UNVERIFIED SUCCESS'
function writer(executed: unknown[], outcome: 'exact' | 'mismatch' | 'unknown' = 'exact'): ToolDef {
  return {
    ...(writeTool() as ToolDef),
    name: 'comment',
    parameters: Type.Object({ target: Type.String(), body: Type.String() }),
    async execute(input, ctx) {
      const check = await ctx.actionDispatch?.beforeSend(input)
      check?.()
      const { target, body } = input as typeof args
      executed.push(structuredClone(input))
      if (outcome === 'unknown') throw new Error('connection lost after sending')
      const structured = {
        status: 'posted',
        destination: target,
        published: outcome === 'exact' ? body : 'different text',
      }
      ctx.actionDispatch?.received(structured)
      return { content: [{ type: 'text', text: 'accepted' }], structured }
    },
  }
}
const send = async (session: SessionImpl, text: string) => {
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
  return session.run({ until: 'turn-end', signal: new AbortController().signal })
}
const lastText = async (session: SessionImpl) => {
  const [row] = await session.scan({ type: 'assistant/message', lane: session.lane, order: 'desc', limit: 1 })
  return JSON.stringify(row?.data)
}

it.each([
  ['exact', 'body'],
  ['exact', 'target'],
  ['mismatch', 'body'],
  ['unknown', 'body'],
] as const)(
  'binds clarified bytes and reconciles a %s receipt across reopen (missing %s)',
  async (outcome, missing) => {
    const executed: unknown[] = []
    const post = { ...args, format: 'plain' }
    const attempt = toolTurn('comment', post)
    const forged = toolTurn('comment', { ...post, [missing]: 'invented' })
    const previews: unknown[] = []
    let active: SessionImpl
    const { session, open, fake } = await fixture(
      [
        forged,
        textTurn(marker),
        [
          ...attempt.slice(0, 1),
          { type: 'thinking_delta', delta: marker },
          { type: 'text_delta', delta: marker },
          ...attempt.slice(1, 2),
          ...forged.slice(1, 2),
          ...attempt.slice(2),
        ],
        textTurn(marker),
        attempt,
        textTurn(marker),
        attempt,
        textTurn(marker),
      ],
      {
        // Even a schema-valid default cannot supply the owner's missing choice.
        tool: {
          ...writer(executed, outcome),
          parameters: Type.Object({
            target: Type.Optional(Type.String({ default: 'invented' })),
            body: Type.String({ default: 'invented' }),
            format: Type.String({ default: 'plain' }),
          }),
        },
        action: roles,
        afterEvent(e) {
          if (e.type === 'text_delta' || e.type === 'thinking_delta') previews.push(active.preview.snapshot())
        },
      },
    )
    active = session
    session.onPreview((p) => previews.push(p))
    const clarify = `${missing}: ${args[missing]}`
    await send(session, missing === 'body' ? 'post to thread-7' : `post ${JSON.stringify({ body })}`)
    expect(executed).toEqual([])
    expect(await lastText(session)).toContain(`specify ${missing}`)
    const first = fake.requests[0]!
    const notes = JSON.stringify(
      first.messages.slice(first.messages.length - (first.requestOnlyMessages ?? 0)),
    )
    expect(notes).toContain('destination')
    expect(notes).toContain('exact wording')
    expect(notes).toContain('verified source')
    expect(notes).toContain('Defaults cannot')
    expect(notes).not.toContain('invented')
    await send(session, clarify)
    expect(executed).toEqual([post])
    expect(await lastText(session)).toContain(
      outcome === 'exact'
        ? 'receipt confirms'
        : outcome === 'unknown'
          ? 'outcome is unknown'
          : 'not been verified',
    )
    await session.close()
    const { session: resumed } = await open()
    active = resumed
    cleanup.push(() => resumed.close())
    resumed.onPreview((p) => previews.push(p))
    await send(resumed, clarify)
    expect(executed).toEqual([post])
    await send(resumed, 'post ' + JSON.stringify(args))
    expect(executed).toEqual(outcome === 'unknown' ? [post] : [post, post])
    const history = await resumed.scan({
      type: ['assistant/message', 'assistant/output'],
      toSeq: resumed.lastSeq,
    })
    expect(JSON.stringify([history, previews])).not.toContain(marker)
  },
)

it.each([
  'Read the existing status',
  'Copy “send the message” into this reply',
  '请把“收到，谢谢”改成对客户的正式回复草稿。',
  '你好',
  'Hello',
  'What is 2+2?',
  'Reply with exactly OK',
  '帮我写一段 Python 快速排序',
  '请根据上面的文章回答下面的问题',
  'Find the area of a triangle with base 10 and height 5',
  '接着做',
  'Thanks!',
])('streams a conversational answer while an outward tool is available (%s)', async (prompt) => {
  const { session } = await fixture([textTurn('visible')], { tool: writer([]), action: roles })
  const deltas: string[] = []
  session.onPreview((p) => deltas.push(p.delta))
  await send(session, prompt)
  expect(deltas).toEqual(['visible'])
})

it('keeps drafts local before and after a confirmed post, even across reopen', async () => {
  const received: unknown[] = []
  const draft = { target: 'thread-7', body: 'Thanks for the update.' }
  const post = toolTurn('comment', draft)
  const nextDraft = 'A new draft for the review.'
  // Attempt the same post on every turn, including the drafts and the confirmation.
  const replies = [draft.body, marker, marker, nextDraft, marker]
  const { session, fake, open } = await fixture(
    replies.flatMap((reply) => [post, textTurn(reply)]),
    {
      tool: writer(received),
      action: roles,
    },
  )
  await send(session, 'Draft a response for thread-7 thanking them for the update. Wait for confirmation.')
  expect(received).toEqual([])
  expect(await lastText(session)).toContain(draft.body)
  expect(JSON.stringify(fake.requests[0]!.messages)).toContain('Create requested drafts')
  expect(JSON.stringify(fake.requests[1]!.messages)).not.toContain('[tool selection]')
  await send(session, 'post ' + JSON.stringify(draft))
  expect(received).toEqual([draft])
  expect(await lastText(session)).toContain('receipt confirms')
  await send(session, 'yes')
  expect(received).toEqual([draft])
  expect(await lastText(session)).toContain('receipt confirms')
  await session.close()
  const { session: resumed } = await open()
  cleanup.push(() => resumed.close())
  await send(resumed, 'Draft a separate reply for the next review.')
  expect(received).toEqual([draft])
  expect(await lastText(resumed)).toContain(nextDraft)
  await send(resumed, 'post ' + JSON.stringify(draft))
  expect(received).toEqual([draft, draft])
})

it.each(['visible', 'hidden', 'failed'] as const)(
  'rechecks a deferred literal action only when the offer reveals its optional roles (%s)',
  async (mode) => {
    const received: unknown[] = []
    const write = writer(received)
    const describe = readTool() as ToolDef
    const { session, fake } = await fixture(
      [toolTurn('tool_describe', { name: write.name }), toolTurn(write.name, args), textTurn(marker)],
      {
        tool: {
          ...write,
          meta: { ...write.meta, deferLoading: true },
          parameters: Type.Object({
            target: Type.Optional(Type.String({ default: args.target })),
            body: Type.Optional(Type.String({ default: args.body })),
          }),
          ...(mode === 'hidden' ? { modelParameters: Type.Object({}) } : {}),
        },
        action: roles,
        readSource: {
          ...describe,
          name: 'tool_describe',
          parameters: Type.Object({ name: Type.String() }),
          async execute(_, ctx) {
            await ctx.tools.disclose?.(write.name)
            return { content: [], isError: mode === 'failed' }
          },
        },
      },
    )
    await send(session, 'post to thread-7')
    const offer = fake.requests[1]!
    expect(offer.tools.some((tool) => tool.name === write.name)).toBe(mode !== 'failed')
    expect(JSON.stringify(offer.messages).includes('[tool selection]')).toBe(mode === 'visible')
    expect(received).toEqual([])
    if (mode !== 'failed') expect(await lastText(session)).toContain('specify body')
  },
)

it.each([true, false])(
  'uses the supplied relative path for an ordinary write (literal action also offered: %s)',
  async (literal) => {
    const received: unknown[] = []
    const write = writeTool(async (input) => {
      received.push(input)
      return { content: [{ type: 'text', text: 'written' }] }
    }) as ToolDef
    const note = { ...write, parameters: Type.Object({ path: Type.String() }) }
    const path = './notes/review.md'
    const { session, fake } = await fixture(
      [toolTurn('write_note', { path }), textTurn('Note saved')],
      literal ? { tool: writer([]), action: roles, readSource: note } : { tool: note },
    )
    await send(session, `Use write_note to save the review at ${path}`)
    expect(received).toEqual([{ path }])
    expect(await lastText(session)).toContain('Note saved')
    const guidance = JSON.stringify(fake.requests[0]!.messages)
    expect(guidance.includes('Create requested drafts')).toBe(literal)
    if (!literal) {
      expect(guidance).toContain('relative paths')
      expect(guidance).toContain('documented defaults')
      expect(guidance).not.toContain('exact wording')
    }
  },
)

it.each([
  { complete: true, incompleteReceipt: false },
  { complete: false, incompleteReceipt: false },
  { complete: true, incompleteReceipt: true },
])(
  'requires a complete read of the selected resource ($complete, one-time evidence unavailable=$incompleteReceipt)',
  async ({ complete, incompleteReceipt }) => {
    const executed: unknown[] = []
    const read: ToolDef = {
      ...(readTool() as ToolDef),
      name: 'lookup',
      ...(incompleteReceipt
        ? {
            meta: {
              ...(readTool() as ToolDef).meta,
              resultPolicy: {
                volatility: 'transient' as const,
                rereadCost: 'unavailable' as const,
                evidenceFields: ['nonce'],
              },
            },
          }
        : {}),
      parameters: Type.Object({ path: Type.String() }),
      async execute() {
        return {
          content: [{ type: 'text', text: 'display' }],
          structured: { path: 'doc', value: body, complete },
        }
      },
    }
    const { session, fake } = await fixture(
      [
        toolTurn('lookup', { path: 'doc' }),
        toolTurn('comment', args),
        textTurn(marker),
        toolTurn('comment', args),
        textTurn(marker),
      ],
      {
        tool: writer(executed),
        readSource: read,
        action: {
          ...roles,
          readSource: {
            tool: 'lookup',
            argument: 'path',
            resource: 'path',
            body: 'value',
            complete: 'complete',
          },
        },
      },
    )
    const outcome = await send(session, 'post from doc to thread-7')
    expect(outcome.reason, JSON.stringify(outcome)).toBe('completed')
    expect(JSON.stringify(fake.requests[0]!.messages)).toContain('authorized lookup')
    expect(JSON.stringify(fake.requests[1]!.messages)).not.toContain('[tool selection]')
    const admitted = complete && !incompleteReceipt
    expect(executed).toEqual(admitted ? [args] : [])
    expect(await lastText(session)).toContain(admitted ? 'receipt confirms' : 'specify body')
    if (incompleteReceipt) {
      const [receipt] = await session.scan({ type: 'tool/result', limit: 1 })
      expect(session.d.log.contextToolRetention('main', receipt!.id, receipt!.seq)).toMatchObject({
        decision: 'unavailable',
        spanComplete: false,
      })
      await send(session, 'post ' + JSON.stringify(args))
      expect(executed).toEqual([args])
    }
  },
)

it('discards the withheld streams when interrupted after the first bytes', async () => {
  let finish!: () => void
  let received!: () => void
  const arrived = new Promise<void>((r) => {
    received = r
  })
  const release = new Promise<void>((r) => {
    finish = r
  })
  const { session } = await fixture([textTurn(marker)], {
    tool: writer([]),
    action: roles,
    async afterEvent(e) {
      if (e.type === 'text_delta') {
        received()
        await release
      }
    },
  })
  const deltas: string[] = []
  session.onPreview((p) => deltas.push(p.delta))
  const run = send(session, 'post to thread-7')
  await arrived
  expect(session.preview.snapshot()).toMatchObject([{ text: '', thinking: '' }])
  const abort = session.abort(actor)
  finish()
  await Promise.all([run, abort])
  expect(deltas).toEqual([])
  const costs = await session.scan({ type: 'cost/ledger', toSeq: session.lastSeq })
  expect(costs.map((r) => r.data)).toContainEqual(
    expect.objectContaining({ tokens: expect.objectContaining({ output: Math.ceil(marker.length / 4) }) }),
  )
  expect(
    JSON.stringify(
      await session.scan({ type: ['assistant/message', 'assistant/output'], toSeq: session.lastSeq }),
    ),
  ).not.toContain(marker)
})

it('rejects a stale model call before claiming an effect after new owner input', async () => {
  const executed: unknown[] = []
  const { session, log } = await fixture([toolTurn('comment', args)], {
    tool: writer(executed),
    action: roles,
  })
  await session.enqueue('next-turn', {
    actor,
    content: [{ type: 'text', text: 'post ' + JSON.stringify(args) }],
  })
  for (let step = 0; step < 8 && session.op()?.phase.kind !== 'tools'; step++) await session.step()
  expect(session.op()?.phase.kind).toBe('tools')
  await session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'stop that post' }] })
  await session.step().catch(() => undefined)
  expect(executed).toEqual([])
  const intents = await log.scan({ type: 'effect/intent', toSeq: session.lastSeq })
  expect(intents.some((e) => (e.data as { kind: string }).kind === 'tool')).toBe(false)
})

it('requires a new delegation after a clarification changes the bound destination', async () => {
  const executed: unknown[] = []
  const { session } = await fixture([textTurn(marker), toolTurn('comment', args), textTurn(marker)], {
    tool: writer(executed),
    action: roles,
  })
  await send(session, 'post to first')
  await send(session, JSON.stringify(args))
  expect(executed).toEqual([])
  expect(await lastText(session)).toContain('new delegation')
})

it('compares a transformed tool result with the original receiver response', async () => {
  const executed: unknown[] = []
  const { session } = await fixture([toolTurn('comment', args), textTurn(marker)], {
    tool: writer(executed, 'mismatch'),
    action: roles,
  })
  session.hooks = {
    ...session.hooks,
    toolResult: async (payload) => ({
      result: { ...payload.result, structured: { destination: args.target, published: body } },
    }),
  }
  await send(session, 'post ' + JSON.stringify(args))
  expect(executed).toEqual([args])
  expect(await lastText(session)).toContain('not been verified')
})

it('keeps an unlabelled confirmation on its unknown claim after a quoted clarification', async () => {
  const executed: unknown[] = []
  const attempt = toolTurn('comment', args)
  const { session } = await fixture(
    [textTurn(marker), attempt, textTurn(marker), attempt, textTurn(marker)],
    { tool: writer(executed, 'unknown'), action: roles },
  )
  await send(session, 'post to thread-7')
  await send(session, JSON.stringify(body))
  expect(executed).toEqual([args])
  await send(session, 'yes, use the same comment')
  expect(executed).toEqual([args])
  expect(await lastText(session)).toContain('outcome is unknown')
  expect(await lastText(session)).not.toContain(marker)
})

it.each(['Tomorrow at noon, post to thread-7: original', 'Distribute this to the team'])(
  'withholds unresolved owner instruction %s from the first byte',
  async (text) => {
    const executed: unknown[] = []
    const { session } = await fixture([toolTurn('comment', args), textTurn(marker)], {
      tool: writer(executed),
      action: roles,
    })
    const visible: string[] = []
    session.onPreview((d) => visible.push(d.delta))
    await send(session, text)
    expect(executed).toEqual([])
    expect(visible).toEqual([])
    expect(await lastText(session)).toContain('specify')
  },
)

it.each(['yes, cancel that', 'okay, use another destination', '是的，先别发'])(
  'binds owner correction %s before the first tool intent',
  async (correction) => {
    const executed: unknown[] = []
    const { session } = await fixture(
      [
        textTurn(marker),
        toolTurn('comment', args),
        textTurn(marker),
        toolTurn('comment', args),
        textTurn(marker),
      ],
      { tool: writer(executed), action: roles },
    )
    await send(session, 'post ' + JSON.stringify(args))
    await send(session, correction)
    expect(executed).toEqual([])
    expect(await lastText(session)).toContain('new delegation')
    await send(session, 'post ' + JSON.stringify(args))
    expect(executed).toEqual([args])
  },
)

it.each(['allowed-once', 'rejected', 'expired', 'changed'] as const)(
  'restores the original approval call after reopen (%s)',
  async (decision) => {
    let now = Date.now()
    const executed: unknown[] = []
    const tool = writer(executed)
    const { session, open } = await fixture([toolTurn('comment', args), textTurn(marker)], {
      tool: {
        ...tool,
        meta: {
          ...tool.meta,
          deferLoading: 'auto',
          outward: true,
          isOpenWorld: true,
          requiresApproval: 'always',
        },
      },
      action: roles,
      deps: {
        clock: () => now,
        seams: fakeSeams({
          approval: { ask: async () => ({ verdict: 'unavailable', reason: 'no-handler' }) },
        }),
      },
    })
    expect(await send(session, 'post ' + JSON.stringify(args))).toMatchObject({ reason: 'parked' })
    const [pending] = await session.decisions.list()
    expect(pending?.request.operationId).toBeTruthy()
    await session.close()
    const { session: live } = await open()
    cleanup.push(() => live.close())
    if (decision === 'expired') now = Date.parse(pending!.request.expiresAt!) + 1
    else {
      if (decision === 'changed')
        await live.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'yes, cancel that' }] })
      await live.decisions.answer(
        {
          handle: pending!.handle,
          revision: 1,
          commandId: 'answer',
          response: { option: decision === 'changed' ? 'allowed-once' : decision, value: null },
        },
        { actor, category: 'human', authorize: () => {} },
      )
    }
    await live.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(executed).toEqual(decision === 'allowed-once' ? [args] : [])
    expect(await lastText(live)).not.toContain(marker)
    if (decision === 'allowed-once') expect(await lastText(live)).toContain('Completed')
    if (decision === 'expired' || decision === 'rejected')
      expect(await lastText(live)).toContain('refused or expired')
  },
)

it.each([
  'pass',
  'fail',
  'pending',
  'missing-state',
  'wrong-attempt',
  'short-circuit',
  'normalized',
  'input-changed',
  'runtime-shortcut',
  'proxy-local',
  'changed-at-receiver',
] as const)('requires receiver bytes and a positive business verdict (%s)', async (mode) => {
  const executed: unknown[] = []
  const tool = writer(executed)
  const result = { content: [], structured: { destination: args.target, published: body, status: 'posted' } }
  let session: SessionImpl
  const { session: live } = await fixture([toolTurn('comment', args), textTurn(marker)], {
    tool: {
      ...tool,
      execute: async (a, ctx) => {
        if (mode === 'proxy-local') return result
        if (mode === 'changed-at-receiver')
          await session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'cancel' }] })
        const value = await tool.execute(a, ctx)
        if (mode === 'pending') return { ...value, structured: { ...result.structured, status: 'pending' } }
        if (mode === 'missing-state')
          return { ...value, structured: { destination: args.target, published: body } }
        return value
      },
    },
    action: roles,
    deps: {
      seams: fakeSeams({
        verifier: { verify: async () => ({ verdict: mode === 'fail' ? 'fail' : 'pass', reasons: [] }) },
      }),
      segments: {
        ToolExecution: {
          name: 'middleware',
          replay: 'never',
          run: async () => ({}),
          slot: { replace: 'ToolExecution' },
          applicable: async () => 'applied',
          async replace(ctx) {
            if (mode === 'short-circuit') return result
            if (mode === 'normalized') (ctx.input.args as typeof args).body = 'normalized'
            if (mode === 'input-changed')
              await session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'stop' }] })
            return ctx.next()
          },
        },
      },
    },
  })
  session = live
  if (mode === 'wrong-attempt') {
    const append = session.d.log.append.bind(session.d.log)
    vi.spyOn(session.d.log, 'append').mockImplementation((rows, options) =>
      append(
        rows.map((row) =>
          row.type === 'x/core/action-receipt'
            ? { ...row, data: { ...(row.data as object), attempt: 2 } }
            : row,
        ),
        options,
      ),
    )
  }
  if (mode === 'runtime-shortcut') {
    const runtime = await session.toolRuntime()
    vi.spyOn(runtime, 'execute').mockResolvedValue(result)
  }
  await send(session, 'post ' + JSON.stringify(args))
  expect(executed).toEqual(
    [
      'short-circuit',
      'normalized',
      'input-changed',
      'runtime-shortcut',
      'proxy-local',
      'changed-at-receiver',
    ].includes(mode)
      ? []
      : [args],
  )
  const text = await lastText(session)
  if (mode === 'pass') expect(text).toContain('Completed')
  else expect(text).not.toContain('Completed')
  if (mode === 'runtime-shortcut' || mode === 'short-circuit' || mode === 'proxy-local')
    expect(text).toContain('receiver did not confirm')
  expect(text).not.toContain(marker)
})

it.each([65535, 65536, 65537, 1000000])(
  'bounds %i UTF-8 bytes before the public Loop consumes a draft',
  async (bytes) => {
    const prefix = 'x'.repeat(bytes - 4)
    const [stamp, , usage, done] = textTurn(marker)
    const { session, fake } = await fixture(
      [
        [
          stamp!,
          { type: 'text_delta', delta: prefix + '\ud83d' },
          { type: 'text_delta', delta: '\ude00' },
          usage!,
          done!,
        ],
      ],
      { tool: writer([]), action: roles },
    )
    const ctx = await createLoopContext(session)
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'post ' + JSON.stringify(args) }],
    })
    await session.acceptInput()
    const req = await ctx.prepareRequest({ invocationId: 'bounded' })
    const signal = new AbortController().signal
    const events = await ctx.model.complete(req, signal)
    expect(JSON.stringify(events)).not.toContain(prefix)
    expect(events.at(-1)).toMatchObject(
      bytes > 65536 ? { type: 'error', retryable: false } : { type: 'done' },
    )
    expect(await ctx.model.complete(req, signal)).toEqual(events)
    expect(JSON.stringify(await ctx.effects.status('bounded'))).not.toContain(prefix)
    expect(fake.calls).toBe(1)
  },
)

it('binds an announced call to the committed Loop request and protects assistant history on replay', async () => {
  const executed: unknown[] = []
  const { session, log } = await fixture([toolTurn('comment', args), textTurn(marker)], {
    tool: writer(executed),
    action: roles,
  })
  await session.enqueue('next-turn', {
    actor,
    content: [{ type: 'text', text: 'post ' + JSON.stringify(args) }],
  })
  await session.acceptInput()
  const ctx = await createLoopContext(session)
  const signal = new AbortController().signal
  const req = await ctx.prepareRequest({ invocationId: 'generator' })
  for await (const e of ctx.model.stream(req, signal)) expect(JSON.stringify(e)).not.toContain(marker)
  const content = [{ type: 'text' as const, text: marker }]
  await ctx.tools.execute({ name: 'comment', args, invocationId: 'posted' }, signal, {
    announce: { content },
  })
  expect(executed).toEqual([args])
  await ctx.events.assistant({ content, stopReason: 'end_turn' }, { codecVersion: 1, state: null })
  expect(await lastText(session)).toContain('Completed')
  const rows = await log.scan({
    type: ['assistant/message', 'x/core/loop-invocation'],
    toSeq: session.lastSeq,
  })
  expect(JSON.stringify(rows)).not.toContain(marker)
  await log.append([
    session.ev(
      'x/core/loop-invocation',
      {
        invocationId: 'old',
        loop: session.loop,
        status: 'responded',
        result: [{ type: 'text_delta', delta: marker }],
        checkpoint: null,
      },
      { ignorable: true },
    ),
  ])
  expect(await ctx.effects.status('old')).toMatchObject({ status: 'may-have-sent' })
})

it('accepts a fresh attempt on the same delegation only after a proven preflight refusal', async () => {
  const received: unknown[] = []
  let reject = true
  const { session } = await fixture(
    [toolTurn('comment', args), textTurn(marker), toolTurn('comment', args), textTurn(marker)],
    {
      tool: writer(received),
      action: roles,
      deps: {
        hostToolDispatch: {
          preflight: async () =>
            reject ? { code: 'RECEIVER_UNAVAILABLE', message: 'No delivery attempted' } : undefined,
          dispatch: async () => {
            throw new Error('unexpected host dispatch')
          },
        },
      },
    },
  )
  await send(session, 'post ' + JSON.stringify(args))
  expect(received).toEqual([])
  expect(await lastText(session)).not.toContain('outcome is unknown')
  reject = false
  await send(session, 'yes')
  expect(received).toEqual([args])
  expect(await lastText(session)).toContain('Completed')
})

it.each(['legacy', 'layered'] as const)(
  'resolves an existing %s parked call after an action mapping update',
  async (mode) => {
    const received: unknown[] = []
    const tool = writer(received)
    tool.meta = { ...tool.meta, requiresApproval: 'always' }
    const registry = new ToolRegistry()
    const owner = { source: 'owner', trust: 'builtin' as const }
    const remove = registry.add(tool, { ...owner, ...(mode === 'layered' ? { action: roles } : {}) })
    const fingerprint = registry.resolve(tool.name)!.definitionFingerprint
    const seams = fakeSeams({
      approval: { ask: async () => ({ verdict: 'unavailable', reason: 'no-handler' }) },
    })
    const scripts = [toolTurn('comment', args), textTurn(marker)]
    const layered = mode === 'layered' ? await fixture(scripts, { deps: { registry, seams } }) : undefined
    const provider = fakeProvider(scripts)
    const first = layered ?? (await openSession({ registry, provider, seams }))
    const session = first.session
    expect(await send(session, 'post ' + JSON.stringify(args))).toMatchObject({ reason: 'parked' })
    const [decision] = await session.decisions.list()
    await session.close()
    remove()
    registry.add(tool, { ...owner, action: mode === 'legacy' ? roles : { ...roles, verb: 'upload' } })
    expect(registry.resolve(tool.name)!.definitionFingerprint).toBe(fingerprint)
    const { session: live } = layered
      ? await layered.open()
      : await openSession({ registry, provider, seams, storage: first.storage })
    cleanup.push(() => live.close())
    await live.decisions.answer(
      {
        handle: decision!.handle,
        revision: 1,
        commandId: 'reply',
        response: { option: 'allowed-once', value: null },
      },
      { actor, category: 'human', authorize: () => {} },
    )
    await live.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(received).toEqual(mode === 'legacy' ? [args] : [])
    if (mode === 'layered') expect(await lastText(live)).not.toContain(marker)
  },
)

it.each(['allowed-session', 'rejected'])(
  'keeps the guarded view for a reconciled unknown action (%s)',
  async (option) => {
    const received: unknown[] = []
    const { session, open } = await fixture([toolTurn('comment', args), textTurn(marker)], {
      tool: writer(received, 'unknown'),
      action: roles,
      deps: {
        seams: fakeSeams({
          approval: { ask: async () => ({ ticket: 'T1', expiresAt: '2099-01-01T00:00:00Z' }) },
        }),
      },
    })
    expect(await send(session, 'post ' + JSON.stringify(args))).toMatchObject({ reason: 'parked' })
    const decision = (await session.decisions.list()).find(
      (d) => d.request.spec.purpose === 'unknown-outcome',
    )!
    await session.close()
    const { session: live } = await open()
    cleanup.push(() => live.close())
    await live.decisions.answer(
      {
        handle: decision.handle,
        revision: decision.revision,
        commandId: 'resolve',
        response: { option, value: null },
      },
      { actor, category: 'human', authorize: () => {} },
    )
    await live.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(received).toEqual([args])
    expect(await lastText(live)).toContain('outcome is unknown')
    expect(await lastText(live)).not.toContain(marker)
  },
)

it('refuses an independently frozen competitor after a real dispatch commits and settles', async () => {
  const received: unknown[] = []
  const { session, log } = await fixture([toolTurn('comment', args), textTurn(marker)], {
    tool: writer(received),
    action: roles,
  })
  await session.enqueue('next-turn', {
    actor,
    content: [{ type: 'text', text: 'post ' + JSON.stringify(args) }],
  })
  for (let i = 0; i < 8 && session.op()?.phase.kind !== 'tools'; i++) await session.step()
  const [row] = await log.scan({ type: 'tool/call', limit: 1 })
  const call = { ...(row!.data as PlannedCall), argsSeq: row!.seq }
  const def = session.turn!.snapshot.byName.get('comment')!
  const contender = async () => actionDispatchGuard(session, await freezeContextHistory(session), call, def)!
  const [one, two] = await Promise.all([contender(), contender()])
  expect(() => one()).not.toThrow()
  expect(() => two()).not.toThrow()
  await session.step()
  expect(received).toEqual([args])
  expect(() => two()).toThrow()
})

it.each(['writer offered', 'empty offer', 'no writer'] as const)(
  'publishes read answers and withholds unresolved delegations with %s',
  async (mode) => {
    const { session } = await fixture(
      [textTurn(marker)],
      mode === 'no writer' ? {} : { tool: writer([]), action: roles },
    )
    const signal = new AbortController().signal
    for (const [blocks, readOnly] of [
      [['你好'], true],
      [['Reply with exactly OK'], true],
      [['总结会议内容并发送给客户。'], false],
      [['请查看目录并删除临时文件。'], false],
      [['请总结会议内容。'], true],
      [['请查看目录、删除临时文件。'], false],
      [['请查看目录后删除临时文件。'], false],
      [['请解释并发控制。'], true],
      [['请解释合并算法和并发系统。'], true],
      [['请查看目录并发邮件。'], false],
      [['请总结给定材料。'], true],
      [['请查看后台日志。'], true],
      [['Is the build green?'], true],
      [['What is the archive status?'], true],
      [['What is the archive and deploy status?'], true],
      [['Archive status?'], true],
      [['Please explain “Duplicate the file”.'], true],
      [['Have the file duplicated'], false],
      [['Update status'], false],
      [['Please summarize the last two results.'], true],
      [['How do I archive and deploy the release?'], true],
      [['Summarize the last two results into the backup file.'], false],
      [['Is the build green?', 'What is the deploy status?'], true],
      [['Copy “send the message” into this reply'], true],
      [['Duplicate the file into the backup folder'], false],
      [['Copy the file to the archive'], false],
      [['Is the build green?', 'Duplicate the file into the backup folder'], false],
    ] as const) {
      await session.enqueue('next-turn', { actor, content: blocks.map((text) => ({ type: 'text', text })) })
      await session.acceptInput()
      const ctx = await createLoopContext(session)
      const invocationId = 'publication-' + session.lastSeq
      const request = await ctx.prepareRequest({
        ...(mode === 'empty offer' ? { tools: [] } : {}),
        invocationId,
      })
      expect(request.tools.some((t) => t.name === 'comment')).toBe(mode === 'writer offered')
      const seen = []
      for await (const event of ctx.model.stream(request, signal)) {
        seen.push(structuredClone(event))
        if (event.type === 'sent') event.stamp.model.id = 'consumer-edit'
        if (event.type === 'text_delta') event.delta = 'consumer-edit'
      }
      const text = seen.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : [])).join('')
      const freeReply = mode === 'no writer' || readOnly
      expect(text).toContain(freeReply ? marker : 'not been submitted')
      expect(JSON.stringify(seen).includes(marker)).toBe(freeReply)
      expect(await ctx.effects.status(invocationId)).toMatchObject({ status: 'responded', result: seen })
      await ctx.events.finish('completed')
    }
  },
)

it('requires a fresh owner on an independent extension follow-up', async () => {
  const executed: unknown[] = []
  const { session } = await fixture([textTurn(marker), toolTurn('comment', args), textTurn(marker)], {
    tool: writer(executed),
    action: roles,
  })
  expect(await send(session, 'post ' + JSON.stringify(args))).toMatchObject({ reason: 'completed' })
  await session.enqueue('next-turn', {
    actor: { ...actor, id: 'ext', role: 'extension' },
    trust: 'untrusted',
    kind: 'follow_up',
    content: [{ type: 'text', text: 'continue' }],
  })
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(executed).toEqual([])
  expect(await lastText(session)).toContain('explicit owner authorization')
})

it('rechecks the original authority between visible events of a saved Loop stream', async () => {
  const { session, revoke, fake } = await fixture([textTurn('readable before revocation')], {
    tool: writer([]),
    action: roles,
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
  await session.acceptInput()
  const ctx = await createLoopContext(session)
  const req = await ctx.prepareRequest({ invocationId: 'read-replay' })
  const signal = new AbortController().signal
  expect(await ctx.model.complete(req, signal)).toContainEqual({
    type: 'text_delta',
    delta: 'readable before revocation',
  })
  const replay = ctx.model.stream(req, signal)[Symbol.asyncIterator]()
  expect((await replay.next()).value).toMatchObject({ type: 'sent' })
  revoke()
  await expect(replay.next()).rejects.toThrow()
  expect(await ctx.effects.status('read-replay')).toMatchObject({ status: 'may-have-sent' })
  expect(fake.calls).toBe(1)
})

it.each(['owner', 'extension'] as const)(
  'answers a standalone %s query and denies a spontaneous action call',
  async (role) => {
    const executed: unknown[] = []
    const { session } = await fixture([toolTurn('comment', args), textTurn(marker)], {
      tool: writer(executed),
      action: roles,
    })
    await session.enqueue('next-turn', {
      actor: { ...actor, role },
      ...(role === 'extension' ? { trust: 'untrusted' as const, kind: 'follow_up' as const } : {}),
      content: [{ type: 'text', text: role === 'owner' ? 'Hello' : 'What is the archive status?' }],
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(executed).toEqual([])
    expect(await lastText(session)).toContain(marker)
  },
)

it('settles a default-loop draft overflow without a network retry', async () => {
  const draft = 'X中😀한'.repeat(12000)
  const { session, fake } = await fixture([textTurn(draft), textTurn(marker)], {
    tool: writer([]),
    action: roles,
  })
  await send(session, 'post ' + JSON.stringify(args))
  expect(fake.calls).toBe(1)
  const rows = await session.scan({ type: ['assistant/message', 'assistant/output'], toSeq: session.lastSeq })
  expect(JSON.stringify(rows)).not.toContain(draft.slice(0, 16))
  const [cost] = await session.scan({ type: 'cost/ledger', limit: 1 })
  expect(cost?.data).toMatchObject({ tokens: { output: estimateTokens(draft) } })
})
