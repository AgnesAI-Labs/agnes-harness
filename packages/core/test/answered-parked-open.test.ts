import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ToolContext, ToolDef } from '@agnes/extension-api'
import type { ToolCall, TurnStart } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { prepareAnsweredParkedCall } from '../src/execution/turn/parked.js'
import { toolDecisionSource } from '../src/execution/turn/tool-decision.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { runAnsweredParkedCall } from '../src/step/answered-parked-run.js'
import { domainDecisionSource } from '../src/step/domain-decision.js'
import { answerToolDecision } from './helpers/decision.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, shellTool } from './helpers/open-session.js'

const approver = { ...actor, id: 'approver' }
const answerSignal = () => new AbortController().signal
const dispatch = { async ready() {}, admitted() {} }
const run = (h: Awaited<ReturnType<typeof openSession>>) =>
  h.session.run({ until: 'turn-end', signal: answerSignal() })

function latch() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

async function answeredPark({ outward = false, populateOtherLane = false } = {}) {
  const execute = vi.fn(async (_args: unknown, _ctx: ToolContext) => ({
    content: [{ type: 'text' as const, text: 'ran' }],
  }))
  const registration = {
    source: 'test',
    trust: 'builtin',
    packageIdentity: '@agnes/test-park',
    packageVersion: '1.0.0',
  } as const
  const tool: ToolDef = shellTool(execute)
  const registry = new ToolRegistry()
  const unregister = registry.add(
    {
      ...tool,
      meta: { ...tool.meta, ...(outward ? { outward, isOpenWorld: true, requiresApproval: 'always' } : {}) },
    },
    registration,
  )
  const replaceSource = () => {
    unregister()
    registry.add(tool, { ...registration, source: 'other-source' })
  }
  let now = 1_757_203_200_000
  const clock = () => now
  const storage = new MemoryStorage()
  const seams = fakeSeams({
    approval: { ask: async () => ({ ticket: 'synthetic', expiresAt: new Date(now + 1000).toISOString() }) },
  })
  const h = await openSession({
    clock,
    registry,
    seams,
    storage,
    provider: fakeProvider([toolTurn('shell', { command: 'echo synthetic' }), textTurn('finished')]),
  })
  if (populateOtherLane)
    await h.log.append([
      h.session.ev('turn/start', { turn: 1, trigger: 'prompt' }, { lane: 'other' }),
      h.session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }, { lane: 'other' }),
    ])
  await h.session.enqueue('next-turn', {
    actor: { ...actor, attrs: { unattendedApproval: 'notify' } },
    origin: 'system',
    content: [{ type: 'text', text: 'go' }],
  })
  expect((await run(h)).reason).toBe('parked')
  const receipt = await answerToolDecision(
    h.session,
    1,
    outward ? 'allowed-session' : 'allowed-once',
    approver,
  )
  const ref = (await h.session.projectUI()).opState?.parked?.decisionRef
  const call = (await h.log.scan({ type: 'tool/call', limit: 1 }))[0]?.data as ToolCall | undefined
  if (!ref || !call?.definitionFingerprint) throw new Error('missing parked tool evidence')
  const source = toolDecisionSource(h.session, { ...call, definitionFingerprint: call.definitionFingerprint })
  return {
    ...h,
    clock,
    registry,
    seams,
    storage,
    execute,
    replaceSource,
    source,
    expire: () => {
      now += h.session.preset.approval.pendingTtlMs
    },
    claim: { ref, receipt, actor: approver, signal: answerSignal() },
    rows: () => storage.scan(h.session.key, { limit: 1000 }),
  }
}

async function unrelatedAnswer(h: Awaited<ReturnType<typeof answeredPark>>) {
  const source = domainDecisionSource(h.session, 'budget', 'unrelated-budget')
  const handle = await h.session.decisions.port(source).request({
    key: 'unrelated-budget',
    purpose: 'budget',
    prompt: 'Continue an unrelated budget?',
    subject: {},
    options: ['allowed-once', 'rejected'],
  })
  await h.session.decisions.answer(
    {
      handle,
      revision: 1,
      commandId: 'synthetic-budget',
      response: { option: 'allowed-once', value: null },
    },
    { actor: approver, category: 'human', authorize() {} },
  )
  return { handle, source, snapshot: await h.session.decisions.get(handle, source) }
}

