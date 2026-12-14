import { type Candidate, ticketId } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { expect, it, vi } from 'vitest'
import { checkpointRoutine } from '../src/execution/turn/gate.js'
import { recoverSummaryReceipts, speculativeSpend } from '../src/loop/late-receipt.js'
import { reservePaidAttempt, SummaryEvidence } from '../src/orchestrator/context-paid-attempt.js'
import { freezeContextHistory } from '../src/request/context-history.js'
import { contextConfigHash } from '../src/step/context-writer.js'
import type { SessionImpl } from '../src/step/session.js'
import {
  barrier,
  bindCandidate,
  cleanup,
  empty,
  fixture,
  prompt,
  run,
} from './background-compaction-fixture.js'
import { actor } from './helpers/open-session.js'
import { SIDE } from './helpers/side-call-session.js'

it.each([16, 32, 64, 128])('admits zero speculative work in ten fresh first turns at %ik', async (size) => {
  for (let i = 0; i < 10; i++) {
    const { s, wires, policy, producer, count } = await fixture({ noSource: true })
    const freeze = vi.spyOn(producer, 'freeze')
    const before = s.lastSeq
    policy.start({ window: size * 1024, reserve: 512, input: size * 1024 - 640 + i }, true)
    expect(policy.poll()).toEqual(empty)
    expect(freeze).not.toHaveBeenCalled()
    expect(count).not.toHaveBeenCalled()
    expect(wires).toHaveLength(0)
    expect(s.lastSeq).toBe(before)
    expect((await run(s)).reason).toBe('completed')
    expect(wires.map((w) => w.route)).toEqual(['default'])
    expect(await s.scan({ type: ['x/core/compaction-attempt', 'x/core/context-summary'], limit: 1 })).toEqual(
      [],
    )
    await s.close()
  }
})

