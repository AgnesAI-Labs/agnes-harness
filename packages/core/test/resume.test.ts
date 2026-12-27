import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type ToolCallState, withPhase } from '@agnes/core-common/step/op-state'
import { type PresetView, presetDefaults } from '@agnes/core-common/step/preset'
import type { Event, EventInput } from '@agnes/core-common/types'
import type { SeamImplementations } from '@agnes/core-effects/effects/seams'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { InferenceEvent, Provider } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { answeredDecision, pendingDecision } from '../../core-ledger/testkit/decision.js'
import {
  checkUncertainRetryFence,
  listUncertainEffects,
  recordUncertainEffect,
} from '../src/execution/turn/unknown-outcome-fence.js'
import {
  createSideCallEffectPort,
  type SideCallEffectAudit,
  type SideCallEffectBinding,
} from '../src/orchestrator/side-call-effect-port.js'
import { checkSideCallCost } from '../src/orchestrator/side-call-terminal.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, sentFor, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool, shellTool } from './helpers/open-session.js'

/**
 * A model that says it sent the request and then never answers. The process is killed while this is
 * outstanding, so the ledger keeps what a SIGKILL leaves: `step/start`, `effect/intent`, the
 * pre-send `request/header`, the provider's `request/sent` receipt, and no settlement. It holds no
 * timer, so nothing about the test's own scheduling decides when the kill lands.
 */
const hangingModel = (): Provider => ({
  models: () => [],
  async *infer(req): AsyncIterable<InferenceEvent> {
    yield sentFor(req)
    await new Promise<void>(() => undefined)
  },
})

/** The same, after the model has streamed enough for the kernel to flush a chunk row. */
const hangingModelAfter = (text: string): Provider => ({
  models: () => [],
  async *infer(req): AsyncIterable<InferenceEvent> {
    yield sentFor(req)
    yield { type: 'text_delta', delta: text }
    await new Promise<void>(() => undefined)
  },
})

/** A tool that stops until the test lets it go, so the kill lands with the call in flight. */
function gatedTool(kind: 'read' | 'shell') {
  let enter!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const effects: string[] = []
  let release!: () => void
  const gate = new Promise<void>((res) => {
    release = res
  })
  const run = async () => {
    effects.push(`${kind}:synthetic-effect`)
    enter()
    await gate
    return { content: [{ type: 'text' as const, text: 'ok' }] }
  }
  const registry = new ToolRegistry()
  registry.add(kind === 'read' ? readTool(run) : shellTool(run), { source: 's', trust: 'builtin' })
  return { registry, effects, entered, release: () => release() }
}

const retryOnce = (): PresetView => {
  const d = presetDefaults()
  return { ...d, model: { ...d.model, retry: { maxAttempts: 1, baseDelayMs: 1 } } }
}

const types = async (log: SessionLogImpl): Promise<string[]> =>
  (await log.scan({ fromSeq: 1, limit: 500 })).map((e) => e.type)

/**
 * A ledger whose tail is a tool call the process died inside. The steps are driven one at a time so
 * the kill lands in the tools phase and nowhere else, and the log is closed while the call is still
 * out - which is the point: nothing wrote `effect/settled`, and nothing wrote `step/end`.
 */
async function crashInToolCall(
  kind: 'read' | 'shell',
  reopened: {
    seams?: SeamImplementations
    run?: (args: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }> }>
    tool?: Parameters<ToolRegistry['add']>[0]
  } = {},
) {
  const storage = new MemoryStorage()
  const first = gatedTool(kind)
  const a = await openSession({
    provider: fakeProvider([toolTurn(kind, { x: 1 }), textTurn('after')]),
    registry: first.registry,
    storage,
  })
  await a.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
  expect(await a.session.step()).toEqual({ outcome: 'running', phase: 'checkpoint' })
  expect(await a.session.step()).toEqual({ outcome: 'running', phase: 'inference' })
  expect(await a.session.step()).toEqual({ outcome: 'running', phase: 'tools' })
  const stuck = a.session.step().catch(() => undefined)
  await first.entered
  expect(a.session.op()?.phase).toMatchObject({
    kind: 'tools',
    batch: { calls: [expect.objectContaining({ status: 'dispatched', dispatchPhase: 'may_have_sent' })] },
  })
  expect(await a.log.scan({ type: 'tool/result', limit: 10 })).toEqual([])
  await a.log.close()
  // Released only once the ledger is gone, so the call's own writes land nowhere - which is what a
  // killed process's in-flight work does. Awaited, so the abandoned step is finished with before the
  // next writer opens.
  first.release()
  await stuck
  const second = new ToolRegistry()
  second.add(reopened.tool ?? (kind === 'read' ? readTool(reopened.run) : shellTool(reopened.run)), {
    source: 's',
    trust: 'builtin',
  })
  const recovered = await openSession({
    provider: fakeProvider([textTurn('after')]),
    registry: second,
    storage,
    key: 'k',
    ...(reopened.seams ? { seams: reopened.seams } : {}),
  })
  return { ...recovered, effects: first.effects }
}

/** The same kill, one phase earlier: inside the model request, with no answer of any kind. */
async function crashInInference(o: { preset?: PresetView; abortFirst?: boolean; extra?: object } = {}) {
  const storage = new MemoryStorage()
  const a = await openSession({
    provider: hangingModel(),
    storage,
    ...(o.preset ? { preset: o.preset } : {}),
  })
  await a.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
  expect(await a.session.step()).toEqual({ outcome: 'running', phase: 'checkpoint' })
  expect(await a.session.step()).toEqual({ outcome: 'running', phase: 'inference' })
  if (o.extra) await a.session.append([a.session.ev('effect/intent', o.extra)])
  void a.session.step().catch(() => undefined)
  await new Promise((r) => setTimeout(r, 10))
  // A cancellation recorded before the process dies is the state a Ctrl-C followed by a kill leaves.
  if (o.abortFirst) await a.session.abort(actor)
  await a.log.close()
  return { storage, first: a }
}

const reopen = (storage: MemoryStorage, preset?: PresetView) =>
  openSession({
    provider: fakeProvider([textTurn('ok')]),
    storage,
    key: 'k',
    ...(preset ? { preset } : {}),
  })

