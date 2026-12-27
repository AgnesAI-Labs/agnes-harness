import { performance } from 'node:perf_hooks'
import { rpcError, type UIProjectionUpdate, type UITimeline, type UiSurfaceRecord } from '@agnes/protocol'
import { JsonRpcError, ProtocolViolation, type Session } from '@agnes/sdk'
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from 'vitest'
import { Outbound } from '../src/runner/outbound.js'
import { RefStore } from '../src/runner/ref-store.js'
import { SessionCache } from '../src/runner/session-cache.js'
import { choiceSurface } from '../testkit/choice-surface.js'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '../testkit/index.js'

const POLL_MS = 5_000
const HISTORY = 100
const historical = Array.from({ length: HISTORY }, (_, index) =>
  answer(index + 1, `Historical reply ${index + 1}. ${'Example text. '.repeat(7)}`),
)

function answer(seq: number, text: string): UITimeline['nodes'][number] {
  return { kind: 'assistant', id: `a${seq}`, seq, text, streaming: false }
}

function idlePatch(timeline: UITimeline, from: number): Extract<UIProjectionUpdate, { kind: 'patch' }> {
  return {
    kind: 'patch',
    patch: {
      sessionId: timeline.sessionId,
      generation: timeline.generation,
      from,
      upto: timeline.upto,
      totalNodes: timeline.nodes.length,
      opState: null,
      changes: [],
      turnChanges: [],
    },
  }
}

function fixture(context: TestContext, nativeInteractions = false) {
  const client = createFakeClient()
  const refs = new RefStore(':memory:')
  const cache = new SessionCache(client, { cwd: '/workspace', preset: 'channel' })
  const adapter = new FakeChannel()
  if (nativeInteractions) Object.assign(adapter, { onSurfaceAction: () => null })
  const logError = vi.fn()
  const historyRefused = vi.fn(async (_key: string, _error: unknown) => false)
  const outbound = new Outbound({
    adapter,
    refs,
    cache,
    cfg: { outbound: { costLine: false } },
    caps: adapter.capabilities(),
    limits: { ...FAKE_MANIFEST.limits, rate: { perAccountPerSec: 10_000 } },
    rates: { sessionPerSec: 10_000 },
    log: { info() {}, warn() {}, error: logError },
    onHistoryRefused: historyRefused,
    nativeInteractions,
  })
  context.onTestFinished(async () => {
    await outbound.stop()
    refs.close()
  })
  const metrics = { full: 0, patches: 0, nodes: 0, bytes: 0, surfaceReads: 0 }
  let offline = false
  async function bind(key: string, patches = true, assertCurrent?: () => Promise<void>) {
    const base = await client.session.attach(key)
    const head: UITimeline = {
      sessionId: key,
      upto: HISTORY,
      generation: 1,
      opState: null,
      nodes: [...historical],
      turns: [],
    }
    const append = (text: string) => head.nodes.push(answer(++head.upto, text))
    const projectUI = vi.fn<Session['projectUI']>(async () => {
      metrics.full++
      if (offline) throw new Error('daemon offline')
      metrics.nodes += head.nodes.length
      metrics.bytes += Buffer.byteLength(JSON.stringify(head))
      return structuredClone(head)
    })
    let reply = (after: number): UIProjectionUpdate => idlePatch(head, after)
    const projectUIPatch = vi.fn<Session['projectUIPatch']>(async (after) => {
      metrics.patches++
      if (offline) throw new Error('daemon offline')
      const update = reply(after)
      metrics.bytes += Buffer.byteLength(JSON.stringify(update))
      return structuredClone(update)
    })
    const uiRead = vi.fn<Session['uiRead']>(async (request) => {
      metrics.surfaceReads++
      return base.uiRead(request)
    })
    const session = { ...base, projectUI, uiRead, ...(patches ? { projectUIPatch } : {}) }
    outbound.attach(key, session, { chatId: key }, HISTORY, false, assertCurrent)
    return {
      append,
      head,
      projectUI,
      projectUIPatch,
      uiRead,
      session,
      setPatchReply(next: typeof reply) {
        reply = next
      },
    }
  }
  return {
    adapter,
    bind,
    historyRefused,
    logError,
    metrics,
    refs,
    outbound,
    setOffline(value: boolean) {
      offline = value
    },
  }
}

