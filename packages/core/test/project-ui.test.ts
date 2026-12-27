import { randomUUID } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { Event, EventInput } from '@agnes/core-common/types'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { StorageAdapter } from '@agnes/core-ledger/log/storage'
import {
  markIncomplete,
  projectUI,
  type SlotFillRunner,
  UIProjectionCell,
} from '@agnes/core-ledger/project/ui'
import type { ApprovalVerdict, UINode } from '@agnes/protocol'
import { rpcError, validateAgainst, validateSlotPayload } from '@agnes/protocol'
import { UITimeline } from '@agnes/protocol/gen/agnes-v1'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { approvalFactsOf } from '../../core-ledger/src/project/approval-subject.js'
import { answeredDecision, pendingDecision } from '../../core-ledger/testkit/decision.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { queueProjectionRead } from '../src/step/history.js'
import type { SessionImpl } from '../src/step/session.js'
import { fakeProvider, sentFor, textTurn, toolTurn, usage } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool, shellTool } from './helpers/open-session.js'

const owned: SessionImpl[] = []
afterEach(async () => {
  for (const session of owned.splice(0)) await session.close()
})
async function open(
  over: Parameters<typeof openSession>[0] = { provider: fakeProvider([textTurn('answer')]) },
) {
  const result = await openSession(over)
  owned.push(result.session)
  return result
}
async function input(session: SessionImpl) {
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'question' }] })
  await session.acceptInput()
}
const run = (session: SessionImpl) => session.run({ until: 'turn-end', signal: new AbortController().signal })
const kind = <K extends UINode['kind']>(nodes: UINode[], target: K) =>
  nodes.filter((node): node is Extract<UINode, { kind: K }> => node.kind === target)
type ReadHistory = (
  ...args: [
    ...Parameters<SessionImpl['projectUIHistory']>,
    access: { reader: string; signal?: AbortSignal } | { reader?: string; signal: AbortSignal },
  ]
) => ReturnType<SessionImpl['projectUIHistory']>
const readHistory = (session: SessionImpl) => session.projectUIHistory.bind(session) as ReadHistory
type ReadOpening = (
  opts: Parameters<SessionImpl['projectUIOpening']>[0],
  signal: AbortSignal,
) => ReturnType<SessionImpl['projectUIOpening']>
const readOpening = (session: SessionImpl): ReadOpening => session.projectUIOpening.bind(session)
const readPatch = (session: SessionImpl) =>
  session.projectUIPatch.bind(session) as (
    ...args: [...Parameters<SessionImpl['projectUIPatch']>, signal: AbortSignal]
  ) => ReturnType<SessionImpl['projectUIPatch']>
const readPatchFallback = (session: SessionImpl) =>
  session.projectUI.bind(session) as (
    ...args: [...Parameters<SessionImpl['projectUI']>, signal: AbortSignal]
  ) => ReturnType<SessionImpl['projectUI']>
const row = (type: string, data: EventInput['data'], extra: Partial<EventInput> = {}): EventInput => ({
  type,
  data,
  actor,
  origin: 'system',
  trust: 'trusted',
  ...extra,
})
const message = (text: string) => row('user/message', { content: [{ type: 'text', text }] })

function stampedStorage() {
  const original = new MemoryStorage()
  const stamp = vi.fn<NonNullable<StorageAdapter['historyReadStamp']>>().mockResolvedValue(Symbol())
  return { storage: Object.assign(original, { historyReadStamp: stamp }), stamp }
}

async function oldCut(over: Parameters<typeof open>[0] = { provider: fakeProvider([]) }, count = 3) {
  const { storage, stamp } = stampedStorage()
  const { session } = await open({ ...over, storage })
  await session.append(Array.from({ length: count }, (_, index) => message(`message ${index + 1}`)))
  const cut = session.lastSeq
  await session.append([message('past the cut')])
  const read = storage.scan.bind(storage)
  const scan = vi.spyOn(storage, 'scan')
  return { session, storage, stamp, read, scan, cut, access: { reader: randomUUID() } }
}

it('projects empty defaults without invented generation, state or budget', async () => {
  expect(await projectUI([], { sessionKey: 'empty' })).toEqual({
    sessionId: 'empty',
    upto: 0,
    opState: null,
    pendingInputs: [],
    nodes: [],
    turns: [],
  })
  const { session } = await open()
  const before = session.lastSeq
  const timeline = await session.projectUI()
  expect(timeline).toMatchObject({
    sessionId: 'k',
    upto: before,
    opState: null,
    nodes: [],
    turns: [],
    usage: {
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      // The gauge's compaction mark sits where threshold compaction fires: window minus reserve.
      context: { tokens: 0, window: 128000, autoCompact: true, compactAt: 128000 - 16384 },
      model: { route: 'default', id: 'default', thinking: 'off' },
    },
  })
  expect(session.lastSeq).toBe(before)
  expect(await session.projectUI(0)).toMatchObject({
    sessionId: 'k',
    upto: 0,
    opState: null,
    nodes: [],
    turns: [],
    usage: { context: { tokens: 0, window: 128000, autoCompact: true, compactAt: 128000 - 16384 } },
  })
  expect(validateAgainst(UITimeline, { ...timeline, generation: 7 }).ok).toBe(true)
  const defaults = presetDefaults()
  const { session: manual } = await open({
    provider: fakeProvider([]),
    preset: { ...defaults, compaction: { ...defaults.compaction, enabled: false } },
  })
  for (const cut of [undefined, 0]) {
    const context = (await manual.projectUI(cut)).usage?.context
    expect(context).toMatchObject({ autoCompact: false })
    expect(context).not.toHaveProperty('compactAt')
  }
})

it('pages through adapter scan caps instead of silently truncating a long session', async () => {
  const { session, storage } = await open({ provider: fakeProvider([]) })
  const scan = storage.scan.bind(storage)
  const cappedScan = vi.spyOn(storage, 'scan').mockImplementation((key, query) =>
    scan(key, {
      ...query,
      limit: Math.min(query.limit ?? 500, 500),
    }),
  )
  const beforeMessages = session.lastSeq
  await session.append(
    Array.from({ length: 1001 }, (_, index) =>
      row('user/message', { content: [{ type: 'text', text: `message ${index + 1}` }] }),
    ),
  )

  const timeline = await session.projectUI()
  expect(timeline.upto).toBe(session.lastSeq)
  expect(kind(timeline.nodes, 'user')).toHaveLength(1001)
  expect(kind(timeline.nodes, 'user').at(-1)?.content).toEqual([{ type: 'text', text: 'message 1001' }])
  // Head reads come from the live cell and never touch storage, no matter how long the ledger is.
  expect(cappedScan).not.toHaveBeenCalled()
  const applied = session.d.ui.diagnostics().applied
  expect(await session.projectUI()).toEqual(timeline)
  expect(session.d.ui.diagnostics().applied).toBe(applied)
  expect(cappedScan).not.toHaveBeenCalled()

  const historicalCut = beforeMessages + 550
  const historical = await session.projectUI(historicalCut)
  expect(historical.upto).toBe(historicalCut)
  expect(kind(historical.nodes, 'user')).toHaveLength(550)
  expect(cappedScan).toHaveBeenCalledTimes(2)
})

it('opens a bounded live tail without cloning through storage and pages a stable historical cut', async () => {
  const { storage } = stampedStorage()
  const { session } = await open({ provider: fakeProvider([]), storage })
  await session.append(
    Array.from({ length: 1000 }, (_, index) =>
      row('user/message', { content: [{ type: 'text', text: `bounded ${index + 1}` }] }),
    ),
  )
  const scan = vi.spyOn(storage, 'scan')
  const opening = await session.projectUIOpening({ surface: 'tui', maxNodes: 17, maxBytes: 1024 * 1024 })

  expect(opening).toMatchObject({ hasEarlier: true, startIndex: 983, totalNodes: 1000 })
  expect(opening.timeline.upto).toBe(session.lastSeq)
  expect(opening.timeline.nodes).toHaveLength(17)
  expect(kind(opening.timeline.nodes, 'user')[0]?.content).toEqual([{ type: 'text', text: 'bounded 984' }])
  expect(kind(opening.timeline.nodes, 'user').at(-1)?.content).toEqual([
    { type: 'text', text: 'bounded 1000' },
  ])
  expect(scan).not.toHaveBeenCalled()

  const cut = opening.timeline.upto
  await session.append([row('user/message', { content: [{ type: 'text', text: 'after stable cut' }] })])
  const access = { reader: randomUUID() }
  const history = readHistory(session)
  const options = {
    surface: 'tui',
    limit: 37,
    maxBytes: 1024 * 1024,
  } as const
  const firstHistory = await history(cut, opening.startIndex, options, access)
  expect(firstHistory).toMatchObject({
    cut,
    hasEarlier: true,
    startIndex: 946,
    totalNodes: 1000,
  })
  expect(firstHistory.nodes).toHaveLength(37)
  expect(JSON.stringify(firstHistory.nodes)).not.toContain('after stable cut')
  const scannedRows = async () =>
    (await Promise.all(scan.mock.results.map((result) => result.value))).reduce(
      (total, events) => total + events.length,
      0,
    )
  expect(await scannedRows()).toBe(cut)
  const node = kind(firstHistory.nodes, 'user')[0]
  if (!node) throw new Error('user message was not projected')
  node.content[0] = { type: 'text', text: 'mutated return value' }
  expect(JSON.stringify(await history(cut, opening.startIndex, options, access))).not.toContain(
    'mutated return value',
  )

  const seen = new Set(opening.timeline.nodes.map((node) => node.id))
  let before = opening.startIndex
  while (before > 0) {
    const page = await history(cut, before, { ...options, limit: 137 }, access)
    expect(page.totalNodes).toBe(1000)
    for (const node of page.nodes) {
      expect(seen.has(node.id)).toBe(false)
      seen.add(node.id)
    }
    expect(page.startIndex).toBeLessThan(before)
    before = page.startIndex
  }
  expect(seen.size).toBe(1000)
  expect(await scannedRows()).toBe(cut)
})

it('stops historical opening after the in-flight page and recovers at the same cut', async () => {
  const { session, storage, ui } = await open({ provider: fakeProvider([]) })
  await session.append(Array.from({ length: 1001 }, (_, index) => message(`message ${index + 1}`)))
  markIncomplete(ui)
  const opts = { surface: 'tui', maxNodes: 17 } as const
  const control = new AbortController()
  const reason = new Error('opening superseded')
  const read = storage.scan.bind(storage)
  let physicalRows = 0
  vi.spyOn(storage, 'scan').mockImplementation(async (key, query) => {
    const page = await read(key, query)
    physicalRows += page.length
    control.abort(reason)
    return page
  })

  await expect(readOpening(session)(opts, AbortSignal.abort(reason))).rejects.toBe(reason)
  expect(physicalRows).toBe(0)
  const stopped = await readOpening(session)(opts, control.signal).catch((error: unknown) => error)
  expect(physicalRows).toBe(500)
  expect(stopped).toBe(reason)
  physicalRows = 0
  const resumed = await readOpening(session)(opts, new AbortController().signal)
  expect(resumed).toMatchObject({ hasEarlier: true, startIndex: 984, totalNodes: 1001 })
  expect(resumed).toEqual(await session.projectUIOpening(opts))
  expect(physicalRows).toBe(session.lastSeq * 2)
})

it.each([
  ['opening', 'abort'],
  ['opening', 'revoke'],
  ['opening', 'error'],
  ['history', 'abort'],
  ['history', 'revoke'],
  ['history', 'error'],
  ['patch', 'abort'],
  ['patch', 'revoke'],
  ['patch', 'abort and error'],
  ['patch fallback', 'abort'],
  ['patch fallback', 'revoke'],
  ['patch fallback', 'error'],
] as const)(
  'keeps a blocked %s serialized through guard %s and recovers without filling it',
  async (projection, cause) => {
    let revoke = () => {}
    const { session } = await open({
      provider: fakeProvider([]),
      onHistoryAuthorizationChanged: (notify) => {
        revoke = notify
        return () => {}
      },
    })
    await session.append([message('baseline')])
    const baseline = await session.projectUIOpening({ maxNodes: 1 })
    const control = new AbortController()
    const reason = new Error('guard interrupted')
    let enter = () => {}
    let release = () => {}
    const started = new Promise<void>((resolve) => {
      enter = resolve
    })
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    session.catchUpSummaryReceipts = async () => {
      delete session.catchUpSummaryReceipts
      enter()
      await blocked
      if (cause === 'abort and error') throw new Error('late receipt failure')
      if (cause === 'error') throw reason
    }
    const fills = vi.fn<SlotFillRunner>(async () => [])
    const opts = { surface: 'web', fills } as const
    const read = (signal: AbortSignal) => {
      const cut = baseline.timeline.upto
      if (projection === 'opening') return readOpening(session)(opts, signal)
      if (projection === 'history') return readHistory(session)(cut, 1, opts, { signal })
      if (projection === 'patch') return readPatch(session)(cut, undefined, opts, signal)
      return readPatchFallback(session)(undefined, opts, signal)
    }
    let activeSettled = false
    const first = read(control.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        activeSettled = true
      })
    await started
    const queued = new AbortController()
    queued.signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), { once: true })
    let queuedError: unknown
    const ignored = read(queued.signal).catch((error: unknown) => {
      queuedError = error
    })
    let patchReturned = false
    let patch: ReturnType<SessionImpl['projectUIPatch']> | undefined
    try {
      queued.abort(reason)
      if (cause === 'abort' || cause === 'abort and error') control.abort(reason)
      if (cause === 'revoke') revoke()
      await session.append([message('after baseline')])
      patch = session.projectUIPatch(baseline.timeline.upto).then((result) => {
        patchReturned = true
        return result
      })
      // The queued caller can stop while the active read still owns the projection lock.
      await vi.waitFor(() => expect(queuedError).toBe(reason), { timeout: 500 })
      expect(getEventListeners(queued.signal, 'abort')).toEqual([])
      expect(activeSettled).toBe(false)
      expect(patchReturned).toBe(false)
    } finally {
      release()
      await Promise.allSettled([first, ignored, patch])
    }
    if (cause === 'revoke')
      await expect(first).resolves.toEqual(
        rpcError('CAPABILITY_DENIED', { reason: 'history read authorization changed' }),
      )
    else await expect(first).resolves.toBe(reason)
    expect(getEventListeners(queued.signal, 'abort')).toEqual([])
    expect(getEventListeners(control.signal, 'abort')).toEqual([])
    expect(fills).not.toHaveBeenCalled()
    expect(await patch).toMatchObject({
      kind: 'patch',
      patch: { from: baseline.timeline.upto, upto: session.lastSeq },
    })
    await expect(readOpening(session)({ maxNodes: 1 }, new AbortController().signal)).resolves.toMatchObject({
      timeline: { upto: session.lastSeq },
      totalNodes: 2,
    })
    if (projection === 'history')
      await expect(read(new AbortController().signal)).resolves.toMatchObject({
        cut: baseline.timeline.upto,
        totalNodes: 1,
      })
  },
)

