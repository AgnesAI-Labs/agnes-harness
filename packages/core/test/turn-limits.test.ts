import { presetDefaults } from '@agnes/core-common/step/preset'
import { defaultLoopFactory } from '@agnes/loop-default'
import { describe, expect, it, vi } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { REQUEST_NOTE_CLOSE, REQUEST_NOTE_OPEN } from '../src/request/derive.js'
import { NOTE_LANGUAGE, noteLanguageLine } from '../src/request/note-language.js'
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
    .filter((data) => data.kind === 'runtime_context')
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

const TURN_TIME = '[turn time]\n'
/** A measured-time note as the request carries it: framed as harness context, not a user turn. */
const FRAMED = `${REQUEST_NOTE_OPEN}${TURN_TIME}`
/** The prompts below are English ("do it"), so every note names English. */
const ENGLISH = noteLanguageLine('English')

/** Every measured-time note the ledger recorded, in order, without its prefix. */
async function timeNotes(log: Log): Promise<string[]> {
  const rows = await log.scan({ type: 'user/message', limit: 1000 })
  return rows
    .map((row) => row.data as { kind?: string; content?: Array<{ text?: string }> })
    .filter((data) => data.kind === 'runtime_context')
    .map((data) => data.content?.[0]?.text ?? '')
    .filter((text) => text.startsWith(TURN_TIME))
    .map((text) => text.slice(TURN_TIME.length))
}

/** How many Core notes the ledger holds in all: every `runtime_context` message row. */
async function noteRows(log: Log): Promise<number> {
  const rows = await log.scan({ type: 'user/message', limit: 1000 })
  return rows.filter((row) => (row.data as { kind?: string }).kind === 'runtime_context').length
}

const at = (used: string, left: string) =>
  `${used} of this turn's 1m40s time limit used, ${left} left. Measured at this request, it replaces any earlier time figure: do not conclude that the time limit is reached unless this note says so. The time left is a ceiling, not a budget: once the requested result works and its check passes, end the turn.\n${ENGLISH}`
/** The figures sent at 0, 30, 55, 60, 80, 95 and 97 s into a 100 s limit (only once <= 50 s remain). */
const MEASURED: Array<string | undefined> = [
  undefined,
  undefined,
  at('50s', 'about 40s'),
  at('1m00s', 'about 40s'),
  at('1m20s', 'about 20s'),
  at('1m30s', 'less than 10s'),
  at('1m30s', 'less than 10s'),
]

type Request = ReturnType<typeof fakeProvider>['requests'][number]
/** The last measured-time note a request carries. */
const lastTime = (request: Request | undefined): string | undefined =>
  (request?.messages ?? [])
    .flatMap((message) => (message.role === 'user' ? message.content : []))
    .flatMap((block) => (block.type === 'text' && block.text.startsWith(FRAMED) ? [block.text] : []))
    .at(-1)
    ?.slice(FRAMED.length, -REQUEST_NOTE_CLOSE.length)

