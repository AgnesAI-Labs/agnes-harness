import {
  META_KEY,
  rpcError,
  type SessionWorkspaceChangesResult,
  type UIHistoryPage,
  type UINode,
  type UIOpeningResult,
  type UIProjectionUpdate,
  type UITimeline,
  type UITimelinePatch,
} from '@agnes/protocol'
import * as node from '@agnes/sdk'
import * as browser from '@agnes/sdk/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Emitter } from '../src/events.js'
import type { LedgerEvent, Session } from '../src/session.js'
import {
  applyUITimelinePatch,
  applyWindowedUITimelinePatch,
  OPENING_RETRY_MS,
  UIProjectionSync,
  type UIProjectionSyncOptions,
} from '../src/ui-projection-sync.js'
import { fakeEndpoint, flush } from './helpers/fake-endpoint.js'

afterEach(() => vi.useRealTimers())

describe('UIProjectionSync export', () => {
  it.each([
    ['node', node],
    ['browser', browser],
  ] as const)('is exported from the %s entry with its pure helpers', (_name, entry) => {
    expect(entry.UIProjectionSync).toBeTypeOf('function')
    expect(entry.applyUITimelinePatch).toBeTypeOf('function')
    expect(entry.applyWindowedUITimelinePatch).toBeTypeOf('function')
    expect(entry.REPROJECT_DEBOUNCE_MS).toBe(50)
    expect(entry.OPENING_RETRY_MS).toBe(500)
    expect(entry.MAX_DEFERRED_UI_OVERLAYS).toBe(512)
  })
})

const text = (id: string, seq: number, body = id): UINode =>
  ({ id, kind: 'assistant', seq, text: body, streaming: false }) as unknown as UINode

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function timeline(upto: number, nodes: UINode[]): UITimeline {
  return {
    sessionId: 's',
    generation: 1,
    upto,
    opState: null,
    nodes,
    turns: [
      { id: 'turn-1', status: 'completed', startSeq: 1, endSeq: upto, nodeIds: nodes.map((n) => n.id) },
    ],
  } as unknown as UITimeline
}

function patchOf(from: number, upto: number, totalNodes: number, changes: UITimelinePatch['changes']) {
  return {
    sessionId: 's',
    generation: 1,
    from,
    upto,
    totalNodes,
    opState: null,
    changes,
    turnChanges: [],
  } as UITimelinePatch
}

describe('the pure patch functions', () => {
  it.each([undefined, []])(
    'preserves or clears live status slots with %s without changing history coordinates',
    (slots) => {
      const original = [
        {
          slot: 'status.line' as const,
          extId: 'agnes/goal',
          payload: { text: 'Goal paused', level: 'info' },
        },
      ]
      const current = deepFreeze({ ...timeline(1, []), slots: original })
      const patch = deepFreeze({ ...patchOf(1, 2, 0, []), ...(slots ? { slots } : {}) })
      expect(applyUITimelinePatch(current, patch).slots).toEqual(slots ?? original)
      const window = applyWindowedUITimelinePatch(current, { startIndex: 0, totalNodes: 0 }, patch)
      expect(window.timeline.slots).toEqual(slots ?? original)
      expect(window.timeline.nodes).toEqual([])
      expect(window.coordinates.startIndex).toBe(0)
    },
  )

  it.each([undefined, [], [{ itemId: 'C', preview: 'C' }]])(
    'replaces pending input with %s without transcript changes',
    (pendingInputs) => {
      const original = [
        { itemId: 'B', preview: 'B' },
        { itemId: 'C', preview: 'C' },
      ]
      const current = deepFreeze({ ...timeline(1, []), pendingInputs: original })
      const patch = deepFreeze({ ...patchOf(1, 2, 0, []), ...(pendingInputs ? { pendingInputs } : {}) })
      const expected = pendingInputs ?? original
      expect(applyUITimelinePatch(current, patch).pendingInputs).toEqual(expected)
      expect(
        applyWindowedUITimelinePatch(current, { startIndex: 0, totalNodes: 0 }, patch).timeline.pendingInputs,
      ).toEqual(expected)
    },
  )
  it.each([
    [false, true, true],
    [true, false, false],
    [true, undefined, true],
    [undefined, undefined, undefined],
  ])('applies permission state %s -> %s without node changes', (before, yolo, expected) => {
    const current = deepFreeze({ ...timeline(1, []), ...(before === undefined ? {} : { yolo: before }) })
    const patch = deepFreeze({ ...patchOf(1, 2, 0, []), ...(yolo === undefined ? {} : { yolo }) })
    expect(applyUITimelinePatch(current, patch).yolo).toBe(expected)
    expect(applyWindowedUITimelinePatch(current, { startIndex: 0, totalNodes: 0 }, patch).timeline.yolo).toBe(
      expected,
    )
  })

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 2, JSON.parse('{"toString":"invalid"}')])(
    'rejects node index %o',
    (index) => {
      const current = deepFreeze(timeline(1, [text('a', 1)]))
      const patch = deepFreeze(
        patchOf(1, 2, 2, [
          { op: 'upsert', index, node: text('b', 2) },
          { op: 'upsert', index: 1, node: text('a', 1) },
        ]),
      )
      const coordinates = deepFreeze({ startIndex: 1, totalNodes: 2 })
      expect.soft(() => applyUITimelinePatch(current, patch)).toThrow('UI_PROJECTION_INDEX_OUT_OF_RANGE')
      expect
        .soft(() => applyWindowedUITimelinePatch(current, coordinates, patch))
        .toThrow('UI_PROJECTION_INDEX_OUT_OF_RANGE')
    },
  )

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid window coordinates starting at %s',
    (startIndex) => {
      const current = deepFreeze(timeline(1, [text('a', 1)]))
      const coordinates = deepFreeze({ startIndex, totalNodes: startIndex + 1 })
      expect(() => applyWindowedUITimelinePatch(current, coordinates, patchOf(1, 2, 1, []))).toThrow(
        'UI_PROJECTION_CURSOR_MISMATCH',
      )
    },
  )

  it('rejects duplicate prefix positions only for windows, preserving sequential full inserts', () => {
    const a = text('a', 1)
    const b = text('b', 2)
    const c = text('c', 3)
    const current = deepFreeze(timeline(1, [a]))
    const patch = deepFreeze(
      patchOf(1, 3, 3, [
        { op: 'upsert', index: 0, node: b },
        { op: 'upsert', index: 0, node: c },
      ]),
    )
    expect(applyUITimelinePatch(current, patch).nodes).toEqual([c, b, a])
    expect(() => applyWindowedUITimelinePatch(current, { startIndex: 2, totalNodes: 3 }, patch)).toThrow(
      'UI_PROJECTION_INDEX_OUT_OF_RANGE',
    )
  })

  it('matches the full projection when tail inserts replace the entire unloaded prefix', () => {
    const n = 64
    const prefix = Array.from({ length: n }, (_, i) => text(`old-${i}`, i + 1))
    const kept = text('kept', n + 1)
    const full = deepFreeze(timeline(n + 1, [...prefix, kept]))
    const suffix = deepFreeze(timeline(n + 1, [kept]))
    const coordinates = deepFreeze({ startIndex: n, totalNodes: n + 1 })
    const patch = deepFreeze(
      patchOf(n + 1, 2 * n + 1, n + 1, [
        ...prefix.map(({ id }) => ({ op: 'remove' as const, id })),
        ...prefix.map((_, i) => ({ op: 'upsert' as const, index: i + 1, node: text(`new-${i}`, n + 2 + i) })),
      ]),
    )
    const result = applyWindowedUITimelinePatch(suffix, coordinates, patch)
    expect(result.coordinates).toEqual({ startIndex: 0, totalNodes: n + 1 })
    expect(result.timeline.nodes).toEqual(applyUITimelinePatch(full, patch).nodes)
    expect(result.timeline.nodes[0]).toBe(kept)
  })

  it('advances the suffix past prefix inserts without reordering unseen changes', () => {
    const current = deepFreeze(timeline(2, [text('b', 2)]))
    const tail = text('tail', 5)
    const patch = deepFreeze(
      patchOf(2, 5, 5, [
        { op: 'upsert', index: 4, node: tail },
        { op: 'upsert', index: 1, node: text('y', 4) },
        { op: 'upsert', index: 0, node: text('x', 3) },
      ]),
    )
    const result = applyWindowedUITimelinePatch(current, { startIndex: 1, totalNodes: 2 }, patch)
    expect(result.coordinates).toEqual({ startIndex: 3, totalNodes: 5 })
    expect(result.timeline.nodes).toEqual([current.nodes[0], tail])
    expect(result.unseen.map(({ id, index }) => [id, index])).toEqual([
      ['tail', 4],
      ['y', 1],
      ['x', 0],
    ])
  })

  it('keep unchanged nodes and turns by identity and never write to their inputs', () => {
    const a = text('a', 1)
    const b = text('b', 2)
    const current = deepFreeze(timeline(2, [a, b]))
    const next = applyUITimelinePatch(
      current,
      deepFreeze(patchOf(2, 3, 2, [{ op: 'upsert', index: 1, node: text('b', 3, 'b2') }])),
    )
    expect(next.nodes[0]).toBe(a)
    expect(next.turns[0]).toBe(current.turns[0])
    const c = text('c', 3)
    const patch = deepFreeze(patchOf(2, 3, 3, [{ op: 'upsert', index: 2, node: c }]))
    const windowed = applyWindowedUITimelinePatch(current, { startIndex: 0, totalNodes: 2 }, patch)
    expect(windowed.timeline.nodes[0]).toBe(a)
    expect(windowed.timeline.nodes[1]).toBe(b)
    expect(windowed.timeline.nodes[2]).toBe(c)
    expect(windowed.timeline.turns[0]).toBe(current.turns[0])
    const empty = applyWindowedUITimelinePatch(
      deepFreeze(timeline(2, [])),
      { startIndex: 2, totalNodes: 2 },
      patch,
    )
    expect(empty.coordinates).toEqual({ startIndex: 2, totalNodes: 3 })
    expect(empty.timeline.nodes).toEqual([c])
  })
})