it.each(['throws', 'rejects'] as const)('stops observing cancellation when enqueue %s', async (failure) => {
  const control = new AbortController()
  const reason = new Error('history projection could not be queued')
  let checkedAfterAbort = false
  const check = () => {
    checkedAfterAbort = control.signal.aborted
    control.signal.throwIfAborted()
  }
  const enqueue = () => {
    if (failure === 'throws') throw reason
    return Promise.reject(reason)
  }

  await expect(queueProjectionRead(control.signal, check, enqueue, async () => {})).rejects.toBe(reason)
  control.abort()
  expect(checkedAfterAbort).toBe(false)
})

it.each(['opening', 'history', 'patch replacement', 'patch fallback'] as const)(
  'stops dispatching dynamic and live fills on %s abort',
  async (projection) => {
    const { session } = await open()
    await input(session)
    await run(session)
    await input(session)
    await run(session)
    const control = new AbortController()
    const reason = new Error('fill superseded')
    const triggers: string[] = []
    const fills: SlotFillRunner = async (_surface, trigger) => {
      triggers.push(trigger.kind)
      control.abort(reason)
      return []
    }
    const liveFills: SlotFillRunner = async (_surface, trigger) => {
      triggers.push(`live ${trigger.kind}`)
      return []
    }
    const opts = { surface: 'web', fills, liveFills } as const
    const cut = session.lastSeq
    if (projection === 'history') await session.append([message('past the cut')])
    const read = (signal: AbortSignal) => {
      if (projection === 'opening') return readOpening(session)(opts, signal)
      if (projection === 'history') return readHistory(session)(cut, 1, opts, { signal })
      if (projection === 'patch replacement') return readPatch(session)(0, undefined, opts, signal)
      return readPatchFallback(session)(undefined, opts, signal)
    }
    const stopped = await read(control.signal).catch((error: unknown) => error)
    expect(triggers).toEqual(['turn_end'])
    expect(stopped).toBe(reason)
    triggers.length = 0
    await read(new AbortController().signal)
    expect(triggers).toEqual(['turn_end', 'turn_end', 'tick', 'live tick'])
  },
)

it('reuses history only for the explicitly bound reader and cut', async () => {
  let authorizationChanged = () => {}
  const { session, cut, stamp, scan, access } = await oldCut({
    provider: fakeProvider([]),
    onHistoryAuthorizationChanged: (notify) => {
      authorizationChanged = notify
      return () => {}
    },
  })
  const history = readHistory(session)
  await history(session.lastSeq, 1, {}, access)
  const ordinaryOpts = { surface: 'tui' as const, ...access }
  const publicPage = await session.projectUIHistory(cut, 2, ordinaryOpts)
  expect(stamp).not.toHaveBeenCalled()
  scan.mockClear()

  expect(await history(cut, 2, {}, access)).toEqual(publicPage)
  const second = { reader: randomUUID() }
  expect(await history(cut, 2, {}, second)).toEqual(publicPage)
  expect(await history(cut, 2, {}, access)).toEqual(publicPage)
  expect(scan).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(publicPage)).not.toContain(access.reader)
  await history(cut - 1, 2, {}, access)
  expect(await history(cut, 2, {}, access)).toEqual(publicPage)
  expect(scan).toHaveBeenCalledTimes(5)
  await session.projectUIHistory(cut, 2)
  expect(scan).toHaveBeenCalledTimes(6)
  await history(cut, 2, {}, access)
  expect(scan).toHaveBeenCalledTimes(6)

  const queued = history(cut, 2, {}, access)
  authorizationChanged()
  const denial = rpcError('CAPABILITY_DENIED', { reason: 'history read authorization changed' })
  await expect(queued).rejects.toEqual(denial)
  const freshAccess = { reader: randomUUID() }
  expect(await history(cut, 2, {}, freshAccess)).toEqual(publicPage)
  expect(scan).toHaveBeenCalledTimes(7)

  const fills = vi.fn<SlotFillRunner>(async () => {
    authorizationChanged()
    return []
  })
  await expect(history(cut, 2, { surface: 'web', fills }, freshAccess)).rejects.toEqual(denial)
  expect(fills).toHaveBeenCalledTimes(1)
  expect(scan).toHaveBeenCalledTimes(7)
  expect(await history(cut, 2, {}, { reader: randomUUID() })).toEqual(publicPage)
  expect(scan).toHaveBeenCalledTimes(8)
})

it.each(['rewrite', 'delete'] as const)('re-reads a same-tail middle row after a %s', async (change) => {
  const { session, cut, stamp, read, scan, access } = await oldCut()
  const history = readHistory(session)
  const before = await history(cut, 3, {}, access)
  const head = session.lastSeq
  const target = cut - 1
  scan.mockImplementation(async (key, query) => {
    const rows = await read(key, query)
    return change === 'delete'
      ? rows.filter((event) => event.seq !== target)
      : rows.map((event) => (event.seq === target ? { ...event, data: message('rewritten').data } : event))
  })
  stamp.mockResolvedValue(Symbol())
  if (change === 'delete') {
    await expect(history(cut, 3, {}, access)).rejects.toMatchObject({
      code: 'E_STORAGE_FAULT',
      detail: { expectedSeq: target, actualSeq: cut, cut },
    })
  } else {
    const next = await history(cut, 3, {}, access)
    expect(next).not.toEqual(before)
    expect(JSON.stringify(next)).toContain('rewritten')
  }
  expect(session.lastSeq).toBe(head)
  expect(scan).toHaveBeenCalledTimes(2)
})

it('leaves the cut cold after an unavailable marker or a marker change during scanning', async () => {
  const { session, cut, stamp, scan, access } = await oldCut()
  const history = readHistory(session)
  const base = await history(cut, 3, {}, access)
  stamp.mockRejectedValueOnce(new Error('marker unavailable'))
  expect(await history(cut, 3, {}, access)).toEqual(base)
  stamp.mockResolvedValueOnce(Symbol()).mockResolvedValue(Symbol())
  expect(await history(cut, 3, {}, access)).toEqual(base)
  expect(scan).toHaveBeenCalledTimes(4)
  stamp.mockResolvedValueOnce(undefined)
  expect(await history(cut, 3, {}, access)).toEqual(base)
  expect(scan).toHaveBeenCalledTimes(5)
  expect(await history(cut, 3, {}, access)).toEqual(base)
  expect(scan).toHaveBeenCalledTimes(6)

  // While writes invalidate every page, read fresh rows without retaining a new prefix each time.
  for (let i = 0; i < 3; i++) {
    await session.append([message('still writing')])
    stamp.mockResolvedValue(Symbol())
    expect(await history(cut, 3, {}, access)).toEqual(base)
  }
  // Once the marker stays put, the next scan can populate the cache again.
  expect(await history(cut, 3, {}, access)).toEqual(base)
  expect(scan).toHaveBeenCalledTimes(10)
  expect(await history(cut, 3, {}, access)).toEqual(base)
  expect(scan).toHaveBeenCalledTimes(10)
})

it('refreshes dynamic fills and rechecks the parent without replaying fills when the stamp moves', async () => {
  const { session, cut, stamp, read, scan, access } = await oldCut()
  const history = readHistory(session)
  const payload = { text: 'original fill', level: 'info' as const }
  const scannedText = { type: 'text', text: 'message 2' }
  scan.mockImplementationOnce(async (key, query) =>
    (await read(key, query)).map((event) =>
      event.seq === cut - 1 ? { ...event, data: { content: [scannedText] } } : event,
    ),
  )
  const fills = vi.fn<SlotFillRunner>(async () => [{ slot: 'status.line', extId: 'test', payload }])
  fills.mockImplementationOnce(async () => {
    scannedText.text = 'mutated scan row'
    return [{ slot: 'status.line', extId: 'test', payload }]
  })
  const opts = { surface: 'web', fills } as const
  const base = await history(cut, 4, opts, access)
  expect(kind(base.nodes, 'slot')[0]?.fill.payload).toEqual(payload)
  payload.text = 'new fill'
  expect(kind(base.nodes, 'slot')[0]?.fill.payload).toMatchObject({ text: 'original fill' })
  const hit = await history(cut, 4, opts, access)
  expect(kind(hit.nodes, 'slot')[0]?.fill.payload).toEqual(payload)
  expect(kind(hit.nodes, 'user')).toEqual(kind(base.nodes, 'user'))
  expect(JSON.stringify(hit.nodes)).not.toContain('mutated scan row')
  expect(scan).toHaveBeenCalledTimes(1)

  fills.mockImplementationOnce(async () => {
    await session.append([message('concurrent append')])
    stamp.mockResolvedValue(Symbol())
    return [{ slot: 'status.line', extId: 'test', payload }]
  })
  expect(kind((await history(cut, 4, opts, access)).nodes, 'slot')[0]?.fill.payload).toEqual(payload)
  expect(fills).toHaveBeenCalledTimes(3)
  expect(scan).toHaveBeenCalledTimes(2)

  fills.mockImplementationOnce(async () => {
    scan.mockImplementation(async (key, query) =>
      (await read(key, query)).map((event) =>
        event.seq === cut - 1 ? { ...event, data: message('changed during fill').data } : event,
      ),
    )
    stamp.mockResolvedValue(Symbol())
    return []
  })
  await expect(history(cut, 3, opts, access)).rejects.toMatchObject({ code: 'E_STORAGE_FAULT' })
  expect(fills).toHaveBeenCalledTimes(4)
  expect(scan).toHaveBeenCalledTimes(4)
  expect(JSON.stringify(await history(cut, 3, {}, access))).toContain('changed during fill')
})

it('refuses to publish an already filled page if its one recheck crosses a second write', async () => {
  const { session, cut, stamp, read, scan, access } = await oldCut()
  const history = readHistory(session)
  await history(cut, 3, {}, access)
  const fills = vi.fn<SlotFillRunner>(async () => {
    stamp.mockResolvedValue(Symbol())
    scan.mockImplementationOnce(async (key, query) => {
      const events = await read(key, query)
      stamp.mockResolvedValue(Symbol())
      return events
    })
    return []
  })
  await expect(history(cut, 3, { surface: 'web', fills }, access)).rejects.toMatchObject({
    code: 'E_STORAGE_FAULT',
  })
  expect(fills).toHaveBeenCalledTimes(1)
  expect(scan).toHaveBeenCalledTimes(2)
  expect(await history(cut, 3, {}, access)).toEqual(await session.projectUIHistory(cut, 3))
  expect(scan).toHaveBeenCalledTimes(4)
})

it('skips an inherited prefix even when the provider offers a stamp', async () => {
  const { session, storage, cut, stamp } = await oldCut()
  await storage.createChild(session.key, cut, 'inherited')
  const { session: child, log } = await open({ key: 'inherited', storage, provider: fakeProvider([]) })
  await child.append([message('own')])
  await log.fullVerified()
  const history = readHistory(child)
  expect(await history(cut, 3, {}, { reader: randomUUID() })).toEqual(await child.projectUIHistory(cut, 3))
  expect(stamp).not.toHaveBeenCalled()
})

it.each(['with reader', 'without reader', 'patch replacement', 'patch fallback'] as const)(
  'stops parent scans on cancellation %s',
  async (mode) => {
    const { session, cut, stamp, read, scan, access } = await oldCut(undefined, 550)
    const project = (signal: AbortSignal) => {
      if (mode === 'patch replacement') return readPatch(session)(0, cut, {}, signal)
      if (mode === 'patch fallback') return readPatchFallback(session)(cut, {}, signal)
      const reader = mode === 'with reader' ? access : {}
      return readHistory(session)(cut, 2, {}, { ...reader, signal })
    }
    const cancelled = new Error('request cancelled')

    await expect(project(AbortSignal.abort(cancelled))).rejects.toBe(cancelled)
    expect(stamp).not.toHaveBeenCalled()
    expect(scan).not.toHaveBeenCalled()

    const paging = new AbortController()
    scan.mockImplementationOnce(async (key, query) => {
      const rows = await read(key, query)
      paging.abort(cancelled)
      return rows
    })
    await expect(project(paging.signal)).rejects.toBe(cancelled)
    expect(scan).toHaveBeenCalledTimes(1)
    expect(await scan.mock.results[0]?.value).toHaveLength(500)
    const base = await project(new AbortController().signal)
    expect(scan).toHaveBeenCalledTimes(3)
    if (mode !== 'with reader') expect(stamp).not.toHaveBeenCalled()
    const ordinary =
      mode === 'patch replacement'
        ? await session.projectUIPatch(0, cut)
        : mode === 'patch fallback'
          ? await session.projectUI(cut)
          : await session.projectUIHistory(cut, 2)
    expect(base).toEqual(ordinary)
  },
)