describe('resume', () => {
  it.each([false, true])(
    'reclaims a committed priced inference hold across two takeovers (interrupted %s)',
    async (interrupted) => {
      const storage = new MemoryStorage()
      const preset = { ...presetDefaults(), treeBudgetCredits: 2 }
      const provider = fakeProvider([
        [
          ...textTurn('output').slice(0, 2),
          {
            type: 'usage',
            tokens: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 },
            credits: 0.5,
            creditSource: 'gateway',
          },
          interrupted
            ? { type: 'error', reason: 'error', code: 'TRANSPORT', retryable: true, message: 'fixture' }
            : { type: 'done', reason: 'stop' },
        ],
      ])
      const first = await openSession({
        provider,
        storage,
        preset,
        seams: fakeSeams({
          billing: {
            projected: async () => ({ credits: 2, creditSource: 'estimated' }),
          },
        }),
      })
      await first.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
      await first.session.step()
      await first.session.step()
      const root = 'k:main:' + first.session.state.openTurn.get('main')!.startSeq
      let pause!: () => void, release!: () => void
      const committed = new Promise<void>((resolve) => {
        pause = resolve
      })
      const offline = new Promise<void>((resolve) => {
        release = resolve
      })
      const writer = vi.spyOn(storage, 'settleOrigin').mockImplementationOnce(async () => {
        pause()
        await offline
      })
      const pending = first.session.step().catch(() => {})
      await committed
      const [cost] = await first.log.scan({ type: 'cost/ledger', limit: 1 })
      expect(cost?.data).toMatchObject({ credits: 0.5, ...(interrupted ? { interrupted: true } : {}) })
      expect(await first.log.scan({ type: 'effect/settled', limit: 1 })).toHaveLength(1)
      expect(await storage.projectTree(root)).toMatchObject({ heldMicro: 2_000_000n, settledMicro: 0n })
      await first.log.close()
      release()
      await pending
      writer.mockRestore()
      for (const writerRunId of ['takeover', 'repeat']) {
        const { session, log } = await openSession({ storage, preset, provider, writerRunId })
        await session.resume()
        expect(await storage.projectTree(root)).toMatchObject({
          heldMicro: 0n,
          settledMicro: 500_000n,
          unknownHeld: false,
        })
        expect(await log.scan({ type: 'cost/ledger', limit: 5 })).toHaveLength(1)
        if (writerRunId === 'repeat') {
          const scope = await storage.ensureRootScope(root, 2_000_000n)
          expect(
            await storage.reserve({
              rootTaskId: root,
              scopeIds: [scope.scopeId],
              qMicro: 500_000n,
              effectId: 'next',
              requestHash: 'next',
              writerGeneration: 1,
            }),
          ).toMatchObject({ ok: true })
        }
        await log.close()
      }
    },
  )
  it.each(['k', 'chat\uffff', 'chat\ufffe'])(
    'settles a terminal turn after storage recovers for %j',
    async (key) => {
      const storage = new MemoryStorage()
      const preset = { ...presetDefaults(), treeBudgetCredits: 2 }
      const provider = fakeProvider([
        [
          ...textTurn('priced').slice(0, 2),
          {
            type: 'usage',
            tokens: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 },
            credits: 0.5,
            creditSource: 'gateway',
          },
          { type: 'done', reason: 'stop' },
        ],
      ])
      const first = await openSession({
        key,
        storage,
        provider,
        preset,
        seams: fakeSeams({
          billing: { projected: async () => ({ credits: 2, creditSource: 'estimated' }) },
        }),
      })
      const outage = vi
        .spyOn(storage, 'settleOrigin')
        .mockRejectedValue(new Error('settlement storage unavailable'))
      await first.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
      await first.session
        .run({ until: 'turn-end', signal: new AbortController().signal })
        .catch((error: Error) => expect(error.message).toBe('settlement storage unavailable'))
      const [start] = await first.log.scan({ type: 'turn/start', limit: 1 })
      const root = `${key}:main:${start!.seq}`
      expect(first.session.op()).toBeFalsy()
      expect((await first.log.scan({ type: 'turn/end', limit: 1 }))[0]?.data).toMatchObject({
        reason: 'error',
      })
      const costs = await first.log.scan({ type: 'cost/ledger', limit: 10 })
      expect(costs).toHaveLength(1)
      expect(costs[0]!.data).toMatchObject({ credits: 0.5, creditSource: 'gateway' })
      expect(await storage.projectTree(root)).toMatchObject({ heldMicro: 2_000_000n, settledMicro: 0n })
      outage.mockRestore()
      await first.log.close()
      for (const writerRunId of ['takeover', 'repeat']) {
        const { session, log } = await openSession({ key, storage, provider, preset, writerRunId })
        expect(await session.resume()).toEqual({ state: 'idle', actions: [] })
        expect(await storage.projectTree(root)).toMatchObject({ heldMicro: 0n, settledMicro: 500_000n })
        expect(await log.scan({ type: 'cost/ledger', limit: 10 })).toEqual(costs)
        await log.close()
      }
      const scope = await storage.ensureRootScope(root, 2_000_000n)
      expect(
        await storage.reserve({
          rootTaskId: root,
          scopeIds: [scope.scopeId],
          qMicro: 1_500_000n,
          effectId: 'next',
          requestHash: 'new',
          writerGeneration: 1,
        }),
      ).toMatchObject({ ok: true })
    },
  )
  it('an idle session resumes to idle', async () => {
    const { session } = await openSession({ provider: fakeProvider([]) })
    expect(await session.resume()).toEqual({ state: 'idle', actions: [] })
  })

  // The acceptance case for the whole task, in the phase the defect was found in. Before this, a
  // fresh process calling resume() then run() got E_RELATION: step already open, and the turn was
  // repaired away instead of continued.
  it('a session killed mid-inference resumes and finishes the turn it was in', async () => {
    const { storage } = await crashInInference()
    const { session, log } = await reopen(storage)
    expect((await session.resume()).actions[0]?.action).toBe('retry')
    expect(session.op()?.phase).toMatchObject({ kind: 'inference', gen: { status: 'ready', attempt: 1 } })
    const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(out.reason).toBe('completed')
    const ends = await log.scan({ type: 'turn/end', limit: 5 })
    expect(ends).toHaveLength(1)
    expect(ends[0]?.data).toMatchObject({ reason: 'completed' })
    // The step the killed process left open is closed by the retry transaction. Without that close,
    // runInference writes a second step/start into a lane that still holds one, relations refuses it,
    // and the turn is abandoned rather than resumed - so the counts and the order are asserted, not
    // only the outcome.
    const t = await types(log)
    expect(t.filter((x) => x === 'step/start')).toHaveLength(2)
    expect(t.filter((x) => x === 'step/end')).toHaveLength(2)
    expect(t.indexOf('step/end')).toBeLessThan(t.lastIndexOf('step/start'))
    // Re-derivation preserves the original header identity while each actual dispatch gets its own
    // provider receipt. Both receipts remain causally after the durable header, and the resumed
    // dispatch's receipt lands before its first visible output.
    expect(t.filter((x) => x === 'request/header')).toHaveLength(1)
    expect(t.filter((x) => x === 'request/sent')).toHaveLength(2)
    const headerAt = t.indexOf('request/header')
    const receipts = t.flatMap((type, index) => (type === 'request/sent' ? [index] : []))
    expect(receipts.every((index) => headerAt < index)).toBe(true)
    expect(receipts.at(-1)).toBeLessThan(t.indexOf('assistant/output'))
    // No invariant row: the turn was resumed, not lost and repaired.
    expect(t).not.toContain('x/core/invariant')
    // The tokens the dead request had already burned are charged, and marked as unfinished.
    const costs = await log.scan({ type: 'cost/ledger', limit: 10 })
    expect(costs[0]?.data).toMatchObject({ interrupted: true, model: 'primary' })
  })

  // The other phase. The defect hid in one and not the other, so the tools phase gets its own
  // end-to-end case rather than being assumed to follow.
  it('a session killed mid-tool-call resumes and finishes the turn it was in', async () => {
    const { session, log } = await crashInToolCall('read')
    const resumed = await session.resume()
    expect(resumed.actions).toEqual([{ effectId: expect.any(String), action: 'rerun' }])
    // Attempt two retains the exact effect whose first dispatch became ambiguous. Minting a new
    // effect would reset the retry budget after another crash and allow an unbounded replay loop.
    const phase = session.op()?.phase as { batch: { calls: Array<Record<string, unknown>> } } | undefined
    const replanned = phase?.batch.calls ?? []
    expect(replanned).toHaveLength(1)
    expect(replanned[0]).toMatchObject({
      status: 'dispatch_pending',
      effectId: resumed.actions[0]?.effectId,
      dispatchAttempt: 2,
    })
    expect(replanned[0]).not.toHaveProperty('dispatchPhase')
    // And the step stays open: it owns the call, and the tools phase closes it when the batch is
    // done. Closing it here would leave the re-run writing its result into no step at all.
    expect(session.state.openStep.get('main')).toMatchObject({ turn: 1, step: 1 })
    const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(out.reason).toBe('completed')
    // Run once, recorded once: the call the dead process started left no result, and the re-run's is
    // the only one.
    expect(await log.scan({ type: 'tool/result', limit: 10 })).toHaveLength(1)
    // inference, the one durable tool effect reused by attempt two, and the second inference.
    expect(await log.scan({ type: 'effect/intent', limit: 10 })).toHaveLength(3)
    // A re-run stays inside the step it was killed in - that step still owns the call - so the resume
    // must NOT close it. Two steps and two closes, both written by the phases themselves.
    const t = await types(log)
    expect(t.filter((x) => x === 'step/start')).toHaveLength(2)
    expect(t.filter((x) => x === 'step/end')).toHaveLength(2)
    expect(await log.scan({ type: 'turn/end', limit: 5 })).toHaveLength(1)
  })

  it('does not grant a third safe-read dispatch after attempt two also crashes', async () => {
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let attemptTwoExecutions = 0
    const second = await crashInToolCall('read', {
      run: async () => {
        attemptTwoExecutions++
        entered()
        await gate
        return { content: [{ type: 'text', text: 'attempt two returned after the crash' }] }
      },
    })
    expect((await second.session.resume()).actions).toEqual([
      { effectId: expect.any(String), action: 'rerun' },
    ])
    const running = second.session.runToolsPhase().catch(() => undefined)
    await started
    expect(second.session.op()?.phase).toMatchObject({
      kind: 'tools',
      batch: {
        calls: [
          expect.objectContaining({
            status: 'dispatched',
            dispatchAttempt: 2,
            dispatchPhase: 'may_have_sent',
          }),
        ],
      },
    })
    await second.log.close()
    release()
    await running

    let forbiddenAttemptThree = 0
    const registry = new ToolRegistry()
    registry.add(
      readTool(async () => {
        forbiddenAttemptThree++
        return { content: [{ type: 'text', text: 'must not run' }] }
      }),
      { source: 's', trust: 'builtin' },
    )
    const third = await openSession({
      provider: fakeProvider([]),
      registry,
      storage: second.storage,
      key: 'k',
      writerRunId: 'third-process',
    })
    expect((await third.session.resume()).actions).toEqual([
      { effectId: expect.any(String), action: 'unknown' },
    ])
    expect(attemptTwoExecutions).toBe(1)
    expect(forbiddenAttemptThree).toBe(0)
    expect((await third.log.scan({ type: 'tool/result', order: 'desc', limit: 1 }))[0]?.data).toMatchObject({
      code: 'TOOL_OUTCOME_UNKNOWN',
    })
    expect(
      (await third.log.scan({ type: 'effect/intent', limit: 20 })).filter(
        (row) => (row.data as { kind?: unknown }).kind === 'tool',
      ),
    ).toHaveLength(1)
  })

  it('settles a durable responded result without dispatching the tool again', async () => {
    const originalRegistry = new ToolRegistry()
    originalRegistry.add(readTool(), { source: 's', trust: 'builtin' })
    const original = await openSession({
      provider: fakeProvider([toolTurn('read', {})]),
      registry: originalRegistry,
    })
    await original.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    await original.session.acceptInput()
    await original.session.runInference()
    await original.session.runToolsPhase()
    const rows = await original.log.scan({ fromSeq: 1, toSeq: original.log.lastSeq, limit: 10_000 })
    // The result now commits with its settlement, so no run stores `responded` on its own; this is the
    // store a build that did would leave: the ledger up to the result, and the call's cell moved from
    // dispatched to responded at the result's seq.
    const respondedAt = rows.findIndex((row) => row.type === 'tool/result')
    expect(respondedAt).toBeGreaterThan(0)
    const resultSeq = rows[respondedAt]?.seq ?? 0
    const opCells = original.opCellsBefore(resultSeq).map((cell) => {
      const data = cell.data as { phase: { batch: { calls: Array<Record<string, unknown>> } } }
      const calls = data.phase.batch.calls
      expect(calls[0]).toMatchObject({ status: 'dispatched', dispatchAttempt: 1 })
      const responded = calls.map((call) => ({ ...call, status: 'responded', dispatchPhase: 'responded' }))
      return {
        ...cell,
        seq: resultSeq,
        data: { ...data, phase: { ...data.phase, batch: { ...data.phase.batch, calls: responded } } },
      }
    })

    let redispatches = 0
    const reopenedRegistry = new ToolRegistry()
    reopenedRegistry.add(
      readTool(async () => {
        redispatches++
        return { content: [{ type: 'text', text: 'must not run' }] }
      }),
      { source: 's', trust: 'builtin' },
    )
    const reopened = await openSession({
      provider: fakeProvider([]),
      registry: reopenedRegistry,
      storage: MemoryStorage.fromEvents('k', rows.slice(0, respondedAt + 1), { opCells }),
      key: 'k',
      writerRunId: 'responded-reopen',
    })
    expect((await reopened.session.resume()).actions).toEqual([
      { effectId: expect.any(String), action: 'settle' },
    ])
    expect(redispatches).toBe(0)
    expect(await reopened.log.scan({ type: 'tool/result', limit: 10 })).toHaveLength(1)
    expect(
      (await reopened.log.scan({ type: 'effect/settled', order: 'desc', limit: 1 }))[0]?.data,
    ).toMatchObject({ outcome: 'ok' })
  })

  it('close mode distinguishes approved from dispatched calls', async () => {
    const beforeDispatch = await openSession({
      provider: fakeProvider([toolTurn('read', {})]),
      registry: (() => {
        const tools = new ToolRegistry()
        tools.add(readTool(), { source: 's', trust: 'builtin' })
        return tools
      })(),
    })
    await beforeDispatch.session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'go' }],
      actor,
    })
    await beforeDispatch.session.acceptInput()
    await beforeDispatch.session.runInference()
    const op = beforeDispatch.session.op()
    if (op?.phase.kind !== 'tools') throw new Error('expected tools phase')
    await beforeDispatch.session.transition(
      [],
      withPhase(op, {
        ...op.phase,
        batch: {
          ...op.phase.batch,
          calls: op.phase.batch.calls.map((call) => ({ ...call, status: 'approved' }) as ToolCallState),
        },
      }),
    )
    await beforeDispatch.session.resume({ mode: 'close' })
    expect(
      (await beforeDispatch.log.scan({ type: 'tool/result', order: 'desc', limit: 1 }))[0]?.data,
    ).toMatchObject({ code: 'TOOL_NOT_STARTED' })

    const afterDispatch = await crashInToolCall('shell')
    await afterDispatch.session.resume({ mode: 'close' })
    expect(
      (await afterDispatch.log.scan({ type: 'tool/result', order: 'desc', limit: 1 }))[0]?.data,
    ).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN' })
    expect(
      (await afterDispatch.log.scan({ type: 'effect/settled', order: 'desc', limit: 1 }))[0]?.data,
    ).toMatchObject({ outcome: 'unknown' })
  })

  it('cancels an approved call without invoking the result hook', async () => {
    const registry = new ToolRegistry()
    registry.add(readTool(), { source: 's', trust: 'builtin' })
    const opened = await openSession({
      provider: fakeProvider([toolTurn('read', {})]),
      registry,
    })
    await opened.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    await opened.session.acceptInput()
    await opened.session.runInference()
    const op = opened.session.op()
    if (op?.phase.kind !== 'tools') throw new Error('expected tools phase')
    await opened.session.transition(
      [],
      withPhase(op, {
        ...op.phase,
        batch: {
          ...op.phase.batch,
          calls: op.phase.batch.calls.map((call) => ({ ...call, status: 'approved' }) as ToolCallState),
        },
      }),
    )
    let resultHooks = 0
    opened.session.hooks = {
      ...opened.session.hooks,
      toolResult: async (input) => {
        resultHooks++
        return { result: input.result }
      },
    }
    await opened.session.abort(actor)
    expect(await opened.session.step()).toEqual({
      outcome: 'turn-ended',
      phase: 'terminal',
      reason: 'aborted',
    })
    expect(resultHooks).toBe(0)
    expect((await opened.log.scan({ type: 'tool/result', order: 'desc', limit: 1 }))[0]?.data).toMatchObject({
      code: 'CANCELLED',
    })
  })

  it.each(['before marker', 'after marker', 'after result'] as const)(
    'closes an interrupted mutation once without approval or replay (%s)',
    async (cut) => {
      const ask = vi.fn(async () => ({ ticket: 'T1', expiresAt: '2099-01-01T00:00:00Z' }))
      const run = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'duplicate' }] }))
      const { session, log, effects, storage } = await crashInToolCall('shell', {
        seams: fakeSeams({ approval: { ask } }),
        run,
      })
      const approvalRequest = vi.fn(async () => ({ request: { summary: 'must not reach the model' } }))
      session.hooks = { ...session.hooks, approvalRequest }
      const fromSeq = log.lastSeq + 1
      const root = session.pendingEffects()[0]!
      const call = {
        name: 'shell',
        toolUseId: root.tool!.toolUseId,
        args: { x: 1 },
        resolvedPolicy: { isReadOnly: false, replay: 'never' },
      }
      if (cut !== 'before marker') await recordUncertainEffect(session, call, root.effectId)
      if (cut === 'after result') {
        await session.append([
          session.ev(
            'tool/result',
            {
              toolUseId: call.toolUseId,
              code: 'TOOL_OUTCOME_UNKNOWN',
              content: [{ type: 'text', text: 'original interrupted receipt' }],
              isError: true,
              enforcement: session.d.runtime.enforcement(),
              authz: { decisionId: 'n/a' },
            },
            { sourceEventSeqs: [root.argsSeq!] },
          ),
        ])
      }
      expect((await session.resume()).actions).toEqual([{ effectId: root.effectId, action: 'unknown' }])
      expect(session.pendingEffects()).toEqual([])
      expect(session.op()?.phase.kind).toBe('tools')
      expect((await session.resume()).actions).toEqual([])
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(ask).not.toHaveBeenCalled()
      expect(approvalRequest).not.toHaveBeenCalled()
      expect(await session.decisions.list()).toMatchObject([
        { request: { owner: 'core/tool-permission' }, consumption: { effectId: root.effectId } },
      ])
      expect(
        await log.scan({
          fromSeq,
          type: ['decision/state', 'x/core/decision-delivery', 'x/core/unknown-outcome'],
          limit: 100,
        }),
      ).toEqual([])
      const results = await log.scan({ type: 'tool/result', limit: 100 })
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({
        sourceEventSeqs: [root.argsSeq],
        data: { code: 'TOOL_OUTCOME_UNKNOWN', isError: true, toolUseId: call.toolUseId },
      })
      if (cut === 'after result')
        expect(results[0]?.data).toMatchObject({
          content: [{ text: 'original interrupted receipt' }],
        })
      const settlements = (await log.scan({ type: 'effect/settled', limit: 100 })).filter(
        (row) => (row.data as { effectId: string }).effectId === root.effectId,
      )
      expect(settlements).toHaveLength(1)
      expect(settlements[0]?.data).toMatchObject({ outcome: 'unknown' })
      await session.close()
      const reopened = await openSession({ storage, provider: fakeProvider([]), key: 'k' })
      try {
        expect((await reopened.session.resume()).actions).toEqual([])
        expect(await listUncertainEffects(reopened.session)).toMatchObject([
          { toolUseId: call.toolUseId, effectId: root.effectId },
        ])
        expect(
          await checkUncertainRetryFence(reopened.session, { ...call, toolUseId: 'retry' }),
        ).toMatchObject({
          code: 'E_VERIFICATION_REQUIRED',
        })
        expect(await reopened.log.scan({ type: 'tool/result', limit: 100 })).toEqual(results)
        expect(await reopened.log.scan({ type: 'turn/start', limit: 100 })).toHaveLength(1)
      } finally {
        await reopened.session.close()
      }
      expect(effects).toEqual(['shell:synthetic-effect'])
      expect(run).not.toHaveBeenCalled()
    },
  )

  it.each(['pending', 'answered', 'consumed', 'expired', 'withdrawn'] as const)(
    'keeps a historical %s outcome question closed without a continuation or an injected message',
    async (status) => {
      const original = await crashInToolCall('shell')
      const root = original.session.pendingEffects()[0]!
      const operationId = root.tool!.toolUseId
      await original.session.resume()
      await original.session.run({ until: 'turn-end', signal: new AbortController().signal })
      const rows = await original.log.scan({ fromSeq: 1, toSeq: original.log.lastSeq })
      // Historical storage may end at a parked turn with a pending or late answer.
      const end = rows.findLast((row) => row.type === 'turn/end')!
      if (status !== 'consumed') end.data = { ...(end.data as object), reason: 'parked' }
      const question = pendingDecision('legacy-outcome', {
        owner: 'core/unknown-outcome',
        actor,
        operationId,
        subject: { toolUseId: operationId, name: 'shell', turn: 1, step: 1, risk: 'unknown' },
      })
      question.request.spec.purpose = 'unknown-outcome'
      const at = '2025-09-07T00:00:00.002Z'
      const add = (data: typeof question) =>
        rows.push({
          ...original.session.ev('decision/state', data, { register: 'decision/state' }),
          seq: rows.length + 1,
          ts: at,
          id: original.session.d.ids.ulid(),
        })
      add(question)
      const answered = answeredDecision(question, rows.length + 1, 'rejected')
      const priorAnswer = {
        handle: question.handle,
        revision: question.revision,
        commandId: answered.answerCommand!.commandId,
        response: { option: 'rejected', value: null },
      }
      answered.answerCommand!.digest = sha256Hex(canonicalJson(priorAnswer))
      if (status === 'answered' || status === 'consumed') add(answered)
      if (status === 'consumed')
        add({ ...answered, revision: 3, consumption: { at, operationId, effectId: null } })
      if (status === 'expired' || status === 'withdrawn')
        add({
          ...question,
          revision: 2,
          result: {
            reason: status === 'expired' ? 'expired' : 'unavailable',
            at: status === 'expired' ? question.request.expiresAt! : at,
            code: status === 'expired' ? 'deadline' : 'stopped',
          },
        })
      await original.session.close()
      const provider = fakeProvider([])
      const { session, log } = await openSession({
        provider,
        storage: MemoryStorage.fromEvents('k', rows),
        writerRunId: 'resume-history',
      })
      try {
        const fromSeq = rows.length + 1
        for (let pass = 0; pass < 2; pass++) {
          await session.resume()
          await session.run({ until: 'turn-end', signal: new AbortController().signal })
          expect(session.op()).toBeNull()
        }
        if (status === 'answered' || status === 'consumed')
          await expect(
            session.decisions.answer(priorAnswer, { actor, category: 'human', authorize() {} }),
          ).rejects.toMatchObject({ code: 'E_RELATION', detail: { reason: 'not-pending' } })
        expect((await session.decisions.list()).some((v) => v.handle.id === question.handle.id)).toBe(false)
        const current = session.state.registers.decisionStates.get(question.handle.id)!.value
        await expect(
          session.decisions.answer(
            {
              handle: current.handle,
              revision: current.revision,
              commandId: 'late-answer',
              response: { option: 'allowed-once', value: null },
            },
            { actor, category: 'human', authorize() {} },
          ),
        ).rejects.toMatchObject({ code: 'E_RELATION' })
        if (status === 'pending') expect(current.result?.reason).toBe('unavailable')
        if (status === 'answered') expect(current.invalidation).not.toBeNull()
        expect(current.consumption !== null).toBe(status === 'consumed')
        const changes = await log.scan({ fromSeq, type: 'decision/state', limit: 10 })
        expect(changes).toHaveLength(status === 'pending' || status === 'answered' ? 1 : 0)
        expect(
          await log.scan({
            fromSeq,
            type: ['turn/start', 'user/message', 'x/core/decision-delivery'],
            limit: 10,
          }),
        ).toEqual([])
        expect(await listUncertainEffects(session)).toMatchObject([
          { effectId: root.effectId, toolUseId: operationId },
        ])
        expect(provider.calls).toBe(0)
      } finally {
        await session.close()
      }
    },
  )

  // Persisted policy is authoritative; a newly registered definition is compared through its
  // registration-time fingerprint rather than by re-reading mutable meta or reclassifying args.
  it('a tool whose definition fingerprint changed while the process was down is not replayed', async () => {
    const changed: Parameters<ToolRegistry['add']>[0] = readTool()
    changed.meta = { ...changed.meta, isOpenWorld: true }
    const { session } = await crashInToolCall('read', { tool: changed })
    expect((await session.resume()).actions[0]?.action).toBe('unknown')
  })

  it('an interrupted inference with no attempts left drains to an error instead of retrying', async () => {
    const preset = retryOnce()
    const { storage } = await crashInInference({ preset })
    const { session, log } = await reopen(storage, preset)
    expect((await session.resume()).actions[0]?.action).toBe('error')
    expect(session.op()?.phase).toMatchObject({ kind: 'failure_drain', error: { code: 'INTERRUPTED' } })
    // The step is closed by the resume, not left for the next writer. A drain that leaves it open
    // still ends the turn - by having its turn/end refused, the run loop giving up and the repair
    // path closing both - so the counts alone cannot tell the two apart. The open-step map can.
    expect(session.state.openStep.get('main')).toBeUndefined()
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'error',
    )
    const t = await types(log)
    expect(t.filter((x) => x === 'step/start')).toHaveLength(1)
    expect(t.filter((x) => x === 'step/end')).toHaveLength(1)
    // The turn ends on the interruption it drained on, not on a repair of a refused close.
    expect(t).not.toContain('x/core/invariant')
    expect((await log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({
      error: { code: 'INTERRUPTED' },
    })
  })

  it('an inference interrupted after a cancellation settles as aborted, not as a retry', async () => {
    const { storage } = await crashInInference({ abortFirst: true })
    const { session, log } = await reopen(storage)
    expect((await session.resume()).actions[0]?.action).toBe('aborted')
    expect(session.state.openStep.get('main')).toBeUndefined()
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'aborted',
    )
    expect((await types(log)).filter((x) => x === 'step/end')).toHaveLength(1)
  })

  // The path every session takes between two turns, which is also the path that worked before this
  // task and has to keep working. A kill here leaves no open turn, so there is nothing to rebuild and
  // nothing to close - and a resume that wrote a step/end or reopened the finished turn would be
  // caught by the equality below.
  it('a kill between turns resumes to idle and the next turn runs untouched', async () => {
    const storage = new MemoryStorage()
    const a = await openSession({ provider: fakeProvider([textTurn('one')]), storage })
    await a.session.enqueue('next-turn', { content: [{ type: 'text', text: 'first' }], actor })
    expect((await a.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    const before = await types(a.log)
    await a.log.close()
    const { session, log } = await openSession({
      provider: fakeProvider([textTurn('two')]),
      storage,
      key: 'k',
    })
    expect(await session.resume()).toEqual({ state: 'idle', actions: [] })
    expect(await types(log)).toEqual(before)
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'second' }], actor })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(
      (await log.scan({ type: 'turn/start', limit: 5 })).map((e) => (e.data as { turn: number }).turn),
    ).toEqual([1, 2])
    const t = await types(log)
    expect(t.filter((x) => x === 'step/start')).toHaveLength(2)
    expect(t.filter((x) => x === 'step/end')).toHaveLength(2)
    expect(t).not.toContain('x/core/invariant')
  })

  // What the interrupted request cost is estimated from the words that actually arrived, not from
  // nothing and not from the whole answer that never came. Charging zero for a stream that had
  // already run would let a route that dies late be retried for free.
  it.each(['continue', 'close'] as const)(
    'an interrupted inference is charged for durable output in %s mode',
    async (mode) => {
      const storage = new MemoryStorage()
      const a = await openSession({ provider: hangingModelAfter('x'.repeat(600)), storage })
      await a.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
      await a.session.step()
      await a.session.step()
      void a.session.step().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 10))
      await a.log.close()
      const { session, log } = await reopen(storage)
      // The output count the dying process had already written is the only evidence of what was
      // produced: the text itself was never a ledger row.
      expect(await log.scan({ type: 'assistant/output', limit: 5 })).toHaveLength(1)
      expect((await session.resume({ mode })).actions[0]?.action).toBe(
        mode === 'continue' ? 'retry' : 'error',
      )
      expect((await log.scan({ type: 'cost/ledger', limit: 5 }))[0]?.data).toMatchObject({
        interrupted: true,
        tokens: { input: 0, output: 150, cacheRead: 0, cacheWrite: 0 },
      })
      if (mode === 'continue')
        expect(
          JSON.stringify((await log.scan({ type: 'user/message', limit: 10 })).map((e) => e.data)),
        ).toContain('interrupted (INTERRUPTED)')
      else {
        expect((await log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({
          reason: 'interrupted',
        })
        const terminalSeq = log.lastSeq
        expect(await session.resume({ mode })).toEqual({ state: 'idle', actions: [] })
        await session.exportRlaf()
        expect(log.lastSeq).toBe(terminalSeq)
        expect(await log.scan({ type: 'cost/ledger', limit: 5 })).toHaveLength(1)
      }
    },
  )

  it('an interrupted compaction is settled as failed and the phase it was to resume into is kept', async () => {
    const { storage } = await crashInInference({
      extra: { effectId: 'cmp-1', kind: 'compaction', replay: 'never' },
    })
    const { session, log } = await reopen(storage)
    expect((await session.resume()).actions.map((x) => x.action)).toEqual(['error', 'retry'])
    expect(
      (await log.scan({ type: 'x/core/compaction-failed', limit: 5 })).map(
        (e) => (e.data as { effectId: string }).effectId,
      ),
    ).toEqual(['cmp-1'])
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
  })

  // The branch nothing else here reaches: an effect whose kind the resume has no replay rule for is
  // reported for polling and left outstanding. Settling it would tell the ledger a job finished that
  // nobody watched.
  it('a job effect in flight is reported for polling and is left unsettled', async () => {
    const { storage } = await crashInInference({
      extra: { effectId: 'job-1', kind: 'job', replay: 'safe' },
    })
    const { session } = await reopen(storage)
    expect((await session.resume()).actions).toEqual([
      { effectId: 'job-1', action: 'poll' },
      { effectId: expect.any(String), action: 'retry' },
    ])
    expect(session.pendingEffects().map((e) => e.effectId)).toEqual(['job-1'])
  })

  it('an interrupted media effect becomes unknown without retry or fabricated inference cost', async () => {
    const { storage } = await crashInInference({
      extra: { effectId: 'media-1', kind: 'media', replay: 'never', slot: 'image' },
    })
    const { session, log } = await reopen(storage)
    expect((await session.resume()).actions).toEqual([
      { effectId: 'media-1', action: 'unknown' },
      { effectId: expect.any(String), action: 'retry' },
    ])
    expect(
      (await log.scan({ type: 'effect/settled', limit: 10 })).find(
        (event) => (event.data as { effectId?: string }).effectId === 'media-1',
      )?.data,
    ).toMatchObject({ effectId: 'media-1', outcome: 'unknown' })
    expect(
      (await log.scan({ type: 'cost/ledger', limit: 10 })).some(
        (event) => (event.data as { effectId?: string }).effectId === 'media-1',
      ),
    ).toBe(false)
  })

  it('close mode also preserves an interrupted media effect as unknown', async () => {
    const { storage } = await crashInInference({
      extra: { effectId: 'media-close', kind: 'media', replay: 'never', slot: 'image' },
    })
    const { session } = await reopen(storage)
    expect((await session.resume({ mode: 'close' })).actions).toEqual([
      { effectId: 'media-close', action: 'unknown' },
      { effectId: expect.any(String), action: 'error' },
    ])
  })

  // The slot fallback, walked rather than reasoned about. An inference effect that names no slot
  // cannot be attributed, and charging it to the primary slot writes a fact into the ledger that
  // nobody established.
  it('an inference effect naming no slot is charged to no slot rather than to the primary one', async () => {
    const { storage } = await crashInInference({
      extra: { effectId: 'inf-x', kind: 'inference', replay: 'never' },
    })
    const { session, log } = await reopen(storage)
    expect((await session.resume()).actions.map((x) => x.action)).toEqual(['retry', 'retry'])
    expect(session.op()?.phase).toMatchObject({ kind: 'inference', gen: { status: 'ready', attempt: 2 } })
    expect(
      (await log.scan({ type: 'cost/ledger', limit: 10 })).map((e) => (e.data as { model: string }).model),
    ).toEqual(['unknown', 'primary'])
  })

  // The corrupt-counter branch: a pending inference effect under a phase that is not an inference.
  // Defaulting the attempt to 0 there would reset the retry budget and let a wedged route be retried
  // for ever, so the gap is recorded and the budget is treated as spent.
  it('a pending inference under a non-inference phase is recorded and treated as out of attempts', async () => {
    const { storage } = await crashInInference()
    const { session, log } = await reopen(storage)
    const cur = session.op()
    if (!cur) throw new Error('the reopened ledger lost the turn')
    await session.transition(
      [],
      withPhase(cur, { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: cur.meta.triggerSeq }),
    )
    expect((await session.resume()).actions[0]?.action).toBe('error')
    expect(
      (await log.scan({ type: 'x/core/invariant', limit: 5 })).map((e) => (e.data as { kind: string }).kind),
    ).toEqual(['resume-attempt-unknown'])
  })
})

