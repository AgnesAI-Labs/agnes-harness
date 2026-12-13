import { withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import { assert, expect, it, vi } from 'vitest'
import { acceptedThreshold, checkpointRoutine } from '../src/execution/turn/gate.js'
import { rangeLanguage, startPlanning } from '../src/execution/turn/structured-compaction.js'
import { backgroundCompaction } from '../src/loop/background-compaction.js'
import { recoverSummaryReceipts } from '../src/loop/late-receipt.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { CompactionRunner } from '../src/step/compaction-runner.js'
import { admissionHistoryReady } from '../src/step/input-admission.js'
import { barrier, cleanup, fixture, pressure, prompt, run } from './background-compaction-fixture.js'
import { fakeProvider, type Script, sent, toolTurn } from './helpers/fake-provider.js'
import { openSession, readTool } from './helpers/open-session.js'

it('infers Chinese across a task and its trailing technical log line', async () => {
  const { s, material } = await fixture({
    material:
      '请检查接口延迟并继续下一步。\n2026-03-05 08:53:07.948 INFO [gateway] 接口 /v6/order/submit p95=555ms',
  })
  const planning = await startPlanning(s)
  assert(planning)
  const node = planning.surface.find(
    (n) =>
      n.kind === 'user' && (n.event.data as { content: { text?: string }[] }).content[0]?.text === material,
  )
  assert(node)
  expect(rangeLanguage(planning, [node.seq])).toBe('zh')
})

it.each([
  ['English', 'Please review all of this. '.repeat(6_000)],
  ['Chinese', '请检查这条超长输入。'.repeat(5_000)],
])('reports an oversized %s turn at 32k without sending a partial prompt', async (language, text) => {
  const f = await fixture()
  const { s } = f
  expect((await run(s)).reason).toBe('completed')
  s.preset.model.contextWindow = { primary: 32_000 }
  f.policy.revoke('closed')
  delete f.policy.producer
  f.count.mockImplementation(async (wire) => {
    const tokens = Math.ceil(Buffer.byteLength(JSON.stringify(wire.messages)) / 4)
    return {
      source: 'provider',
      tokens,
      boundHash: wire.derivedHash,
      modelSnapshot: 'fixture',
      contentTokens: {
        input: tokens,
        output: tokens,
      },
    }
  })
  // Project the earliest completed input as a summary, keeping the active prompt in full.
  s.compaction = new CompactionRunner({
    engine: {
      shouldCompact: () => true,
      compact: async ({ conversation }) => {
        const first = conversation[0]
        assert(first)
        return {
          kind: 'replacement',
          mode: 'summary',
          text: '只读检查已经记录。[1]',
          range: [first.seq, first.seq],
        }
      },
    },
    onCompact: async () => {},
  })
  const calls = f.wires.length
  await s.enqueue('next-turn', prompt(text))
  const outcome = await run(s)
  expect(outcome.error).toMatchObject({
    code: 'OVERFLOW',
    message: expect.stringMatching(language === 'Chinese' ? /分成|拆分/u : /split/i),
  })
  expect(f.wires).toHaveLength(calls)
  expect(s.surface().at(-1)?.event.data).toMatchObject({ content: [{ type: 'text', text }] })
})

it('commits only the in-flight structured summary when manual compaction is requested', async () => {
  const f = await fixture()
  f.startJob()
  await f.started.promise
  try {
    await expect(
      f.s.requestCompaction({ actor: f.s.d.actor, admissionId: 'competing-manual' }),
    ).rejects.toMatchObject({ code: 'E_LANE_BUSY' })
  } finally {
    f.reply.release()
  }
  await f.policy.wait()
  expect(await f.policy.apply()).toMatchObject({ kind: 'applied' })
  await f.drain()
  expect(await f.summaries()).toHaveLength(1)
  expect(await f.s.scan({ type: 'x/core/manual-compaction', limit: 1 })).toEqual([])
})

it('direct foreground abort synchronously stops a frozen job and wakes every waiter', async () => {
  const f = await fixture()
  const entered = barrier(),
    release = barrier()
  let jobSignal: AbortSignal | undefined
  f.producer.freeze = async (_s, _source, _cut, signal) => {
    jobSignal = signal
    entered.release()
    await release.promise
    return null
  }
  f.startJob()
  await entered.promise
  const waiters = Promise.all([f.policy.wait(), f.policy.wait()])
  f.s.ac.abort()
  await waiters
  expect({ waiterAwake: true, jobAborted: jobSignal?.aborted }).toEqual({
    waiterAwake: true,
    jobAborted: true,
  })
  release.release()
  await f.drain()
  expect(await f.s.scan({ type: 'x/core/compaction-attempt', limit: 2 })).toEqual([])
})

it.each(['budget', 'cancelled', 'closed', 'stale'] as const)(
  'preserves the %s discard when considering a candidate with a PreCompact observer',
  async (reason) => {
    const f = await fixture()
    const entered = barrier()
    const release = barrier()
    const beforeAdopt = vi.fn(async () => {
      entered.release()
      if (reason === 'budget') return true
      await release.promise
      throw new CoreError('E_ENVELOPE', 'hook rejected transformation')
    })
    const freeze = f.producer.freeze.bind(f.producer)
    f.producer.freeze = async (...args) => {
      const prepared = await freeze(...args)
      assert(prepared)
      return {
        ...prepared,
        beforeAdopt,
        async render(plan) {
          const rendered = await prepared.render(plan)
          return {
            ...rendered,
            async candidate(...args) {
              const candidate = await rendered.candidate(...args)
              if (reason === 'budget') f.s.contextWriter.bind(candidate.ticket, async () => 'budget')
              return candidate
            },
          }
        },
      }
    }
    f.startJob()
    await f.started.promise
    f.reply.release()
    await f.policy.wait()
    const result = f.policy.apply()
    let closing: Promise<void> | undefined
    try {
      if (reason !== 'budget') {
        await entered.promise
        if (reason === 'cancelled') await f.s.abort()
        else if (reason === 'closed') closing = f.s.close()
        else await f.s.enqueue('next-step', prompt('steer while the observer is running'))
      }
    } finally {
      release.release()
    }
    expect(await result).toMatchObject({ kind: 'discarded', reason })
    await f.drain()
    if (reason === 'budget') expect(beforeAdopt).not.toHaveBeenCalled()
    let session = f.s
    if (closing) {
      await closing
      session = (await f.open()).session
      cleanup.push(() => session.close())
    }
    expect(await session.scan({ type: 'x/core/context-summary', limit: 1 })).toEqual([])
    for (const type of ['x/core/compaction-ticket-end', 'x/core/compaction-disposition']) {
      expect(await session.scan({ type, limit: 5 })).toMatchObject([{ data: { reason } }])
    }
  },
)

it('accounts for the committed replacement when abort occurs after the storage commit check', async () => {
  const f = await fixture()
  f.startJob()
  await f.started.promise
  f.reply.release()
  await f.policy.wait()
  const entered = barrier(),
    release = barrier()
  const write = f.storage.commit.bind(f.storage)
  vi.spyOn(f.storage, 'commit').mockImplementation(async (key, tx) => {
    if (tx.events.some((r) => r.type === 'x/core/context-summary')) {
      entered.release()
      await release.promise
    }
    return write(key, tx)
  })
  const result = f.policy.apply()
  await entered.promise
  f.s.ac.abort()
  expect(f.policy.observe()).toEqual({ state: 'empty' })
  release.release()
  expect(await result).toMatchObject({ kind: 'applied' })
  await f.drain()
  expect(await f.s.scan({ type: 'x/core/compaction-disposition', limit: 5 })).toMatchObject([
    { data: { reason: 'adopted' } },
  ])
})

it.each(['repeat', 'reopen', 'network', 'pending', 'in-flight'] as const)(
  'charges one successful overflow takeover before a second real overflow (reopen %s)',
  async (mode) => {
    const f = await fixture({
      repeatOverflow: true,
      resendNetworkError: mode === 'network',
      material: 'What is the original constraint in English?',
    })
    const engine = new CompactionRunner({
      engine: {
        shouldCompact: () => false,
        async compact(input, { model }) {
          const range = [input.conversation[0]!.seq, input.conversation[1]!.seq] as const
          const text = await model.summarize({
            range,
            system: 'Summarize.',
            instruction: 'Keep the fact.',
            maxTokens: 128,
          })
          return { kind: 'replacement', mode: 'summary', range, text }
        },
      },
      onCompact: async () => {},
    })
    const stages = vi.spyOn(f.s.d.logger, 'debug')
    f.s.compaction = engine
    if (mode === 'in-flight') {
      f.startJob()
      await f.started.promise
    }
    while (f.s.op()?.phase.kind !== 'compaction') expect((await f.s.step()).phase).not.toBe('terminal')
    const result = await f.s.runCompaction()
    expect(result, JSON.stringify(f.s.op()?.phase)).toMatchObject({ phase: 'checkpoint' })
    expect(await f.summaries()).toHaveLength(1)
    if (mode === 'in-flight') {
      expect(f.policy.jobState).toBe('revoked')
      const permits = await f.s.scan({ type: 'x/core/compaction-attempt', limit: 8 })
      expect(permits).toHaveLength(2)
      f.reply.release()
      await f.drain()
    }
    const takeover = stages.mock.calls.filter(
      ([name, fields]) => name === 'compaction stage' && (fields as { stage?: string })?.stage === 'takeover',
    )
    expect(takeover.map(([, fields]) => (fields as { edge?: string })?.edge)).toEqual(['start', 'end'])
    let s = f.s
    s.preset.model.retry.maxAttempts = 2
    if (mode === 'pending') {
      await checkpointRoutine(s)
      const op = s.op()!
      const effect = s.effects.start({ kind: 'inference', replay: 'safe', slot: 'primary' })
      await s.transition(
        [effect.intent],
        withPhase(op, {
          kind: 'inference',
          gen: { status: 'effect_pending', attempt: 0, effectId: effect.effectId, slot: 'primary' },
        }),
      )
    }
    if (mode === 'reopen' || mode === 'pending') {
      await s.close()
      s = (await f.open()).session
      cleanup.push(() => s.close())
      s.compaction = engine
    }
    if (mode === 'pending') {
      s.preset.model.retry.maxAttempts = 2
      const resumed = await s.resume()
      expect(resumed.actions).toMatchObject([{ action: 'error' }])
      expect(s.op()?.phase.kind).toBe('failure_drain')
      return
    }
    expect((await run(s)).reason).toBe('error')
    expect(await s.scan({ type: 'x/core/compaction-takeover', limit: 5 })).toHaveLength(1)
    expect(await s.scan({ type: 'x/core/compaction-attempt', limit: 5 })).toHaveLength(
      mode === 'in-flight' ? 2 : 1,
    )
    expect(await s.scan({ type: 'x/core/overflow-resend', limit: 3 })).toHaveLength(1)
    expect(f.wires.filter((w) => w.route === 'default').map((w) => w.kind)).toEqual([
      'inference',
      'inference',
      'summary',
      'inference',
    ])
  },
)

it('lets a later tool step in a legacy turn compact its newly expanded context', async () => {
  const overflow: Script = [
    sent(),
    { type: 'error', code: 'OVERFLOW', reason: 'error', message: 'full', retryable: false },
  ]
  const provider = fakeProvider([overflow, toolTurn('read', {}), overflow])
  const registry = new ToolRegistry()
  registry.add(readTool(), { source: 'agnes/tools-core', trust: 'builtin' })
  const { session: s } = await openSession({ provider, registry })
  cleanup.push(() => s.close())
  s.compaction = { shouldCompact: () => false, onOverflow: () => 'compaction' }
  await s.enqueue('next-turn', prompt('read the evidence'))
  await s.acceptInput()
  expect((await s.runInference()).phase).toBe('compaction')
  const op = s.op()!
  await s.transition(
    [],
    withPhase(op, { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: op.meta.triggerSeq }),
  )
  expect((await s.runInference()).phase).toBe('tools')
  expect((await s.runToolsPhase()).phase).toBe('checkpoint')
  expect((await s.runInference()).phase).toBe('compaction')
  expect(await s.scan({ type: 'x/core/compaction-takeover', limit: 2 })).toEqual([])
})

it('writes physical terminal usage before a stalled drain and recovers it after close', async () => {
  const f = await fixture({ holdDrain: true })
  f.startJob()
  await f.started.promise
  const closed = f.s.close()
  f.reply.release()
  await closed
  const { session } = await f.open()
  cleanup.push(() => session.close())
  await recoverSummaryReceipts(session, session.lastSeq)
  expect(await session.scan({ type: 'x/core/compaction-usage', limit: 3 })).toMatchObject([
    { data: { attemptId: 'physical-2', inputTotal: 10, output: 5, account: 'fixture' } },
  ])
  expect(f.policy.pending.size).toBeGreaterThan(0)
  f.physical.release()
  await f.drain()
})

it('restores consumed identities before issuing a new ticket', async () => {
  const f = await fixture()
  const [row] = await f.s.scan({ type: 'inbox', fromSeq: 1, limit: 1 })
  await f.s.close()
  const paging = barrier(),
    finish = barrier()
  const scan = f.storage.scan.bind(f.storage)
  vi.spyOn(f.storage, 'scan').mockImplementation(async (key, q) => {
    if (q.type === 'inbox' && q.toSeq !== undefined) {
      paging.release()
      await finish.promise
    }
    return scan(key, q)
  })
  const { session: s } = await f.open()
  cleanup.push(() => s.close())
  await paging.promise
  try {
    await s.append([s.ev('inbox', row!.data, { register: 'inbox' })])
    await s.enqueue('next-step', prompt('genuinely new at cut'))
    expect(s.admittedInputStamp).toBe(0)
    expect(() => s.contextWriter.issue({} as never, {} as never, 'early')).toThrow('inbox history')
  } finally {
    finish.release()
  }
  await admissionHistoryReady(s)
  expect(s.admittedInputStamp).toBe(1)
  // Resume this still-open op, then register a new background ticket.
  await s.run({ until: 'turn-end', signal: new AbortController().signal })
  await s.enqueue('next-turn', prompt('next'))
  await s.acceptInput()
  await admissionHistoryReady(s)
  const policy = backgroundCompaction(s)
  policy.producer = f.producer
  policy.start(pressure, true)
  await f.started.promise
  f.reply.release()
  await policy.wait()
  const stamp = s.admittedInputStamp
  await s.append([s.ev('inbox', row!.data, { register: 'inbox' })])
  expect(s.admittedInputStamp).toBe(stamp)
  expect(policy.observe().state).toBe('ready')
  await s.append([s.ev('inbox', { items: [] }, { register: 'inbox' })])
  await s.enqueue('next-step', prompt('new'))
  expect(s.admittedInputStamp).toBe(stamp + 1)
  expect(policy.observe().state).toBe('empty')
})

it('carries the threshold decision through the durable transition for the null-plan consumer', async () => {
  const f = await fixture()
  f.producer.strictThreshold = false
  const threshold = vi
    .fn(() => true)
    .mockImplementationOnce(() => true)
    .mockImplementation(() => false)
  const noRange = vi.fn(async () => null)
  f.s.preset.model.contextWindow = { primary: 4096 }
  f.count.mockImplementation(async (wire) => ({
    source: 'provider',
    tokens: 5000,
    boundHash: wire.derivedHash,
    modelSnapshot: 'fixture',
  }))
  // Exercise the runner's real null-plan path with the consumption seam owned by W2.
  f.s.compaction = new CompactionRunner({
    engine: {
      shouldCompact: threshold,
      compact: noRange,
    },
    onCompact: async () => {},
  })
  expect(await Promise.all([checkpointRoutine(f.s), checkpointRoutine(f.s)])).toEqual([
    { phase: 'compaction' },
    { phase: 'compaction' },
  ])
  const phase = f.s.op()!.phase
  expect(acceptedThreshold(f.s, phase)).toBe(true)
  expect(await f.s.runCompaction()).toEqual({ phase: 'failure_drain' })
  expect(noRange).toHaveBeenCalledOnce()
  expect(threshold).toHaveBeenCalledTimes(1)
})

it.each(['enqueue', 'abort', 'timeout', 'complete'] as const)(
  'ends a strict foreground count on %s without background work',
  async (mode) => {
    const f = await fixture()
    const entered = barrier(),
      response = barrier()
    const logs = vi.spyOn(f.s.d.logger, 'debug')
    let now = 10
    const monotonic =
      mode === 'complete' ? vi.spyOn(performance, 'now').mockImplementation(() => now) : undefined
    f.count.mockImplementation(async (wire) => {
      entered.release()
      await response.promise
      return { source: 'provider', boundHash: wire.derivedHash, tokens: 3 }
    })
    if (mode === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const checkpoint = checkpointRoutine(f.s)
      const settled = checkpoint.then(
        (x) => x.phase,
        () => 'refused',
      )
      await entered.promise
      const blockedAt = performance.now()
      if (mode === 'enqueue') await f.s.enqueue('next-step', prompt('during slow count'))
      if (mode === 'abort') f.s.ac.abort()
      if (mode === 'timeout') await vi.advanceTimersByTimeAsync(5001)
      if (mode === 'complete') {
        now += 125
        response.release()
      }
      expect(await settled).toBe(
        { enqueue: 'checkpoint', abort: 'terminal', timeout: 'refused', complete: 'inference' }[mode],
      )
      const spans = logs.mock.calls
        .filter(([name]) => name === 'compaction stage')
        .map(([, d]) => d as { stage: string; edge: string; spanId: string; monotonicMs: number })
        .filter((d) => d.stage === 'measure')
      expect(spans.map((d) => d.edge)).toEqual(['start', 'end'])
      expect(spans[0]).toMatchObject({
        spanId: spans[1]!.spanId,
        sessionKey: f.s.key,
        lane: f.s.lane,
        turn: 2,
      })
      expect(spans[0]!.monotonicMs).toBeLessThanOrEqual(blockedAt)
      expect(spans[1]!.monotonicMs).toBeGreaterThanOrEqual(blockedAt)
      if (mode === 'complete') expect(spans[1]!.monotonicMs - spans[0]!.monotonicMs).toBe(125)
      expect(f.policy.jobState).toBe('idle')
    } finally {
      response.release()
      monotonic?.mockRestore()
      vi.useRealTimers()
    }
  },
)

it.each([true, false])(
  'claims steer B immediately only when admitted after the checkpoint claim (%s)',
  async (fresh) => {
    const f = await fixture()
    await f.s.enqueue('next-step', prompt('steer A'))
    if (!fresh) await f.s.enqueue('next-step', prompt('steer B'))
    await checkpointRoutine(f.s)
    if (fresh) {
      await f.s.enqueue('next-step', prompt('steer B'))
      expect(await checkpointRoutine(f.s)).toEqual({ phase: 'checkpoint' })
      expect(JSON.stringify(f.s.surface())).toContain('steer B')
    }
    expect(await checkpointRoutine(f.s)).toEqual({ phase: 'inference' })
    expect(JSON.stringify(f.s.latest('inbox')).includes('steer B')).toBe(!fresh)
  },
)

it('returns to a claimable checkpoint when steer B arrives after claiming steer A', async () => {
  const f = await fixture({
    material: 'Please summarize the previously completed finding in English.',
    historyAnswer: 'old findings '.repeat(700),
  })
  await f.s.enqueue('next-step', prompt('steer A'))
  await checkpointRoutine(f.s)
  expect(f.s.op()?.phase).toMatchObject({ kind: 'checkpoint', skipInboxOnce: true })
  f.startJob()
  await f.started.promise
  f.s.preset.model.contextWindow = { primary: 1 }
  const entered = barrier()
  const wait = f.policy.wait.bind(f.policy)
  vi.spyOn(f.policy, 'wait').mockImplementation(() => {
    entered.release()
    return wait()
  })
  const running = checkpointRoutine(f.s)
  await entered.promise
  await f.s.enqueue('next-step', prompt('steer B'))
  expect(await running).toEqual({ phase: 'checkpoint' })
  f.reply.release()
  await f.drain()
  await checkpointRoutine(f.s)
  expect(JSON.stringify(f.s.surface())).toContain('steer B')
  f.s.preset.model.contextWindow = { primary: 10000 }
  f.count.mockImplementationOnce(async (w) => ({
    source: 'provider',
    tokens: 10001,
    boundHash: w.derivedHash,
  }))
  let frozenSteer: number | undefined
  f.s.compaction = new CompactionRunner({
    engine: {
      shouldCompact: () => false,
      async compact(input, { model }) {
        frozenSteer = input.conversation.findLast((n) => JSON.stringify(n.data).includes('steer B'))?.seq
        const range = [input.conversation[0]!.seq, input.conversation[1]!.seq] as const
        const text = await model.summarize({
          range,
          system: 'Summarize.',
          instruction: 'Keep the finding.',
          maxTokens: 128,
        })
        return { kind: 'replacement', mode: 'summary', range, text }
      },
    },
    onCompact: async () => {},
  })
  expect(await checkpointRoutine(f.s)).toEqual({ phase: 'compaction' })
  await f.s.runCompaction()
  const steering = f.s.surface().findLast((n) => JSON.stringify(n.event.data).includes('steer B'))
  expect(frozenSteer).toBe(steering!.seq)
  expect((await run(f.s)).reason).toBe('completed')
  expect(JSON.stringify(f.wires.at(-1)?.messages)).toContain('steer B')
})