it.each(['applied', 'new-input', 'cancelled', 'failed', 'window-exhausted'] as const)(
  'replays the %s barrier for six old prefixes',
  async (scenario) => {
    const replays: unknown[] = []
    for (let round = 0; round < 2; round++)
      for (let seed = 0; seed < 6; seed++) {
        const { s, startJob, policy, reply, started, drain, summaries, wires, material } = await fixture({
          seed,
          failure: scenario === 'failed' || scenario === 'window-exhausted',
        })
        startJob()
        await Promise.race([
          started.promise,
          policy.wait().then(() => {
            throw Error('summary did not dispatch')
          }),
        ])
        const waiting = policy.wait()
        if (scenario === 'new-input') await s.enqueue('next-step', prompt('new steering'))
        if (scenario === 'cancelled') await s.abort()
        if (scenario === 'new-input' || scenario === 'cancelled') {
          await waiting
          expect(policy.jobState).toBe('revoked')
        }
        reply.release()
        await waiting
        if (scenario === 'applied') {
          expect(policy.jobState).toBe('ready')
          expect(await summaries()).toHaveLength(0)
          expect((await policy.apply()).kind).toBe('applied')
        }
        await drain()
        expect(await summaries()).toHaveLength(scenario === 'applied' ? 1 : 0)
        expect(wires.filter((w) => w.route === SIDE.route)).toHaveLength(1)
        if (scenario === 'window-exhausted') {
          s.preset.model.contextWindow = { ...s.preset.model.contextWindow, primary: 1 }
          expect(await checkpointRoutine(s)).toEqual({ phase: 'compaction' })
          expect(await s.runCompaction()).toEqual({ phase: 'terminal', reason: 'budget' })
        } else if (scenario !== 'cancelled') {
          expect((await run(s)).reason).toBe('completed')
          const wire = wires
            .at(-1)
            ?.messages.flatMap((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')))
            .join('\n')
          expect(wire).toContain(scenario === 'applied' ? 'kept summary' : material)
          expect(wire).toContain('latest instruction')
          if (scenario === 'new-input') expect(wire).toContain('new steering')
          if (scenario === 'failed') {
            // Nothing is said to the model when no compaction happened.
            expect(wire).not.toContain('The original conversation has been retained.')
            expect(await s.scan({ type: 'x/core/compaction-failed', limit: 2 })).toHaveLength(1)
            expect((await s.projectUI()).nodes).toContainEqual(
              expect.objectContaining({
                origin: 'system',
                system: expect.objectContaining({ type: 'compaction-fallback' }),
              }),
            )
          }
        }
        const dispositions = await s.scan({ type: 'x/core/compaction-disposition', limit: 10 })
        expect(dispositions).toHaveLength(1)
        const observedUsage = await s.scan({ type: 'x/core/compaction-usage', order: 'desc', limit: 1 })
        expect(observedUsage).toMatchObject([
          {
            data: {
              inputTotal: 10,
              output: 5,
              ...(scenario === 'applied'
                ? { buckets: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } }
                : {}),
            },
          },
        ])
        expect(dispositions[0]!.data).toMatchObject({
          attemptIds: [expect.stringMatching(/^physical-/)],
          reason:
            scenario === 'applied'
              ? 'adopted'
              : scenario === 'cancelled'
                ? 'cancelled'
                : scenario === 'new-input'
                  ? 'stale'
                  : 'terminal-rejected',
        })
        const observed = {
          state: policy.jobState,
          replaceSeqs: (await summaries()).map((row) => row.seq),
          lastSeq: s.lastSeq,
          messages: wires.at(-1)?.messages,
        }
        if (!round) replays.push(observed)
        else expect(observed).toEqual(replays[seed])
        await s.close()
      }
  },
)

it.each([0, 1, 2, 3, 4, 5, 6])(
  'arbitrates two issued tickets independently of completion order, probe %i',
  async (probe) => {
    const { s, startJob, policy, reply, started, summaries, drain } = await fixture()
    startJob()
    await started.promise
    const wire = (await s.scan({ type: 'x/core/compaction-attempt', limit: 1 }))[0]!
    const logicalId = (wire.data as { logicalId: string }).logicalId
    const history = (await freezeContextHistory(s))!
    const seq = s.surface()[0]!.seq
    const basis = {
      session: s.key,
      incarnation: history.incarnation,
      lane: s.lane,
      baseUpto: s.lastSeq,
      range: { startSeq: seq, endSeq: seq },
      baseGeneration: s.d.surface.replaceGeneration,
      writerEpoch: s.contextWriter.writerEpoch,
      abortRevision: s.contextAbortRevision,
      admittedInputStamp: s.admittedInputStamp,
      authEpoch: history.authEpoch,
      configHash: contextConfigHash(s),
      sourceHash: sha256Hex('takeover'),
    }
    const newer = s.contextWriter.issue(
      { mode: 'sync', language: 'en', maxSummaryTokens: 100, required: [] },
      basis,
      logicalId,
    )
    const candidate: Candidate = {
      ticket: newer.ticket,
      attemptIds: [],
      projectedWireHash: sha256Hex('new'),
      measuredTokens: 1,
      checkedTailStamp: sha256Hex('tail'),
      proposed: {
        schema: 'agh.summary/1',
        language: 'en',
        rendererVersion: '1',
        sourceBlocks: [],
        refTable: [],
        effects: [],
        coreQuotes: [],
        modelBlock: { text: 'new', markers: [], deps: [] },
        coverage: { status: 'partial', omittedSources: [], gaps: [] },
      },
    }
    bindCandidate(s, candidate)
    if (probe === 6) await s.abort()
    if (probe % 2 === 0) {
      reply.release()
      await policy.wait()
      expect((await policy.apply()).kind).toBe('discarded')
    }
    const result = await s.contextWriter.tryCommit(candidate)
    reply.release()
    await drain()
    expect(result.kind).toBe(probe === 6 ? 'discarded' : 'applied')
    expect((await summaries()).map((row) => (row.data as { ticketId: string }).ticketId)).toEqual(
      probe === 6 ? [] : [ticketId(newer.ticket)],
    )
  },
)

it('keeps a physical reservation during shutdown and releases logical waiters immediately', async () => {
  const { s, startJob, started, policy, physical, reply } = await fixture({ holdDrain: true })
  const warning = vi.spyOn(s.d.logger, 'warn')
  startJob()
  await started.promise
  const waiting = policy.wait()
  const closed = s.close()
  await waiting
  expect(policy.poll()).toEqual({ state: 'closed' })
  reply.release()
  await closed
  expect(warning).toHaveBeenCalledWith(
    'session closed with work still in flight',
    expect.objectContaining({
      pendingCompactionReconciliation: [
        expect.objectContaining({ effects: [expect.objectContaining({ attemptIds: [expect.any(String)] })] }),
      ],
    }),
  )
  expect(policy.pending.size).toBeGreaterThan(0)
  physical.release()
  await Promise.allSettled([...policy.pending])
})

it('runs a real foreground read while the side request has not returned', async () => {
  const { s, policy, started, toolStarted, reply, toolReply, wires, drain } = await fixture({ tool: true })
  // One fixed window for both safe points. Core's first inference reports 15 tokens.
  s.preset.model.contextWindow = { ...s.preset.model.contextWindow, primary: 10_000 }
  s.preset.compaction.reserveTokens = 8_500
  const waiting = barrier()
  const stages: { stage: string; edge: string; monotonicMs: number; spanId: string; trigger: number }[] = []
  vi.spyOn(s.d.logger, 'debug').mockImplementation((message, fields) => {
    if (message !== 'compaction stage') return
    const event = fields as (typeof stages)[number]
    stages.push(event)
    if (event.stage === 'wait' && event.edge === 'start') waiting.release()
  })
  const running = run(s)
  await Promise.race([
    Promise.all([started.promise, toolStarted.promise]),
    running.then((v) => {
      throw Error(JSON.stringify(v))
    }),
  ])
  expect(policy.poll().state).toBe('running')
  const toolCompleting = performance.now()
  toolReply.release()
  await Promise.race([
    waiting.promise,
    running.then(() => {
      throw Error('missing checkpoint wait')
    }),
  ])
  reply.release()
  expect((await running).reason).toBe('completed')
  await drain()
  expect(JSON.stringify(wires.at(-1)?.messages)).toContain('current handoff page')
  expect(JSON.stringify(wires.at(-1)?.messages)).toContain('kept summary')
  expect(await s.scan({ type: 'tool/result', limit: 10 })).toHaveLength(1)
  expect(policy.jobState).toBe('applied')
  const intervals = new Map<string, [number, number]>()
  for (const stage of ['freeze', 'generate', 'wait', 'apply']) {
    const pair = stages.filter((e) => e.stage === stage)
    expect(pair.map((e) => e.edge)).toEqual(['start', 'end'])
    expect(pair[0]!.spanId).toBe(pair[1]!.spanId)
    expect(pair[0]!.trigger).toBe(stages[0]!.trigger)
    expect(pair[0]!.monotonicMs).toBeLessThanOrEqual(pair[1]!.monotonicMs)
    intervals.set(stage, [pair[0]!.monotonicMs, pair[1]!.monotonicMs])
  }
  const [generating, generated] = intervals.get('generate')!
  const [blocked, awake] = intervals.get('wait')!
  expect(generating).toBeLessThanOrEqual(toolCompleting)
  expect(toolCompleting).toBeLessThanOrEqual(blocked)
  expect(blocked).toBeLessThanOrEqual(generated)
  expect(generated).toBeLessThanOrEqual(awake)
  expect(awake).toBeLessThanOrEqual(intervals.get('apply')![0])
})

it('attributes host saturation without losing foreground history or admitting a second attempt', async () => {
  const { s, policy, startJob, wires, drain } = await fixture({ busy: true })
  const note = vi.spyOn(s.d.logger, 'debug')
  startJob()
  startJob()
  await drain()
  expect(policy.jobState).toBe('failed')
  expect(note).toHaveBeenCalledWith(
    'background compaction',
    expect.objectContaining({ reason: 'skipped-busy' }),
  )
  expect(await s.scan({ type: 'x/core/compaction-ticket-end', limit: 1 })).toMatchObject([
    { data: { reason: 'busy' } },
  ])
  expect((await recoverSummaryReceipts(s, s.lastSeq)).settled).toMatchObject([{ reason: 'busy' }])
  expect(wires.filter((w) => w.route === SIDE.route)).toEqual([])
  expect(await s.scan({ type: 'x/core/compaction-attempt', limit: 2 })).toEqual([])
})

it('reopens with the same runId, preserves the fourth foreground reservation and freezes a lost response', async () => {
  const { s, open } = await fixture()
  const logicalId = 'one-logical-summary'
  async function reserve(owner: SessionImpl, i: number, background: boolean) {
    const effect = owner.effects.start({ kind: 'compaction', replay: 'never', slot: 'compaction' })
    const binding = { logicalId, segment: i % 2 }
    await owner.append([
      effect.intent,
      owner.ev('x/core/compaction-intent', { effectId: effect.effectId, ...binding }, { ignorable: true }),
    ])
    const attempt = {
      attemptId: 'reservation-' + i,
      route: 'fixture',
      model: 'fixture',
      sentHash: sha256Hex('wire'),
    }
    const guard = background ? await speculativeSpend(owner, logicalId, () => {}) : undefined
    try {
      await reservePaidAttempt(owner, effect.effectId, binding, attempt, guard?.check)
    } finally {
      guard?.off()
    }
    const evidence = new SummaryEvidence()
    evidence.dispatched(attempt)
    evidence.observed({
      ...attempt,
      provider: 'fixture',
      account: 'fixture',
      finishReasons: ['stop'],
      inputTotal: 1,
      output: 1,
    })
    return () => owner.append([effect.settle('ok'), ...evidence.reconciliation(owner, effect.effectId)])
  }
  for (let i = 1; i <= 3; i++) await (await reserve(s, i, true))()
  const epoch = s.contextWriter.writerEpoch
  await s.close()
  const { session: next } = await open()
  cleanup.push(() => next.close())
  expect(next.contextWriter.writerEpoch).not.toBe(epoch)
  await expect(speculativeSpend(next, logicalId, () => {})).rejects.toMatchObject({ code: 'E_BUDGET' })
  await reserve(next, 4, false)
  await next.close()
  const { session: recover } = await open()
  cleanup.push(() => recover.close())
  await expect(reserve(recover, 5, false)).rejects.toMatchObject({ code: 'E_BUDGET' })
  await expect(speculativeSpend(recover, 'other-logical-summary', () => {})).rejects.toMatchObject({
    code: 'E_BUDGET',
  })
  expect(
    (await recover.scan({ type: 'x/core/compaction-attempt', limit: 10 })).map(
      (r) => (r.data as { ordinal: number }).ordinal,
    ),
  ).toEqual([1, 2, 3, 4])
})

it.each(['ready', 'planning'] as const)(
  'revokes %s work synchronously on an empty-events cancellation',
  async (stage) => {
    const { s, policy, producer, startJob, started, reply, drain, summaries } = await fixture()
    const planning = barrier(),
      release = barrier()
    const freeze = producer.freeze.bind(producer)
    if (stage === 'planning')
      producer.freeze = async (...args) => {
        planning.release()
        await release.promise
        return freeze(...args)
      }
    startJob()
    if (stage === 'ready') {
      await started.promise
      reply.release()
      await policy.wait()
      expect(policy.jobState).toBe('ready')
    } else await planning.promise
    const op = s.op()!
    const before = s.contextAbortRevision
    await s.transition([], {
      ...op,
      control: { status: 'cancel_requested', requestedAt: new Date().toISOString(), by: actor },
    })
    expect(s.contextAbortRevision).toBeGreaterThan(before)
    expect(policy.poll()).toEqual(empty)
    expect(policy.jobState).toBe('revoked')
    release.release()
    reply.release()
    await drain()
    expect(await summaries()).toEqual([])
    if (stage === 'planning')
      expect(await s.scan({ type: 'x/core/compaction-attempt', limit: 1 })).toEqual([])
  },
)

it('rejects a ready candidate after the Host changes the authority for its frozen prefix', async () => {
  const { s, startJob, started, reply, policy, revokeAuth, summaries, drain } = await fixture()
  startJob()
  await started.promise
  reply.release()
  await policy.wait()
  revokeAuth()
  expect(await policy.apply()).toEqual({ kind: 'discarded', reason: 'auth-changed' })
  await drain()
  expect(await summaries()).toEqual([])
  expect((await s.scan({ type: 'x/core/compaction-disposition', limit: 2 }))[0]?.data).toMatchObject({
    reason: 'auth-changed',
  })
})

it('keeps a ready ticket when a previously admitted item is removed or redelivered', async () => {
  const { s, startJob, started, reply, policy, drain } = await fixture()
  await s.enqueue('next-turn', prompt('queued'))
  const item = (await s.projectUI()).pendingInputs![0]!
  startJob()
  await started.promise
  reply.release()
  await policy.wait()
  const ready = policy.poll()
  expect(ready.state).toBe('ready')
  await s.removeQueuedInput(item.itemId, actor, 'withdraw')
  await s.enqueue(
    'next-turn',
    { ...prompt('latest instruction'), commandId: 'latest' },
    { dedupeByCommandId: true },
  )
  expect(policy.poll()).toEqual(ready)
  expect((await policy.apply()).kind).toBe('applied')
  await drain()
})

it('takes over once at the deadline while the cancelled transport remains blocked', async () => {
  const { s, startJob, producer, started, reply, policy, drain } = await fixture()
  producer.deadlineMs = 500
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    startJob()
    await started.promise
    s.preset.model.contextWindow = { ...s.preset.model.contextWindow, primary: 1 }
    const waited = checkpointRoutine(s)
    await vi.advanceTimersByTimeAsync(500)
    expect(await waited).toEqual({ phase: 'compaction' })
    expect(policy.jobState).toBe('failed')
    expect(policy.pending.size).toBeGreaterThan(0)
    expect(await s.runCompaction()).toEqual({ phase: 'terminal', reason: 'budget' })
  } finally {
    reply.release()
    vi.useRealTimers()
    await drain()
  }
})