type Update = UIProjectionUpdate

function open(upto: number, nodes: UINode[], history?: UIOpeningResult['history']): UIOpeningResult {
  return {
    timeline: timeline(upto, nodes),
    history: history ?? { hasEarlier: false, startIndex: 0, totalNodes: nodes.length },
  } as UIOpeningResult
}

type OpeningArgs = Parameters<Session['projectUIOpening']>
type HistoryArgs = Parameters<Session['projectUIHistory']>
type PatchArgs = Parameters<Session['projectUIPatch']>

const beforeTail: UIOpeningResult['history'] = {
  hasEarlier: true,
  startIndex: 1,
  totalNodes: 2,
  cursor: 'before-tail' as never,
}
const olderNode: UINode = { kind: 'user', id: 'older', seq: 1, content: [] }
const olderPage: UIHistoryPage = {
  sessionId: 's',
  generation: 1,
  cut: 2,
  totalNodes: 2,
  startIndex: 0,
  nodes: [olderNode],
  turns: [],
  hasEarlier: false,
}

function deferRead<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const result = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { result, resolve, reject }
}

function waitForOpeningAbort(...[, request]: OpeningArgs): Promise<UIOpeningResult> {
  const signal = request?.signal
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

function harness(options: UIProjectionSyncOptions = {}, opening: UIOpeningResult = open(0, [])) {
  let receive: ((value: IteratorResult<LedgerEvent>) => void) | undefined
  const iterator = {
    next: () =>
      new Promise<IteratorResult<LedgerEvent>>((resolve) => {
        receive = resolve
      }),
    return: vi.fn(async () => ({ done: true, value: undefined }) as IteratorResult<LedgerEvent>),
  }
  const projectUIOpening = vi.fn(
    async (..._args: OpeningArgs): Promise<UIOpeningResult> => structuredClone(opening),
  )
  const projectUIHistory = vi.fn(async (..._args: HistoryArgs): Promise<UIHistoryPage> => {
    throw new Error('no history')
  })
  const projectUIPatch = vi.fn(
    async (...[after]: PatchArgs): Promise<Update> => ({
      kind: 'patch',
      patch: patchOf(after, after, 0, []),
    }),
  )
  const events = vi.fn((_opts?: unknown) => ({ [Symbol.asyncIterator]: () => iterator }))
  const sink = { timeline: vi.fn(), error: vi.fn(), event: vi.fn() }
  const sync = new UIProjectionSync(
    { events, projectUIOpening, projectUIHistory, projectUIPatch } as never,
    sink,
    options,
  )
  return {
    sync,
    sink,
    events,
    iterator,
    projectUIOpening,
    projectUIHistory,
    projectUIPatch,
    async emit(event: Partial<LedgerEvent> & { seq: number }) {
      receive?.({ done: false, value: { type: 'turn/start', ...event } as LedgerEvent })
      await Promise.resolve()
      await Promise.resolve()
    },
  }
}

function connection(state: 'connected' | 'reconnecting' = 'connected') {
  const emitter = new Emitter<string>()
  const c = {
    connectionState: state as string,
    on: (event: string, handler: (payload: unknown) => void) => emitter.on(event, handler),
    drop() {
      c.connectionState = 'reconnecting'
      emitter.emit('connectionStateChanged', 'reconnecting')
      emitter.emit('reconnecting', { reason: 'test' })
    },
    restore() {
      c.connectionState = 'connected'
      emitter.emit('connectionStateChanged', 'connected')
      emitter.emit('reconnected', { attempts: 1 })
    },
  }
  return c as unknown as NonNullable<UIProjectionSyncOptions['connection']> & typeof c
}

describe('UIProjectionSync options', () => {
  it('passes surface, opening bounds and the history page size, and keeps the TUI defaults otherwise', async () => {
    vi.useFakeTimers()
    const h = harness(
      { surface: 'web', opening: { maxNodes: 500, maxBytes: 2_097_152 }, historyLimit: 7 },
      open(4, [text('a', 4)], { hasEarlier: true, startIndex: 3, totalNodes: 4, cursor: 'c' as never }),
    )
    await h.sync.start()
    expect(h.projectUIOpening).toHaveBeenCalledWith(
      { surface: 'web', maxNodes: 500, maxBytes: 2_097_152 },
      { signal: expect.any(AbortSignal) },
    )
    await h.emit({ seq: 5 })
    await vi.advanceTimersByTimeAsync(50)
    expect(h.projectUIPatch).toHaveBeenLastCalledWith(
      4,
      undefined,
      { surface: 'web' },
      {
        signal: expect.any(AbortSignal),
      },
    )
    void h.sync.loadEarlier()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.projectUIHistory).toHaveBeenCalledWith(
      'c',
      { limit: 7, maxBytes: 2_097_152 },
      { signal: expect.any(AbortSignal) },
    )
    await h.sync.stop()
  })

  it('in share mode hands out the same node objects that were not changed', async () => {
    vi.useFakeTimers()
    const h = harness({ isolate: 'share' }, open(2, [text('a', 1), text('b', 2)]))
    h.projectUIPatch.mockImplementationOnce(async (after) => ({
      kind: 'patch',
      patch: deepFreeze(patchOf(after, 3, 3, [{ op: 'upsert', index: 2, node: text('c', 3) }])),
    }))
    await h.sync.start()
    const first = h.sink.timeline.mock.calls[0]?.[0] as UITimeline
    await h.emit({ seq: 3 })
    await vi.advanceTimersByTimeAsync(50)
    const second = h.sink.timeline.mock.calls[1]?.[0] as UITimeline
    expect(second.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c'])
    expect(second.nodes[0]).toBe(first.nodes[0])
    expect(second.nodes[1]).toBe(first.nodes[1])
    await h.sync.stop()
  })

  it('in the default clone mode never hands out the engine state itself', async () => {
    vi.useFakeTimers()
    const h = harness({}, open(2, [text('a', 1)]))
    await h.sync.start()
    const first = h.sink.timeline.mock.calls[0]?.[0] as UITimeline
    ;(first.nodes[0] as unknown as { text: string }).text = 'mutated by the consumer'
    await h.emit({ seq: 3 })
    await vi.advanceTimersByTimeAsync(50)
    const second = h.sink.timeline.mock.calls[1]?.[0] as UITimeline
    expect((second.nodes[0] as unknown as { text: string }).text).toBe('a')
    await h.sync.stop()
  })
})

describe('UIProjectionSync single flight', () => {
  it.each(['replace', 'aborted patch', 'aborted resync error'])(
    'keeps queued history consistent with the baseline after %s',
    async (outcome) => {
      const replace = outcome === 'replace'
      vi.useFakeTimers()
      const h = harness(
        {},
        open(4, [text('a', 4)], { hasEarlier: true, startIndex: 3, totalNodes: 4, cursor: 'c' as never }),
      )
      h.projectUIHistory.mockImplementationOnce(
        async () =>
          ({
            sessionId: 's',
            generation: 1,
            cut: 4,
            totalNodes: 4,
            startIndex: 2,
            nodes: [text('z', 2)],
            turns: [],
            hasEarlier: true,
            cursor: 'd',
          }) as unknown as UIHistoryPage,
      )
      await h.sync.start()
      const pending = deferRead<Update>()
      h.projectUIPatch.mockImplementationOnce(() => pending.result)
      await h.emit({ seq: 5 })
      await vi.advanceTimersByTimeAsync(50)
      expect(h.projectUIPatch).toHaveBeenCalledTimes(1)
      const earlier = h.sync.loadEarlier()
      expect(h.sync.loadEarlier()).toBe(earlier)
      const resync = replace ? undefined : h.sync.resync()
      const patchSignal = h.projectUIPatch.mock.calls[0]?.[3]?.signal
      expect(patchSignal?.aborted).toBe(!replace)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.projectUIHistory).not.toHaveBeenCalled()
      expect(h.projectUIOpening).toHaveBeenCalledTimes(1)
      if (replace)
        h.projectUIOpening.mockResolvedValueOnce(
          open(5, [text('a', 4)], { hasEarlier: true, startIndex: 3, totalNodes: 4, cursor: 'new' as never }),
        )
      if (replace) pending.resolve({ kind: 'replace', timeline: timeline(5, []) })
      else if (outcome === 'aborted patch')
        pending.resolve({
          kind: 'patch',
          patch: patchOf(4, 5, 4, [{ op: 'upsert', index: 2, node: text('z', 2, 'stale overlay') }]),
        })
      else
        pending.reject(
          Object.assign(new Error('resync'), { data: { code: 'UI_PROJECTION_RESYNC_REQUIRED' } }),
        )
      expect(await earlier).toBe(!replace)
      await resync
      expect(h.projectUIHistory).toHaveBeenCalledTimes(replace ? 0 : 1)
      if (!replace) expect(h.sink.timeline.mock.calls[1]?.[0].nodes).toEqual([text('z', 2), text('a', 4)])
      expect(h.projectUIOpening).toHaveBeenCalledTimes(2)
      expect(h.sink.timeline.mock.calls.map(([value, window]) => [value.upto, window.reason])).toEqual(
        replace
          ? [
              [4, 'opening'],
              [5, 'opening'],
            ]
          : [
              [4, 'opening'],
              [4, 'history'],
              [4, 'opening'],
            ],
      )
      expect(h.sink.error).not.toHaveBeenCalled()
      await h.sync.stop()
    },
  )

  it.each(['refused', 'wrong cut'])('reopens on a %s history response', async (failure) => {
    const h = harness({}, open(2, [text('tail', 2)], beforeTail))
    if (failure === 'refused') h.projectUIHistory.mockRejectedValueOnce(new Error('SESSION_FORBIDDEN'))
    else h.projectUIHistory.mockResolvedValueOnce({ ...olderPage, cut: 1 })
    await h.sync.start()
    expect(await h.sync.loadEarlier()).toBe(false)
    expect(h.sink.timeline.mock.calls.map(([, window]) => window.reason)).toEqual(['opening', 'opening'])
    await h.sync.stop()
  })

  it.each(['stop', 'reconnect'])('drops a late history page after %s', async (action) => {
    const conn = connection()
    const h = harness({ connection: conn }, open(2, [text('tail', 2)], beforeTail))
    const pending = deferRead<UIHistoryPage>()
    h.projectUIHistory.mockImplementationOnce(() => pending.result)
    await h.sync.start()
    const earlier = h.sync.loadEarlier()
    if (action === 'stop') await h.sync.stop()
    else {
      h.projectUIOpening.mockResolvedValueOnce(
        open(3, [text('fresh', 3)], {
          ...beforeTail,
          cursor: 'fresh' as never,
        }),
      )
      conn.drop()
      conn.restore()
    }
    const aborted = h.projectUIHistory.mock.calls[0]?.[2]?.signal?.aborted
    pending.resolve(olderPage)
    expect(await earlier).toBe(false)
    await flush()
    expect(aborted).toBe(true)
    expect(h.sink.timeline.mock.calls.map(([value, window]) => [value.upto, window.reason])).toEqual(
      action === 'stop'
        ? [[2, 'opening']]
        : [
            [2, 'opening'],
            [3, 'opening'],
          ],
    )
    expect(h.projectUIHistory.mock.calls.map(([cursor]) => cursor)).toEqual(['before-tail'])
    await h.sync.stop()
  })

  it('loads a new tail, overlays history at the opening cut and reopens for a new prefix node', async () => {
    vi.useFakeTimers()
    const b = text('b', 2, 'updated')
    const c = text('c', 3)
    const d = text('d', 4)
    const h = harness(
      {},
      open(3, [c], { hasEarlier: true, startIndex: 2, totalNodes: 3, cursor: 'c' as never }),
    )
    h.projectUIPatch.mockResolvedValueOnce({
      kind: 'patch',
      patch: patchOf(3, 4, 4, [
        { op: 'upsert', index: 1, node: b },
        { op: 'upsert', index: 3, node: d },
      ]),
    })
    h.projectUIHistory.mockResolvedValueOnce({
      sessionId: 's',
      generation: 1,
      cut: 3,
      totalNodes: 3,
      startIndex: 1,
      nodes: [text('b', 2)],
      turns: [],
      hasEarlier: true,
      cursor: 'earlier' as never,
    })
    await h.sync.start()
    await h.emit({ seq: 4 })
    await vi.advanceTimersByTimeAsync(50)
    expect(h.sink.timeline).toHaveBeenLastCalledWith(
      expect.objectContaining({ nodes: [c, d] }),
      expect.objectContaining({ reason: 'live', startIndex: 2 }),
    )
    expect(await h.sync.loadEarlier()).toBe(true)
    expect(h.sink.timeline).toHaveBeenLastCalledWith(
      expect.objectContaining({ nodes: [b, c, d] }),
      expect.objectContaining({ reason: 'history', startIndex: 1 }),
    )
    const added = text('new', 5)
    h.projectUIPatch.mockResolvedValueOnce({
      kind: 'patch',
      patch: patchOf(4, 5, 5, [{ op: 'upsert', index: 0, node: added }]),
    })
    h.projectUIOpening.mockResolvedValueOnce(open(5, [added, text('a', 1), b, c, d]))
    await h.emit({ seq: 5 })
    await vi.advanceTimersByTimeAsync(50)
    expect(h.sink.timeline).toHaveBeenLastCalledWith(
      expect.objectContaining({ upto: 5 }),
      expect.objectContaining({ reason: 'opening' }),
    )
    expect(h.sink.error).not.toHaveBeenCalled()
    await h.sync.stop()
  })

  it('folds any number of refreshes during a patch into at most one more', async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.sync.start()
    let finish!: (value: Update) => void
    h.projectUIPatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    h.sync.refresh()
    await vi.advanceTimersByTimeAsync(50)
    expect(h.projectUIPatch).toHaveBeenCalledTimes(1)
    // Spread out, so the debounce window alone cannot fold them.
    for (let i = 0; i < 5; i++) {
      h.sync.refresh()
      await vi.advanceTimersByTimeAsync(60)
    }
    finish({ kind: 'patch', patch: patchOf(0, 0, 0, []) })
    await vi.advanceTimersByTimeAsync(200)
    expect(h.projectUIPatch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(h.projectUIPatch).toHaveBeenCalledTimes(2)
    await h.sync.stop()
  })
})