describe('resume and a run in progress exclude each other', () => {
  it('refuses to resume while a run is in progress', async () => {
    const { session } = await openSession({ provider: hangingModel() })
    expect(session.isRunning).toBe(false)
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    const ac = new AbortController()
    const running = session.run({ until: 'turn-end', signal: ac.signal })
    await new Promise((r) => setTimeout(r, 10))
    expect(session.op()).not.toBeNull()
    expect(session.isRunning).toBe(true)
    await expect(session.resume()).rejects.toMatchObject({ code: 'E_LANE_BUSY' })
    ac.abort()
    await running.catch(() => undefined)
    expect(session.isRunning).toBe(false)
  })

  it('lets a run wait for a resume in progress and then finish the turn', async () => {
    const { storage } = await crashInInference()
    const { session, log } = await reopen(storage)
    const resumed = session.resume()
    const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect((await resumed).actions[0]?.action).toBe('retry')
    expect(out.reason).toBe('completed')
    expect(await types(log)).not.toContain('x/core/invariant')
  })

  it('does not restore a turn a second time once it has been restored', async () => {
    const { storage } = await crashInInference()
    const { session } = await reopen(storage)
    await session.resume()
    const restored = session.turn
    expect(restored).not.toBeNull()
    expect(await session.resume()).toMatchObject({ state: 'resumed', actions: [] })
    expect(session.turn).toBe(restored)
    const out = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(out.reason).toBe('completed')
  })
})