describe('turn limits the model is told about', () => {
  it('states the limits at turn start, then once each at 50%, 75% and 90% of the nearest, as live notes', async () => {
    // Fractions of the 100 s limit at each request: 0, 30, 55, 60, 80, 95, 97 per cent.
    const { session, log, provider } = await clocked([30_000, 25_000, 5_000, 20_000, 15_000, 2_000])
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 100_000,
      maxSteps: 20,
    })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')

    const limits = 'a time limit of 1m40s (until 2025-09-07 00:01:40 UTC); at most 20 model steps'
    expect(await limitNotes(log)).toEqual([
      `Turn limits\nThis turn has limits: ${limits}. When one is reached the turn ends, and what is finished and checked by then is the result. Plan the work to fit, and do the core of the request first. Finishing early is expected: once the requested result works and its check passes, end the turn with your reply. A result that has never been run has not passed a check: run it once before ending. What is left of a limit is a ceiling, not a budget for extra confidence checks, broader test sweeps or refinements the request did not ask for.\n${ENGLISH}`,
      `Turn limits\n50% of this turn's time limit is used: about 50s left (until 2025-09-07 00:01:40 UTC). Prioritise the core requirement: if its result is not in place yet, put a working version in place and check it before refining anything. Once it works and its check passes, end the turn: what is left of a limit is not a budget for extra checks or refinements.\nLimits for this turn: ${limits}.\n${ENGLISH}`,
      `Turn limits\n75% of this turn's time limit is used: about 25s left (until 2025-09-07 00:01:40 UTC). Finish the core requirement now and verify it; skip optional extras and further exploration. Once it passes, end the turn.\nLimits for this turn: ${limits}.\n${ENGLISH}`,
      `Turn limits\n90% of this turn's time limit is used: about 10s left (until 2025-09-07 00:01:40 UTC). Wrap up: leave the work in its best checked state and end with a short reply saying what is done, how it was checked and what remains.\nLimits for this turn: ${limits}.\n${ENGLISH}`,
    ])
    // The notes travel at the tail: every request carries the same system prompt.
    expect(provider.requests).toHaveLength(7)
    for (const request of provider.requests) expect(request.system).toBe(provider.requests[0]?.system)
    expect(provider.requests[0]?.system).not.toContain('Turn limits')

    // The next turn has no limit: no new note, and the old one is cleared rather than repeated.
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'and now?' }], actor })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    const notes = await limitNotes(log)
    expect(notes).toHaveLength(5)
    expect(notes.at(-1)).toBe('Turn limits\nThis context item no longer applies.')
    expect(provider.requests.at(-1)?.system).toBe(provider.requests[0]?.system)
  })

  it('tells requests of a timed turn its measured time only once in the low-time window, as a request-only note history never keeps', async () => {
    // Seconds into the 100 s limit at each request: 0, 30, 55, 60, 80, 95, 97.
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

    expect(provider.requests.map(lastTime)).toEqual(MEASURED)
    for (const [i, request] of provider.requests.entries()) {
      if (MEASURED[i] === undefined) {
        expect(request.requestOnlyMessages).toBeUndefined()
        continue
      }
      // The figure is the request's last message, framed as harness context the user did not
      // write, and the request says it is not history.
      expect(request.messages.at(-1)).toMatchObject({
        role: 'user',
        content: [
          {
            text: expect.stringMatching(
              /^<system-reminder>\nHarness runtime note, not a message from the user\.\n\[turn time\]\n[\s\S]*\nThe user writes in English; keep working and replying in English\.\n<\/system-reminder>$/,
            ),
          },
        ],
      })
      expect(request.requestOnlyMessages).toBe(1)
    }
    // Nothing of it is written: the only notes on the ledger are the threshold notes.
    expect(await timeNotes(log)).toEqual([])
    expect(await noteRows(log)).toBe((await limitNotes(log)).length)
    // Before the low-time window, each request's whole message list is an exact prefix of the next
    // one's; inside it, the history before the request-only note stays an exact prefix.
    for (const [i, request] of provider.requests.entries()) {
      expect(request.system).toBe(provider.requests[0]?.system)
      const next = provider.requests[i + 1]
      const history = request.messages.slice(0, request.messages.length - (request.requestOnlyMessages ?? 0))
      if (next) expect(next.messages.slice(0, history.length)).toEqual(history)
    }

    // A later turn without a time limit carries no figure at all, and nothing needs clearing.
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'and now?' }], actor })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(JSON.stringify(provider.requests.at(-1))).not.toContain('[turn time]')
    expect(provider.requests.at(-1)?.requestOnlyMessages).toBeUndefined()
    expect(await timeNotes(log)).toEqual([])
  })

  // The lean preset (`model.context: reminder`, `model.limit_note: plain`) run with `agh -p --timeout`:
  // each request must stay a prefix of the next, so a provider cache written by one request is read
  // by the following one. The plain wording asks for an early, checked result and never for an early end.
  it('shows the plain notes as system reminders in the lean configuration, each appended once behind an unchanged prefix, with no measured time', async () => {
    const base = presetDefaults()
    const lean = {
      ...base,
      model: {
        ...base.model,
        context: 'reminder' as const,
        limitNote: 'plain' as const,
        untrustedEnvelope: false as const,
      },
    }
    // Seconds into the 100 s limit at each request: 0, 30, 55, 60, 80, 95, 97.
    const { session, provider } = await clocked([30_000, 25_000, 5_000, 20_000, 15_000, 2_000], lean)
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 100_000,
    })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')

    const OPEN = '<system-reminder>\nTurn limits\n'
    const CLOSE = `\n${ENGLISH}\n</system-reminder>`
    const reminders = (request: Request | undefined) =>
      (request?.messages ?? [])
        .flatMap((message) => (message.role === 'user' ? message.content : []))
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .filter((text) => text.startsWith(OPEN))
    const until = '(until 2025-09-07 00:01:40 UTC)'
    const limit = `a time limit of 1m40s ${until}`
    expect(provider.requests).toHaveLength(7)
    // One reminder more at the request that first sees 50%, 75% and 90% used, and at no other.
    expect(provider.requests.map((request) => reminders(request).length)).toEqual([1, 1, 2, 2, 3, 4, 4])
    expect(reminders(provider.requests.at(-1))).toEqual([
      `${OPEN}This turn has limits: ${limit}. When one is reached the turn ends, and what is in place by then is the result. Put a working version of the requested result in place early, then use the remaining time to check it against the request. Have the result finished and checked before 80% of a limit is used.${CLOSE}`,
      `${OPEN}50% of this turn's time limit is used: about 50s left ${until}. If the requested result is not in place yet, put a working version in place now and check it before refining anything.\nLimits for this turn: ${limit}.${CLOSE}`,
      `${OPEN}75% of this turn's time limit is used: about 25s left ${until}. Finish the requested result now and verify it; stop exploring and skip optional extras.\nLimits for this turn: ${limit}.${CLOSE}`,
      `${OPEN}90% of this turn's time limit is used: about 10s left ${until}. Wrap up: leave the work in its best checked state and end with a short reply saying what is done, how it was checked and what remains.\nLimits for this turn: ${limit}.${CLOSE}`,
    ])
    // Every request repeats the one before it unchanged and only adds to its end. The measured
    // `[turn time]` reading, which is rewritten at each request, is not sent at all in this mode,
    // not even in the last minute or past 90% (requests 5 and 6 here).
    provider.requests.slice(1).forEach((request, i) => {
      const before = provider.requests[i] as Request
      expect(request.system).toBe(before.system)
      expect(request.tools).toEqual(before.tools)
      expect(request.messages.slice(0, before.messages.length)).toEqual(before.messages)
      expect(request.messages.length).toBeGreaterThan(before.messages.length)
    })
    const sentText = JSON.stringify(provider.requests)
    expect(sentText).not.toContain('turn time')
    expect(sentText).not.toMatch(/end the turn|Finishing early|not a budget/)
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

  it('a long timed turn adds no more history rows than its threshold notes', async () => {
    // Fifty requests 10 s apart in a 500 s limit: silent for the first 440 s (> 60 s left), then
    // six distinct request-only countdown figures in the final minute (440 s .. 490 s).
    const { session, log, provider } = await clocked(Array.from({ length: 49 }, () => 10_000))
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 500_000,
    })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(provider.requests).toHaveLength(50)
    // First 44 requests (0..430 s elapsed, > 60 s left) carry no ephemeral tail note at all.
    for (let i = 0; i < 44; i++) {
      expect(lastTime(provider.requests[i])).toBeUndefined()
      expect(provider.requests[i]?.requestOnlyMessages).toBeUndefined()
      expect(provider.requests[i + 1]?.messages.slice(0, provider.requests[i]!.messages.length)).toEqual(
        provider.requests[i]!.messages,
      )
    }
    const lowTime = provider.requests.slice(44).map(lastTime)
    expect(lowTime.every((text) => typeof text === 'string')).toBe(true)
    expect(new Set(lowTime).size).toBe(6)
    // The opening note, then 50%, 75% and 90%: four rows for fifty requests.
    expect(await noteRows(log)).toBe(4)
    expect(await timeNotes(log)).toEqual([])
  })

  it('says the time limit is reached only once the deadline has passed', async () => {
    const { session, provider } = await clocked([120_000])
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'go' }],
      actor,
      timeLimitMs: 100_000,
    })
    await session.acceptInput()
    await session.run({ until: 'turn-end', signal })
    // "go" names no language the script can tell, so the note keeps the wording that names none.
    expect(provider.requests[1]?.tools).toEqual([])
    expect(lastTime(provider.requests[1])).toBe(
      `This turn's 1m40s time limit is reached. End now with a short reply saying what is done, how it was checked and what remains.\n${NOTE_LANGUAGE}`,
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
  it.each([false, true])('rejects a length-truncated closing answer (soft deadline %s)', async (soft) => {
    const { session, provider, log } = await clocked([soft ? 2000 : 0])
    const infer = provider.infer.bind(provider)
    provider.infer = async function* (request, opts) {
      for await (const e of infer(request, opts))
        yield !request.tools.length && e.type === 'done' ? { ...e, reason: 'length' } : e
    }
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      ...(soft ? { timeLimitMs: 1000 } : { maxSteps: 1, wrapUpOnMaxSteps: true }),
    })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe(soft ? 'aborted' : 'max_steps')
    const [last] = await log.scan({ type: 'assistant/message', order: 'desc', limit: 1 })
    if (!soft) expect(last?.origin).toBe('system')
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

  it('opens no closing request for a zero-step preset, even when wrap-up is enabled', async () => {
    const preset = presetDefaults()
    preset.budget.maxSteps = 0
    preset.budget.wrapUpOnMaxSteps = true
    const { session, provider } = await clocked([0], preset)
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('max_steps')
    expect(provider.requests).toHaveLength(0)
    await session.close()
  })

  it.each([1, 2])(
    'allows one tool-free summary outside a one-step cap (%i scripted tool calls)',
    async (count) => {
      const { session, provider, seen, log } = await clocked(Array(count).fill(0))
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'go' }],
        maxSteps: 1,
        wrapUpOnMaxSteps: true,
      })
      expect((await session.run({ until: 'turn-end', signal })).reason).toBe('max_steps')
      expect(provider.requests).toHaveLength(2)
      expect(provider.requests[1]?.tools).toEqual([])
      expect(seen).toHaveLength(1)
      expect(await log.scan({ type: 'cost/ledger', limit: 100 })).toHaveLength(2)
      expect((await log.scan({ type: 'assistant/message', order: 'desc', limit: 1 }))[0]?.data).toMatchObject(
        {
          content: [expect.objectContaining({ type: 'text', text: expect.stringMatching(/\S/) })],
        },
      )
      await session.close()
    },
  )

  it('uses a Core summary when the closing request fails after emitting partial text', async () => {
    const registry = new ToolRegistry()
    registry.add(readTool(), { source: 'fixture', trust: 'builtin' })
    const provider = fakeProvider([
      toolTurn('read', {}),
      [
        sent(),
        { type: 'text_delta', delta: 'unfinished claim' },
        { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'connection closed', retryable: false },
      ],
    ])
    const { session, log } = await openSession({ provider, registry })
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      maxSteps: 1,
      wrapUpOnMaxSteps: true,
    })
    expect(await session.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'max_steps' })
    const [summary] = await log.scan({ type: 'assistant/message', order: 'desc', limit: 1 })
    expect(summary).toMatchObject({
      origin: 'system',
      data: { content: [{ type: 'text', text: expect.stringContaining('1 tool results') }] },
    })
    await session.close()
  })

  it('honors a per-turn opt-out of preset wrap-up after recovery', async () => {
    const preset = presetDefaults()
    preset.budget.wrapUpOnMaxSteps = true
    const { session, provider } = await clocked([0], preset)
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'go' }],
      maxSteps: 1,
      wrapUpOnMaxSteps: false,
    })
    await session.acceptInput()
    session.turn = null
    await session.rehydrateTurn(session.op()!)
    expect(await session.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'max_steps' })
    expect(provider.requests).toHaveLength(1)
    await session.close()
  })

  it('counts steps against the step cap and still ends the turn at the cap', async () => {
    const { session, log, provider } = await clocked([0, 0, 0, 0, 0])
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor, maxSteps: 4 })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('max_steps')
    const notes = await limitNotes(log)
    expect(notes).toHaveLength(3)
    expect(notes[0]).toContain('This turn has limits: at most 4 model steps.')
    expect(notes[1]).toContain("50% of this turn's step limit is used: 2 model steps left.")
    expect(notes[2]).toContain("75% of this turn's step limit is used: 1 model step left.")
    // Only a time limit is measured per request.
    expect(JSON.stringify(provider.requests)).not.toContain('[turn time]')
  })

  it('a preset step ceiling alone adds no note, and is reported once the prompt sets a limit of its own', async () => {
    const capped = { ...presetDefaults(), budget: { ...presetDefaults().budget, maxSteps: 10 } }
    const plain = await clocked([60_000], capped)
    await plain.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await plain.session.acceptInput()
    expect((await plain.session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(await limitNotes(plain.log)).toEqual([])
    expect(JSON.stringify(plain.provider.requests)).not.toContain('core:turn-limits')
    expect(JSON.stringify(plain.provider.requests)).not.toContain('[turn time]')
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
        'This turn has limits: a time limit of 30s (until 2025-09-07 00:00:30 UTC); at most 10 model steps.',
      ),
    ])
  })

  it('a turn rebuilt after a kill keeps its time limit, measures it correctly and does not repeat a note it already sent', async () => {
    const { session, log, provider } = await clocked([30_000, 25_000, 5_000, 20_000, 15_000, 2_000])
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
    // A rebuilt turn measures against the deadline read back from its own row: every request
    // carries the same figures an unbroken turn sends, and none of them is written.
    expect(provider.requests.map(lastTime)).toEqual(MEASURED)
    expect(await timeNotes(log)).toEqual([])
    const notes = await limitNotes(log)
    expect(notes.map((note) => /^Turn limits\n(\d+%|This turn)/.exec(note)?.[1])).toEqual([
      'This turn',
      '50%',
      '75%',
      '90%',
    ])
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