describe('UIProjectionSync first opening failure', () => {
  it.each(['retired read', 'worker busy', 'denied', 'cancelled'] as const)(
    'settles a final patch after %s without waiting for another event',
    async (failure) => {
      vi.useFakeTimers()
      const h = harness()
      await h.sync.start()
      const error = {
        'retired read': rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' }),
        'worker busy': rpcError('OVERLOADED'),
        denied: rpcError('CAPABILITY_DENIED'),
        cancelled: rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }),
      }[failure]
      h.projectUIPatch.mockRejectedValueOnce(error).mockResolvedValueOnce({
        kind: 'patch',
        patch: patchOf(0, 1, 0, []),
      })
      await h.emit({ seq: 1, type: 'turn/end' })
      await vi.advanceTimersByTimeAsync(30_000)
      const temporary = failure === 'retired read' || failure === 'worker busy'
      expect(h.projectUIPatch).toHaveBeenCalledTimes(temporary ? 2 : 1)
      expect(h.sink.timeline.mock.lastCall?.[0]).toMatchObject({ upto: temporary ? 1 : 0 })
      await h.sync.stop()
    },
  )

  it('rejects start() and schedules nothing in reject mode', async () => {
    vi.useFakeTimers()
    const h = harness({ openingFailure: 'reject' })
    h.projectUIOpening.mockRejectedValueOnce(new Error('UI_PROJECTION_NODE_TOO_LARGE'))
    await expect(h.sync.start()).rejects.toThrow('UI_PROJECTION_NODE_TOO_LARGE')
    await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS * 3)
    expect(h.projectUIOpening).toHaveBeenCalledTimes(1)
    expect(h.events).not.toHaveBeenCalled()
    expect(h.sink.error).not.toHaveBeenCalled()
  })

  it.each(['temporary', 'denied', 'retired'] as const)(
    'recovers from transient opening failures without polling after a refusal (%s)',
    async (reason) => {
      vi.useFakeTimers()
      const h = harness()
      if (reason === 'temporary') {
        h.projectUIOpening.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'))
      } else {
        h.projectUIOpening.mockRejectedValue(
          reason === 'denied'
            ? rpcError('CAPABILITY_DENIED')
            : rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' }),
        )
      }
      await h.sync.start()
      expect(h.sink.error).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS * 2)
      expect(h.projectUIOpening).toHaveBeenCalledTimes(reason === 'denied' ? 1 : 2)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(h.projectUIOpening).toHaveBeenCalledTimes({ denied: 1, temporary: 3, retired: 5 }[reason])
      expect(h.events).toHaveBeenCalledTimes(reason === 'temporary' ? 1 : 0)
      await h.sync.stop()
    },
  )
})