const resumes = async (h: { log: Awaited<ReturnType<typeof openSession>>['log'] }) =>
  (await h.log.scan({ type: 'turn/start', toSeq: h.log.lastSeq })).filter(
    (row) => (row.data as TurnStart).trigger === 'approval-resume',
  )

it.each([
  undefined,
  {},
  { ready: dispatch.ready },
  { admitted: dispatch.admitted },
  { ...dispatch, ready: true },
  { ...dispatch, admitted: true },
  { ...dispatch, ready: () => undefined },
  { ...dispatch, ready: async () => false },
])('rejects missing or invalid dispatch callbacks before writing (%j)', async (callbacks) => {
  const h = await answeredPark()
  try {
    const before = await h.rows()
    await expect(
      runAnsweredParkedCall(h.session, h.claim, callbacks as typeof dispatch),
    ).rejects.toMatchObject({ code: 'E_RELATION' })
    expect(await h.rows()).toEqual(before)
    expect(h.execute).not.toHaveBeenCalled()
  } finally {
    await h.session.close()
  }
})

it('waits for dispatch permission and refuses when it fails', async () => {
  const h = await answeredPark()
  const checking = latch()
  const release = latch()
  const admitted = vi.fn()
  let running: ReturnType<typeof runAnsweredParkedCall> | undefined
  try {
    const before = await h.rows()
    const prepared = await prepareAnsweredParkedCall(h.session, h.claim)
    await expect(prepared.open()).rejects.toMatchObject({ code: 'E_LANE_BUSY' })
    running = runAnsweredParkedCall(h.session, h.claim, {
      admitted,
      async ready() {
        checking.release()
        await release.wait
        throw new Error('synthetic dispatch refusal')
      },
    })
    const refusal = expect(running).rejects.toThrow('synthetic dispatch refusal')
    await Promise.race([checking.wait, running])
    expect(await h.rows()).toEqual(before)
    release.release()
    await refusal
    expect(await h.rows()).toEqual(before)
    expect(admitted).not.toHaveBeenCalled()
    expect(h.execute).not.toHaveBeenCalled()
  } finally {
    release.release()
    await running?.catch(() => undefined)
    await h.session.close()
  }
})