describe('a run waiting behind a resume', () => {
  it('does not step until the resume is done, and keeps a second resume out the whole time', async () => {
    const { storage } = await crashInInference()
    const { session } = await reopen(storage)
    let release!: () => void
    let held: Promise<void> | undefined = new Promise<void>((resolve) => {
      release = resolve
    })
    const scan = storage.scan.bind(storage)
    storage.scan = async (k, q) => {
      if (held) await held
      return scan(k, q)
    }
    const resumed = session.resume()
    let stepped = false
    const step = session.step.bind(session)
    session.step = () => {
      stepped = true
      return step()
    }
    const running = session.run({ until: 'turn-end', signal: new AbortController().signal })
    await new Promise((r) => setTimeout(r, 20))
    expect(stepped).toBe(false)
    await expect(session.resume()).rejects.toMatchObject({ code: 'E_LANE_BUSY' })
    held = undefined
    release()
    await resumed
    // The resume is over but the run it held back has not started: a resume now would race it.
    await expect(session.resume()).rejects.toMatchObject({ code: 'E_LANE_BUSY' })
    expect((await running).reason).toBe('completed')
    expect(stepped).toBe(true)
  })
})

const hash = (digit: string) => digit.repeat(64)
const sideEffectId = 'side:call-1'
const sideBinding = (over: Partial<SideCallEffectBinding> = {}): SideCallEffectBinding => ({
  effectId: sideEffectId,
  sessionKey: 'k',
  lane: 'main',
  auditBindingHash: hash('a'),
  budgetBindingHash: hash('b'),
  subjectHash: hash('c'),
  requestDerivedHash: hash('d'),
  route: 'side-route',
  model: 'side-model',
  ...over,
})
const sideAudit = (over: Partial<SideCallEffectAudit> = {}): SideCallEffectAudit => ({
  label: 'sample.decide',
  adapter: { id: 'sample-adapter', version: '1.0.0' },
  api: 'sample-adapter',
  endpointHost: 'models.example.com',
  deadlineMs: 10_000,
  output: 'json',
  inputTokens: 120,
  estimateSource: 'estimate',
  projectedCredits: 0.5,
  payloadBytes: 2048,
  ...over,
})