it.each([true, false])(
  'bounds polling while waiting for Worker admission (completes=%s)',
  async (completes) => {
    vi.useFakeTimers()
    const h = harness()
    let ready = false
    h.projectUIOpening.mockImplementation(async () => {
      if (!ready) throw rpcError('OVERLOADED')
      return open(1, [])
    })
    await h.sync.start()
    await vi.advanceTimersByTimeAsync(90_000)
    expect(h.events).not.toHaveBeenCalled()
    ready = completes
    await vi.advanceTimersByTimeAsync(120_000)
    const attempts = h.projectUIOpening.mock.calls.length
    expect(attempts).toBeGreaterThan(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.projectUIOpening).toHaveBeenCalledTimes(attempts)
    expect(h.events).toHaveBeenCalledTimes(completes ? 1 : 0)
    await h.sync.stop()
  },
)

describe('UIProjectionSync connection gate', () => {
  it('sends no patch while reconnecting and reopens exactly once when connected again', async () => {
    vi.useFakeTimers()
    const conn = connection()
    const h = harness({ connection: conn })
    await h.sync.start()
    conn.drop()
    // The SDK resends missed events before it reports `reconnected`.
    for (let seq = 1; seq <= 5; seq++) await h.emit({ seq })
    h.sync.refresh()
    await vi.advanceTimersByTimeAsync(1000)
    expect(h.projectUIPatch).not.toHaveBeenCalled()
    expect(h.projectUIOpening).toHaveBeenCalledTimes(1)
    conn.restore()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.projectUIOpening).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(h.projectUIOpening).toHaveBeenCalledTimes(2)
    await h.sync.stop()
  })

  it('drops a patch result that was in flight when the connection went away', async () => {
    vi.useFakeTimers()
    const conn = connection()
    const h = harness({ connection: conn })
    await h.sync.start()
    let finish!: (value: Update) => void
    h.projectUIPatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await h.emit({ seq: 1 })
    await vi.advanceTimersByTimeAsync(50)
    conn.drop()
    expect(h.projectUIPatch.mock.calls[0]?.[3]?.signal?.aborted).toBe(true)
    finish({ kind: 'replace', timeline: timeline(1, [text('unbounded', 1)]) })
    await vi.advanceTimersByTimeAsync(1000)
    expect(h.sink.timeline).toHaveBeenCalledTimes(1)
    expect(h.projectUIOpening).toHaveBeenCalledTimes(1)
    conn.restore()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.projectUIOpening).toHaveBeenCalledTimes(2)
    await h.sync.stop()
  })

  it('does not open until the connection is up', async () => {
    vi.useFakeTimers()
    const conn = connection('reconnecting')
    const h = harness({ connection: conn })
    const started = h.sync.start()
    await vi.advanceTimersByTimeAsync(100)
    expect(h.projectUIOpening).not.toHaveBeenCalled()
    conn.restore()
    await started
    expect(h.projectUIOpening).toHaveBeenCalledTimes(1)
    await h.sync.stop()
  })
})