it.each([
  'reordered',
  'extra',
  'truncated',
  'wrong turn',
  'wrong step',
  'wrong answer',
  'untrusted turn',
  'untrusted call',
  'cross-lane',
] as const)('refuses %s explicit continuation evidence on cold open', async (fault) => {
  const h = await answeredPark({ populateOtherLane: fault === 'cross-lane' })
  let rows: Awaited<ReturnType<typeof h.rows>>
  let opCells: ReturnType<typeof h.log.allRegisters>
  try {
    const other = await unrelatedAnswer(h)
    await h.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'keep pending' }] })
    vi.spyOn(h.session, 'rehydrateTurn').mockRejectedValueOnce(new Error('synthetic cold cut'))
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toThrow('synthetic cold cut')
    const [start] = await resumes(h)
    const [turnSeq, callSeq, answerSeq] = start?.sourceEventSeqs ?? []
    if (!start || !turnSeq || !callSeq || !answerSeq) throw new Error('missing continuation sources')
    const data = start.data as TurnStart
    if (!data.continues) throw new Error('missing continuation locator')
    const otherSeq = other.snapshot.answerCommand?.seq
    if (!otherSeq) throw new Error('missing other answer')
    const ledger = await h.rows()
    const otherLaneStart = ledger.find((row) => row.lane === 'other' && row.type === 'turn/start')
    if (fault === 'cross-lane' && (!otherLaneStart || otherLaneStart.seq >= callSeq))
      throw new Error('missing earlier turn on another lane')
    rows = ledger.map((row) => {
      if (
        (fault === 'untrusted turn' && row.seq === turnSeq) ||
        (fault === 'untrusted call' && row.seq === callSeq)
      )
        return { ...row, trust: 'untrusted' as const }
      if (row.seq !== start.seq) return row
      const sources = {
        reordered: [callSeq, turnSeq, answerSeq],
        extra: [turnSeq, callSeq, answerSeq, otherSeq],
        truncated: [turnSeq, answerSeq],
        'wrong answer': [turnSeq, callSeq, otherSeq],
        'untrusted turn': [turnSeq, callSeq, answerSeq],
        'untrusted call': [turnSeq, callSeq, answerSeq],
        'cross-lane': [otherLaneStart?.seq ?? turnSeq, callSeq, answerSeq],
      }
      if (fault === 'wrong turn' || fault === 'wrong step') {
        const changed = fault === 'wrong turn' ? { turn: 99 } : { step: 99 }
        return { ...row, data: { ...data, continues: { ...data.continues, ...changed } } }
      }
      return { ...row, sourceEventSeqs: sources[fault] }
    })
    opCells = h.log.allRegisters().filter((row) => row.register === 'op.state')
  } finally {
    await h.session.close()
  }
  const storage = MemoryStorage.fromEvents(h.session.key, rows, { opCells })
  const provider = fakeProvider([textTurn('must not run')])
  let opened: Awaited<ReturnType<typeof openSession>> | undefined
  try {
    await expect(
      openSession({ storage, provider, registry: h.registry, seams: h.seams }).then((fresh) => {
        opened = fresh
      }),
    ).rejects.toMatchObject({ code: 'E_RELATION' })
    expect(await storage.scan(h.session.key, { limit: 1000 })).toEqual(rows)
    expect(provider.calls).toBe(0)
    expect(h.execute).not.toHaveBeenCalled()
  } finally {
    await opened?.session.close()
  }
})

it('opens the original answer once without consuming unrelated decisions', async () => {
  const h = await answeredPark()
  try {
    const { handle, source, snapshot: unrelated } = await unrelatedAnswer(h)
    const attempts = await Promise.allSettled([
      runAnsweredParkedCall(h.session, h.claim, dispatch),
      runAnsweredParkedCall(h.session, h.claim, dispatch),
    ])
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    expect(await resumes(h)).toHaveLength(1)
    expect(await h.session.decisions.get(handle, source)).toEqual(unrelated)
    expect(attempts).toContainEqual({
      status: 'fulfilled',
      value: expect.objectContaining({ reason: 'completed' }),
    })
    expect(h.execute).toHaveBeenCalledTimes(1)
    const before = await h.rows()
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toThrow(
      'DECISION_PARKED_SELECTION_CHANGED',
    )
    expect(await h.rows()).toEqual(before)
  } finally {
    await h.session.close()
  }
})

it('opens a normalized refusal atomically without dispatching the action', async () => {
  const h = await answeredPark({ outward: true })
  try {
    const { id, sessionId } = h.claim.ref
    const handle = { id, sessionId }
    expect((await h.session.decisions.get(handle)).result).toMatchObject({
      reason: 'answered',
      response: { option: 'rejected', value: null },
    })
    expect((await runAnsweredParkedCall(h.session, h.claim, dispatch)).reason).toBe('completed')
    expect(await resumes(h)).toHaveLength(1)
    expect((await h.session.decisions.get(handle)).consumption).toMatchObject({ effectId: null })
    expect((await h.log.scan({ type: 'tool/result', limit: 1 }))[0]?.data).toMatchObject({
      code: 'APPROVAL_REJECTED',
    })
    expect(h.execute).not.toHaveBeenCalled()
    expect(await resumes(h)).toHaveLength(1)
  } finally {
    await h.session.close()
  }
})

