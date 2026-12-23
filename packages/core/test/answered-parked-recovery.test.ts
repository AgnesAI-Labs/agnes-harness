import type { TurnStart } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { runAnsweredParkedCall } from '../src/step/answered-parked-run.js'
import { domainDecisionSource } from '../src/step/domain-decision.js'
import { fixture as layeredSession } from './helpers/context-pipeline.js'
import { answerToolDecision } from './helpers/decision.js'
import { textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, shellTool } from './helpers/open-session.js'

const approver = { ...actor, id: 'approver' }
const answerSignal = () => new AbortController().signal
const resumes = async (h: Pick<Awaited<ReturnType<typeof layeredSession>>, 'log'>) =>
  (await h.log.scan({ type: 'turn/start', toSeq: h.log.lastSeq })).filter(
    (row) => (row.data as TurnStart).trigger === 'approval-resume',
  )

it.each(['live', 'allowed', 'rejected', 'paused', 'cancelled', 'in-flight', 'lost-receipt'] as const)(
  'keeps the %s explicit turn consistent in the layered SQLite ledger',
  async (mode) => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }))
    const h = await layeredSession([toolTurn('shell', {}), textTurn('finished'), textTurn('ordinary')], {
      tool: shellTool(execute),
      deps: {
        clock: () => 1_757_203_200_000,
        seams: fakeSeams({
          approval: {
            ask: async () => ({ ticket: 'synthetic', expiresAt: new Date(1_757_203_201_000).toISOString() }),
          },
        }),
      },
    })
    await h.session.enqueue('next-turn', {
      actor: { ...actor, attrs: { unattendedApproval: 'notify' } },
      origin: 'system',
      content: [{ type: 'text', text: 'go' }],
    })
    expect((await h.session.run({ until: 'turn-end', signal: answerSignal() })).reason).toBe('parked')
    const receipt = await answerToolDecision(
      h.session,
      1,
      mode === 'rejected' ? 'rejected' : 'allowed-once',
      approver,
    )
    const ref = (await h.session.projectUI()).opState?.parked?.decisionRef
    if (!ref) throw new Error('missing synthetic answer')
    const other = await h.session.decisions
      .port(domainDecisionSource(h.session, 'budget', 'unrelated'))
      .request({
        key: 'unrelated',
        purpose: 'budget',
        prompt: 'Continue an unrelated budget?',
        subject: {},
        options: ['allowed-once', 'rejected'],
      })
    await h.session.decisions.answer(
      {
        handle: other,
        revision: 1,
        commandId: 'synthetic-unrelated',
        response: { option: 'allowed-once', value: null },
      },
      { actor: approver, category: 'human', authorize() {} },
    )
    const otherSnapshot = await h.session.decisions.get(other)
    await h.session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'sqlite ordinary input' }],
    })
    await h.session.enqueue('next-step', {
      actor,
      kind: 'steer',
      content: [{ type: 'text', text: 'sqlite steer' }],
    })
    const queue = (await h.session.projectUI()).pendingInputs
    const admitted = vi.fn()
    const runExplicit = () =>
      runAnsweredParkedCall(
        h.session,
        { ref, receipt, actor: approver, signal: answerSignal() },
        { async ready() {}, admitted },
      )
    if (mode === 'live') {
      expect((await runExplicit()).reason).toBe('completed')
      expect(execute).toHaveBeenCalledTimes(1)
      expect((await resumes(h)).map((row) => row.sourceEventSeqs?.[2])).toEqual([receipt.seq])
      return
    }
    if (mode === 'lost-receipt') {
      const adapter = h.log.storage
      const commit = adapter.commit.bind(adapter)
      const write = vi.spyOn(adapter, 'commit').mockImplementationOnce(async (key, tx) => {
        await commit(key, tx)
        throw new Error('synthetic lost SQLite receipt')
      })
      try {
        await expect(runExplicit()).rejects.toThrow('synthetic lost SQLite receipt')
      } finally {
        write.mockRestore()
      }
      expect(execute).not.toHaveBeenCalled()
    } else if (mode === 'in-flight') {
      const adapter = h.log.storage
      const commit = adapter.commit.bind(adapter)
      const write = vi.spyOn(adapter, 'commit').mockImplementation(async (key, tx) => {
        if (tx.events.some((row) => row.type === 'tool/result'))
          throw new Error('synthetic interruption before result commit')
        return commit(key, tx)
      })
      try {
        await expect(runExplicit()).resolves.toMatchObject({ reason: 'error' })
      } finally {
        write.mockRestore()
      }
      expect(execute).toHaveBeenCalledTimes(1)
    } else {
      vi.spyOn(h.session, 'rehydrateTurn').mockRejectedValueOnce(
        new Error('synthetic interruption after start commit'),
      )
      await expect(runExplicit()).rejects.toThrow('synthetic interruption after start commit')
    }
    if (mode === 'paused') await h.session.controls.apply('pause', actor, 'synthetic-pause')
    await h.session.close()

    const fresh = await h.open()
    try {
      const starts = await resumes(fresh)
      expect(starts.map((row) => row.sourceEventSeqs?.[2])).toEqual([receipt.seq])
      expect(admitted.mock.calls).toEqual(mode === 'lost-receipt' ? [] : starts.map((row) => [row.seq]))
      const selected = await fresh.session.decisions.get({ id: ref.id, sessionId: ref.sessionId })
      expect(selected.answerCommand).toEqual(receipt)
      if (mode === 'in-flight') expect(selected.consumption?.effectId).toEqual(expect.any(String))
      else if (mode === 'rejected') expect(selected.consumption?.effectId).toBeNull()
      else expect(selected.consumption).toBeNull()
      expect(fresh.session.op()?.meta.triggerSeq).toBe(starts[0]?.seq)
      const recovery = await fresh.session.resume()
      if (mode === 'in-flight') {
        expect(recovery.actions).toEqual([{ action: 'unknown', effectId: selected.consumption?.effectId }])
        expect(fresh.session.op()).toBeNull()
      } else {
        if (mode === 'paused') {
          expect((await fresh.session.run({ until: 'turn-end', signal: answerSignal() })).reason).toBe(
            'parked',
          )
          expect((await fresh.session.projectUI()).pendingInputs).toEqual(queue)
          await fresh.session.controls.apply('resume', actor, 'synthetic-resume')
        }
        const signal = mode === 'cancelled' ? AbortSignal.abort('closed') : answerSignal()
        expect((await fresh.session.run({ until: 'idle', signal })).reason).toBe(
          mode === 'cancelled' ? 'aborted' : 'completed',
        )
      }
      expect(await fresh.session.decisions.get(other)).toEqual(otherSnapshot)
      expect((await fresh.session.projectUI()).pendingInputs).toEqual(queue)
      expect(await resumes(fresh)).toEqual(starts)
      expect(execute).toHaveBeenCalledTimes(mode === 'rejected' || mode === 'cancelled' ? 0 : 1)

      expect((await fresh.session.run({ until: 'idle', signal: answerSignal() })).reason).toBe('completed')
      expect((await fresh.session.projectUI()).pendingInputs ?? []).toEqual([])
      const messages = await fresh.log.scan({
        type: 'user/message',
        lane: fresh.session.lane,
        toSeq: fresh.log.lastSeq,
      })
      for (const text of ['sqlite ordinary input', 'sqlite steer'])
        expect(messages.filter((row) => JSON.stringify(row.data).includes(text))).toHaveLength(1)
      expect(await resumes(fresh)).toEqual(starts)
    } finally {
      await fresh.session.close()
    }
  },
)