it.each([
  ['hit', 0, 0],
  ['different reader', 2, 0],
  ['signal only', 1, 0],
  ['patch', 1, 0],
  ['patch fallback', 1, 0],
  ['stale stamp', 1, 2],
  ['stamp moves during fill', 1, 2],
] as const)(
  'does not commit cancelled cache work on the %s path',
  async (path, interruptedScans, retryScans) => {
    const { session, cut, stamp, read, scan, access } = await oldCut(undefined, 550)
    const history = readHistory(session)
    const base = await history(cut, 2, {}, access)
    scan.mockClear()
    stamp.mockClear()
    const publishing = new AbortController()
    const cancelled = new Error('history request cancelled')
    const fills: SlotFillRunner = async () => {
      if (path === 'hit' || path === 'different reader') publishing.abort(cancelled)
      if (path === 'stamp moves during fill') stamp.mockResolvedValue(Symbol())
      return []
    }
    if (path !== 'hit' && path !== 'different reader') {
      scan.mockImplementationOnce(async (key, query) => {
        const rows = await read(key, query)
        publishing.abort(cancelled)
        return rows
      })
      if (path === 'stale stamp') stamp.mockResolvedValue(Symbol())
    }
    const { signal } = publishing
    const readAccess =
      path === 'signal only'
        ? { signal }
        : { reader: path === 'different reader' ? randomUUID() : access.reader, signal }
    const opts = { surface: 'tui', fills } as const
    const pending =
      path === 'patch'
        ? readPatch(session)(0, cut, opts, signal)
        : path === 'patch fallback'
          ? readPatchFallback(session)(cut, opts, signal)
          : history(cut, 2, opts, readAccess)
    await expect(pending).rejects.toBe(cancelled)
    expect(scan).toHaveBeenCalledTimes(interruptedScans)
    if (path === 'patch' || path === 'patch fallback') expect(stamp).not.toHaveBeenCalled()
    if (path === 'signal only') expect(stamp).not.toHaveBeenCalled()
    scan.mockClear()
    expect(await history(cut, 2, {}, access)).toEqual(base)
    expect(scan).toHaveBeenCalledTimes(retryScans)
  },
)

it('stops head history inline fills without scanning or sampling the cache', async () => {
  const { session, scan, stamp } = await oldCut({
    provider: fakeProvider([
      toolTurn('read', { path: 'a' }),
      textTurn('first'),
      toolTurn('read', { path: 'b' }),
      textTurn('second'),
    ]),
  })
  await input(session)
  await run(session)
  await input(session)
  await run(session)
  const cut = session.lastSeq
  const control = new AbortController()
  const reason = new Error('head history cancelled')
  const inlineFills = vi.fn<SlotFillRunner>(async () => {
    control.abort(reason)
    return []
  })
  scan.mockClear()
  const baseline = await session.projectUIOpening({ maxNodes: 1 })
  const before = baseline.totalNodes
  const opts = { surface: 'web', inlineFills } as const
  await expect(readHistory(session)(cut, before, opts, { signal: control.signal })).rejects.toBe(reason)
  expect(inlineFills).toHaveBeenCalledOnce()
  expect(scan).not.toHaveBeenCalled()
  expect(stamp).not.toHaveBeenCalled()
  await expect(
    readHistory(session)(cut, before, opts, { signal: new AbortController().signal }),
  ).resolves.toEqual(await session.projectUIHistory(cut, before, opts))
})

it('releases idle history cuts across sessions and discards a cut during close and reopen', async () => {
  const first = await oldCut()
  const second = await oldCut()
  const history = readHistory(first.session)
  const otherHistory = readHistory(second.session)
  const base = await first.session.projectUIHistory(first.cut, 3)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await history(first.cut, 3, {}, first.access)
    await otherHistory(second.cut, 3, {}, second.access)
    expect(vi.getTimerCount()).toBe(2)

    let reached = () => {}
    const sampling = new Promise<void>((resolve) => {
      reached = resolve
    })
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    first.stamp.mockImplementationOnce(async () => {
      reached()
      await held
      return undefined
    })
    const pending = history(first.cut, 3, {}, first.access)
    await sampling
    await first.session.close()
    expect(vi.getTimerCount()).toBe(1)
    release()
    await expect(pending).rejects.toMatchObject({ code: 'E_CLOSED' })
    vi.advanceTimersByTime(10_001)
    expect(vi.getTimerCount()).toBe(0)
    await otherHistory(second.cut, 3, {}, second.access)
    expect(second.scan).toHaveBeenCalledTimes(2)
    await second.session.close()
  } finally {
    vi.useRealTimers()
  }
  const reopened = await open({ storage: first.storage, provider: fakeProvider([]), writerRunId: 'new' })
  await reopened.log.fullVerified()
  first.scan.mockClear()
  expect(await readHistory(reopened.session)(first.cut, 3, {}, first.access)).toEqual(base)
  expect(first.scan).toHaveBeenCalledTimes(1)
})

it.each([
  { count: 1, data: { padding: 'x'.repeat(9 * 1024 * 1024) }, case: 'one oversized row' },
  { count: 52, data: { padding: 'x'.repeat(160 * 1024) }, case: 'a prefix above the aggregate limit' },
  { count: 1, data: { value: -0 }, case: 'a value changed by JSON encoding' },
])('projects $case through the scan path', async ({ count, data }) => {
  const { storage } = stampedStorage()
  const { session } = await open({ storage, provider: fakeProvider([]) })
  await session.append(Array.from({ length: count }, () => row('x/test/padding', data, { ignorable: true })))
  await session.append([message('within the old cut')])
  const cut = session.lastSeq
  await session.append([message('past the cut')])
  const scan = vi.spyOn(storage, 'scan')
  const access = { reader: randomUUID() }
  const history = readHistory(session)
  const page = await history(cut, 1, {}, access)
  expect(JSON.stringify(page)).toContain('within the old cut')
  expect(await history(cut, 1, {}, access)).toEqual(page)
  expect(scan).toHaveBeenCalledTimes(2)
})

it('honors the opening byte budget at node boundaries and reports global patch coordinates', async () => {
  const { session } = await open({ provider: fakeProvider([]) })
  await session.append(
    Array.from({ length: 20 }, (_, index) =>
      row('user/message', { content: [{ type: 'text', text: `${index}:${'x'.repeat(400)}` }] }),
    ),
  )
  const opening = await session.projectUIOpening({ maxNodes: 20, maxBytes: 1_200 })
  expect(opening.timeline.nodes.length).toBeGreaterThan(0)
  expect(opening.timeline.nodes.length).toBeLessThan(20)
  expect(new TextEncoder().encode(JSON.stringify(opening.timeline.nodes)).byteLength).toBeLessThanOrEqual(
    1_200,
  )

  await session.append([row('user/message', { content: [{ type: 'text', text: 'new tail' }] })])
  const update = await session.projectUIPatch(opening.timeline.upto)
  expect(update).toMatchObject({ kind: 'patch', patch: { totalNodes: 21 } })
})

it('keeps a ten-thousand-node opening snapshot at the frozen default tail size', async () => {
  const { storage, stamp } = stampedStorage()
  const { session } = await open({ storage, provider: fakeProvider([]) })
  await session.append(
    Array.from({ length: 10_000 }, (_, index) =>
      row('user/message', { content: [{ type: 'text', text: `ten-k ${index + 1}` }] }),
    ),
  )
  const scan = vi.spyOn(storage, 'scan')
  const opening = await session.projectUIOpening({ surface: 'tui' })
  expect(opening).toMatchObject({ hasEarlier: true, startIndex: 9_800, totalNodes: 10_000 })
  expect(opening.timeline.nodes).toHaveLength(200)
  expect(JSON.stringify(opening.timeline.nodes.at(-1))).toContain('ten-k 10000')
  expect(new TextEncoder().encode(JSON.stringify(opening.timeline)).byteLength).toBeLessThan(256 * 1024)
  expect(scan).not.toHaveBeenCalled()
  await session.append([message('past the row limit')])
  const history = await readHistory(session)(opening.timeline.upto, 1, {}, { reader: randomUUID() })
  expect(history.totalNodes).toBe(10_000)
  expect(stamp).not.toHaveBeenCalled()
})

it.each(['tui', 'web'] as const)('projects permission-only changes for %s subscribers', async (surface) => {
  const { session, log } = await open({ provider: fakeProvider([]) })
  const baseline = await session.projectUIOpening({ surface })
  expect(baseline.timeline.yolo).toBe(false)
  let after = baseline.timeline.upto
  let notified: ReturnType<SessionImpl['projectUIPatch']> | undefined
  const dispose = log.observeCommitted(['x/core/yolo-switch'], () => {
    notified = session.projectUIPatch(after, undefined, { surface })
  })
  try {
    for (const enabled of [true, false]) {
      const seq = await session.setYolo(enabled, actor)
      expect(notified).toBeDefined()
      expect(await notified).toMatchObject({
        kind: 'patch',
        patch: { from: after, upto: seq, yolo: enabled, changes: [], turnChanges: [] },
      })
      expect((await session.projectUIOpening({ surface })).timeline.yolo).toBe(enabled)
      expect((await session.projectUI(undefined, { surface })).yolo).toBe(enabled)
      expect(
        await session.projectUIPatch(baseline.timeline.upto, baseline.timeline.upto, { surface }),
      ).toMatchObject({
        kind: 'replace',
        timeline: { upto: baseline.timeline.upto, yolo: enabled },
      })
      after = seq
    }
  } finally {
    dispose()
  }
})

it('applies each committed event once and serves a head patch from the bounded cell journal', async () => {
  const { session, storage } = await open({ provider: fakeProvider([]) })
  const baseline = await session.projectUI()
  const scan = vi.spyOn(storage, 'scan')
  const before = session.d.ui.diagnostics().applied
  await session.append([row('user/message', { content: [{ type: 'text', text: 'increment' }] })])
  expect(session.d.ui.diagnostics().applied).toBe(before + 1)

  const update = await session.projectUIPatch(baseline.upto)
  expect(update).toMatchObject({
    kind: 'patch',
    patch: {
      from: baseline.upto,
      upto: session.lastSeq,
      changes: [{ op: 'upsert', index: 0, node: { kind: 'user' } }],
    },
  })
  expect(scan).not.toHaveBeenCalled()
  expect(session.d.ui.diagnostics().applied).toBe(before + 1)
})

it('falls back to an authoritative historical replacement when append races past the requested cut', async () => {
  const { session, storage } = await open({ provider: fakeProvider([]) })
  const baseline = await session.projectUI()
  await session.append([row('user/message', { content: [{ type: 'text', text: 'at cut' }] })])
  const requestedCut = session.lastSeq
  await session.append([row('user/message', { content: [{ type: 'text', text: 'after cut' }] })])
  const scan = vi.spyOn(storage, 'scan')

  const update = await session.projectUIPatch(baseline.upto, requestedCut)
  expect(update.kind).toBe('replace')
  if (update.kind !== 'replace') throw new Error('expected historical replacement')
  expect(update.timeline.upto).toBe(requestedCut)
  expect(JSON.stringify(update.timeline.nodes)).toContain('at cut')
  expect(JSON.stringify(update.timeline.nodes)).not.toContain('after cut')
  expect(scan).toHaveBeenCalledTimes(1)
})

it.each([
  ['web', 'journal patch'],
  ['tui', 'journal patch'],
  ['web', 'stale baseline'],
  ['tui', 'stale baseline'],
  ['web', 'explicit replacement'],
  ['web', 'patch fallback'],
] as const)('keeps a coherent %s %s when a live fill advances the head', async (surface, projection) => {
  const { session } = await open({ provider: fakeProvider([]) })
  const after = session.lastSeq
  await session.append([message('first')])
  const cut = session.lastSeq
  if (projection === 'stale baseline') session.d.ui.sealReplay()
  const signal = new AbortController().signal
  const timeline = await session.projectUI(cut, { surface, liveFills: async () => [] })
  const liveFills = vi.fn<SlotFillRunner>(async () => {
    if (session.lastSeq === cut) await session.append([message('during fill')])
    return []
  })
  const opts = {
    surface,
    liveFills,
    ...(projection === 'explicit replacement' ? { fills: async () => [] } : {}),
  }
  const result =
    projection === 'patch fallback'
      ? { kind: 'replace', timeline: await readPatchFallback(session)(undefined, opts, signal) }
      : await readPatch(session)(after, undefined, opts, signal)
  expect(liveFills).toHaveBeenCalledTimes(1)
  expect(session.lastSeq).toBeGreaterThan(cut)
  if (projection === 'journal patch') {
    expect(result).toMatchObject({
      kind: 'patch',
      patch: { from: after, upto: cut, totalNodes: 1, opState: timeline.opState },
    })
  } else expect(result).toEqual({ kind: 'replace', timeline })
  await expect(readPatch(session)(cut, undefined, { surface }, signal)).resolves.toMatchObject({
    kind: 'patch',
    patch: { from: cut, upto: session.lastSeq, totalNodes: 2 },
  })
})