it('refuses to reopen the same parked call even if a previous opening ended without a result', async () => {
  const h = await answeredPark()
  try {
    vi.spyOn(h.session, 'rehydrateTurn').mockRejectedValueOnce(new Error('synthetic rehydrate failure'))
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toThrow(
      'synthetic rehydrate failure',
    )
    const op = h.session.op()
    if (!op) throw new Error('missing original continuation')
    await h.session.endTurn('error', {
      events: [h.session.ev('step/end', { turn: op.meta.turn, step: op.step })],
    })
    expect((await h.session.projectUI()).opState?.parked?.decisionRef).toEqual(h.claim.ref)
    const before = await h.rows()
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toThrow(
      'DECISION_PARKED_CALL_ALREADY_OPENED',
    )
    expect(await h.rows()).toEqual(before)
    expect(await resumes(h)).toHaveLength(1)
    expect(h.execute).not.toHaveBeenCalled()
  } finally {
    await h.session.close()
  }
})

it('requires the original delivery marker even when the UI and receipt still match', async () => {
  const h = await answeredPark()
  const patched = (await h.rows()).map((row) =>
    row.type === 'x/core/decision-delivery'
      ? {
          ...row,
          data: { handle: { id: 'other-decision', sessionId: h.session.key }, waitEndedBy: 'detached' },
        }
      : row,
  )
  await h.session.close()
  const sessionId = h.session.key
  const storage = MemoryStorage.fromEvents(sessionId, patched)
  const fresh = await openSession({
    key: sessionId,
    storage,
    registry: h.registry,
    clock: h.clock,
    provider: fakeProvider([]),
  })
  try {
    expect((await fresh.session.projectUI()).opState?.parked?.decisionRef).toEqual(h.claim.ref)
    const before = await storage.scan(sessionId, { limit: 1000 })
    await expect(runAnsweredParkedCall(fresh.session, h.claim, dispatch)).rejects.toThrow(
      'DECISION_PARK_UNPROVEN',
    )
    expect(await storage.scan(sessionId, { limit: 1000 })).toEqual(before)
    expect(h.execute).not.toHaveBeenCalled()
  } finally {
    await fresh.session.close()
  }
})

it.each(['pause', 'withdraw', 'ordinary run'] as const)(
  'refuses after %s wins before the writer gate',
  async (winner) => {
    const h = await answeredPark()
    const prepared = latch()
    const release = latch()
    const runCanProceed = latch()
    const ordinaryEntered = latch()
    let ordinaryRun: ReturnType<typeof run> | undefined
    try {
      const opening = runAnsweredParkedCall(h.session, h.claim, {
        ...dispatch,
        async ready() {
          prepared.release()
          await release.wait
        },
      })
      const refused = expect(opening).rejects.toThrow(
        winner === 'ordinary run' ? 'continuation lane occupied' : 'DECISION_PARKED_EVIDENCE_CHANGED',
      )
      await Promise.race([
        prepared.wait,
        opening.then(() => {
          throw new Error('opening skipped writer gate')
        }),
      ])
      if (winner === 'pause')
        await h.session.append([h.session.ev('x/core/pause-state', { paused: true }, { ignorable: true })])
      else if (winner === 'withdraw') {
        const { id, sessionId } = h.claim.ref
        await h.session.decisions.withdraw({ id, sessionId }, h.source, 'synthetic-withdrawal')
      } else {
        const recover = h.session.d.children.recover
        h.session.d.children.recover = async () => {
          ordinaryEntered.release()
          await runCanProceed.wait
          await recover?.()
        }
        ordinaryRun = run(h)
        await Promise.race([ordinaryEntered.wait, ordinaryRun])
      }
      const before = await h.rows()
      release.release()
      await refused
      expect(await h.rows()).toEqual(before)
      expect(await resumes(h)).toHaveLength(0)
      expect(h.execute).not.toHaveBeenCalled()
      if (winner === 'pause')
        await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toMatchObject({
          detail: { reason: 'CONTROL_PAUSED' },
        })
    } finally {
      release.release()
      runCanProceed.release()
      await ordinaryRun
      await h.session.close()
    }
  },
)