it('wakes a checkpoint waiting outside the writer lock to claim newly admitted steering', async () => {
  const { s, policy, startJob, started, reply, drain, summaries } = await fixture()
  startJob()
  await started.promise
  s.preset.model.contextWindow = { ...s.preset.model.contextWindow, primary: 1 }
  const waiting = checkpointRoutine(s)
  await s.enqueue('next-step', prompt('new decision'))
  expect(await waiting).toEqual({ phase: 'checkpoint' })
  expect(policy.jobState).toBe('revoked')
  reply.release()
  await drain()
  await checkpointRoutine(s)
  expect(
    (await s.scan({ type: 'user/message', limit: 30 })).some((r) =>
      JSON.stringify(r.data).includes('new decision'),
    ),
  ).toBe(true)
  expect(await summaries()).toEqual([])
})

it('revokes the outstanding ticket on the committed provider overflow before synchronous takeover', async () => {
  const f = await fixture({ overflow: true })
  f.s.compaction = { ...f.s.compaction, onOverflow: () => 'compaction' }
  f.startJob()
  await f.started.promise
  while (f.s.op()?.phase.kind !== 'compaction') {
    const result = await f.s.step()
    expect(result.phase).not.toBe('terminal')
  }
  expect(f.s.op()?.phase).toMatchObject({ kind: 'compaction', reason: 'overflow' })
  expect(f.policy.jobState).toBe('revoked')
  f.reply.release()
  await f.drain()
  expect(await f.summaries()).toEqual([])
})