it('bounds the change journal and rejects gaps instead of publishing a plausible delta', async () => {
  const { session } = await open({ provider: fakeProvider([]) })
  await session.append(
    Array.from({ length: 3 }, (_, index) =>
      row('user/message', { content: [{ type: 'text', text: `row ${index + 1}` }] }),
    ),
  )
  const events = await session.scan({ fromSeq: 1, toSeq: session.lastSeq })
  const cell = new UIProjectionCell('k', 'main', { maxEvents: 2, maxBytes: 1024 * 1024 })
  cell.apply(events.slice(0, 1))
  cell.sealReplay()
  cell.apply(events.slice(1))

  expect(cell.diagnostics()).toMatchObject({ floor: events.at(-3)?.seq, entries: 2 })
  expect(cell.journalPatch(events[0]?.seq ?? 0)).toBeNull()
  expect(cell.journalPatch(events.at(-3)?.seq ?? 0)).toMatchObject({
    from: events.at(-3)?.seq,
    upto: events.at(-1)?.seq,
  })
  await expect(cell.view()).resolves.toEqual(await projectUI(events, { sessionKey: 'k' }))

  const gap = { ...events.at(-1), seq: (events.at(-1)?.seq ?? 0) + 2 } as Event
  expect(() => cell.apply([gap])).toThrowError(/non-contiguous ledger/)
})

it('projects a completed real turn once, with original user content, cost and historical state', async () => {
  const { session } = await open()
  await input(session)
  const accepted = session.lastSeq
  expect((await session.projectUI()).opState).toMatchObject({ turn: 1, step: 0, phase: 'checkpoint' })
  await run(session)
  const timeline = await session.projectUI()
  expect(kind(timeline.nodes, 'user')[0]?.content).toEqual([{ type: 'text', text: 'question' }])
  expect(kind(timeline.nodes, 'assistant')).toHaveLength(1)
  expect(kind(timeline.nodes, 'assistant')[0]).toMatchObject({ text: 'answer', streaming: false })
  expect(kind(timeline.nodes, 'cost')[0]).toMatchObject({ credits: 1, source: 'estimated' })
  expect(timeline.opState).toBeNull()
  const historical = await session.projectUI(accepted)
  // A past cut has no program counter of its own, only the open turn it falls inside.
  expect(historical.opState).toMatchObject({ turn: 1, step: 0, phase: 'running' })
  expect(historical.nodes.map((node) => node.kind)).toEqual(['user'])
  expect(historical.upto).toBe(accepted)
  expect(validateAgainst(UITimeline, { ...timeline, generation: 2 }).ok).toBe(true)
})

it('groups approval continuation into one lane-isolated turn with measured cost and final cutoff', async () => {
  let seq = 0
  const event = (type: string, data: Event['data'], extra: Partial<Event> = {}): Event => {
    seq += 1
    return {
      seq,
      ts: new Date(Date.UTC(2026, 8, 13, 0, 0, seq)).toISOString(),
      id: `01K0000000000000000000${String(seq).padStart(4, '0')}`,
      type,
      data,
      actor,
      origin: 'system',
      trust: 'trusted',
      ...extra,
    }
  }
  const events = [
    event('user/message', { content: [{ type: 'text', text: 'do it' }] }),
    event('turn/start', { turn: 1, trigger: 'prompt' }),
    event('tool/call', { toolUseId: 'tool-1', name: 'shell', args: {}, ordinal: 0 }),
    event('decision/state', pendingDecision('approval-1', { operationId: 'tool-1' }), {
      register: 'decision/state',
    }),
    event('turn/end', {
      reason: 'parked',
      lastAssistantSeq: null,
      error: { code: 'APPROVAL_PENDING', message: 'Waiting for approval' },
    }),
    event('turn/start', { turn: 1, trigger: 'prompt' }, { lane: 'side' }),
    event('decision/state', answeredDecision(pendingDecision('approval-1', { operationId: 'tool-1' }), 7), {
      register: 'decision/state',
    }),
    event('turn/start', {
      turn: 2,
      trigger: 'approval-resume',
      continues: { turn: 1, step: 1, toolUseId: 'tool-1', requestId: 'approval-1' },
    }),
    event('tool/result', {
      toolUseId: 'tool-1',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      enforcement: { level: 'full', scope: ['process'] },
      authz: { decisionId: 'd1' },
    }),
    event('request/header', { model: 'model-a' }),
    event('assistant/message', {
      content: [{ type: 'text', text: 'done' }],
      stopReason: 'end_turn',
    }),
    event('cost/ledger', {
      purpose: 'inference',
      effectId: 'inference-1',
      tokens: { input: 10, output: 2, cacheRead: 1, cacheWrite: 0, reasoning: 3 },
      credits: 1.5,
      creditSource: 'gateway',
      billing: { usdMicros: 25, source: 'gateway', subscription: true },
      model: 'model-a',
      timing: { ttftMs: 4, durationMs: 20 },
    }),
    event('turn/end', { reason: 'completed', lastAssistantSeq: 11 }),
  ]

  const timeline = await projectUI(events, { sessionKey: 'approval-chain', lane: 'main' })
  const cell = new UIProjectionCell('approval-chain')
  const pageOptions = { maxNodes: 100, maxBytes: 1024 * 1024 }
  for (const [start, end] of [
    [0, 1],
    [1, 5],
    [5, 7],
    [7, 8],
    [8, events.length],
  ] as const) {
    cell.apply(events.slice(start, end))
    const replayed = await projectUI(events.slice(0, end), { sessionKey: 'approval-chain' })
    expect((await cell.opening(pageOptions)).timeline).toEqual(replayed)
    expect(cell.history(cell.upto, replayed.nodes.length, 0, pageOptions.maxBytes).turns).toEqual([])
    expect(cell.history(cell.upto, replayed.nodes.length, 100, pageOptions.maxBytes).turns).toEqual(
      replayed.turns.filter((turn) => turn.nodeIds.length > 0),
    )
  }
  expect(kind(timeline.nodes, 'approval')[0]?.options).toEqual(['allow_once', 'allow_always', 'reject_once'])
  // The node keeps the position it first appeared at; `decidedSeq` is where it ended, after the turn
  // had already parked, and a node that has not ended carries none.
  expect(kind(timeline.nodes, 'approval')[0]).toMatchObject({ seq: 4, state: 'decided', decidedSeq: 7 })
  const parked = await projectUI(events.slice(0, 5), { sessionKey: 'approval-chain', lane: 'main' })
  expect(kind(parked.nodes, 'approval')[0]).toMatchObject({ seq: 4, state: 'pending' })
  expect(kind(parked.nodes, 'approval')[0]).not.toHaveProperty('decidedSeq')
  const expiredRow = (rowSeq: number, revision: number) =>
    ({
      ...events[6]!,
      seq: rowSeq,
      data: {
        ...pendingDecision('approval-1', { operationId: 'tool-1' }),
        revision,
        result: { reason: 'expired', at: '2026-09-13T00:10:00.000Z', code: 'deadline' },
      },
    }) as Event
  const expired = await projectUI([...events.slice(0, 5), expiredRow(6, 2)], {
    sessionKey: 'approval-chain',
    lane: 'main',
  })
  expect(kind(expired.nodes, 'approval')[0]).toMatchObject({ seq: 4, state: 'expired', decidedSeq: 6 })
  expect(timeline.turns).toHaveLength(1)
  expect(timeline.turns?.[0]?.error).toBeUndefined()
  expect(timeline.turns[0]).toMatchObject({
    id: 'turn:1',
    turn: 1,
    startSeq: 2,
    endSeq: 13,
    status: 'completed',
    reason: 'completed',
    finalModel: 'model-a',
    inherited: false,
    forkable: true,
    usage: {
      totals: { input: 10, output: 2, cacheRead: 1, cacheWrite: 0, reasoning: 3 },
      cost: { usdMicros: 25, source: 'gateway', subscription: true },
      credits: { amount: 1.5, source: 'gateway', complete: true },
      reasoningComplete: true,
      billingComplete: true,
    },
  })
})

it('marks a full-access allow as ended at its own position', async () => {
  let seq = 0
  const event = (type: string, data: Event['data']): Event => ({
    seq: ++seq,
    ts: new Date(Date.UTC(2026, 8, 13, 2, 0, seq)).toISOString(),
    id: `01K0000000000000000002${String(seq).padStart(4, '0')}`,
    type,
    data,
    actor,
    origin: 'system',
    trust: 'trusted',
  })
  const timeline = await projectUI(
    [
      event('user/message', { content: [{ type: 'text', text: 'go' }] }),
      event('turn/start', { turn: 1, trigger: 'prompt' }),
      event('tool/call', { toolUseId: 'tool-1', name: 'shell', args: {}, ordinal: 0 }),
      event('x/core/permission-auto-allowed', {
        requestId: 'r1',
        toolUseId: 'tool-1',
        summary: 'run it',
        reason: 'full-access',
        answeredBy: actor,
      }),
    ],
    { sessionKey: 'auto-allow' },
  )
  expect(kind(timeline.nodes, 'approval')[0]).toMatchObject({
    seq: 4,
    state: 'decided',
    decidedSeq: 4,
    decision: { via: 'full-access' },
  })
})

it('assigns a committed follow-up to the next visible turn while steering stays in the active turn', async () => {
  let seq = 0
  const event = (type: string, data: Event['data']): Event => ({
    seq: ++seq,
    ts: new Date(Date.UTC(2026, 8, 13, 1, 0, seq)).toISOString(),
    id: `01K0000000000000000001${String(seq).padStart(4, '0')}`,
    type,
    data,
    actor,
    origin: 'system',
    trust: 'trusted',
  })
  const events = [
    event('user/message', { content: [{ type: 'text', text: 'first' }] }),
    event('turn/start', { turn: 1, trigger: 'prompt' }),
    event('user/message', { content: [{ type: 'text', text: 'steer current' }] }),
    event('assistant/message', { content: [{ type: 'text', text: 'first answer' }], stopReason: 'end_turn' }),
    event('turn/end', { reason: 'completed', lastAssistantSeq: 4 }),
    event('user/message', { content: [{ type: 'text', text: 'queued follow-up' }] }),
    event('turn/start', { turn: 2, trigger: 'follow_up' }),
    event('assistant/message', {
      content: [{ type: 'text', text: 'second answer' }],
      stopReason: 'end_turn',
    }),
    event('turn/end', { reason: 'completed', lastAssistantSeq: 8 }),
  ]

  const timeline = await projectUI(events, { sessionKey: 'follow-up-ownership', lane: 'main' })
  expect(timeline.turns).toHaveLength(2)
  expect(timeline.turns[0]?.nodeIds).toHaveLength(3)
  expect(timeline.turns[1]?.nodeIds).toHaveLength(2)
  const owner = new Map(timeline.turns.flatMap((turn) => turn.nodeIds.map((id) => [id, turn.id])))
  const steer = timeline.nodes.find(
    (node) => node.kind === 'user' && JSON.stringify(node).includes('steer current'),
  )
  const queued = timeline.nodes.find(
    (node) => node.kind === 'user' && JSON.stringify(node).includes('queued follow-up'),
  )
  expect(steer && owner.get(steer.id)).toBe('turn:1')
  expect(queued && owner.get(queued.id)).toBe('turn:2')
})

