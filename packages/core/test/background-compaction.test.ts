import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type Candidate,
  type FrozenBasis,
  ticketId,
  type VerifiedAuthSnapshot,
} from '@agnes/core-common/context-pipeline'
import { defaultIds } from '@agnes/core-common/ids'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { Provider, RequestBody } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { checkpointRoutine } from '../src/execution/turn/gate.js'
import { type BackgroundProducer, backgroundCompaction } from '../src/loop/background-compaction.js'
import { recoverSummaryReceipts, speculativeSpend } from '../src/loop/late-receipt.js'
import { reservePaidAttempt, SummaryEvidence } from '../src/orchestrator/context-paid-attempt.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { freezeContextHistory } from '../src/request/context-history.js'
import { contextConfigHash } from '../src/step/context-writer.js'
import type { SessionImpl } from '../src/step/session.js'
import { sentFor, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'
import { record, SIDE, sideRecord } from './helpers/side-call-session.js'

const pins = {
  assembly: 'layered',
  results: 'typed',
  summary: 'structured-async',
  refs: 'scoped-v1',
} as const
const pressure = { input: 930, window: 1000, reserve: 60 }
const empty = { state: 'empty' } as const
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})
const barrier = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, promise }
}
const prompt = (text: string) => ({ actor, content: [{ type: 'text' as const, text }] })
const run = (s: SessionImpl) => s.run({ until: 'turn-end', signal: new AbortController().signal })

function bindCandidate(s: SessionImpl, value: Candidate) {
  const ticket = value.ticket
  s.contextWriter.bind(ticket, async () => ({
    async append(check) {
      const id = s.d.ids.ulid()
      const seq = ticket.range.startSeq
      const rows = await s.transition(
        [
          s.ev('x/core/compaction-begin', { range: [seq, seq], tokensBefore: 200 }, { ignorable: true }),
          s.ev(
            'assistant/message',
            { content: [{ type: 'text', text: value.proposed.modelBlock.text }], stopReason: 'end_turn' },
            {
              id,
              origin: 'model',
              surfaceOp: { op: 'replace', start: seq, end: seq },
              sourceEventSeqs: [seq],
            },
          ),
          s.ev('x/core/context-summary', {
            ticketId: ticketId(ticket),
            replaceEventId: id,
            summary: value.proposed,
          }),
          s.ev('x/core/compaction-end', { tokensAfter: 10 }, { ignorable: true }),
        ],
        (cur) => cur,
        { contextAuthority: createContextAppendAuthority(s.d.log), commitCheck: check },
      )
      return rows[1]!
    },
    async published() {},
  }))
}

function fixtureProducer(material: string): BackgroundProducer {
  return {
    compatible: () => true,
    strictThreshold: true,
    async freeze(s, source, cut) {
      const history = (await freezeContextHistory(s, cut))!
      const node = s.surface().find((n) => n.seq <= source.lastAssistantSeq)!
      const basis: FrozenBasis = {
        session: s.key,
        incarnation: history.incarnation,
        lane: s.lane,
        baseUpto: cut,
        range: { startSeq: node.seq, endSeq: node.seq },
        sourceHash: sha256Hex(material),
        baseGeneration: s.d.surface.replaceGeneration,
        writerEpoch: s.contextWriter.writerEpoch,
        abortRevision: s.contextAbortRevision,
        admittedInputStamp: s.admittedInputStamp,
        configHash: contextConfigHash(s),
        authEpoch: history.authEpoch,
      }
      return {
        basis,
        plan: { language: 'en', maxSummaryTokens: 128, required: [] },
        async render(plan) {
          return {
            history,
            segments: [
              {
                kind: 'summary',
                sessionKey: s.key,
                slot: 'compaction',
                ...SIDE,
                contractId: null,
                derivedHash: sha256Hex(material),
                tools: [],
                system: 'Summarize the evidence.',
                messages: [{ role: 'user', content: [{ type: 'text', text: material }] }],
              },
            ],
            async candidate(texts, attemptIds) {
              const text = texts.join(' ')
              const candidate: Candidate = {
                ticket: plan.ticket,
                attemptIds,
                projectedWireHash: sha256Hex(text),
                measuredTokens: 4,
                checkedTailStamp: sha256Hex('tail'),
                proposed: {
                  schema: 'agh.summary/1',
                  language: 'en',
                  rendererVersion: '1',
                  sourceBlocks: [],
                  coreQuotes: [],
                  effects: [],
                  refTable: [],
                  modelBlock: { text, markers: [], deps: history.deps },
                  coverage: { status: 'partial', omittedSources: [], gaps: ['unmarked-model-text'] },
                },
              }
              bindCandidate(s, candidate)
              return candidate
            },
          }
        },
      }
    },
  }
}

