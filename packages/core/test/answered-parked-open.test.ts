import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ToolDef } from '@agnes/extension-api'
import type { ToolCall, TurnStart } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { openAnsweredParkedCall } from '../src/execution/turn/parked.js'
import { toolDecisionSource } from '../src/execution/turn/tool-decision.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { domainDecisionSource } from '../src/step/domain-decision.js'
import { answerToolDecision } from './helpers/decision.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, shellTool } from './helpers/open-session.js'

const approver = { ...actor, id: 'approver' }
const answerSignal = () => new AbortController().signal
const run = (h: Awaited<ReturnType<typeof openSession>>) =>
  h.session.run({ until: 'turn-end', signal: answerSignal() })

function latch() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

async function answeredPark(outward = false) {
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }))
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

const resumes = async (h: { log: Awaited<ReturnType<typeof openSession>>['log'] }) =>
  (await h.log.scan({ type: 'turn/start', toSeq: h.log.lastSeq })).filter(
    (row) => (row.data as TurnStart).trigger === 'approval-resume',
  )

it('opens the original answer once without consuming unrelated decisions', async () => {
  const h = await answeredPark()
  try {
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
    const unrelated = await h.session.decisions.get(handle, source)
    const attempts = await Promise.allSettled([
      openAnsweredParkedCall(h.session, h.claim),
      openAnsweredParkedCall(h.session, h.claim),
    ])
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    expect(await resumes(h)).toHaveLength(1)
    expect(await h.session.decisions.get(handle, source)).toEqual(unrelated)
    expect(h.execute).not.toHaveBeenCalled()
    expect((await run(h)).reason).toBe('completed')
    expect(h.execute).toHaveBeenCalledTimes(1)
    const before = await h.rows()
    await expect(openAnsweredParkedCall(h.session, h.claim)).rejects.toThrow(
      'DECISION_PARKED_SELECTION_CHANGED',
    )
    expect(await h.rows()).toEqual(before)
  } finally {
    await h.session.close()
  }
})

it('opens a normalized refusal atomically without dispatching the action', async () => {
  const h = await answeredPark(true)
  try {
    const { id, sessionId } = h.claim.ref
    const handle = { id, sessionId }
    expect((await h.session.decisions.get(handle)).result).toMatchObject({
      reason: 'answered',
      response: { option: 'rejected', value: null },
    })
    await openAnsweredParkedCall(h.session, h.claim)
    expect(await resumes(h)).toHaveLength(1)
    expect((await h.session.decisions.get(handle)).consumption).toMatchObject({ effectId: null })
    expect((await h.log.scan({ type: 'tool/result', limit: 1 }))[0]?.data).toMatchObject({
      code: 'APPROVAL_REJECTED',
    })
    expect((await run(h)).reason).toBe('completed')
    expect(h.execute).not.toHaveBeenCalled()
    expect(await resumes(h)).toHaveLength(1)
  } finally {
    await h.session.close()
  }
})

it('refuses to reopen the same parked call even if a previous opening ended without a result', async () => {
  const h = await answeredPark()
  try {
    await openAnsweredParkedCall(h.session, h.claim)
    const op = h.session.op()
    if (!op) throw new Error('missing original continuation')
    await h.session.endTurn('error', {
      events: [h.session.ev('step/end', { turn: op.meta.turn, step: op.step })],
    })
    expect((await h.session.projectUI()).opState?.parked?.decisionRef).toEqual(h.claim.ref)
    const before = await h.rows()
    await expect(openAnsweredParkedCall(h.session, h.claim)).rejects.toThrow(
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
    await expect(openAnsweredParkedCall(fresh.session, h.claim)).rejects.toThrow('DECISION_PARK_UNPROVEN')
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
    let ordinaryRun: ReturnType<typeof run> | undefined
    try {
      const transition = h.session.transition.bind(h.session)
      vi.spyOn(h.session, 'transition').mockImplementationOnce(async (...args) => {
        prepared.release()
        await release.wait
        return transition(...args)
      })
      const opening = openAnsweredParkedCall(h.session, h.claim)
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
        const boundary = h.session.controls.boundary.bind(h.session.controls)
        vi.spyOn(h.session.controls, 'boundary').mockImplementationOnce(async () => {
          await runCanProceed.wait
          return boundary()
        })
        ordinaryRun = run(h)
      }
      const before = await h.rows()
      release.release()
      await refused
      expect(await h.rows()).toEqual(before)
      expect(await resumes(h)).toHaveLength(0)
      expect(h.execute).not.toHaveBeenCalled()
      if (winner === 'pause')
        await expect(openAnsweredParkedCall(h.session, h.claim)).rejects.toMatchObject({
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

it.each(['cancel', 'stop', 'expiry', 'source swap', 'pause row'] as const)(
  'rechecks %s at final storage admission',
  async (change) => {
    const h = await answeredPark()
    try {
      const cancel = new AbortController()
      const append = h.log.append.bind(h.log)
      vi.spyOn(h.log, 'append').mockImplementationOnce(async (events, opts) => {
        if (change === 'pause row')
          await append([h.session.ev('x/core/pause-state', { paused: true }, { ignorable: true })])
        return append(events, {
          ...opts,
          beforeCommit() {
            if (change === 'cancel') cancel.abort(new Error('synthetic cancellation'))
            if (change === 'stop') h.session.abortRun(new Error('synthetic stop'))
            if (change === 'expiry') h.expire()
            if (change === 'source swap') h.replaceSource()
          },
        })
      })
      const before = await h.rows()
      await expect(openAnsweredParkedCall(h.session, { ...h.claim, signal: cancel.signal })).rejects.toThrow(
        {
          cancel: 'synthetic cancellation',
          stop: 'synthetic stop',
          expiry: 'DECISION_NOT_CONSUMABLE',
          'source swap': 'DECISION_SOURCE_CHANGED',
          'pause row': 'DECISION_PARKED_EVIDENCE_CHANGED',
        }[change],
      )
      const after = await h.rows()
      expect(after.slice(0, before.length)).toEqual(before)
      expect(after.slice(before.length).map((row) => row.type)).toEqual(
        change === 'pause row' ? ['x/core/pause-state'] : [],
      )
      expect(await resumes(h)).toHaveLength(0)
      expect(h.execute).not.toHaveBeenCalled()
    } finally {
      await h.session.close()
    }
  },
)

it('reopens the durable turn after storage commits and loses the acknowledgement', async () => {
  const h = await answeredPark()
  const commit = h.storage.commit.bind(h.storage)
  vi.spyOn(h.storage, 'commit').mockImplementationOnce(async (key, tx) => {
    await commit(key, tx)
    throw new Error('lost synthetic acknowledgement')
  })
  await expect(openAnsweredParkedCall(h.session, h.claim)).rejects.toThrow('lost synthetic acknowledgement')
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
    vi.spyOn(fresh.session, 'rehydrateTurn').mockRejectedValueOnce(new Error('synthetic rehydrate failure'))
    await expect(fresh.session.rehydrateTurn(op)).rejects.toThrow('synthetic rehydrate failure')
    await expect(openAnsweredParkedCall(fresh.session, h.claim)).rejects.toMatchObject({
      code: 'E_LANE_BUSY',
    })
    expect((await run(fresh)).reason).toBe('completed')
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(await resumes(fresh)).toEqual([original])
  } finally {
    await fresh.session.close()
  }
})