it('shows a live partial stream and finalizes it without duplicate assistant content', async () => {
  let release = () => {}
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  const provider = fakeProvider([])
  provider.infer = async function* (req) {
    yield sentFor(req)
    yield { type: 'text_delta', delta: 'partial' }
    yield { type: 'thinking_delta', delta: 'reason' }
    await paused
    yield usage()
    yield { type: 'done', reason: 'stop' }
  }
  const { session } = await open({ provider })
  const seen: string[] = []
  session.onPreview((p) => seen.push(`${p.stream}:${p.delta}`))
  await input(session)
  const pending = session.runInference()
  // Wait for the stream's committed start marker, not a wall-clock guess about provider startup.
  for (let n = 0; n < 100; n++) {
    if ((await session.scan({ type: 'assistant/output', toSeq: session.lastSeq })).length) break
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  let streamingId: string | undefined
  try {
    const timeline = await session.projectUI()
    // The node exists while streaming, but its text lives only in the previews a viewer merges in.
    const [streaming] = kind(timeline.nodes, 'assistant')
    streamingId = streaming?.id
    expect(streaming).toMatchObject({ text: '', streaming: true })
    expect(typeof streaming?.effectId).toBe('string')
    expect(seen).toContain('text:partial')
  } finally {
    release()
    await pending
  }
  const after = await session.projectUI()
  const [settled] = await session.scan({ type: 'assistant/message', toSeq: session.lastSeq })
  expect(kind(after.nodes, 'assistant')).toHaveLength(1)
  expect(kind(after.nodes, 'assistant')[0]).toMatchObject({
    id: streamingId,
    seq: settled?.seq,
    text: 'partial',
    thinking: 'reason',
    streaming: false,
  })
})

it('flushes a short first delta immediately and later short deltas while the provider is paused', async () => {
  let releaseFirst = () => {}
  let releaseSecond = () => {}
  const firstPause = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const secondPause = new Promise<void>((resolve) => {
    releaseSecond = resolve
  })
  const provider = fakeProvider([])
  provider.infer = async function* (req) {
    yield sentFor(req)
    yield { type: 'text_delta', delta: '先检查工作目录。' }
    await firstPause
    yield { type: 'text_delta', delta: '再执行受控命令。' }
    await secondPause
    yield usage()
    yield { type: 'done', reason: 'stop' }
  }
  const { session } = await open({ provider })
  const seen: string[] = []
  session.onPreview((p) => seen.push(p.delta))
  await input(session)
  const pending = session.runInference()
  const waitForPreviews = async (count: number): Promise<void> => {
    for (let n = 0; n < 100; n++) {
      if (seen.length >= count) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`timed out waiting for ${count} previews`)
  }

  try {
    await waitForPreviews(1)
    expect(seen).toEqual(['先检查工作目录。'])
    expect(kind((await session.projectUI()).nodes, 'assistant')[0]).toMatchObject({ streaming: true })

    releaseFirst()
    await waitForPreviews(2)
    expect(seen).toEqual(['先检查工作目录。', '再执行受控命令。'])
  } finally {
    releaseFirst()
    releaseSecond()
    await pending
  }

  const after = await session.projectUI()
  expect(kind(after.nodes, 'assistant')).toHaveLength(1)
  expect(kind(after.nodes, 'assistant')[0]).toMatchObject({
    text: '先检查工作目录。再执行受控命令。',
    streaming: false,
  })
})

it.each([false, true])(
  'wakes a paused provider when a bounded stream flush fails (receipt failure: %s)',
  async (failReceipt) => {
    let release = () => {}
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    const provider = fakeProvider([])
    provider.infer = async function* (req) {
      yield sentFor(req)
      yield { type: 'text_delta', delta: 'first' }
      yield { type: 'text_delta', delta: 'second' }
      // Deliberately ignore the inference signal. The flush failure must still settle the owner.
      await paused
      yield usage()
      yield { type: 'done', reason: 'stop' }
    }
    // Each clock read is ten seconds on, so the flush that follows the start writes a count row.
    let now = 1_757_203_200_000
    const { session, storage } = await open({ provider, clock: () => (now += 10_000) })
    const commit = storage.commit.bind(storage)
    let outputAppends = 0
    vi.spyOn(storage, 'commit').mockImplementation(async (key, tx) => {
      if (failReceipt && tx.events.some((event) => event.type === 'cost/ledger'))
        throw new Error('receipt disk unavailable')
      if (tx.events.some((event) => event.type === 'assistant/output')) {
        outputAppends += 1
        if (outputAppends === 2) throw new Error('output disk unavailable')
      }
      return commit(key, tx)
    })
    await input(session)
    const pending = session.runInference()
    try {
      await expect(pending).rejects.toThrow('output disk unavailable')
    } finally {
      release()
    }
    expect(outputAppends).toBe(2)
  },
)

it('settles an inference whose provider ignores cancellation while waiting for its next event', async () => {
  let release = () => {}
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  const provider = fakeProvider([])
  provider.infer = async function* (req) {
    yield sentFor(req)
    yield { type: 'text_delta', delta: 'visible before cancellation' }
    // The iterator intentionally ignores the signal until its external wait ends.
    await paused
    yield usage()
    yield { type: 'done', reason: 'stop' }
  }
  const { session } = await open({ provider })
  await input(session)
  const pending = session.runInference()
  for (let n = 0; n < 100; n++) {
    if ((await session.scan({ type: 'assistant/output', toSeq: session.lastSeq })).length) break
    await new Promise((resolve) => setImmediate(resolve))
  }
  try {
    await session.abort()
    await expect(pending).resolves.toMatchObject({ phase: 'failure_drain' })
  } finally {
    release()
  }
})

it('tool cards follow planned, running and result states at the requested sequence', async () => {
  let release = () => {}
  let started = () => {}
  const running = new Promise<void>((resolve) => {
    started = resolve
  })
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const registry = new ToolRegistry()
  registry.add(
    readTool(async () => {
      started()
      await pending
      return { content: [{ type: 'text', text: 'file' }] }
    }),
    { source: 'test', trust: 'builtin' },
  )
  const { session } = await open({
    provider: fakeProvider([toolTurn('read', { path: 'a' }), textTurn('done')]),
    registry,
  })
  await input(session)
  await session.runInference()
  const planned = session.lastSeq
  expect(kind((await session.projectUI()).nodes, 'tool')[0]?.status).toBe('planned')
  await session.append([row('user/message', { content: [{ type: 'text', text: 'stable-cut-tail-marker' }] })])
  const historicalCut = session.lastSeq
  const opening = await session.projectUIOpening({ maxNodes: 1, maxBytes: 1024 * 1024 })
  expect(opening.timeline.nodes).toHaveLength(1)
  expect(opening.hasEarlier).toBe(true)
  const phase = session.runToolsPhase()
  await running
  try {
    expect(kind((await session.projectUI()).nodes, 'tool')[0]?.status).toBe('running')
    const active = kind((await session.projectUI()).nodes, 'tool')[0]
    if (!active) throw new Error('running tool was not projected')
    const beforeCard = session.lastSeq
    await session.append([
      row('x/test/question-opened', { toolUseId: active.toolUseId }, { ignorable: true }),
    ])
    const inlineFills: SlotFillRunner = async (_surface, trigger) =>
      trigger.kind === 'tool_call'
        ? [{ slot: 'tool.card.inline', extId: 'test', payload: { title: 'Waiting for answer' } }]
        : []
    expect(
      kind((await session.projectUI(undefined, { surface: 'web', inlineFills })).nodes, 'tool')[0]?.slots?.[0]
        ?.payload,
    ).toEqual({ title: 'Waiting for answer' })
    const update = await session.projectUIPatch(beforeCard, undefined, { surface: 'web', inlineFills })
    expect(update.kind).toBe('patch')
    if (update.kind === 'patch')
      expect(
        update.patch.changes.some(
          (change) =>
            change.op === 'upsert' &&
            change.node.kind === 'tool' &&
            JSON.stringify(change.node.slots?.[0]?.payload) ===
              JSON.stringify({ title: 'Waiting for answer' }),
        ),
      ).toBe(true)
  } finally {
    release()
    await phase
  }
  await run(session)
  const resultSeq = (await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))[0]?.seq
  expect(kind((await session.projectUI()).nodes, 'tool')[0]).toMatchObject({
    status: 'completed',
    resultSeq,
    argsPreview: '{"path":"a"}',
    resultPreview: 'file',
    enforcement: { level: 'full' },
  })
  const stableHistory = await session.projectUIHistory(historicalCut, opening.startIndex, {
    limit: 100,
    maxBytes: 1024 * 1024,
  })
  expect(kind(stableHistory.nodes, 'tool')[0]?.status).toBe('planned')
  expect(kind(stableHistory.nodes, 'tool')[0]?.resultSeq).toBeUndefined()
  expect(JSON.stringify(stableHistory.nodes)).not.toContain('"status":"completed"')
  expect(kind((await session.projectUI(planned)).nodes, 'tool')[0]?.status).toBe('planned')
})

it('shows every call of one response as its own card, in call order, even when they finish out of order', async () => {
  const registry = new ToolRegistry()
  registry.add(
    readTool(async (args) => {
      // The first call finishes last, so the ledger holds the results in reverse order.
      if ((args as { path: string }).path === 'a') await new Promise((resolve) => setTimeout(resolve, 10))
      return { content: [{ type: 'text', text: `file ${(args as { path: string }).path}` }] }
    }),
    { source: 'test', trust: 'builtin' },
  )
  const batch = toolTurn('read', { path: 'a' })
  batch.splice(batch.length - 2, 0, {
    type: 'toolcall_end',
    call: { toolUseId: '', name: 'read', args: { path: 'b' }, ordinal: 1 },
    via: 'native',
  })
  const { session } = await open({ provider: fakeProvider([batch, textTurn('done')]), registry })
  await input(session)
  await run(session)
  const cards = kind((await session.projectUI()).nodes, 'tool')
  expect(cards.map((card) => [card.argsPreview, card.status, card.resultPreview])).toEqual([
    ['{"path":"a"}', 'completed', 'file a'],
    ['{"path":"b"}', 'completed', 'file b'],
  ])
  expect(new Set(cards.map((card) => card.toolUseId)).size).toBe(2)
})

it('cancelled planned tools remain cancelled after close, reopen and resume', async () => {
  const registry = new ToolRegistry()
  registry.add(readTool(), { source: 'test', trust: 'builtin' })
  const provider = fakeProvider([toolTurn('read', {}), textTurn('done')])
  const { session, storage } = await open({ provider, registry })
  await input(session)
  await session.runInference()
  await session.abort()
  expect((await session.projectUI()).opState?.phase).toBe('cancel_requested')
  await session.close()
  const reopened = (await open({ provider, registry, storage })).session
  expect((await reopened.projectUI()).opState?.phase).toBe('cancel_requested')
  await reopened.resume()
  await run(reopened)
  const timeline = await reopened.projectUI()
  expect(kind(timeline.nodes, 'tool')[0]).toMatchObject({
    status: 'cancelled',
    resultPreview: 'cancelled before start',
  })
  expect(timeline.opState).toBeNull()
  await expect(session.projectUI()).rejects.toMatchObject({ code: 'E_CLOSED' })
})

it('shows a Stop on a running shell call as cancelled, not failed', async () => {
  let started!: () => void
  const running = new Promise<void>((resolve) => {
    started = resolve
  })
  const registry = new ToolRegistry()
  registry.add(
    shellTool(
      (_args, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => resolve({ content: [{ type: 'text', text: 'killed' }] }),
            { once: true },
          )
          started()
        }),
    ),
    { source: 'test', trust: 'builtin' },
  )
  const { session } = await open({
    provider: fakeProvider([toolTurn('shell', { command: 'sleep 30' })]),
    registry,
  })
  await input(session)
  const ac = new AbortController()
  const turn = session.run({ until: 'turn-end', signal: ac.signal })
  await running
  ac.abort()
  expect((await turn).reason).toBe('aborted')
  expect(kind((await session.projectUI()).nodes, 'tool')[0]).toMatchObject({
    name: 'shell',
    status: 'cancelled',
    resultPreview: expect.stringMatching(/cancelled while running.*partial effect/s),
  })
})

it('preserves a turn error before inference in live patches and through a reopen', async () => {
  const provider = fakeProvider([])
  const { session, storage } = await open({ provider })
  await input(session)
  const baseline = (await session.projectUIOpening()).timeline
  const error = { code: 'BUDGET_EXCEEDED', message: 'Increase the context budget or reset it to automatic.' }
  await session.endTurn('budget', { error })
  const timeline = await session.projectUI()
  expect(timeline.turns?.at(-1)).toMatchObject({ status: 'failed', reason: 'budget', error })
  expect(await session.projectUIPatch(baseline.upto)).toMatchObject({
    kind: 'patch',
    patch: { turnChanges: [{ op: 'upsert', turn: { error } }] },
  })
  expect(validateAgainst(UITimeline, { ...timeline, generation: 1 }).ok).toBe(true)
  await session.close()
  const reopened = (await open({ provider, storage })).session
  const opening = await reopened.projectUIOpening()
  expect(opening.timeline.turns).toEqual(timeline.turns)
  expect((await reopened.projectUIHistory(opening.timeline.upto, opening.totalNodes)).turns).toEqual(
    timeline.turns,
  )
})

it('preserves a failed tool result through a reopen without declaring completion', async () => {
  const registry = new ToolRegistry()
  registry.add(
    readTool(async () => {
      throw new Error('read failed')
    }),
    { source: 'test', trust: 'builtin' },
  )
  const provider = fakeProvider([toolTurn('read', {}), textTurn('failed safely')])
  const { session, storage } = await open({ provider, registry })
  await input(session)
  await run(session)
  expect(kind((await session.projectUI()).nodes, 'tool')[0]?.status).toBe('failed')
  const before = await session.projectUI()
  await session.close()
  const reopened = (await open({ provider, registry, storage })).session
  expect(await reopened.projectUI()).toEqual(before)
})

describe('approval cards', () => {
  it.each([
    ['allowed-once', undefined],
    ['rejected', undefined],
    ['unavailable', 'no-approver'],
  ] as [ApprovalVerdict, string | undefined][])(
    'shows real %s decision and result, with its reason when it has one',
    async (verdict, reason) => {
      const registry = new ToolRegistry()
      registry.add(shellTool(), { source: 'test', trust: 'builtin' })
      const { session } = await open({
        provider: fakeProvider([toolTurn('shell', {}), textTurn('done')]),
        registry,
        seams: fakeSeams({ approval: { ask: async () => ({ verdict, answeredBy: actor }) } }),
      })
      await input(session)
      await run(session)
      const timeline = await session.projectUI()
      const card = kind(timeline.nodes, 'approval')[0]
      expect(card).toMatchObject(
        verdict === 'unavailable'
          ? { state: 'pending', decisionRef: { sessionId: 'k', revision: 1 } }
          : { state: 'decided', decision: { verdict, via: 'human', byLabel: actor.id } },
      )
      expect(kind(timeline.nodes, 'tool')[0]?.status).toBe(
        verdict === 'unavailable' ? 'awaiting_approval' : verdict === 'allowed-once' ? 'completed' : 'failed',
      )
    },
  )
  it('reconstructs parked state despite the op tombstone, then honors only ledger timeout decisions', async () => {
    const registry = new ToolRegistry()
    registry.add(shellTool(), { source: 'test', trust: 'builtin' })
    let now = 1_757_203_200_000
    const { session } = await open({
      clock: () => now,
      provider: fakeProvider([toolTurn('shell', {})]),
      registry,
      seams: fakeSeams({
        approval: { ask: async () => ({ ticket: 'ticket', expiresAt: '2020-01-01T00:00:00Z' }) },
      }),
    })
    await input(session)
    expect((await run(session)).reason).toBe('parked')
    const parkedAt = session.lastSeq
    const timeline = await session.projectUI()
    expect(timeline.opState).toMatchObject({
      phase: 'parked',
      turn: 1,
      step: 1,
      parked: { decisionRef: { sessionId: 'k', id: expect.any(String), revision: 1 } },
    })
    expect(kind(timeline.nodes, 'tool')[0]?.status).toBe('awaiting_approval')
    expect(kind(timeline.nodes, 'approval')[0]?.state).toBe('pending')
    now += session.preset.approval.pendingTtlMs
    await session.decisions.list()
    expect(kind((await session.projectUI()).nodes, 'approval')[0]?.state).toBe('expired')
    expect((await session.projectUI()).opState).toBeNull()
    expect(kind((await session.projectUI(parkedAt)).nodes, 'approval')[0]?.state).toBe('pending')
  })
})

