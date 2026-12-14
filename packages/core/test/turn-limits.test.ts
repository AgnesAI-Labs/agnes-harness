import { isHarnessNote } from '@agnes/protocol'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { defaultLoopFactory } from '@agnes/loop-default'
import { describe, expect, it, vi } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { noteLanguageLine } from '../src/request/note-language.js'
import { requestTimeout, turnTimeLimit } from '../src/step/time-limit.js'
import { turnRefusesApproval } from '../src/step/turn-restore.js'
import { fakeProvider, sent, sentFor, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const T0 = 1_757_203_200_000 // 2025-09-07 00:00:00 UTC
const NOTE = /^\[live context [a-f0-9]{64}\]\ncore:turn-limits\n/

type Log = Awaited<ReturnType<typeof openSession>>['log']

/** Every turn-limits note the model was sent, in order, as the ledger recorded it. */
async function limitNotes(log: Log): Promise<string[]> {
  const rows = await log.scan({ type: 'user/message', limit: 1000 })
  return rows
    .map((row) => row.data as { kind?: string; content?: Array<{ text?: string }> })
    .filter((data) => isHarnessNote(data.kind))
    .map((data) => data.content?.[0]?.text ?? '')
    .filter((text) => NOTE.test(text))
    .map((text) => text.replace(NOTE, ''))
}

/** A session whose clock moves by the next delta each time the model calls `read`. */
async function clocked(deltasMs: number[], preset = presetDefaults()) {
  let now = T0
  const deltas = [...deltasMs]
  const registry = new ToolRegistry()
  // The turn's time limit each tool call was handed, as a waiting tool would read it.
  const seen: unknown[] = []
  // The timeout each call was told, which a tool that only honours its own timeout waits up to.
  const timeouts: number[] = []
  registry.add(
    readTool(async (_args, ctx) => {
      seen.push(ctx.turnTimeLimit)
      timeouts.push(ctx.timeoutMs)
      now += deltas.shift() ?? 0
      return { content: [{ type: 'text' as const, text: 'ok' }] }
    }),
    { source: 'agnes/tools-core', trust: 'builtin' },
  )
  const provider = fakeProvider([
    ...deltasMs.map(() => toolTurn('read', {})),
    textTurn('done'),
    textTurn('next'),
  ])
  const opened = await openSession({ provider, registry, preset, clock: () => now })
  return {
    ...opened,
    provider,
    seen,
    timeouts,
    advance: (ms: number) => {
      now += ms
    },
  }
}

const signal = new AbortController().signal

/** The prompts below are English ("do it"), so every note names English. */
const ENGLISH = noteLanguageLine('English')

/** How many Core notes the ledger holds in all: every `runtime_context` message row. */
async function noteRows(log: Log): Promise<number> {
  const rows = await log.scan({ type: 'user/message', limit: 1000 })
  return rows.filter((row) => isHarnessNote((row.data as { kind?: string }).kind)).length
}

describe('turn limits the model is told about', () => {
  it('states a prompt time limit once at turn start and says nothing more as it runs down', async () => {
    // Fractions of the 100 s limit at each request: 0, 30, 55, 60, 80, 95, 97 per cent.
    const { session, log, provider, seen } = await clocked([30_000, 25_000, 5_000, 20_000, 15_000, 2_000])
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 100_000,
    })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    // Every tool call is handed the turn's limit, so a foreground command can stop short of it.
    expect(seen).toEqual(seen.map(() => ({ timeLimitMs: 100_000, deadlineAt: T0 + 100_000 })))
    expect(seen).toHaveLength(6)

    expect(await limitNotes(log)).toEqual([
      `Turn limits\nThis turn has a time limit of 1m40s (until 2025-09-07 00:01:40 UTC). The turn ends when a limit is reached.\n${ENGLISH}`,
    ])
    // That one note is the only Core note of the turn: no request carries a progress figure.
    expect(await noteRows(log)).toBe(1)
    expect(provider.requests).toHaveLength(7)
    for (const [i, request] of provider.requests.entries()) {
      expect(request.requestOnlyMessages).toBeUndefined()
      // The note travels at the tail: every request carries the same system prompt, and each
      // request's messages are the start of the next one's, so the cached prefix survives.
      expect(request.system).toBe(provider.requests[0]?.system)
      const next = provider.requests[i + 1]
      if (next) expect(next.messages.slice(0, request.messages.length)).toEqual(request.messages)
    }
    expect(provider.requests[0]?.system).not.toContain('Turn limits')

    // The next turn has no limit: no new note, and the old one is cleared rather than repeated.
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'and now?' }], actor })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    const notes = await limitNotes(log)
    expect(notes).toHaveLength(2)
    expect(notes.at(-1)).toBe('Turn limits\nThis context item no longer applies.')
    expect(provider.requests.at(-1)?.system).toBe(provider.requests[0]?.system)
  })

  it('tells each tool call no more time than the turn has left, less a small margin', async () => {
    // Calls at 0, 30, 90 and 98 s into a 100 s limit; the preset's own call timeout is 120 s.
    const { session, timeouts } = await clocked([30_000, 60_000, 8_000, 0])
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 100_000,
    })
    await session.acceptInput()
    await session.run({ until: 'turn-end', signal })
    expect(timeouts).toEqual([95_000, 65_000, 5_000, 1_000])
    await session.close()
    const plain = await clocked([0])
    await plain.session.enqueue('next-turn', { content: [{ type: 'text', text: 'do it' }], actor })
    await plain.session.run({ until: 'turn-end', signal })
    // An untimed turn keeps the preset timeout, less the kernel's grace.
    expect(plain.timeouts).toEqual([118_000])
    await plain.session.close()
  })

  it('offers one tool-free closing request once a soft deadline has passed', async () => {
    const { session, provider } = await clocked([120_000])
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'go' }],
      actor,
      timeLimitMs: 100_000,
    })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[1]?.tools).toEqual([])
    expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain(
      "This turn's time limit is reached.",
    )
  })

  it('honours the hard deadline at the exact boundary before another request', async () => {
    const { session, provider, log } = await clocked([100])
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      timeLimitMs: 100,
      hardTimeLimit: true,
    })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('aborted')
    expect(provider.requests).toHaveLength(1)
    expect((await log.scan({ type: 'turn/end', limit: 100 }))[0]?.data).toMatchObject({
      error: { code: 'TIMEOUT' },
    })
    await session.close()
  })

  it.each(['provider', 'tool', 'preparation'] as const)(
    'cancels an in-flight %s at a hard deadline',
    async (phase) => {
      let started!: () => void
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      const registry = new ToolRegistry()
      const waitForDeadline = async (abort: AbortSignal) => {
        started()
        await new Promise<void>((resolve) => abort.addEventListener('abort', () => resolve(), { once: true }))
      }
      registry.add(
        readTool(async (_args, ctx) => {
          await waitForDeadline(ctx.signal)
          return { content: [{ type: 'text', text: 'cancelled' }] }
        }),
        { source: 'test', trust: 'builtin' },
      )
      const provider = fakeProvider([toolTurn('read', {})])
      if (phase === 'provider')
        provider.infer = async function* (request, options) {
          yield sentFor(request)
          await waitForDeadline(options.signal)
        }
      let now = T0
      const { session, log } = await openSession({ provider, registry, clock: () => now })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      if (phase === 'preparation') {
        const before = session.hooks.beforeRequest.bind(session.hooks)
        session.hooks = {
          ...session.hooks,
          beforeRequest: async (...args) => {
            await waitForDeadline(session.ac.signal)
            return before(...args)
          },
        }
      }
      try {
        await session.enqueue('next-turn', {
          actor,
          content: [{ type: 'text', text: 'go' }],
          timeLimitMs: 10_000,
          hardTimeLimit: true,
        })
        const running = session.run({ until: 'turn-end', signal })
        await entered
        now += 10_000
        await vi.advanceTimersByTimeAsync(10_000)
        expect(await running).toMatchObject({ reason: 'aborted', error: { code: 'TIMEOUT' } })
        if (phase === 'preparation') expect(provider.calls).toBe(0)
        const [end] = await log.scan({ type: 'turn/end', limit: 1 })
        expect(end?.data).toMatchObject({ reason: 'aborted', error: { code: 'TIMEOUT' } })
        expect(
          (await log.scan({ type: 'x/core/op-mark', limit: 100 })).some(
            (row) => (row.data as { control?: string } | null)?.control === 'cancel_requested',
          ),
        ).toBe(true)
      } finally {
        vi.useRealTimers()
        await session.close()
      }
    },
  )

  it('binds the unattended trigger to its committed sequence across a concurrent diagnostic', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    await session.enqueue('next-turn', {
      actor: { ...actor, attrs: { interaction: 'unattended', unattendedApproval: 'refuse' } },
      content: [{ type: 'text', text: 'go' }],
    })
    const get = log.deliveryMarkers.get.bind(log.deliveryMarkers)
    vi.spyOn(log.deliveryMarkers, 'get').mockImplementationOnce(async (id) => {
      await session.diag('invariant', { kind: 'fixture-diagnostic' })
      return get(id)
    })
    await session.acceptInput()
    const op = session.op()!
    const [trigger] = await log.scan({ fromSeq: op.meta.triggerSeq, toSeq: op.meta.triggerSeq, limit: 1 })
    expect(trigger).toMatchObject({
      type: 'user/message',
      actor: { attrs: { unattendedApproval: 'refuse' } },
    })
    session.turn = null
    await session.rehydrateTurn(op)
    expect(turnRefusesApproval(session.turn)).toBe(true)
    await session.close()
  })

  it('enforces a hard deadline while the loop waits for a retry', async () => {
    const preset = presetDefaults()
    preset.model.retry.baseDelayMs = 2200
    const provider = fakeProvider([
      [{ type: 'error', reason: 'error', code: 'TRANSPORT', message: 'disconnected', retryable: true }],
    ])
    vi.useFakeTimers()
    const { session } = await openSession({ provider, preset, clock: Date.now })
    try {
      let sleeping!: () => void
      const waiting = new Promise<void>((resolve) => {
        sleeping = resolve
      })
      const sleep = session.sleep.bind(session)
      vi.spyOn(session, 'sleep').mockImplementation((ms) => {
        sleeping()
        return sleep(ms)
      })
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'go' }],
        timeLimitMs: 1000,
        hardTimeLimit: true,
      })
      const running = session.run({ until: 'turn-end', signal })
      await waiting
      await vi.advanceTimersByTimeAsync(1000)
      expect(await running).toMatchObject({ reason: 'aborted', error: { code: 'TIMEOUT' } })
      expect(provider.calls).toBe(1)
    } finally {
      vi.useRealTimers()
      await session.close()
    }
  })

  it('arms the deadline when an independent driver claims input during its first step', async () => {
    let claim!: () => void
    const claimed = new Promise<void>((resolve) => {
      claim = resolve
    })
    const create = (ctx: Parameters<typeof defaultLoopFactory.create>[0]) => ({
      dispose() {},
      cancel() {},
      checkpoint: () => defaultLoopFactory.codec.encode(null),
      async step(signal: AbortSignal) {
        await ctx.input.claim('next-turn')
        claim()
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        return ctx.turn.finishCancelled()
      },
    })
    vi.useFakeTimers()
    const { session } = await openSession({
      provider: fakeProvider([]),
      clock: Date.now,
      loopFactory: { ...defaultLoopFactory, create, resume: create },
    })
    try {
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'go' }],
        timeLimitMs: 150,
        hardTimeLimit: true,
      })
      const running = session.run({ until: 'turn-end', signal })
      await claimed
      await vi.advanceTimersByTimeAsync(150)
      expect(await running).toMatchObject({ reason: 'aborted', error: { code: 'TIMEOUT' } })
    } finally {
      vi.useRealTimers()
      await session.close()
    }
  })

  it.each(['run', 'custom'])('checks the hard deadline after the final %s stop hook', async (driver) => {
    const { session, advance, log } = await clocked([])
    const hook = session.hooks.turnStopping.bind(session.hooks)
    session.hooks = {
      ...session.hooks,
      turnStopping: async (...args) => {
        advance(2000)
        return hook(...args)
      },
    }
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      timeLimitMs: 1000,
      hardTimeLimit: true,
    })
    if (driver === 'custom') {
      const { createLoopContext } = await import('../src/loop/ports.js')
      await session.acceptInput()
      const ctx = await createLoopContext(session)
      expect(await ctx.events.finish('completed')).toMatchObject({ reason: 'aborted' })
    } else {
      expect(await session.run({ until: 'turn-end', signal })).toMatchObject({
        reason: 'aborted',
        error: { code: 'TIMEOUT' },
      })
    }
    expect((await log.scan({ type: 'turn/end', limit: 1 }))[0]?.data).toMatchObject({
      reason: 'aborted',
      error: { code: 'TIMEOUT' },
    })
    await session.close()
  })
  it('refuses an inference intent when composition outlasts its deadline', async () => {
    const { session, provider, log } = await clocked([])
    const diag = session.diag.bind(session)
    session.diag = async (kind, ...args) => {
      if (kind === 'context-breakdown') await requestTimeout(session)
      return diag(kind, ...args)
    }
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      timeLimitMs: 1000,
      hardTimeLimit: true,
    })
    expect(await session.run({ until: 'turn-end', signal })).toMatchObject({
      reason: 'aborted',
      error: { code: 'TIMEOUT' },
    })
    expect(provider.calls).toBe(0)
    expect(await log.scan({ type: 'effect/intent', limit: 1 })).toEqual([])
    await session.close()
  })
  it('times out while the host holds the step boundary', async () => {
    let entered!: () => void
    const boundary = new Promise<void>((resolve) => {
      entered = resolve
    })
    const { session } = await openSession({
      provider: fakeProvider([textTurn('ok')]),
      clock: () => Date.now(),
      quiet: {
        enter() {},
        leave() {},
        yieldPoint(kind) {
          if (kind === 'step' || kind === 'turn') {
            entered()
            return new Promise<void>(() => {})
          }
          return Promise.resolve()
        },
      },
    })
    vi.useFakeTimers()
    try {
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'go' }],
        timeLimitMs: 200,
        hardTimeLimit: true,
      })
      const running = session.run({ until: 'turn-end', signal })
      await boundary
      await vi.advanceTimersByTimeAsync(201)
      expect(await running).toMatchObject({ reason: 'aborted', error: { code: 'TIMEOUT' } })
    } finally {
      vi.useRealTimers()
      await session.close()
    }
  })
  it('includes preparation in the soft-closing grace', async () => {
    const { session, provider, advance } = await clocked([2000])
    const before = session.hooks.beforeRequest.bind(session.hooks)
    let requests = 0
    session.hooks = {
      ...session.hooks,
      beforeRequest: async (...args) => {
        if (++requests === 2) advance(7000)
        return before(...args)
      },
    }
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }], timeLimitMs: 1000 })
    expect(await session.run({ until: 'turn-end', signal })).toMatchObject({
      reason: 'aborted',
      error: { code: 'TIMEOUT' },
    })
    expect(provider.calls).toBe(1)
    await session.close()
  })
  it('rejects a length-truncated closing answer', async () => {
    const { session, provider } = await clocked([2000])
    const infer = provider.infer.bind(provider)
    provider.infer = async function* (request, opts) {
      for await (const e of infer(request, opts))
        yield !request.tools.length && e.type === 'done' ? { ...e, reason: 'length' } : e
    }
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      timeLimitMs: 1000,
    })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('aborted')
    await session.close()
  })
  it('allows a delayed final answer within the soft closing window', async () => {
    const { session, provider, advance } = await clocked([120_000])
    const infer = provider.infer.bind(provider)
    provider.infer = async function* (request, options) {
      if (request.tools.length === 0) {
        advance(400)
        await vi.advanceTimersByTimeAsync(400)
        options.signal.throwIfAborted()
      }
      yield* infer(request, options)
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'go' }],
        timeLimitMs: 100_000,
      })
      expect(await session.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
      expect(provider.requests.at(-1)?.tools).toEqual([])
    } finally {
      vi.useRealTimers()
      await session.close()
    }
  })

  it('aborts a soft deadline closing request that still asks for a tool', async () => {
    const { session, provider, seen, log } = await clocked([100_000, 0])
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      timeLimitMs: 100_000,
    })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('aborted')
    expect(provider.requests.map((request) => request.tools.length).at(-1)).toBe(0)
    expect(seen).toHaveLength(1)
    expect((await log.scan({ type: 'turn/end', limit: 1 }))[0]?.data).toMatchObject({
      error: { code: 'TIMEOUT' },
    })
    await session.close()
  })

  it('sends no request under a zero-step preset', async () => {
    const preset = presetDefaults()
    preset.budget.maxSteps = 0
    const { session, provider } = await clocked([0], preset)
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('max_steps')
    expect(provider.requests).toHaveLength(0)
    await session.close()
  })

  it('a prompt step cap is a silent ceiling: never stated, and the turn ends at it with no reply written for the model', async () => {
    const { session, log, provider, seen } = await clocked([0, 0, 0, 0, 0])
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor, maxSteps: 4 })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('max_steps')
    expect((await log.scan({ type: 'turn/end', limit: 1 }))[0]?.data).toMatchObject({ reason: 'max_steps' })
    // Four steps ran with their tools on offer; there is no extra closing request.
    expect(provider.requests).toHaveLength(4)
    expect(seen).toHaveLength(4)
    for (const request of provider.requests) expect(request.tools.length).toBeGreaterThan(0)
    expect(await noteRows(log)).toBe(0)
    expect(JSON.stringify(provider.requests)).not.toMatch(/model steps?|step limit|Turn limits/)
    // Every assistant message on the ledger is the model's own.
    const replies = await log.scan({ type: 'assistant/message', limit: 100 })
    expect(replies).toHaveLength(4)
    for (const reply of replies) expect(reply.origin).toBe('model')
  })

  it("a preset step ceiling adds no note and is left out of a timed turn's note", async () => {
    const capped = { ...presetDefaults(), budget: { ...presetDefaults().budget, maxSteps: 10 } }
    const plain = await clocked([60_000], capped)
    await plain.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await plain.session.acceptInput()
    expect((await plain.session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(await limitNotes(plain.log)).toEqual([])
    expect(JSON.stringify(plain.provider.requests)).not.toContain('core:turn-limits')
    expect(plain.seen).toEqual([undefined])

    const timed = await clocked([], capped)
    await timed.session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'hi' }],
      actor,
      timeLimitMs: 30_000,
    })
    await timed.session.acceptInput()
    await timed.session.run({ until: 'turn-end', signal })
    expect(await limitNotes(timed.log)).toEqual([
      expect.stringContaining(
        'This turn has a time limit of 30s (until 2025-09-07 00:00:30 UTC). The turn ends when a limit is reached.',
      ),
    ])
  })

  it('a turn rebuilt after a kill keeps its time limit and does not repeat the note it already sent', async () => {
    const { session, log } = await clocked([30_000, 25_000, 5_000, 20_000, 15_000, 2_000])
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 100_000,
    })
    await session.acceptInput()
    const readTurn = () => session.turn
    for (let i = 0; i < 100; i++) {
      const out = await session.step()
      if (!session.op()) break
      expect(out.outcome).toBe('running')
      // Simulate the kill at every step boundary: the ledger survives, the in-memory turn does not.
      const op = session.op() as NonNullable<ReturnType<typeof session.op>>
      session.turn = null
      await session.rehydrateTurn(op)
      expect(turnTimeLimit(readTurn())).toEqual({ timeLimitMs: 100_000, deadlineAt: T0 + 100_000 })
    }
    expect(session.op()).toBeNull()
    expect(await limitNotes(log)).toHaveLength(1)
  })

  it('refuses a time limit outside 1 ms to one day, or on input that does not open a turn', async () => {
    const { session } = await clocked([])
    for (const timeLimitMs of [0, 1.5, 86_400_001])
      await expect(
        session.enqueue('next-turn', { content: [{ type: 'text', text: 'x' }], actor, timeLimitMs }),
      ).rejects.toThrow(/time limit/)
    await expect(
      session.enqueue('next-step', { content: [{ type: 'text', text: 'x' }], actor, timeLimitMs: 1000 }),
    ).rejects.toThrow(/time limit/)
  })
})