async function fixture(
  opts: {
    overflow?: boolean
    failure?: boolean
    noSource?: boolean
    busy?: boolean
    tool?: boolean
    seed?: number
    holdDrain?: boolean
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'agh-async-summary-'))
  const storage = createSqliteStorage({ file: join(dir, 'ledger.db') })
  cleanup.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const started = barrier(),
    reply = barrier(),
    physical = barrier(),
    toolStarted = barrier(),
    toolReply = barrier()
  cleanup.push(async () => {
    reply.release()
    physical.release()
    toolReply.release()
  })
  if (!opts.holdDrain) physical.release()
  let attempts = 0
  let primary = 0
  const wires: RequestBody[] = []
  const count = vi.fn(async () => ({ source: 'unsupported' as const }))
  const provider: Provider = {
    count,
    physicalSendGate: true,
    models: () => [record(), sideRecord],
    async *infer(wire, options) {
      const side = wire.route === SIDE.route
      const attemptId = 'physical-' + ++attempts
      const check = await options.beforePhysicalSend!({
        route: wire.route,
        model: wire.model,
        sentHash: wire.derivedHash,
        attemptId,
      })
      check?.()
      options.onPhysicalDispatch?.()
      wires.push(wire)
      yield sentFor(wire)
      if (side) {
        started.release()
        await reply.promise
        options.observeTerminal?.({
          attemptId,
          provider: 'fixture',
          account: 'fixture',
          inputTotal: 10,
          output: 5,
          finishReasons: [opts.failure ? 'length' : 'stop'],
        })
      }
      if (!side) primary++
      if (!side && opts.overflow && primary === 2) {
        yield { type: 'error', reason: 'error', code: 'OVERFLOW', message: 'too big', retryable: false }
        return
      }
      const script =
        opts.tool && !side && primary === 2
          ? toolTurn('read', {})
          : textTurn(side ? 'kept summary' : 'main answer')
      for (const event of script.slice(1)) {
        if (!side && event.type === 'done')
          options.observeTerminal?.({
            attemptId,
            provider: 'fixture',
            account: 'fixture',
            inputTotal: 10,
            output: 5,
            finishReasons: [event.reason],
          })
        yield event
      }
    },
  }
  const registry = new ToolRegistry()
  registry.add(
    readTool(async () => {
      toolStarted.release()
      await toolReply.promise
      return {
        content: [
          {
            type: 'text',
            text: [
              'current handoff page',
              'Read-only inspection finished.',
              'Latest count confirmed by operator.',
              'No new tool action is required.',
            ].join('\n'),
          },
        ],
      }
    }),
    { source: 'agnes/base', trust: 'builtin' },
  )
  let epoch = 'a'.repeat(64)
  const start = {
    type: 'session/start',
    origin: 'system' as const,
    trust: 'trusted' as const,
    actor,
    data: { key: 'k', contextPipeline: pins, agnesVersion: 'test', resolvedProfileHash: null, preset: null },
  }
  const clock = () => Date.UTC(2025, 0, 1)
  const ids = { ...defaultIds(clock), nonce: () => '1'.repeat(32) }
  const open = () =>
    openSession({
      provider,
      registry,
      writerRunId: 'fixed-run',
      clock,
      ids,
      closeDrainMs: 50,
      tracked: { storage, contextPipeline: pins, contextStart: [start] },
      sideCallQuota: async () => {
        if (opts.busy) throw Object.assign(new Error('skipped-busy'), { code: 'skipped-busy' })
        return Object.assign(() => {}, { drained: physical.promise })
      },
      historyAuthorizer: { authorize: () => ({ allow: true, authEpoch: epoch }) },
      resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => {
        const frozen = epoch
        return {
          ctx: {
            principal: 'p',
            workspace: 'w',
            workspaceBindingHash: 'f'.repeat(64),
            viewSession: session,
            viewIncarnation: incarnation,
            lane,
            purpose,
          },
          current: () => epoch === frozen,
          snapshot: {} as VerifiedAuthSnapshot,
          deps: [],
        }
      },
    })
  const { session: s } = await open()
  cleanup.push(async () => {
    reply.release()
    physical.release()
    toolReply.release()
    await s.close()
  })
  const material = [
    '只读汇总第七页。',
    'Booking B-33 has already been confirmed. Do not repeat it.',
    'No receipt has been received yet.',
    'A belongs to lot 1. B belongs to lot 2.',
    '更正：数量 361 → 316。',
    'Keep both lines:\nfirst\nsecond.',
  ][opts.seed ?? 0]!
  if (!opts.noSource) {
    await s.enqueue('next-turn', prompt(material))
    expect((await run(s)).reason).toBe('completed')
  }
  await s.enqueue('next-turn', { ...prompt('latest instruction'), commandId: 'latest' })
  expect(await s.acceptInput()).toBe(true)
  const policy = backgroundCompaction(s)
  const producer = fixtureProducer(material)
  policy.producer = producer
  const startJob = () => policy.start(pressure, true)
  const drain = async () => {
    while (policy.pending.size) await Promise.all([...policy.pending])
  }
  const summaries = () => s.scan({ type: 'x/core/context-summary', limit: 20 })
  return {
    s,
    open,
    policy,
    producer,
    startJob,
    drain,
    summaries,
    started,
    reply,
    physical,
    toolStarted,
    toolReply,
    wires,
    material,
    count,
    revokeAuth: () => {
      epoch = 'b'.repeat(64)
    },
  }
}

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
          await s.runCompaction()
          expect(await checkpointRoutine(s)).toEqual({ phase: 'terminal', reason: 'budget' })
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
            expect(wire).toContain('The original conversation has been retained.')
            expect(await s.scan({ type: 'x/core/compaction-failed', limit: 2 })).toHaveLength(1)
          }
        }
        const dispositions = await s.scan({ type: 'x/core/compaction-disposition', limit: 10 })
        expect(dispositions).toHaveLength(1)
        expect(await s.scan({ type: 'x/core/compaction-usage', limit: 5 })).toMatchObject([
          { data: { inputTotal: 10, output: 5 } },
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
  s.preset.compaction.reserveTokens = 9_980
  const running = run(s)
  await Promise.race([
    Promise.all([started.promise, toolStarted.promise]),
    running.then((v) => {
      throw Error(JSON.stringify(v))
    }),
  ])
  expect(policy.poll().state).toBe('running')
  toolReply.release()
  reply.release()
  expect((await running).reason).toBe('completed')
  await drain()
  expect(JSON.stringify(wires.at(-1)?.messages)).toContain('current handoff page')
  expect(JSON.stringify(wires.at(-1)?.messages)).toContain('kept summary')
  expect(await s.scan({ type: 'tool/result', limit: 10 })).toHaveLength(1)
  expect(policy.jobState).toBe('applied')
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
    await s.runCompaction()
    expect(await checkpointRoutine(s)).toEqual({ phase: 'terminal', reason: 'budget' })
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

it('recovers a committed replacement before its disposition and settles the original effect exactly once', async () => {
  const f = await fixture()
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
})