type SideCallRows = 'valid' | 'missing' | 'untrusted' | 'hash-mismatch'

/**
 * A ledger killed with a side call outstanding: its intent row, and the binding row after it as the
 * variant asks. With `inFlight` the main inference has also started and hangs, so the kill leaves
 * both effects open; without it the turn is parked in its inference phase before any request goes
 * out, so the side call is the only effect pending.
 */
async function crashWithSideCall(
  o: { rows?: SideCallRows; audit?: SideCallEffectAudit; inFlight?: boolean } = {},
) {
  const storage = new MemoryStorage()
  const a = await openSession({ provider: hangingModel(), storage })
  await a.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
  expect(await a.session.step()).toEqual({ outcome: 'running', phase: 'checkpoint' })
  expect(await a.session.step()).toEqual({ outcome: 'running', phase: 'inference' })
  const identity = sideBinding()
  const audit = o.audit ?? sideAudit()
  const rows = o.rows ?? 'valid'
  if (rows === 'valid') await createSideCallEffectPort(a.session).begin(identity, audit)
  else {
    const external = rows === 'untrusted' ? { origin: 'external:fixture', trust: 'untrusted' } : {}
    const intent: EventInput = {
      ...a.session.ev('effect/intent', { effectId: sideEffectId, kind: 'side-call', replay: 'never' }),
      ...external,
    } as EventInput
    const binding: EventInput = {
      ...a.session.ev(
        'x/core/side-call-intent',
        {
          version: 1,
          binding: identity,
          bindingHash: rows === 'hash-mismatch' ? hash('f') : sha256Hex(canonicalJson(identity)),
          audit,
        },
        { ignorable: true },
      ),
      ...external,
    } as EventInput
    await a.session.append(rows === 'missing' ? [intent] : [intent, binding])
  }
  if (o.inFlight) {
    void a.session.step().catch(() => undefined)
    await new Promise((r) => setTimeout(r, 10))
  }
  await a.log.close()
  return { storage, identity, phase: a.session.op()?.phase }
}