it.each(['cancel', 'stop', 'explicit stop', 'expiry', 'source swap', 'pause row', 'withdraw row'] as const)(
  'rechecks %s at final storage admission',
  async (change) => {
    const h = await answeredPark()
    const admitted = vi.fn()
    const settled = vi.fn()
    const off = h.session.onRunSettled(settled)
    try {
      const cancel = new AbortController()
      const append = h.log.append.bind(h.log)
      const { id, sessionId } = h.claim.ref
      const snapshot = await h.session.decisions.get({ id, sessionId }, h.source)
      vi.spyOn(h.log, 'append').mockImplementationOnce(async (events, opts) => {
        if (change === 'pause row')
          await append([h.session.ev('x/core/pause-state', { paused: true }, { ignorable: true })])
        if (change === 'withdraw row')
          await append([
            h.session.ev(
              'decision/state',
              {
                ...snapshot,
                revision: snapshot.revision + 1,
                invalidation: { at: new Date(h.clock()).toISOString(), code: 'synthetic-withdrawal' },
              },
              { register: 'decision/state' },
            ),
          ])
        return append(events, {
          ...opts,
          async beforeCommit() {
            if (change === 'cancel') cancel.abort(new Error('synthetic cancellation'))
            if (change === 'stop') h.session.abortRun(new Error('synthetic stop'))
            if (change === 'explicit stop') await h.session.abort()
            if (change === 'expiry') h.expire()
            if (change === 'source swap') h.replaceSource()
          },
        })
      })
      const before = await h.rows()
      await expect(
        runAnsweredParkedCall(h.session, { ...h.claim, signal: cancel.signal }, { ...dispatch, admitted }),
      ).rejects.toThrow(
        {
          cancel: 'synthetic cancellation',
          stop: 'synthetic stop',
          'explicit stop': 'This operation was aborted',
          expiry: 'DECISION_NOT_CONSUMABLE',
          'source swap': 'DECISION_SOURCE_CHANGED',
          'pause row': 'DECISION_PARKED_EVIDENCE_CHANGED',
          'withdraw row': 'DECISION_PARKED_EVIDENCE_CHANGED',
        }[change],
      )
      const after = await h.rows()
      expect(admitted).not.toHaveBeenCalled()
      expect(settled).not.toHaveBeenCalled()
      expect(after.slice(0, before.length)).toEqual(before)
      const ownRows = { 'pause row': ['x/core/pause-state'], 'withdraw row': ['decision/state'] }
      expect(after.slice(before.length).map((row) => row.type)).toEqual(
        change === 'pause row' || change === 'withdraw row' ? ownRows[change] : [],
      )
      expect(await resumes(h)).toHaveLength(0)
      expect(h.execute).not.toHaveBeenCalled()
    } finally {
      off()
      await h.session.close()
    }
  },
)

it('reopens the durable turn after storage commits and loses the acknowledgement', async () => {
  const h = await answeredPark()
  await h.session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'still queued' }] })
  const queue = (await h.session.projectUI()).pendingInputs
  const admitted = vi.fn()
  const commit = h.storage.commit.bind(h.storage)
  vi.spyOn(h.storage, 'commit').mockImplementationOnce(async (key, tx) => {
    await commit(key, tx)
    throw new Error('lost synthetic acknowledgement')
  })
  await expect(runAnsweredParkedCall(h.session, h.claim, { ...dispatch, admitted })).rejects.toThrow(
    'lost synthetic acknowledgement',
  )
  expect(admitted).not.toHaveBeenCalled()
  expect(h.execute).not.toHaveBeenCalled()
  await h.session.close()
  const fresh = await openSession({
    clock: h.clock,
    registry: h.registry,
    seams: h.seams,
    storage: h.storage,
    provider: fakeProvider([textTurn('finished')]),
  })
  try {
    const original = (await resumes(fresh))[0]
    const op = fresh.session.op()
    if (!original || !op) throw new Error('missing committed continuation')
    expect(op.meta.triggerSeq).toBe(original.seq)
    await expect(runAnsweredParkedCall(fresh.session, h.claim, dispatch)).rejects.toMatchObject({
      code: 'E_LANE_BUSY',
    })
    expect((await fresh.session.run({ until: 'idle', signal: answerSignal() })).reason).toBe('completed')
    expect((await fresh.session.projectUI()).pendingInputs).toEqual(queue)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(await resumes(fresh)).toEqual([original])
  } finally {
    await fresh.session.close()
  }
})