it('shows original transcript plus compaction marker, unknown cost, artifacts and budget from the cut', async () => {
  const { session } = await open()
  await input(session)
  await session.runInference()
  const surface = session.surface()
  const first = surface[0]?.seq
  const last = surface.at(-1)?.seq
  if (!first || !last) throw new Error('missing source range')
  const cost = {
    purpose: 'inference',
    effectId: 'historic',
    tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
    creditSource: 'estimated',
    model: 'm',
  }
  await session.append([
    row('cost/ledger', cost),
    row(
      'budget.state',
      { slot: 'primary', escalate: false, creditsUsed: 1, creditsCap: 10 },
      { register: 'budget.state' },
    ),
    row(
      'artifact/job',
      { jobId: 'file', status: 'done', ref: { sha256: 'a'.repeat(64), size: 7, mime: 'text/plain' } },
      { register: 'artifact/job' },
    ),
    row(
      'assistant/message',
      { content: [{ type: 'text', text: 'summary' }], stopReason: 'end_turn' },
      { surfaceOp: { op: 'replace', start: first, end: last }, sourceEventSeqs: [first, last] },
    ),
  ])
  const cut = session.lastSeq
  const timeline = await session.projectUI()
  expect(kind(timeline.nodes, 'assistant').map((node) => node.text)).toEqual(['answer'])
  expect(kind(timeline.nodes, 'compaction')[0]).toMatchObject({
    seq: cut,
    range: [first, last],
    summary: 'summary',
  })
  expect(kind(timeline.nodes, 'compaction')[0]).not.toHaveProperty('tokensBefore')
  expect(kind(timeline.nodes, 'cost').at(-1)).not.toHaveProperty('credits')
  expect(kind(timeline.nodes, 'artifact')[0]).toMatchObject({ name: 'file', ref: { size: 7 } })
  expect(timeline.budget?.creditsCap).toBe(10)
  await session.append([row('budget.state', null, { register: 'budget.state' })])
  expect((await session.projectUI()).budget).toBeUndefined()
  expect((await session.projectUI(cut)).budget?.creditsCap).toBe(10)
  expect(validateAgainst(UITimeline, { ...timeline, generation: 1 }).ok).toBe(true)
})