const poll = () => vi.advanceTimersByTimeAsync(POLL_MS)

describe('bound outbound reconciliation', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it.for([1, 10, 100])(
    'reconciles %i idle bindings over 12 polls and recovers missed work',
    async (count, context) => {
      async function run(patches: boolean) {
        const test = fixture(context)
        const keys = Array.from({ length: count }, (_, index) => `chat-${index}`)
        const sessions = await Promise.all(keys.map((key) => test.bind(key, patches)))
        await Promise.all(keys.map((key) => test.outbound.flush(key)))
        Object.assign(test.metrics, { full: 0, patches: 0, nodes: 0, bytes: 0, surfaceReads: 0 })
        const start = performance.now()
        for (let round = 0; round < 12; round++) {
          const before = test.metrics.full
          await poll()
          if (patches) expect(test.metrics.full - before).toBeLessThanOrEqual(Math.ceil(count / 12))
        }
        const idle = { ...test.metrics, elapsedMs: Math.round((performance.now() - start) * 100) / 100 }
        expect(test.adapter.sent).toHaveLength(0)

        const [first] = sessions
        const [firstKey] = keys
        if (!first || !firstKey) throw new Error('missing binding')
        const send = test.adapter.send.bind(test.adapter)
        const attempts = vi.spyOn(test.adapter, 'send')
        const stages: number[] = []
        const pollAndCount = async () => {
          await poll()
          stages.push(test.adapter.sent.length)
        }
        first.append('notification lost')
        await pollAndCount()
        test.setOffline(true)
        first.append('committed during disconnect')
        await pollAndCount()
        test.setOffline(false)
        await pollAndCount()
        attempts.mockRejectedValueOnce(new Error('synthetic send failure')).mockImplementation(send)
        first.append('retry delivery')
        await pollAndCount()
        expect(test.refs.intents(firstKey, first.session.id)).toHaveLength(1)
        await pollAndCount()
        await test.outbound.flushSession(first.session.id, 'gap')
        first.head.generation++
        await test.outbound.flushSession(first.session.id, 'generationChanged')
        stages.push(test.adapter.sent.length)
        expect(test.refs.intents(firstKey, first.session.id)).toEqual([])
        const messages = test.adapter.sent.map(({ target, msg }) => ({ target, msg }))
        expect(messages.map(({ msg }) => msg.blocks)).toEqual(
          ['notification lost', 'committed during disconnect', 'retry delivery'].map((markdown) => [
            { kind: 'text', markdown },
          ]),
        )
        expect(attempts.mock.calls[2]?.[0].deliveryKey).toBe(attempts.mock.calls[3]?.[0].deliveryKey)
        expect(new Set(messages.map(({ target }) => target.deliveryKey)).size).toBe(3)
        for (const key of keys) test.outbound.detach(key)
        const beforeDetachPoll = { ...test.metrics }
        await poll()
        expect(test.metrics).toEqual(beforeDetachPoll)
        return { idle, stages, messages, attempts: attempts.mock.calls.length }
      }

      const legacy = await run(false)
      const current = await run(true)
      expect(legacy.stages).toEqual([1, 1, 2, 2, 3, 3])
      expect(current.stages).toEqual(legacy.stages)
      expect(current.messages).toEqual(legacy.messages)
      expect(legacy.attempts).toBe(4)
      expect(current.attempts).toBe(legacy.attempts)
      expect(legacy.idle).toMatchObject({ full: 12 * count, patches: 0, nodes: 1_200 * count })
      expect(current.idle).toMatchObject({ full: count, patches: 11 * count, nodes: 100 * count })
      expect(current.idle.bytes).toBeLessThan(legacy.idle.bytes / 6)
      expect(current.idle.surfaceReads).toBe(legacy.idle.surfaceReads)
      console.info(JSON.stringify({ count, legacy: legacy.idle, current: current.idle }))
    },
  )

  it('uses a full read after an old endpoint rejects the method, and probes again after recovery', async (context) => {
    const test = fixture(context)
    const binding = await test.bind('legacy')
    binding.projectUIPatch.mockRejectedValueOnce(new JsonRpcError(rpcError('METHOD_NOT_FOUND')))
    await test.outbound.flush('legacy')
    await poll()
    binding.append('old endpoint still delivers')
    await poll()
    expect(binding.projectUIPatch).toHaveBeenCalledTimes(1)
    expect(test.adapter.sent).toHaveLength(1)
    await test.outbound.flushSession('legacy', 'generationChanged')
    await poll()
    expect(binding.projectUIPatch).toHaveBeenCalledTimes(2)
    expect(test.adapter.sent).toHaveLength(1)
  })

  it('requires matching server evidence and repairs node revisions at the same ledger cut', async (context) => {
    const test = fixture(context)
    const binding = await test.bind('same-cut')
    binding.append('original')
    await test.outbound.flush('same-cut')
    await poll()
    expect(binding.projectUI).toHaveBeenCalledTimes(1)

    const edited = answer(binding.head.upto, 'changed at same sequence')
    binding.head.nodes[HISTORY] = edited
    binding.setPatchReply((after) => {
      const update = idlePatch(binding.head, after)
      update.patch.changes.push({ op: 'upsert', index: HISTORY, node: edited })
      return update
    })
    await poll()
    expect(test.adapter.updates.at(-1)?.msg.blocks).toEqual([
      { kind: 'text', markdown: 'changed at same sequence' },
    ])

    const ambiguous = answer(binding.head.upto, 'recovered from an incomplete cut')
    binding.head.nodes[HISTORY] = ambiguous
    binding.setPatchReply((after) => {
      const update = idlePatch(binding.head, after)
      delete update.patch.totalNodes
      return update
    })
    await poll()
    expect(test.adapter.updates.at(-1)?.msg.blocks).toEqual([
      { kind: 'text', markdown: 'recovered from an incomplete cut' },
    ])
    expect(test.adapter.sent).toHaveLength(1)
  })

  it('repairs a closed approval after a replacement and resynchronizes an expired baseline', async (context) => {
    const test = fixture(context)
    const binding = await test.bind('approval')
    const approval = {
      kind: 'approval',
      id: 'approval-card',
      seq: ++binding.head.upto,
      state: 'pending',
      summary: 'Synthetic approval',
      risk: 'always',
      options: ['allow_once', 'reject_once'],
      decisionRef: { sessionId: 'approval', id: 'decision', revision: 1 },
    } as const
    binding.head.nodes.push({ ...approval, options: [...approval.options] })
    await test.outbound.flush('approval')
    expect(test.adapter.sent[0]?.msg.blocks).toEqual([expect.objectContaining({ kind: 'approval' })])
    binding.head.nodes[HISTORY] = {
      ...approval,
      options: [...approval.options],
      state: 'decided',
      decision: { verdict: 'rejected', via: 'human', byLabel: 'Owner' },
    }
    binding.head.generation++
    binding.projectUIPatch.mockResolvedValueOnce({ kind: 'replace', timeline: binding.head })
    await poll()
    expect(test.adapter.updates[0]?.msg.blocks).toEqual([{ kind: 'text', markdown: '已拒绝 by Owner' }])
    binding.projectUIPatch
      .mockRejectedValueOnce(
        new JsonRpcError(rpcError('INTERNAL_ERROR', { code: 'UI_PROJECTION_RESYNC_REQUIRED' })),
      )
      .mockRejectedValueOnce(new ProtocolViolation('incompatible projection patch schema'))
    await poll()
    await poll()
    expect(binding.projectUI).toHaveBeenCalledTimes(4)
    expect(test.adapter.sent).toHaveLength(1)
    expect(test.adapter.updates).toHaveLength(1)
  })

  it('continues reading eligible dynamic tool cards even without a ledger change', async (context) => {
    const test = fixture(context)
    const binding = await test.bind('tool-card')
    const tool: Extract<UITimeline['nodes'][number], { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tool',
      seq: HISTORY + 1,
      toolUseId: 'synthetic-tool',
      resultSeq: HISTORY + 2,
      name: 'synthetic_tool',
      status: 'completed',
      summary: 'rendered',
    }
    binding.head.upto = HISTORY + 2
    binding.head.nodes.push(tool)
    await test.outbound.flush('tool-card')
    tool.slots = [
      {
        slot: 'tool.card.inline',
        extId: 'synthetic/card',
        requestSeq: tool.seq,
        payload: { title: 'Dynamic title', actions: [{ id: 'open', label: 'Open' }] },
      },
    ]
    await poll()
    expect(binding.projectUIPatch).not.toHaveBeenCalled()
    expect(test.adapter.sent).toHaveLength(1)
    expect(JSON.stringify(test.adapter.updates)).toContain('Dynamic title')
  })

  it('ignores a patch that settles after unbinding', async (context) => {
    const test = fixture(context)
    const binding = await test.bind('detached')
    await test.outbound.flush('detached')
    let settle: ((value: UIProjectionUpdate) => void) | undefined
    binding.projectUIPatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve
        }),
    )
    await poll()
    expect(binding.projectUIPatch).toHaveBeenCalledTimes(1)
    test.outbound.detach('detached')
    binding.append('after unbinding')
    if (!settle) throw new Error('patch request did not start')
    settle({ kind: 'replace', timeline: binding.head })
    await poll()
    expect(binding.projectUI).toHaveBeenCalledTimes(1)
    expect(binding.uiRead).toHaveBeenCalledTimes(1)
    expect(test.adapter.sent).toHaveLength(0)
  })

  it('checks route authorization before polling and keeps patch refusals fail-closed', async (context) => {
    const test = fixture(context)
    let revoked = false
    const refused = new JsonRpcError(rpcError('CAPABILITY_DENIED'))
    const binding = await test.bind('guarded', true, async () => {
      if (revoked) throw refused
    })
    await test.outbound.flush('guarded')
    binding.projectUIPatch.mockRejectedValueOnce(refused)
    binding.append('blocked until authorized')
    await poll()
    expect(test.historyRefused).toHaveBeenCalledWith('guarded', refused)
    expect(binding.projectUI).toHaveBeenCalledTimes(1)
    expect(binding.uiRead).toHaveBeenCalledTimes(1)
    revoked = true
    await poll()
    expect(test.adapter.sent).toHaveLength(0)
    expect(binding.projectUIPatch).toHaveBeenCalledTimes(1)
    expect(binding.projectUI).toHaveBeenCalledTimes(1)
    revoked = false
    await poll()
    expect(test.adapter.sent).toHaveLength(1)
    expect(binding.projectUI).toHaveBeenCalledTimes(2)
  })

  it.for([false, true])(
    'keeps paged surface recovery and partial receipts (native: %s)',
    async (native, context) => {
      const test = fixture(context, native)
      const binding = await test.bind('surfaces')
      binding.append('delivered text')
      await test.outbound.flush('surfaces')
      const record: UiSurfaceRecord = {
        surface: choiceSurface('on-second-page'),
        status: 'open',
        owner: 'agnes/intelligent-ui',
        lane: 'main',
        taskId: 'task',
        createdSeq: binding.head.upto,
        updatedSeq: binding.head.upto,
      }
      const page = { sessionId: 'surfaces', lastSeq: binding.head.upto, actions: [], surfaces: [] }
      binding.uiRead.mockImplementation(async (request) => {
        if (request?.surfaceId || request?.cursor) return { ...page, surfaces: [record] }
        return record.status === 'open' ? { ...page, nextCursor: 'next' } : page
      })
      await poll()
      expect(test.adapter.sent).toHaveLength(2)
      expect(binding.projectUI).toHaveBeenCalledTimes(1)
      expect(binding.uiRead).toHaveBeenCalledWith({ cursor: 'next' })

      record.status = 'closed'
      record.surface.revision++
      await poll()
      expect(test.adapter.updates).toHaveLength(1)
      expect(binding.projectUI).toHaveBeenCalledTimes(1)
      expect(binding.uiRead).toHaveBeenCalledWith({ surfaceId: record.surface.id })

      const id = `a${binding.head.upto}`
      const previous = test.refs.getState('surfaces', id)
      if (!previous) throw new Error('missing original receipt')
      test.refs.putProgress('surfaces', 'surfaces', id, previous.contentHash, previous.parts, false, false)
      await poll()
      expect(test.refs.getState('surfaces', id)?.complete).toBe(true)
      expect(test.adapter.sent).toHaveLength(2)
      expect(binding.projectUI).toHaveBeenCalledTimes(2)

      test.outbound.updateTarget('surfaces', { chatId: 'replacement' })
      await poll()
      expect(test.adapter.sent.map(({ target }) => target.chatId)).toEqual([
        'surfaces',
        'surfaces',
        'replacement',
      ])
      expect(test.refs.intents('surfaces', 'surfaces')).toEqual([])
    },
  )
})