describe('UIProjectionSync event bypass', () => {
  it('passes each later event once and projects turn completion without the ordinary delay', async () => {
    vi.useFakeTimers()
    const h = harness({}, open(3, []))
    await h.sync.start()
    await h.emit({ seq: 2 })
    await h.emit({ seq: 4, type: 'turn/end' })
    expect(h.projectUIPatch).toHaveBeenCalledWith(
      3,
      undefined,
      { surface: 'tui' },
      {
        signal: expect.any(AbortSignal),
      },
    )
    await h.emit({ seq: 4, type: 'turn/end' })
    expect(h.sink.event.mock.calls.map(([event]) => (event as LedgerEvent).seq)).toEqual([4])
    await h.sync.stop()
  })
})

describe('UIProjectionSync review fixes', () => {
  it.each([false, true])(
    'reads changes anew after a same-cut opening (compact summaries: %s)',
    async (compact) => {
      const opening = { ...open(2, []), timeline: { ...timeline(2, []), turns: [] } }
      const old = deferRead<SessionWorkspaceChangesResult>()
      const changes: SessionWorkspaceChangesResult = {
        scope: 'session',
        revision: 'a'.repeat(64),
        fromSeq: 0,
        toSeq: 2,
        observedAt: '2026-01-01T00:00:00Z',
        turn: null,
        truncated: false,
        unrecorded: false,
        files: [],
      }
      const denied = rpcError('CAPABILITY_DENIED')
      const full = vi
        .fn((): SessionWorkspaceChangesResult | Promise<SessionWorkspaceChangesResult> => changes)
        .mockImplementationOnce(() => old.result)
      const marks = { mode: 'marks', files: [], count: 0, truncated: false, unrecorded: false }
      const summary = vi.fn(() => marks)
      const remote = fakeEndpoint({
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { _meta: { [META_KEY]: { workspaceChangeSummary: compact } } },
        }),
        '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 2, resolvedProfileHash: null }),
        '_agnes/v1/session.projectUIOpening': () => opening,
        '_agnes/v1/session.workspace.changes': full,
        '_agnes/v1/session.workspace.changeSummary': summary,
      })
      const client = node.createClient({
        transport: { kind: 'inproc', endpoint: remote.endpoint },
        journal: node.memoryJournal(),
      })
      const session = await client.session.attach('s')
      const sink = { timeline: vi.fn(), error: vi.fn() }
      const first = new UIProjectionSync(session, sink)
      const second = new UIProjectionSync(session, sink)
      try {
        await first.start()
        await second.start()
        const previous = Promise.allSettled([
          session.workspaceChanges(),
          session.workspaceChangeSummary('count'),
        ])
        await flush()
        expect(full).toHaveBeenCalledTimes(1)
        expect(summary).not.toHaveBeenCalled()

        await first.resync()
        expect(sink.timeline).toHaveBeenCalledTimes(3)
        expect(sink.timeline).toHaveBeenLastCalledWith(opening.timeline, {
          startIndex: 0,
          totalNodes: 0,
          hasEarlier: false,
          reason: 'opening',
        })
        full.mockImplementationOnce(() => {
          throw denied
        })
        const next = [
          session.workspaceChanges(),
          session.workspaceChangeSummary('count'),
          session.workspaceChangeSummary('marks'),
        ].map((request) => request.catch((error: unknown) => error))
        await flush()
        expect(full).toHaveBeenCalledTimes(2)
        expect(summary).not.toHaveBeenCalled()
        for (const result of await Promise.all(next)) expect(result).toMatchObject({ code: denied.code })
        old.resolve(changes)
        await expect(previous).resolves.toMatchObject([
          { status: 'fulfilled', value: changes },
          { status: 'fulfilled', value: { mode: 'count', count: 0 } },
        ])

        await second.resync()
        const [count, files] = await Promise.all([
          session.workspaceChangeSummary('count'),
          session.workspaceChangeSummary('marks'),
        ])
        expect(count).toMatchObject({ mode: 'count', count: 0 })
        expect(files).toEqual(marks)
        if (compact) {
          expect(full).toHaveBeenCalledTimes(2)
          expect(
            remote.calls.filter(({ method }) => method === '_agnes/v1/session.workspace.changeSummary'),
          ).toEqual([
            {
              method: '_agnes/v1/session.workspace.changeSummary',
              params: { sessionId: 's', mode: 'marks' },
            },
          ])
        } else {
          expect(full).toHaveBeenCalledTimes(3)
          expect(summary).not.toHaveBeenCalled()
        }
      } finally {
        old.resolve(changes)
        await Promise.all([first.stop(), second.stop()])
        await client.close()
      }
    },
  )

  it('keeps start() pending across a drop during the first opening in reject mode', async () => {
    vi.useFakeTimers()
    const conn = connection()
    const h = harness({ connection: conn, openingFailure: 'reject' }, open(2, [text('a', 1)]))
    h.projectUIOpening.mockImplementationOnce(waitForOpeningAbort)
    let settled = false
    const started = h.sync.start().then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(0)
    conn.drop()
    expect(h.projectUIOpening.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(settled).toBe(false)
    expect(h.sink.timeline).not.toHaveBeenCalled()
    conn.restore()
    await started
    expect(h.projectUIOpening).toHaveBeenCalledTimes(2)
    expect(h.sink.timeline).toHaveBeenCalledTimes(1)
    expect(h.events).toHaveBeenCalledExactlyOnceWith({ cursor: { fromSeq: 2, generation: 1 } })
    expect(h.sink.error).not.toHaveBeenCalled()
    await h.sync.stop()
  })

  it('keeps a legacy reopen in the queue and patches from the latest connection opening', async () => {
    vi.useFakeTimers()
    const conn = connection()
    const h = harness({ connection: conn })
    await h.sync.start()
    const pending = deferRead<UIOpeningResult>()
    h.projectUIOpening
      .mockImplementationOnce(() => pending.result)
      .mockResolvedValueOnce(open(4, [text('tail', 4)]))
    const stale = h.sync.resync()
    for (let i = 0; i < 2; i++) {
      conn.drop()
      conn.restore()
    }
    expect(h.projectUIOpening.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS)
    expect(h.projectUIOpening).toHaveBeenCalledTimes(2)
    expect(h.projectUIPatch).not.toHaveBeenCalled()
    pending.resolve(open(3, [text('stale', 3)]))
    await stale
    await vi.advanceTimersByTimeAsync(0)
    h.projectUIPatch.mockResolvedValueOnce({ kind: 'patch', patch: patchOf(4, 5, 1, []) })
    await h.emit({ seq: 5, type: 'turn/end' })
    await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS * 2)
    expect(h.projectUIPatch).toHaveBeenCalledExactlyOnceWith(
      4,
      undefined,
      { surface: 'tui' },
      {
        signal: expect.any(AbortSignal),
      },
    )
    expect(h.projectUIOpening).toHaveBeenCalledTimes(3)
    expect(h.sink.timeline.mock.calls.map(([value]) => value.upto)).toEqual([0, 4, 5])
    expect(h.sink.error).not.toHaveBeenCalled()
    await h.sync.stop()
  })

  it.each([
    ['subscribes from the replacement opening', false],
    ['skips the queued opening after stop', true],
  ] as const)('supersedes the first opening during resync and %s', async (_name, stop) => {
    vi.useFakeTimers()
    const h = harness({}, open(2, []))
    const pending = deferRead<UIOpeningResult>()
    h.projectUIOpening.mockImplementationOnce(() => pending.result)
    const started = h.sync.start()
    const resync = h.sync.resync()
    expect(h.projectUIOpening.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    if (stop) await h.sync.stop()
    pending.resolve(open(1, []))
    await Promise.all([started, resync])
    await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS * 2)
    expect(h.sink.error).not.toHaveBeenCalled()
    expect(h.projectUIOpening).toHaveBeenCalledTimes(stop ? 1 : 2)
    expect(h.sink.timeline.mock.calls.map(([value]) => value.upto)).toEqual(stop ? [] : [2])
    if (stop) expect(h.events).not.toHaveBeenCalled()
    else expect(h.events).toHaveBeenCalledExactlyOnceWith({ cursor: { fromSeq: 2, generation: 1 } })
    await h.sync.stop()
  })

  it('ignores old opening completions across an A to B to A switch', async () => {
    vi.useFakeTimers()
    const a = harness()
    const b = harness()
    const nextA = harness({}, open(4, [text('current', 4)]))
    const pendingA = deferRead<UIOpeningResult>()
    a.projectUIOpening.mockImplementationOnce(() => pendingA.result)
    b.projectUIOpening.mockImplementationOnce(waitForOpeningAbort)
    const first = a.sync.start()
    const middle = b.sync.start()
    await a.sync.stop()
    expect(a.projectUIOpening.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(b.projectUIOpening.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    await b.sync.stop()
    await middle
    await nextA.sync.start()
    pendingA.resolve(open(2, [text('stale', 2)]))
    await first
    await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS * 2)
    for (const h of [a, b]) {
      expect(h.events).not.toHaveBeenCalled()
      expect(h.sink.timeline).not.toHaveBeenCalled()
      expect(h.sink.error).not.toHaveBeenCalled()
    }
    expect(nextA.events).toHaveBeenCalledExactlyOnceWith({ cursor: { fromSeq: 4, generation: 1 } })
    await nextA.sync.stop()
  })

  it('holds the queue after the SDK cancels its local wait and until the remote reply', async () => {
    const pending = deferRead<UIOpeningResult>()
    const result = { ...open(2, []), timeline: { ...timeline(2, []), turns: [] } }
    const project = vi
      .fn(async (): Promise<UIOpeningResult> => result)
      .mockImplementationOnce(() => pending.result)
    const cancel = vi.fn(() => ({}))
    const remote = fakeEndpoint({
      initialize: () => ({
        protocolVersion: 1,
        agentCapabilities: {
          _meta: {
            [META_KEY]: { sessionReadCancellation: ['session.workspace.browse', 'session.projectUIOpening'] },
          },
        },
      }),
      '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 2, resolvedProfileHash: null }),
      '_agnes/v1/session.projectUIOpening': project,
      '_agnes/v1/session.read.cancel': cancel,
    })
    const client = node.createClient({
      transport: { kind: 'inproc', endpoint: remote.endpoint },
      journal: node.memoryJournal(),
      authProviders: { local: () => node.localAuth() },
    })
    try {
      const session = await client.session.attach('s')
      const h = harness()
      h.projectUIOpening.mockImplementation(session.projectUIOpening.bind(session))
      const started = h.sync.start()
      await flush()
      const resync = h.sync.resync()
      await flush()
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(project).toHaveBeenCalledTimes(1)
      expect(h.events).not.toHaveBeenCalled()
      pending.resolve({ ...result, timeline: { ...result.timeline, upto: 1 } })
      await Promise.all([started, resync])
      expect(project).toHaveBeenCalledTimes(2)
      expect(h.events).toHaveBeenCalledExactlyOnceWith({ cursor: { fromSeq: 2, generation: 1 } })
      await h.sync.stop()
    } finally {
      await client.close()
    }
  })

  it.each(['advertised', 'legacy'])(
    'drains canceled history on the %s endpoint before reopening or patching',
    async (peer) => {
      vi.useFakeTimers()
      const pending = deferRead<UIHistoryPage>()
      const project = vi
        .fn(async (): Promise<UIHistoryPage> => olderPage)
        .mockImplementationOnce(() => pending.result)
      const cancel = vi.fn(() => ({}))
      const remote = fakeEndpoint({
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities:
            peer === 'legacy'
              ? {}
              : {
                  _meta: { [META_KEY]: { sessionReadCancellation: ['session.projectUIHistory'] } },
                },
        }),
        '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 2, resolvedProfileHash: null }),
        '_agnes/v1/session.projectUIHistory': project,
        '_agnes/v1/session.read.cancel': cancel,
      })
      const client = node.createClient({
        transport: { kind: 'inproc', endpoint: remote.endpoint },
        journal: node.memoryJournal(),
        authProviders: { local: () => node.localAuth() },
        timeouts: { request: 100 },
      })
      try {
        const session = await client.session.attach('s')
        const h = harness({}, open(2, [text('tail', 2)], beforeTail))
        h.projectUIHistory.mockImplementation(session.projectUIHistory.bind(session))
        const updated = { ...olderNode, summary: 'updated by the live patch' }
        h.projectUIPatch.mockResolvedValueOnce({
          kind: 'patch',
          patch: patchOf(2, 3, 2, [{ op: 'upsert', index: 0, node: updated }]),
        })
        await h.sync.start()
        const earlier = h.sync.loadEarlier()
        expect(h.sync.loadEarlier()).toBe(earlier)
        const settled = vi.fn()
        void earlier.then(settled)
        await flush()
        const resync = h.sync.resync()
        await h.emit({ seq: 3, type: 'turn/end' })
        await vi.advanceTimersByTimeAsync(99)
        expect(settled).toHaveBeenCalledExactlyOnceWith(false)
        expect(cancel).toHaveBeenCalledTimes(peer === 'legacy' ? 0 : 1)
        expect(h.projectUIOpening).toHaveBeenCalledTimes(1)
        expect(h.projectUIPatch).not.toHaveBeenCalled()
        if (peer === 'legacy') await vi.advanceTimersByTimeAsync(1)
        else pending.resolve(olderPage)
        await resync
        await flush()
        expect(h.projectUIPatch).toHaveBeenCalledExactlyOnceWith(
          2,
          undefined,
          { surface: 'tui' },
          {
            signal: expect.any(AbortSignal),
          },
        )
        expect(await h.sync.loadEarlier()).toBe(true)
        // A legacy endpoint can still deliver the abandoned reply after the SDK deadline.
        if (peer === 'legacy') pending.resolve(olderPage)
        await flush()
        expect(remote.inFlight()).toBe(0)
        expect(
          remote.calls
            .filter(({ method }) => method.endsWith('.projectUIHistory'))
            .map(({ params }) => params),
        ).toEqual([
          { sessionId: 's', cursor: 'before-tail', limit: 100 },
          { sessionId: 's', cursor: 'before-tail', limit: 100 },
        ])
        expect(h.sink.timeline.mock.calls.map(([value, window]) => [value.upto, window.reason])).toEqual([
          [2, 'opening'],
          [2, 'opening'],
          [3, 'live'],
          [3, 'history'],
        ])
        expect(h.sink.timeline.mock.lastCall?.[0].nodes[0]).toEqual(updated)
        await h.sync.stop()
      } finally {
        await client.close()
      }
    },
  )

  it.each(['advertised', 'legacy'])(
    'drains a canceled patch on the %s endpoint before rebuilding',
    async (peer) => {
      vi.useFakeTimers()
      const stale = deferRead<Update>()
      const independentPage = deferRead<typeof olderPage>()
      const updated: UINode = { ...olderNode, content: [{ type: 'text', text: 'updated by the new patch' }] }
      const project = vi
        .fn(
          async (): Promise<Update> => ({
            kind: 'patch',
            patch: patchOf(3, 4, 2, [{ op: 'upsert', index: 0, node: updated }]),
          }),
        )
        .mockImplementationOnce(() => stale.result)
      const cancel = vi.fn(() => ({}))
      const remote = fakeEndpoint({
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: {
            _meta: {
              [META_KEY]: {
                sessionReadCancellation: [
                  'session.workspace.browse',
                  ...(peer === 'advertised' ? ['session.projectUIPatch'] : []),
                ],
              },
            },
          },
        }),
        '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 2, resolvedProfileHash: null }),
        '_agnes/v1/session.projectUIPatch': project,
        '_agnes/v1/session.projectUIHistory': vi
          .fn(async () => ({ ...olderPage, cut: 3 }))
          .mockImplementationOnce(() => independentPage.result),
        '_agnes/v1/session.read.cancel': cancel,
      })
      const handle = vi.spyOn(remote.endpoint, 'handle')
      const client = node.createClient({
        transport: { kind: 'inproc', endpoint: remote.endpoint },
        journal: node.memoryJournal(),
        authProviders: { local: () => node.localAuth() },
        timeouts: { request: 100 },
      })
      const h = harness({}, open(2, [text('tail', 2)], beforeTail))
      try {
        const session = await client.session.attach('s')
        h.projectUIPatch.mockImplementation(session.projectUIPatch.bind(session))
        h.projectUIHistory.mockImplementation(session.projectUIHistory.bind(session))
        await h.sync.start()
        h.projectUIOpening.mockResolvedValueOnce(
          open(3, [text('fresh', 3)], { ...beforeTail, cursor: 'fresh' as never }),
        )
        await h.emit({ seq: 3, type: 'turn/end' })
        await flush()
        expect(project).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(40)
        const independent = session.projectUIHistory(beforeTail.cursor)
        const resync = h.sync.resync()
        await h.emit({ seq: 4, type: 'turn/end' })
        independentPage.resolve(olderPage)
        await expect(independent).resolves.toEqual(olderPage)
        await vi.advanceTimersByTimeAsync(59)
        const requests = () =>
          handle.mock.calls.flatMap(([frame]) =>
            'id' in frame && 'method' in frame && frame.method === '_agnes/v1/session.projectUIPatch'
              ? [frame]
              : [],
          )
        const readId = (requests()[0]?._meta?.[META_KEY] as { readRequestId?: string } | undefined)
          ?.readRequestId
        if (peer === 'advertised') {
          expect(readId).toEqual(expect.any(String))
          expect(cancel).toHaveBeenCalledExactlyOnceWith(
            { sessionId: 's', requestId: readId },
            expect.anything(),
          )
        } else {
          expect(requests()[0]?._meta).toBeUndefined()
          expect(cancel).not.toHaveBeenCalled()
        }
        expect(h.projectUIOpening).toHaveBeenCalledTimes(1)
        expect(project).toHaveBeenCalledTimes(1)
        expect(h.sink.timeline.mock.calls.map(([value]) => value.upto)).toEqual([2])
        if (peer === 'legacy') await vi.advanceTimersByTimeAsync(1)
        else
          stale.reject(
            Object.assign(new Error('resync'), { data: { code: 'UI_PROJECTION_RESYNC_REQUIRED' } }),
          )
        await resync
        await flush()
        expect(requests().map(({ params }) => params)).toEqual([
          { sessionId: 's', after: 2, surface: 'tui' },
          { sessionId: 's', after: 3, surface: 'tui' },
        ])
        expect(h.projectUIPatch.mock.calls.map(([, , , options]) => options?.signal?.aborted)).toEqual([
          true,
          false,
        ])
        if (peer === 'legacy') stale.resolve({ kind: 'patch', patch: patchOf(2, 99, 2, []) })
        expect(await h.sync.loadEarlier()).toBe(true)
        await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS * 2)
        expect(h.projectUIOpening).toHaveBeenCalledTimes(2)
        expect(project).toHaveBeenCalledTimes(2)
        expect(cancel).toHaveBeenCalledTimes(peer === 'advertised' ? 1 : 0)
        expect(h.sink.timeline.mock.calls.map(([value, window]) => [value.upto, window.reason])).toEqual([
          [2, 'opening'],
          [3, 'opening'],
          [4, 'live'],
          [4, 'history'],
        ])
        expect(h.sink.timeline.mock.lastCall?.[0].nodes).toEqual([updated, text('fresh', 3)])
        expect(h.sink.error).not.toHaveBeenCalled()
        expect(remote.inFlight()).toBe(0)
      } finally {
        await h.sync.stop()
        await client.close()
      }
    },
  )

  it('retries a patch that failed with an ordinary error', async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.sync.start()
    h.projectUIPatch.mockRejectedValueOnce(new Error('unavailable'))
    await h.emit({ seq: 1 })
    await vi.advanceTimersByTimeAsync(50)
    expect(h.sink.error).toHaveBeenCalledTimes(1)
    expect(h.projectUIPatch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS)
    expect(h.projectUIPatch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(OPENING_RETRY_MS * 3)
    expect(h.projectUIPatch).toHaveBeenCalledTimes(2)
    await h.sync.stop()
  })
})