it('rejects invalid bounds and unknown events rather than returning a plausible empty view', async () => {
  await expect(projectUI([], { sessionKey: 's', upto: -1 })).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  await expect(projectUI([{ type: 'bad', seq: 1 } as Event], { sessionKey: 's' })).rejects.toMatchObject({
    code: 'E_UNKNOWN_EVENT',
  })
  const { session, cut, scan, stamp } = await oldCut()
  const history = readHistory(session)
  const signal = new AbortController().signal
  const invalid = { code: 'E_ENVELOPE' }
  await expect(history(session.lastSeq + 1, 0, {}, { signal })).rejects.toMatchObject(invalid)
  await expect(history(cut, -1, {}, { signal })).rejects.toMatchObject(invalid)
  const reason = new Error('cancelled before admission')
  await expect(history(cut, -1, {}, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  await expect(readPatch(session)(-1, cut, {}, signal)).rejects.toMatchObject(invalid)
  await expect(readPatchFallback(session)(-1, {}, signal)).rejects.toMatchObject(invalid)
  await expect(readPatch(session)(-1, cut, {}, AbortSignal.abort(reason))).rejects.toBe(reason)
  await expect(readPatchFallback(session)(-1, {}, AbortSignal.abort(reason))).rejects.toBe(reason)
  expect(scan).not.toHaveBeenCalled()
  expect(stamp).not.toHaveBeenCalled()
  await expect(history(cut, 4, {}, { signal })).rejects.toMatchObject(invalid)
})

it.each([
  ['tui', 'inline', 'abort'],
  ['tui', 'live', 'abort'],
  ['web', 'live', 'revoke'],
] as const)(
  'refuses a %s journal patch when a %s fill triggers %s and recovers from the same coordinate',
  async (surface, phase, stop) => {
    const registry = new ToolRegistry()
    registry.add(readTool(), { source: 'test', trust: 'builtin' })
    let revoke = () => {}
    const { session } = await open({
      provider: fakeProvider([toolTurn('read', {}), toolTurn('read', {}), textTurn('done')]),
      registry,
      onHistoryAuthorizationChanged: (notify) => {
        revoke = notify
        return () => {}
      },
    })
    const after = session.lastSeq
    await input(session)
    await run(session)
    const cut = session.lastSeq
    const control = new AbortController()
    const reason = new Error('patch superseded')
    const triggers: string[] = []
    session.d.slotFills = () => async (_surface, trigger) => {
      triggers.push(trigger.kind)
      if (phase === 'inline' || trigger.kind === 'tick') {
        if (stop === 'abort') control.abort(reason)
        else if (session.lastSeq === cut) {
          await session.append([message('after revocation cut')])
          revoke()
        }
      }
      return []
    }
    const opts = { surface }
    const stopped = readPatch(session)(after, undefined, opts, control.signal)
    if (stop === 'abort') await expect(stopped).rejects.toBe(reason)
    else {
      await expect(stopped).rejects.toEqual(
        rpcError('CAPABILITY_DENIED', { reason: 'history read authorization changed' }),
      )
      expect(session.lastSeq).toBeGreaterThan(cut)
    }
    expect(triggers).toEqual(phase === 'inline' ? ['tool_result'] : ['tool_result', 'tool_result', 'tick'])
    triggers.length = 0
    const resumed = await readPatch(session)(after, undefined, opts, new AbortController().signal)
    expect(resumed).toMatchObject({ kind: 'patch', patch: { from: after, upto: session.lastSeq } })
    expect(triggers).toEqual(['tool_result', 'tool_result', 'tick'])
  },
)

it('fills only supported surface triggers after real results, never pending tool cards', async () => {
  const registry = new ToolRegistry()
  registry.add(readTool(), { source: 'test', trust: 'builtin' })
  const { session } = await open({
    provider: fakeProvider([toolTurn('read', {}), textTurn('done')]),
    registry,
  })
  await input(session)
  await session.runInference()
  const calls: string[] = []
  const fills: SlotFillRunner = async (_surface, trigger) => {
    calls.push(trigger.kind)
    return [
      { slot: 'tool.card.inline', extId: 'test/ext', payload: { title: 'card' } },
      { slot: 'status.line', extId: 'test/ext', payload: { text: 'status', level: 'info' } },
    ]
  }
  await session.projectUI(undefined, { fills })
  expect(calls).toEqual([])
  await session.projectUI(undefined, { surface: 'tui', fills })
  expect(calls).toEqual(['tick'])
  const baseline = session.lastSeq
  await run(session)
  session.d.slotFills = () => fills
  const update = await session.projectUIPatch(baseline, undefined, { surface: 'tui' })
  expect(update.kind).toBe('patch')
  if (update.kind !== 'patch') throw new Error('expected incremental inline cards')
  const tools = update.patch.changes.flatMap((change) =>
    change.op === 'upsert' && change.node.kind === 'tool' ? [change.node] : [],
  )
  expect(tools[0]?.slots?.map((fill) => fill.payload)).toEqual([{ title: 'card' }])
  expect(update.patch.slots?.map((fill) => fill.payload)).toEqual([{ text: 'status', level: 'info' }])
  const fullView = vi.spyOn(session.d.ui, 'view').mockRejectedValue(new Error('unexpected full view'))
  const opening = await session.projectUIOpening({ surface: 'tui', maxNodes: 1 })
  expect(opening.timeline.nodes).toHaveLength(1)
  expect(opening.timeline.slots?.map((fill) => fill.payload)).toEqual([{ text: 'status', level: 'info' }])
  const webOpening = await session.projectUIOpening({ surface: 'web', maxNodes: 1 })
  expect(webOpening.timeline.slots?.map((fill) => fill.payload)).toEqual([{ text: 'status', level: 'info' }])
  const page = await session.projectUIHistory(opening.timeline.upto, opening.startIndex, {
    surface: 'tui',
    limit: 100,
  })
  expect(kind(page.nodes, 'tool')[0]?.slots?.map((fill) => fill.payload)).toEqual([{ title: 'card' }])
  fullView.mockRestore()
  session.d.slotFills = () => async () => []
  for (const surface of ['tui', 'channel'] as const)
    expect((await session.projectUIOpening({ surface })).timeline).not.toHaveProperty('slots')
  expect((await session.projectUIOpening({ surface: 'web' })).timeline.slots).toEqual([])
  const cleared = await session.projectUIPatch(session.lastSeq, undefined, { surface: 'web' })
  expect(cleared.kind).toBe('patch')
  if (cleared.kind !== 'patch') throw new Error('expected a live slots patch')
  expect(cleared.patch.slots).toEqual([])
  calls.length = 0
  const timeline = await session.projectUI(undefined, { surface: 'tui', fills })
  expect(calls).toEqual(['tool_result', 'turn_end', 'tick'])
  expect(kind(timeline.nodes, 'tool')[0]?.slots?.[0]?.payload).toEqual({ title: 'card' })
  expect(kind(timeline.nodes, 'slot')).toHaveLength(1)

  session.d.slotFills = () => async () => [
    {
      slot: 'tool.card.inline',
      extId: 'test/ext',
      payload: {
        title: 'large card',
        chart: {
          kind: 'bar',
          series: [{ name: 'x', points: Array.from({ length: 16 }, () => ({ x: 'x'.repeat(64), y: 1 })) }],
        },
      },
    },
  ]
  const bounded = await session.projectUIOpening({ surface: 'tui', maxNodes: 100, maxBytes: 900 })
  expect(kind(bounded.timeline.nodes, 'tool')).toHaveLength(0)
  expect(bounded.hasEarlier).toBe(true)
  expect(new TextEncoder().encode(JSON.stringify(bounded.timeline.nodes)).byteLength).toBeLessThanOrEqual(900)
  const oversized = await session.projectUIHistory(bounded.timeline.upto, bounded.startIndex, {
    surface: 'tui',
    limit: 100,
    maxBytes: 900,
  })
  expect(oversized.nodes).toHaveLength(1)
  expect(kind(oversized.nodes, 'tool')[0]?.slots?.[0]?.payload).toMatchObject({ title: 'large card' })
  expect(oversized.startIndex).toBe(bounded.startIndex - 1)
})

it('isolates lane state and does not let later rows influence an earlier cut', async () => {
  const { session } = await open()
  await input(session)
  const cut = session.lastSeq
  await session.append([
    row(
      'user/message',
      { content: [{ type: 'text', text: 'other lane' }] },
      { lane: 'other', origin: 'principal' },
    ),
  ])
  const timeline = await session.projectUI()
  expect(kind(timeline.nodes, 'user').map((node) => node.content)).toEqual([
    [{ type: 'text', text: 'question' }],
  ])
  expect((await session.projectUI(cut)).upto).toBe(cut)
})

it('slot failures and invalid payloads leave the ledger and valid timeline intact', async () => {
  const { session } = await open()
  await input(session)
  await run(session)
  const before = session.lastSeq
  const base = await session.projectUI()
  const throwing: SlotFillRunner = async () => {
    throw new Error('extension failed')
  }
  expect(await session.projectUI(undefined, { surface: 'web', fills: throwing })).toEqual(base)
  const invalid: SlotFillRunner = async () => [
    { slot: 'status.line', extId: 'test', payload: { text: 'x'.repeat(70000), level: 'info' } },
    { slot: 'notification', extId: 'test', payload: { message: 'bad' } },
    { slot: 'sidebar.action', extId: 'test', payload: { title: 'bad' } },
  ]
  expect(await session.projectUI(undefined, { surface: 'channel', fills: invalid })).toEqual(base)
  expect(session.lastSeq).toBe(before)
})

it('enforces the slot byte cap after schema validation with a valid payload control', async () => {
  const registry = new ToolRegistry()
  registry.add(readTool(), { source: 'test', trust: 'builtin' })
  const { session } = await open({
    provider: fakeProvider([toolTurn('read', {}), textTurn('done')]),
    registry,
  })
  await input(session)
  await run(session)
  const large = {
    title: 'large',
    chart: {
      kind: 'bar',
      series: [{ name: 'x', points: Array.from({ length: 1000 }, () => ({ x: '\u754c'.repeat(64), y: 1 })) }],
    },
  }
  expect(validateSlotPayload('tool.card.inline', large).ok).toBe(true)
  expect(new TextEncoder().encode(JSON.stringify(large)).byteLength).toBeGreaterThan(65536)
  const fills: SlotFillRunner = async () => [
    { slot: 'tool.card.inline', extId: 'test', payload: large },
    { slot: 'tool.card.inline', extId: 'test', payload: { title: 'small' } },
  ]
  const timeline = await session.projectUI(undefined, { surface: 'tui', fills })
  expect(kind(timeline.nodes, 'tool')[0]?.slots).toHaveLength(1)
  expect(kind(timeline.nodes, 'tool')[0]?.slots?.map((fill) => fill.payload)).toEqual([{ title: 'small' }])
})

it('refuses projection after storage fault and reconstructs the committed prefix after reopening', async () => {
  const { storage } = stampedStorage()
  const { session } = await open({ storage, provider: fakeProvider([]) })
  await input(session)
  const cut = session.lastSeq
  await session.append([message('past the cut')])
  const read = readHistory(session)
  const access = { reader: randomUUID() }
  await read(cut, 1, {}, access)
  const before = await session.projectUI()
  const failing = vi.spyOn(storage, 'commit').mockRejectedValueOnce(new Error('disk unavailable'))
  await expect(
    session.append([row('user/message', { content: [{ type: 'text', text: 'not committed' }] })]),
  ).rejects.toThrow()
  await expect(session.projectUI()).rejects.toMatchObject({ code: 'E_STORAGE_FAULT' })
  await expect(read(cut, 1, {}, access)).rejects.toMatchObject({ code: 'E_STORAGE_FAULT' })
  const signal = new AbortController().signal
  await expect(readPatch(session)(cut, undefined, {}, signal)).rejects.toMatchObject({
    code: 'E_STORAGE_FAULT',
  })
  await expect(readPatchFallback(session)(undefined, {}, signal)).rejects.toMatchObject({
    code: 'E_STORAGE_FAULT',
  })
  failing.mockRestore()
  await session.close()
  const reopened = (await open({ storage, provider: fakeProvider([]) })).session
  expect(await reopened.projectUI()).toEqual(before)
})

it.each(['stable head', 'append during fill'] as const)(
  'keeps turn notifications in source order and same-sequence fills stable with %s',
  async (mode) => {
    const registry = new ToolRegistry()
    registry.add(readTool(), { source: 'test', trust: 'builtin' })
    const { session } = await open({
      registry,
      provider: fakeProvider([
        toolTurn('read', {}),
        textTurn('first'),
        textTurn('second'),
        toolTurn('read', {}),
        textTurn('third'),
      ]),
    })
    await input(session)
    await run(session)
    await input(session)
    await run(session)
    const cut = session.lastSeq
    const base = await session.projectUI(cut, { surface: 'web' })
    const turnEnds = await session.scan({ type: 'turn/end', toSeq: cut })
    expect(turnEnds).toHaveLength(2)
    const fills = vi.fn<SlotFillRunner>(async (_surface, trigger) => {
      if (mode === 'append during fill' && session.lastSeq === cut) {
        await input(session)
        await run(session)
      }
      if (trigger.kind === 'tool_result') return []
      return trigger.kind === 'turn_end'
        ? [
            { slot: 'notification', extId: 'test/first', payload: { title: 'first fill', body: 'one' } },
            { slot: 'notification', extId: 'test/second', payload: { title: 'second fill', body: 'two' } },
          ]
        : [{ slot: 'status.line', extId: 'test/tick', payload: { text: 'current', level: 'info' } }]
    })
    const timeline = await session.projectUI(undefined, { surface: 'web', fills })
    expect(fills.mock.calls.map(([, trigger]) => trigger.kind)).toEqual([
      'tool_result',
      'turn_end',
      'turn_end',
      'tick',
    ])
    if (mode === 'append during fill') expect(session.lastSeq).toBeGreaterThan(cut)
    const slots = kind(timeline.nodes, 'slot')
    expect({ ...timeline, nodes: timeline.nodes.filter((node) => node.kind !== 'slot') }).toEqual(base)
    expect(slots.map((node) => [node.seq, node.fill.extId])).toEqual([
      [turnEnds[0]?.seq, 'test/first'],
      [turnEnds[0]?.seq, 'test/second'],
      [turnEnds[1]?.seq, 'test/first'],
      [turnEnds[1]?.seq, 'test/second'],
      [cut, 'test/tick'],
    ])
    const secondUser = kind(timeline.nodes, 'user')[1]
    if (!secondUser || !slots[0] || !slots[1]) throw new Error('missing projected nodes')
    expect(timeline.nodes.indexOf(slots[0])).toBeLessThan(timeline.nodes.indexOf(secondUser))
    expect(timeline.nodes.indexOf(slots[1])).toBeLessThan(timeline.nodes.indexOf(secondUser))
    expect(timeline.nodes.map((node) => node.seq)).toEqual(
      timeline.nodes.map((node) => node.seq).sort((a, b) => (a ?? 0) - (b ?? 0)),
    )
    expect(timeline.nodes.at(-1)).toBe(slots.at(-1))
  },
)

describe('cache health on the live projection cell', () => {
  const usageOpts = {
    route: 'agnes-api',
    model: { id: 'deepseek-v4-pro', contextWindow: 1_000_000 },
    thinking: 'high' as const,
    autoCompact: true,
  }

  const header = (seq: number, promptPrefixHash: string): Event =>
    ({
      seq,
      ts: '2026-09-14T00:00:00.000Z',
      id: `01K00000000000000000000${String(seq).padStart(2, '0')}`,
      type: 'request/header',
      data: {
        derived_hash: 'd',
        prompt_prefix_hash: promptPrefixHash,
        tool_schema_hash: 't',
        parser_version: '1',
        contract_id: null,
        model: 'deepseek-v4-pro',
        envelopeNonce: 'n',
      },
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      v: 1,
    }) as Event

  const inferenceRow = (
    seq: number,
    effectId: string,
    tokens: { input: number; cacheRead: number; cacheWrite: number },
  ): Event =>
    ({
      seq,
      ts: '2026-09-14T00:00:00.000Z',
      id: `01K00000000000000000000${String(seq).padStart(2, '0')}`,
      type: 'cost/ledger',
      data: {
        purpose: 'inference',
        effectId,
        tokens: { ...tokens, output: 1 },
        creditSource: 'gateway',
        model: 'deepseek-v4-pro',
      },
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      v: 1,
    }) as Event

  it('reports a cumulative hit rate as inference rows are applied one at a time', () => {
    const cell = new UIProjectionCell('k', 'main', { maxEvents: 2, maxBytes: 1024 * 1024 })
    cell.apply([
      header(1, 'h1'),
      inferenceRow(2, 'e1', { input: 500, cacheRead: 9000, cacheWrite: 0 }),
      header(3, 'h1'),
      inferenceRow(4, 'e2', { input: 9500, cacheRead: 0, cacheWrite: 0 }),
    ])
    expect(cell.usage(usageOpts).cache?.hitRate).toBeCloseTo(9000 / 19000)
    expect(cell.usage(usageOpts).cache?.lastInvalidation).toMatchObject({ cause: 'history-changed' })
  })

  it.each([
    ['approval-guardian', 1024, 0.5, { input: 1034 }],
    ['media', 2048, 0.75, { input: 2058 }],
    // The summary request's usage is not what the next request carries.
    ['compaction', 9000, 0.5, { input: 9010 }],
    // A loop's own model call is not part of the conversation.
    ['side-call', 4096, 0.25, { input: 4106 }],
  ] as const)(
    'keeps %s cost in totals without replacing the live context anchor',
    (purpose, input, credits, totals) => {
      const cell = new UIProjectionCell('k', 'main', { maxEvents: 2, maxBytes: 1024 * 1024 })
      const other = inferenceRow(2, `${purpose}-1`, { input, cacheRead: 0, cacheWrite: 0 })
      other.data = { ...(other.data as object), purpose, credits }
      cell.apply([inferenceRow(1, 'inference-1', { input: 10, cacheRead: 3, cacheWrite: 4 }), other])
      expect(cell.usage(usageOpts)).toMatchObject({
        totals: { ...totals, output: 2, cacheRead: 3, cacheWrite: 4 },
        credits: { amount: credits },
        context: { tokens: 18 },
      })
    },
  )

  it('keeps the conversation context and cache health steady across side calls', () => {
    const cell = new UIProjectionCell('k', 'main', { maxEvents: 2, maxBytes: 1024 * 1024 })
    const sideCall = (seq: number, effectId: string, input: number) => {
      const base = inferenceRow(seq, effectId, { input, cacheRead: 0, cacheWrite: 0 })
      base.data = { ...(base.data as object), purpose: 'side-call', credits: 0.5 }
      return base
    }
    cell.apply([
      header(1, 'h1'),
      inferenceRow(2, 'inference-1', { input: 180_000, cacheRead: 0, cacheWrite: 0 }),
      header(3, 'h1'),
      inferenceRow(4, 'inference-2', { input: 400, cacheRead: 180_000, cacheWrite: 0 }),
    ])
    const before = cell.usage(usageOpts)
    expect(before.context.tokens).toBe(180_401)
    cell.apply([sideCall(5, 'side:1', 189), sideCall(6, 'side:2', 9000)])
    const after = cell.usage(usageOpts)
    expect(after.context.tokens).toBe(180_401)
    expect(after.cache).toEqual(before.cache)
    expect(after.cache?.lastInvalidation).toBeUndefined()
    expect(after.totals.input).toBe(before.totals.input + 189 + 9000)
    expect(after.credits?.amount).toBe(1)
  })

  it('reads the context from the estimate a compaction leaves behind, until the next request', () => {
    const cell = new UIProjectionCell('k', 'main', { maxEvents: 2, maxBytes: 1024 * 1024 })
    const end = {
      ...inferenceRow(3, 'end', { input: 0, cacheRead: 0, cacheWrite: 0 }),
      type: 'x/core/compaction-end',
      data: { tokensAfter: 7 },
      ignorable: true,
    } as Event
    cell.apply([
      inferenceRow(1, 'inference-1', { input: 10, cacheRead: 3, cacheWrite: 4 }),
      inferenceRow(2, 'compaction-1', { input: 9000, cacheRead: 0, cacheWrite: 0 }),
      end,
    ])
    expect(cell.usage(usageOpts).context.tokens).toBe(7)
    cell.apply([inferenceRow(4, 'inference-2', { input: 50, cacheRead: 0, cacheWrite: 0 })])
    expect(cell.usage(usageOpts).context.tokens).toBe(51)
  })
})

describe('context-sections and contribute-conflict projection', () => {
  it('projects a context-breakdown diagnostic into a context-sections node', async () => {
    const cell = new UIProjectionCell('k', 'main')
    const event: Event = {
      seq: 1,
      ts: '2026-09-14T00:00:00.000Z',
      id: '01K000000000000000000001',
      type: 'x/core/context-breakdown',
      data: { sections: [{ id: 'core:untrusted-envelope', order: 0, source: 'core', tokens: 378 }] },
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      v: 1,
      ignorable: true,
    } as Event
    cell.apply([event])
    const { nodes } = await cell.view()
    expect(nodes).toContainEqual({
      kind: 'context-sections',
      id: '01K000000000000000000001',
      seq: 1,
      sections: [{ id: 'core:untrusted-envelope', order: 0, source: 'core', tokens: 378 }],
    })
  })

  it('projects tool-source-pending and memory-external-change diagnostics into notices and drops empty ones', async () => {
    const row = (seq: number, data: unknown, type = 'x/core/tool-source-pending') =>
      ({
        seq,
        ts: '2026-10-14T00:00:00.000Z',
        id: `01K00000000000000000000${seq}`,
        type,
        data,
        actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        lane: 'main',
        v: 1,
        ignorable: true,
      }) as Event
    const cell = new UIProjectionCell('k', 'main')
    cell.apply([
      row(1, { kind: 'mcp', sources: ['Tracker', 7] }),
      row(2, { sources: [] }),
      row(3, { paths: ['MEMORY.md', 9, ''] }, 'x/core/memory-external-change'),
      row(4, { paths: [] }, 'x/core/memory-external-change'),
    ])
    const { nodes } = await cell.view()
    expect(nodes.filter((node) => node.kind === 'tool-source-pending')).toEqual([
      { kind: 'tool-source-pending', id: '01K000000000000000000001', seq: 1, sources: ['Tracker'] },
    ])
    expect(nodes.filter((node) => node.kind === 'memory-external-change')).toEqual([
      { kind: 'memory-external-change', id: '01K000000000000000000003', seq: 3, paths: ['MEMORY.md'] },
    ])
  })

  it('projects a workspace undo fact into a count-only node and drops a malformed one', async () => {
    const row = (seq: number, data: unknown) =>
      ({
        seq,
        ts: '2026-10-22T00:00:00.000Z',
        id: `01K00000000000000000000${seq}`,
        type: 'x/core/workspace-undo',
        data,
        actor: { id: 'local', org: 'local', role: 'user', deptPath: [], attrs: {} },
        origin: 'principal',
        trust: 'trusted',
        lane: 'main',
        v: 1,
        ignorable: true,
      }) as Event
    const cell = new UIProjectionCell('k', 'main')
    cell.apply([
      row(1, { turn: 2, restored: ['a', 'b'], failed: [{ path: 'c', reason: 'EIO' }], conflicts: [] }),
      row(2, { turn: 0, restored: [], failed: [], conflicts: [] }),
    ])
    const { nodes } = await cell.view()
    expect(nodes.filter((node) => node.kind === 'workspace-undo')).toEqual([
      {
        kind: 'workspace-undo',
        id: '01K000000000000000000001',
        seq: 1,
        turn: 2,
        restored: 2,
        failed: 1,
        conflicts: 0,
      },
    ])
  })

  it('projects a contribute-conflict diagnostic into a contribute-conflict node', async () => {
    const cell = new UIProjectionCell('k', 'main')
    const event: Event = {
      seq: 1,
      ts: '2026-09-14T00:00:00.000Z',
      id: '01K000000000000000000002',
      type: 'x/core/contribute-conflict',
      data: { key: 'tools:sdk', ops: ['code-mode', 'skills'] },
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      v: 1,
      ignorable: true,
    } as Event
    cell.apply([event])
    const { nodes } = await cell.view()
    expect(nodes).toContainEqual({
      kind: 'contribute-conflict',
      id: '01K000000000000000000002',
      seq: 1,
      key: 'tools:sdk',
      ops: ['code-mode', 'skills'],
    })
  })
})

describe('runtime-context user/message projection', () => {
  it('projects a runtime_context user/message to a context node, not a user node', async () => {
    const cell = new UIProjectionCell('k', 'main')
    const event: Event = {
      seq: 1,
      ts: '2026-09-14T00:00:00.000Z',
      id: '01K000000000000000000003',
      type: 'user/message',
      data: { content: [{ type: 'text', text: '{"model":"x","cwd":"/repo"}' }], kind: 'runtime_context' },
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      v: 1,
      ignorable: true,
    } as Event
    cell.apply([event])
    const { nodes } = await cell.view()
    expect(nodes).toContainEqual({
      kind: 'context',
      id: '01K000000000000000000003',
      seq: 1,
      text: '{"model":"x","cwd":"/repo"}',
    })
    expect(kind(nodes, 'user')).toHaveLength(0)
  })

  it('projects a [nested result] note to a context node', async () => {
    const cell = new UIProjectionCell('k', 'main')
    const header = '[nested result]\nThe nested call shell inside outer finished later (status: ok). Preview:'
    const event: Event = {
      seq: 1,
      ts: '2026-09-14T00:00:00.000Z',
      id: '01K000000000000000000006',
      type: 'user/message',
      data: {
        content: [
          { type: 'text', text: header },
          { type: 'text', text: 'ran' },
        ],
        kind: 'runtime_context',
      },
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'untrusted',
      lane: 'main',
      v: 1,
      ignorable: true,
    } as Event
    cell.apply([event])
    const { nodes } = await cell.view()
    expect(nodes).toContainEqual({
      kind: 'context',
      id: '01K000000000000000000006',
      seq: 1,
      text: `${header}ran`,
    })
    expect(kind(nodes, 'user')).toHaveLength(0)
  })

  it('still projects a genuine user message (no data.kind) to a user node', async () => {
    const cell = new UIProjectionCell('k', 'main')
    const event: Event = {
      seq: 1,
      ts: '2026-09-14T00:00:00.000Z',
      id: '01K000000000000000000004',
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'hello' }] },
      actor: { id: 'operator', org: 'local', role: 'user', deptPath: [], attrs: {} },
      origin: 'principal',
      trust: 'trusted',
      lane: 'main',
      v: 1,
      ignorable: true,
    } as Event
    cell.apply([event])
    const { nodes } = await cell.view()
    expect(nodes).toContainEqual({
      kind: 'user',
      id: '01K000000000000000000004',
      seq: 1,
      content: [{ type: 'text', text: 'hello' }],
      actorLabel: 'operator',
      origin: 'principal',
    })
    expect(kind(nodes, 'context')).toHaveLength(0)
  })

  it('still projects a user message with an unrelated data.kind (e.g. "prompt") to a user node', async () => {
    const cell = new UIProjectionCell('k', 'main')
    const event: Event = {
      seq: 1,
      ts: '2026-09-14T00:00:00.000Z',
      id: '01K000000000000000000005',
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: 'hello again' }],
        kind: 'prompt',
        commandId: 'channel:projected-input',
      },
      actor: { id: 'operator', org: 'local', role: 'user', deptPath: [], attrs: {} },
      origin: 'principal',
      trust: 'trusted',
      lane: 'main',
      v: 1,
      ignorable: true,
    } as Event
    cell.apply([event])
    const { nodes } = await cell.view()
    expect(nodes).toContainEqual({
      kind: 'user',
      id: '01K000000000000000000005',
      seq: 1,
      content: [{ type: 'text', text: 'hello again' }],
      actorLabel: 'operator',
      origin: 'principal',
      commandId: 'channel:projected-input',
    })
    expect(kind(nodes, 'context')).toHaveLength(0)
  })
})