it.each([
  ['priced', false],
  ['unpriced', true],
] as const)(
  'recovers a committed %s replacement before its disposition and settles the original effect exactly once',
  async (_mode, unpriced) => {
    const f = await fixture({ unpriced })
    f.startJob()
    await f.started.promise
    f.reply.release()
    await f.policy.wait()
    const write = f.s.d.log.append.bind(f.s.d.log)
    const fault = vi.spyOn(f.s.d.log, 'append').mockImplementation((rows, opts) => {
      if (rows.some((row) => row.type === 'x/core/compaction-disposition')) throw Error('power loss')
      return write(rows, opts)
    })
    expect((await f.policy.apply()).kind).toBe('applied')
    while (f.policy.pending.size) await Promise.allSettled([...f.policy.pending])
    fault.mockRestore()
    expect(await f.s.scan({ type: 'x/core/compaction-disposition', limit: 2 })).toEqual([])
    await f.s.close()
    const { session } = await f.open()
    cleanup.push(() => session.close())
    const first = await recoverSummaryReceipts(session, session.lastSeq)
    expect(first.settled).toMatchObject([{ reason: 'adopted' }])
    const seq = session.lastSeq
    expect(await recoverSummaryReceipts(session, seq)).toEqual(first)
    expect(session.lastSeq).toBe(seq)
    expect(await session.scan({ type: 'x/core/compaction-disposition', limit: 2 })).toHaveLength(1)
    expect(await session.scan({ type: 'x/core/compaction-attempt', limit: 2 })).toHaveLength(1)
  },
)

it('adopts a background summary when the deployment declares no credits rate', async () => {
  const { s, startJob, policy, reply, started, drain, summaries, wires } = await fixture({ unpriced: true })
  startJob()
  await Promise.race([
    started.promise,
    policy.wait().then(() => {
      throw Error(`summary did not dispatch: ${policy.jobState}`)
    }),
  ])
  const waiting = policy.wait()
  reply.release()
  await waiting
  expect(policy.jobState).toBe('ready')
  expect((await policy.apply()).kind).toBe('applied')
  await drain()
  expect(await summaries()).toHaveLength(1)
  expect(wires.filter((w) => w.route === SIDE.route)).toHaveLength(1)
  expect(await s.scan({ type: 'x/core/compaction-attempt', limit: 2 })).toHaveLength(1)
  const [disposition] = await s.scan({ type: 'x/core/compaction-disposition', limit: 2 })
  expect(disposition?.data).toMatchObject({ reason: 'adopted' })
})