const reopenWithBilling = (storage: MemoryStorage) => {
  const record = vi.fn(async () => undefined)
  return {
    record,
    opened: openSession({
      provider: fakeProvider([textTurn('ok')]),
      storage,
      key: 'k',
      seams: fakeSeams({ billing: { record } }),
    }),
  }
}

const settledOf = async (log: SessionLogImpl, effectId: string): Promise<Event[]> =>
  (await log.scan({ type: 'effect/settled', limit: 20 })).filter(
    (event) => (event.data as { effectId?: string }).effectId === effectId,
  )
const costsOf = async (log: SessionLogImpl, effectId?: string): Promise<Event[]> =>
  (await log.scan({ type: 'cost/ledger', limit: 20 })).filter(
    (event) => effectId === undefined || (event.data as { effectId?: string }).effectId === effectId,
  )

describe('resume of an interrupted side call', () => {
  it('settles it as unknown with one estimated cost row in the same commit and leaves the turn alone', async () => {
    const { storage, identity, phase } = await crashWithSideCall()
    const { record, opened } = reopenWithBilling(storage)
    const { session, log } = await opened
    const batches: Event[][] = []
    session.onAppended((events) => batches.push(events))
    expect((await session.resume()).actions).toEqual([{ effectId: sideEffectId, action: 'unknown' }])

    const [cost] = await costsOf(log)
    expect(await costsOf(log)).toHaveLength(1)
    expect(cost?.data).toEqual({
      purpose: 'side-call',
      effectId: sideEffectId,
      model: 'side-model',
      tokens: { input: 120, output: 0, cacheRead: 0, cacheWrite: 0 },
      credits: 0.5,
      creditSource: 'estimated',
      interrupted: true,
      route: 'side-route',
    })
    expect(checkSideCallCost(cost as EventInput, identity)).toMatchObject({ purpose: 'side-call' })
    const [settled] = await settledOf(log, sideEffectId)
    expect(settled?.data).toEqual({ effectId: sideEffectId, outcome: 'unknown' })
    // Cost first, then the settlement, in one append.
    expect(batches.map((rows) => rows.map((row) => row.type))).toEqual([['cost/ledger', 'effect/settled']])

    // No inference was retried or charged, and the program counter did not move.
    expect((await costsOf(log)).map((row) => (row.data as { purpose: string }).purpose)).toEqual([
      'side-call',
    ])
    expect(session.op()?.phase).toEqual(phase)
    expect(session.op()?.phase).toMatchObject({ kind: 'inference', gen: { status: 'ready', attempt: 0 } })
    expect(session.pendingEffects()).toEqual([])
    expect(record).not.toHaveBeenCalled()
    expect(await types(log)).not.toContain('x/core/invariant')

    // The loop sees the same answer a later call for this id gets.
    await expect(createSideCallEffectPort(session).status('call-1')).resolves.toMatchObject({
      status: 'finished',
      result: { status: 'unknown', reason: 'interrupted', replayed: true },
    })
  })

  it('leaves the credits out of the cost row when the call had no price estimate', async () => {
    const { storage } = await crashWithSideCall({ audit: sideAudit({ projectedCredits: null }) })
    const { session, log } = await reopen(storage)
    await session.resume()
    const [cost] = await costsOf(log)
    expect(cost?.data).not.toHaveProperty('credits')
    expect(cost?.data).toMatchObject({ creditSource: 'estimated', interrupted: true })
  })

  it('does not disturb the retry of an inference that was in flight beside it', async () => {
    const { storage } = await crashWithSideCall({ inFlight: true })
    const { session, log } = await reopen(storage)
    expect((await session.resume()).actions).toEqual([
      { effectId: sideEffectId, action: 'unknown' },
      { effectId: expect.any(String), action: 'retry' },
    ])
    expect(session.op()?.phase).toMatchObject({ kind: 'inference', gen: { status: 'ready', attempt: 1 } })
    expect(
      (await costsOf(log)).map((row) => {
        const { purpose, model } = row.data as { purpose: string; model: string }
        return [purpose, model]
      }),
    ).toEqual([
      ['side-call', 'side-model'],
      ['inference', 'primary'],
    ])
  })

  it('settles it as unknown with its cost row when the session is closed', async () => {
    const { storage, identity } = await crashWithSideCall()
    const { record, opened } = reopenWithBilling(storage)
    const { session, log } = await opened
    const batches: Event[][] = []
    session.onAppended((events) => batches.push(events))
    expect((await session.resume({ mode: 'close' })).actions).toEqual([
      { effectId: sideEffectId, action: 'unknown' },
    ])
    const [cost] = await costsOf(log)
    expect(await costsOf(log)).toHaveLength(1)
    expect(cost?.data).toMatchObject({
      purpose: 'side-call',
      effectId: sideEffectId,
      tokens: { input: 120, output: 0, cacheRead: 0, cacheWrite: 0 },
      credits: 0.5,
      creditSource: 'estimated',
      interrupted: true,
    })
    expect(checkSideCallCost(cost as EventInput, identity)).toMatchObject({ purpose: 'side-call' })
    expect((await settledOf(log, sideEffectId))[0]?.data).toEqual({
      effectId: sideEffectId,
      outcome: 'unknown',
    })
    const commit = batches.map((rows) => rows.map((row) => row.type))
    expect(commit).toHaveLength(1)
    expect(commit[0]?.slice(0, 2)).toEqual(['cost/ledger', 'effect/settled'])
    expect(commit[0]).toContain('turn/end')
    expect(record).not.toHaveBeenCalled()
    expect(session.pendingEffects()).toEqual([])
  })

  it('closes a side call and an inference that were both in flight', async () => {
    const { storage } = await crashWithSideCall({ inFlight: true })
    const { session, log } = await reopen(storage)
    expect((await session.resume({ mode: 'close' })).actions).toEqual([
      { effectId: sideEffectId, action: 'unknown' },
      { effectId: expect.any(String), action: 'error' },
    ])
    expect((await costsOf(log)).map((row) => (row.data as { purpose: string }).purpose)).toEqual([
      'side-call',
      'inference',
    ])
  })

  describe.each(['continue', 'close'] as const)('in %s mode, without a trustworthy binding row', (mode) => {
    it.each(['missing', 'untrusted', 'hash-mismatch'] as const)(
      'settles it as unknown with no cost row and one diagnostic when the binding is %s',
      async (rows) => {
        const { storage } = await crashWithSideCall({ rows })
        const { session, log } = await reopen(storage)
        const report = await session.resume(mode === 'close' ? { mode } : {})
        expect(report.actions).toEqual([{ effectId: sideEffectId, action: 'unknown' }])
        expect(await costsOf(log)).toEqual([])
        expect((await settledOf(log, sideEffectId)).map((row) => row.data)).toEqual([
          { effectId: sideEffectId, outcome: 'unknown' },
        ])
        expect((await log.scan({ type: 'x/core/invariant', limit: 5 })).map((row) => row.data)).toEqual([
          { kind: 'resume-side-call-binding-unusable', effectId: sideEffectId },
        ])
        expect(session.pendingEffects()).toEqual([])
      },
    )
  })

  it.each(['continue', 'close'] as const)(
    'does not settle anything in %s mode when reading the binding row fails',
    async (mode) => {
      const { storage } = await crashWithSideCall()
      const { session, log } = await reopen(storage)
      const intentSeq = session.pendingEffects()[0]?.intentSeq
      const scan = session.scan.bind(session)
      vi.spyOn(session, 'scan').mockImplementation(async (query) => {
        if (query.fromSeq === intentSeq && query.toSeq === (intentSeq as number) + 1)
          throw new Error('storage unavailable')
        return scan(query)
      })
      await expect(session.resume(mode === 'close' ? { mode } : {})).rejects.toThrow('storage unavailable')
      expect(await settledOf(log, sideEffectId)).toEqual([])
      expect(await costsOf(log)).toEqual([])
      expect(session.pendingEffects().map((effect) => effect.effectId)).toEqual([sideEffectId])
    },
  )
})