it('omits retired outcome decisions without hiding a real permission', async () => {
  let seq = 0
  const event = (type: string, data: Event['data'], extra: Partial<Event> = {}): Event => {
    seq += 1
    return {
      seq,
      ts: new Date(Date.UTC(2026, 8, 13, 0, 0, seq)).toISOString(),
      id: `01K0000000000000000001${String(seq).padStart(4, '0')}`,
      type,
      data,
      actor,
      origin: 'system',
      trust: 'trusted',
      ...extra,
    }
  }
  const reconcile = pendingDecision('reconcile-1', {
    operationId: 'tool-1',
    owner: 'core/unknown-outcome',
    subject: { toolUseId: 'tool-1', name: 'mcp_manage', turn: 1, step: 1, risk: 'unknown' },
  })
  const permission = pendingDecision('approval-2', { operationId: 'tool-2' })
  const timeline = await projectUI(
    [
      event('turn/start', { turn: 1, trigger: 'prompt' }),
      event('tool/call', { toolUseId: 'tool-1', name: 'mcp_manage', args: {}, ordinal: 0 }),
      event('decision/state', reconcile, { register: 'decision/state' }),
      event('tool/call', { toolUseId: 'tool-2', name: 'shell', args: {}, ordinal: 1 }),
      event('decision/state', permission, { register: 'decision/state' }),
    ],
    { sessionKey: 'reconcile', lane: 'main' },
  )
  const approvals = kind(timeline.nodes, 'approval')
  expect(approvals).toHaveLength(1)
  expect(approvals[0]).toMatchObject({ state: 'pending', toolUseId: 'tool-2' })
  expect(approvals[0]).not.toHaveProperty('reconcile')
  expect(validateAgainst(UITimeline, { ...timeline, generation: 1 }).ok).toBe(true)
})

it('reconstructs role attribution from persisted delegation results', async () => {
  let seq = 0
  const event = (type: string, data: Event['data']): Event =>
    ({ ...row(type, data), sessionKey: 'roles', lane: 'main', seq: ++seq, time: 1, id: `e${seq}` }) as Event
  const delegatedRole = { ref: '@fixture/roles#reader', title: { en: 'Reader', 'zh-CN': '读者' } }
  const events = [
    event('tool/call', {
      toolUseId: 'spawn',
      name: 'subagent_spawn',
      args: { role: delegatedRole.ref, task: 'read' },
      ordinal: 0,
    }),
    event('tool/result', {
      toolUseId: 'spawn',
      isError: false,
      content: [{ type: 'text', text: 'started' }],
      structured: { childKey: 'child', role: delegatedRole, task: 'Read the evidence', status: 'running' },
    }),
  ]
  const projected = await projectUI(JSON.parse(JSON.stringify(events)), { sessionKey: 'roles' })
  expect(kind(projected.nodes, 'tool')[0]?.delegatedRole).toEqual(delegatedRole)
  expect(kind(projected.nodes, 'tool')[0]?.delegatedTask).toEqual({
    childKey: 'child',
    task: 'Read the evidence',
    status: 'running',
  })
  const legacy = structuredClone(events)
  const legacyResult = legacy[1]
  if (!legacyResult) throw new Error('Missing fixture result')
  ;(legacyResult.data as { structured: unknown }).structured = { childKey: 'child', role: delegatedRole }
  expect(
    kind((await projectUI(legacy, { sessionKey: 'roles' })).nodes, 'tool')[0]?.delegatedTask,
  ).toMatchObject({ childKey: 'child', status: 'running' })
  // A waited role child that failed is an error result, and it did create a child: the card stays.
  const failed = structuredClone(events)
  Object.assign(failed[1]!.data as object, {
    isError: true,
    structured: { childKey: 'child', role: delegatedRole, task: 'Read the evidence', status: 'failed' },
  })
  const failedNode = kind((await projectUI(failed, { sessionKey: 'roles' })).nodes, 'tool')[0]
  expect(failedNode).toMatchObject({ status: 'failed', delegatedRole })
  expect(failedNode?.delegatedTask).toEqual({
    childKey: 'child',
    task: 'Read the evidence',
    status: 'failed',
  })
  // A spawn refused before a child existed names no child, with or without structured data: no card.
  for (const structured of [undefined, { role: delegatedRole }, { childKey: '', role: delegatedRole }]) {
    const refused = structuredClone(events)
    const data = refused[1]!.data as { isError: boolean; structured?: unknown }
    data.isError = true
    if (structured) data.structured = structured
    else delete data.structured
    const node = kind((await projectUI(refused, { sessionKey: 'roles' })).nodes, 'tool')[0]
    expect(node?.delegatedRole).toBeUndefined()
    expect(node?.delegatedTask).toBeUndefined()
  }
})

describe('approval card facts', () => {
  const long = 'x'.repeat(400)
  it.each([
    { name: 'none', subject: {}, expected: {} },
    {
      name: 'scopes and origin',
      subject: {
        grantScopes: ['tool:a:execute'],
        origin: { package: '@agnes/browser', role: 'reviewer', mcpServer: 'files' },
      },
      expected: {
        grantScopes: ['tool:a:execute'],
        origin: { package: '@agnes/browser', role: 'reviewer', mcpServer: 'files' },
      },
    },
    {
      name: 'bounded and sanitized',
      subject: {
        grantScopes: Array.from({ length: 12 }, (_, i) => (i === 0 ? long : `s${i}`)),
        origin: { package: `a\u001b[31mb${long}`, role: 7, extra: 'x' },
      },
      expected: {
        grantScopes: [long.slice(0, 256), 's1', 's2', 's3', 's4', 's5', 's6', 's7'],
        origin: { package: `a [31mb${long}`.slice(0, 128) },
      },
    },
    { name: 'malformed', subject: { grantScopes: 'x', origin: 'y' }, expected: {} },
  ])('reads $name from the recorded subject', ({ subject, expected }) => {
    expect(approvalFactsOf(subject)).toEqual(expected)
  })
})
it('derives side-call caller and purpose labels from committed audits through replay and late rows', async () => {
  let seq = 0
  const event = (type: string, data: unknown, extra = {}) =>
    ({
      ...row(type, data as any),
      sessionKey: 'cost-labels',
      lane: 'main',
      seq: ++seq,
      ts: new Date(0).toISOString(),
      id: `label-${seq}`,
      ...extra,
    }) as Event
  const caller = 'ext:agnes.judgment/main'
  const cost = (effectId: string, extra = {}) => ({
    effectId,
    purpose: 'side-call',
    caller,
    model: 'j',
    tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    credits: 2,
    creditSource: 'gateway',
    billing: { usdMicros: 5, source: 'gateway', subscription: false },
    ...extra,
  })
  const audit = (effectId: string, label = 'judgment.rules', extra = {}) =>
    event(
      'x/core/side-call-intent',
      { version: 1, binding: { effectId }, bindingHash: 'a'.repeat(64), audit: { caller, label } },
      extra,
    )
  const events = [
    event('turn/start', { turn: 1, trigger: 'prompt' }),
    event('effect/intent', { effectId: 'side:r', kind: 'side-call', replay: 'never' }),
    event('cost/ledger', cost('side:r', { label: 'forged-label' })),
    audit('side:r'),
    audit('side:late', 'judgment.batch'),
    event('effect/intent', { effectId: 'side:late', kind: 'side-call', replay: 'never' }),
    event('turn/end', { turn: 1, reason: 'completed' }),
    event('cost/ledger', cost('side:late')),
    audit('side:forged', 'judgment.stop', { origin: 'ext:other', trust: 'untrusted' }),
    event('cost/ledger', cost('side:forged')),
    event('cost/ledger', cost('side:old', { caller: undefined })),
    event('cost/ledger', cost('side:adj', { adjustment: { of: 3, delta: -1, usdMicrosDelta: -2 } })),
  ]
  const timeline = await projectUI(events, { sessionKey: 'cost-labels' })
  const costs = kind(timeline.nodes, 'cost')
  expect(costs[0]).toMatchObject({ caller, label: 'judgment.rules', credits: 2, billing: { usdMicros: 5 } })
  expect(costs[1]).toMatchObject({ caller, label: 'judgment.batch' })
  expect(costs[2]?.label).toBeUndefined()
  expect(costs[3]?.caller).toBeUndefined()
  expect(timeline.turns?.[0]?.usage.calls.slice(0, 2)).toMatchObject([
    { caller, label: 'judgment.rules' },
    { caller, label: 'judgment.batch' },
  ])
  expect(timeline.turns?.[0]?.usage.credits?.amount).toBe(3)
  expect(timeline.turns?.[0]?.usage.cost?.usdMicros).toBe(8)
  expect(await projectUI(JSON.parse(JSON.stringify(events)), { sessionKey: 'cost-labels' })).toEqual(timeline)
})
it('keeps side-call label evidence within its committed lane', async () => {
  let seq = 0
  const event = (type: string, data: unknown, lane = 'main') =>
    ({
      ...row(type, data as any),
      seq: ++seq,
      id: `lane-label-${seq}`,
      ts: new Date(0).toISOString(),
      lane,
    }) as Event
  const caller = 'ext:agnes.judgment/main'
  const timeline = await projectUI(
    [
      event(
        'x/core/side-call-intent',
        { version: 1, binding: { effectId: 'side:same' }, audit: { caller, label: 'judgment.rules' } },
        'other',
      ),
      event('cost/ledger', {
        effectId: 'side:same',
        purpose: 'side-call',
        caller,
        model: 'j',
        tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
        creditSource: 'estimated',
      }),
    ],
    { sessionKey: 'lane-labels' },
  )
  expect(kind(timeline.nodes, 'cost')[0]?.label).toBeUndefined()
})
it('updates late audit labels without assigning an earlier cost node to the next turn', async () => {
  let seq = 0
  const event = (type: string, data: unknown) =>
    ({
      ...row(type, data as any),
      seq: ++seq,
      id: `late-label-${seq}`,
      ts: new Date(0).toISOString(),
      lane: 'main',
    }) as Event
  const caller = 'ext:agnes.judgment/main'
  const timeline = await projectUI(
    [
      event('turn/start', { turn: 1, trigger: 'prompt' }),
      event('cost/ledger', {
        effectId: 'side:old',
        purpose: 'side-call',
        caller,
        model: 'j',
        tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
        creditSource: 'estimated',
      }),
      event('turn/end', { turn: 1, reason: 'completed' }),
      event('turn/start', { turn: 2, trigger: 'prompt' }),
      event('x/core/side-call-intent', {
        version: 1,
        binding: { effectId: 'side:old' },
        audit: { caller, label: 'judgment.rules' },
      }),
    ],
    { sessionKey: 'late-labels' },
  )
  expect(timeline.turns?.[0]?.usage.calls[0]?.label).toBe('judgment.rules')
  expect(timeline.turns?.[1]?.nodeIds).not.toContain('late-label-2')
})