it('runs the selected turn exclusively and leaves queued inputs for ordinary work', async () => {
  const h = await answeredPark()
  const admitted = latch()
  const release = latch()
  let running: Promise<unknown> | undefined
  try {
    for (const target of ['next-turn', 'next-step'] as const)
      await h.session.enqueue(target, { actor, content: [{ type: 'text', text: target }] })
    const pending = (await h.session.projectUI()).pendingInputs
    const execute = h.execute.getMockImplementation()
    if (!execute) throw new Error('missing synthetic executor')
    h.execute.mockImplementationOnce(async (args, ctx) => {
      admitted.release()
      await release.wait
      return execute(args, ctx)
    })
    running = runAnsweredParkedCall(h.session, h.claim, dispatch)
    await Promise.race([admitted.wait, running])
    const before = await h.rows()
    expect(h.session.isRunning).toBe(true)
    await expect(run(h)).rejects.toMatchObject({ code: 'E_LANE_BUSY' })
    await expect(h.session.step()).rejects.toMatchObject({ code: 'E_LANE_BUSY' })
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toMatchObject({
      code: 'E_LANE_BUSY',
    })
    expect(await h.rows()).toEqual(before)
    release.release()
    await expect(running).resolves.toMatchObject({ reason: 'completed' })
    expect((await h.session.projectUI()).pendingInputs).toEqual(pending)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(await resumes(h)).toHaveLength(1)
    expect(h.session.isRunning).toBe(false)
  } finally {
    release.release()
    await running?.catch(() => undefined)
    await h.session.close()
  }
})

it.each(['disconnect', 'shutdown'] as const)(
  'leaves the ledger and inbox alone during %s while dispatch readiness is pending',
  async (action) => {
    const h = await answeredPark()
    const waiting = latch()
    const release = latch()
    const cancel = new AbortController()
    const admitted = vi.fn()
    const settled = vi.fn()
    const off = h.session.onRunSettled(settled)
    try {
      await h.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'waiting' }] })
      const before = await h.rows()
      const pending = runAnsweredParkedCall(
        h.session,
        { ...h.claim, signal: cancel.signal },
        {
          admitted,
          async ready() {
            waiting.release()
            await release.wait
          },
        },
      )
      const refusal = expect(pending).rejects.toThrow(
        action === 'disconnect' ? 'synthetic disconnect' : 'continuation dispatch stopped',
      )
      await Promise.race([waiting.wait, pending])
      if (action === 'disconnect') cancel.abort(new Error('synthetic disconnect'))
      else await h.session.close()
      await refusal
      release.release()
      expect(await h.rows()).toEqual(before)
      expect(admitted).not.toHaveBeenCalled()
      expect(settled).not.toHaveBeenCalled()
      expect(h.execute).not.toHaveBeenCalled()
    } finally {
      off()
      release.release()
      await h.session.close()
    }
  },
)

it('stops the admitted turn when disconnect follows the durable write but precedes its receipt', async () => {
  const h = await answeredPark()
  const stored = latch()
  const release = latch()
  const cancel = new AbortController()
  const admitted = vi.fn()
  let running: Promise<unknown> | undefined
  try {
    const { handle, source, snapshot } = await unrelatedAnswer(h)
    await h.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'still queued' }] })
    const queue = (await h.session.projectUI()).pendingInputs
    const commit = h.storage.commit.bind(h.storage)
    vi.spyOn(h.storage, 'commit').mockImplementationOnce(async (key, tx) => {
      const receipt = await commit(key, tx)
      stored.release()
      await release.wait
      return receipt
    })
    running = runAnsweredParkedCall(
      h.session,
      { ...h.claim, signal: cancel.signal },
      { ...dispatch, admitted },
    )
    await Promise.race([stored.wait, running])
    expect(admitted).not.toHaveBeenCalled()
    expect(h.execute).not.toHaveBeenCalled()
    cancel.abort('closed')
    release.release()
    await expect(running).resolves.toMatchObject({ reason: 'aborted' })
    expect(await h.session.decisions.get(handle, source)).toEqual(snapshot)
    expect((await h.session.projectUI()).pendingInputs).toEqual(queue)
    const [original] = await resumes(h)
    expect(admitted.mock.calls).toEqual([[original?.seq]])
    expect(h.execute).not.toHaveBeenCalled()
    const beforeRetry = await h.rows()
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toBeDefined()
    expect(await h.rows()).toEqual(beforeRetry)
  } finally {
    release.release()
    await running?.catch(() => undefined)
    await h.session.close()
  }
})