describe('UIProjectionSync previews', () => {
  it('projects a stream start immediately and retains terminal urgency behind an in-flight patch', async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.sync.start()
    let finish!: (value: Update) => void
    h.projectUIPatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await h.emit({ seq: 1, type: 'assistant/output', data: { state: 'started' } } as Partial<LedgerEvent> & {
      seq: number
    })
    expect(h.projectUIPatch).toHaveBeenCalledTimes(1)
    await h.emit({ seq: 2, type: 'turn/end' })
    expect(h.projectUIPatch).toHaveBeenCalledTimes(1)
    finish({ kind: 'patch', patch: patchOf(0, 1, 0, []) })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.projectUIPatch).toHaveBeenCalledTimes(2)
    expect(h.projectUIPatch).toHaveBeenLastCalledWith(
      1,
      undefined,
      { surface: 'tui' },
      {
        signal: expect.any(AbortSignal),
      },
    )
    await h.sync.stop()
  })

  it('asks for previews on the attach and forwards them until stopped', async () => {
    const iterator = {
      next: () => new Promise<IteratorResult<LedgerEvent>>(() => undefined),
      return: vi.fn(async () => ({ done: true, value: undefined }) as IteratorResult<LedgerEvent>),
    }
    const events = vi.fn((_opts?: unknown) => ({ [Symbol.asyncIterator]: () => iterator }))
    let deliver: ((p: unknown) => void) | undefined
    const off = vi.fn()
    const onPreview = vi.fn((fn: (p: unknown) => void) => {
      deliver = fn
      return off
    })
    const preview = vi.fn()
    const sync = new UIProjectionSync(
      {
        events,
        onPreview,
        projectUIOpening: async () => open(3, []),
        projectUIHistory: async () => {
          throw new Error('no history')
        },
        projectUIPatch: async () => {
          throw new Error('no patch')
        },
      } as never,
      { timeline: vi.fn(), preview, error: vi.fn() },
    )
    await sync.start()
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ preview: true }))
    const p = { sessionId: 's', lane: 'main', effectId: 'e1', stream: 'text', offset: 0, delta: 'hi' }
    deliver?.(p)
    expect(preview).toHaveBeenCalledWith(p)
    await sync.stop()
    expect(off).toHaveBeenCalled()
    deliver?.(p)
    expect(preview).toHaveBeenCalledTimes(1)
  })
})