it.each(['disconnect', 'shutdown'] as const)(
  'drains the active continuation on %s without running more work',
  async (action) => {
    const h = await answeredPark()
    const runningTool = latch()
    const stoppedTool = latch()
    const release = latch()
    const cancel = new AbortController()
    let running: Promise<unknown> | undefined
    let closing: Promise<void> | undefined
    try {
      await h.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'queued' }] })
      const done = vi.fn()
      h.execute.mockImplementationOnce(async (_args, ctx) => {
        ctx.signal.addEventListener('abort', stoppedTool.release, { once: true })
        runningTool.release()
        await release.wait
        ctx.signal.throwIfAborted()
        return { content: [{ type: 'text', text: 'unexpected result' }] }
      })
      running = runAnsweredParkedCall(h.session, { ...h.claim, signal: cancel.signal }, dispatch)
      await Promise.race([runningTool.wait, running])
      if (action === 'shutdown') closing = h.session.close().then(done)
      else cancel.abort('closed')
      await Promise.race([stoppedTool.wait, running])
      expect(done).not.toHaveBeenCalled()
      release.release()
      await expect(running).resolves.toMatchObject({ reason: 'aborted' })
      await closing
      expect(h.execute).toHaveBeenCalledTimes(1)
      expect((await h.rows()).filter((row) => row.type === 'turn/start')).toHaveLength(2)
      expect((h.session.latest('inbox') as { items: unknown[] }).items).toHaveLength(1)
      expect(h.session.op()).toBeNull()
    } finally {
      release.release()
      await running?.catch(() => undefined)
      await closing
      await h.session.close()
    }
  },
)

it.each(['throw', 'reject'] as const)('runs to the end when admitted callbacks %s', async (failure) => {
  const h = await answeredPark()
  try {
    const admitted = vi.fn((_seq: number) => {
      const error = new Error('synthetic reply delivery failure')
      if (failure === 'throw') throw error
      return Promise.reject(error)
    })
    expect((await runAnsweredParkedCall(h.session, h.claim, { ...dispatch, admitted })).reason).toBe(
      'completed',
    )
    expect(admitted.mock.calls).toEqual((await resumes(h)).map((row) => [row.seq]))
    expect(h.execute).toHaveBeenCalledTimes(1)
    const beforeRetry = await h.rows()
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toMatchObject({
      code: 'E_RELATION',
    })
    expect(await h.rows()).toEqual(beforeRetry)
  } finally {
    await h.session.close()
  }
})

it('recovers the same admitted continuation after rehydration fails', async () => {
  const h = await answeredPark()
  try {
    await h.session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'keep pending' }] })
    const queue = (await h.session.projectUI()).pendingInputs
    const admitted = vi.fn()
    vi.spyOn(h.session, 'rehydrateTurn').mockRejectedValueOnce(new Error('synthetic rehydrate failure'))
    await expect(runAnsweredParkedCall(h.session, h.claim, { ...dispatch, admitted })).rejects.toThrow(
      'synthetic rehydrate failure',
    )
    const original = await resumes(h)
    expect(original).toHaveLength(1)
    expect(admitted.mock.calls).toEqual(original.map((row) => [row.seq]))
    expect(h.execute).not.toHaveBeenCalled()
    await expect(runAnsweredParkedCall(h.session, h.claim, dispatch)).rejects.toMatchObject({
      code: 'E_LANE_BUSY',
    })
    expect((await h.session.run({ until: 'idle', signal: answerSignal() })).reason).toBe('completed')
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(await resumes(h)).toEqual(original)
    expect((await h.session.projectUI()).pendingInputs).toEqual(queue)
  } finally {
    await h.session.close()
  }
})
