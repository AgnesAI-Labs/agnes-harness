import { randomUUID } from 'node:crypto'
import type { ChildExecutionState } from '@agnes/core-child-control/child/types'
import type { Event, Seq } from '@agnes/core-common/types'
import type { ScanQuery } from '@agnes/core-ledger/log/storage'
import { ChildTraceCache } from '@agnes/core-ledger/project/child-trace-cache'
import { projectUI, UIProjectionCell } from '@agnes/core-ledger/project/ui'
import type { Provider, UISpan } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Kernel } from '../src/kernel.js'
import {
  answerThenHang,
  cancel,
  childRows,
  closeKernels,
  hangingProvider,
  row,
  scripted,
  setupWith,
  slowCommits,
  spawnChild,
  spawnTurn,
  subagentSpan,
  uncachedProjection,
  until,
  wait,
} from './helpers/child-traces.js'
import { actor } from './helpers/open-session.js'

const setup = (provider: Provider) => setupWith(provider, (options) => Kernel.create(options))

afterEach(closeKernels)

describe('cancelled child trace settlement', () => {
  it('cancel() waits for the terminal record and final child rows', async () => {
    const { storage, parent } = await setup(hangingProvider())
    const handle = await spawnChild(parent, 'child work')
    const slow = slowCommits(storage, () => handle.key)
    const running = handle.run('child work').catch((error: unknown) => error)
    expect(
      await until(async () =>
        (await childRows(storage, handle.key)).some((e) => e.type === 'assistant/output'),
      ),
    ).toBe(true)

    slow.value = true
    await cancel(handle)
    const record = await storage.lookupByKey(handle.key)
    expect(record?.state).toBe('cancelled')
    const atCancel = (await childRows(storage, handle.key)).length
    expect((await childRows(storage, handle.key)).map((e) => e.type)).toContain('turn/end')

    await running
    const after = await childRows(storage, handle.key)
    expect(after.length).toBe(atCancel)
    expect(after.map((e) => e.type)).toContain('turn/end')
  })

  it('a web patch driven by the next parent event carries the child rows written after cancel', async () => {
    const { storage, parent } = await setup(hangingProvider())
    const handle = await spawnChild(parent, 'child work')
    const slow = slowCommits(storage, () => handle.key)
    const running = handle.run('child work').catch((error: unknown) => error)
    expect(
      await until(async () =>
        (await childRows(storage, handle.key)).some((e) => e.type === 'assistant/output'),
      ),
    ).toBe(true)
    await parent.d.log.append(spawnTurn(1, [handle.key]))
    const opening = await parent.projectUIOpening({ surface: 'web', maxNodes: 500, maxBytes: 1024 * 1024 })
    expect(subagentSpan(opening.timeline.turns, handle.key)?.children[0]?.status).toBe('running')

    slow.value = true
    await cancel(handle)
    await running
    await parent.d.log.append([row('user/message', { content: [{ type: 'text', text: 'next' }] })])
    const update = await parent.projectUIPatch(opening.timeline.upto, undefined, { surface: 'web' })
    if (update.kind !== 'patch') throw new Error('expected a live patch')
    const resent = update.patch.turnChanges.flatMap((change) => (change.op === 'upsert' ? [change.turn] : []))
    const nested = subagentSpan(resent, handle.key)
    expect(nested?.children[0]?.status).toBe('cancelled')
    expect(nested?.children[0]?.endSeq).toBeDefined()
    const full = await parent.projectUI()
    expect(resent.find((turn) => turn.id === 'turn:1')).toEqual(
      full.turns.find((turn) => turn.id === 'turn:1'),
    )
  })
})

/** One closed child turn with `calls` title calls, appended in one step to an open child session. */
async function childTurn(k: Kernel, childKey: string, turn: number, calls = 3) {
  const child = k.get(childKey)
  if (!child) throw new Error('child session is not open')
  await child.append([
    row('turn/start', { turn, trigger: 'prompt' }),
    ...Array.from({ length: calls }, (_, i) =>
      row('cost/ledger', {
        purpose: 'title',
        effectId: `call-${turn}-${i}`,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        creditSource: 'estimated',
        model: `model-${i}`,
        sourceTurn: turn,
      }),
    ),
    row('turn/end', { reason: 'completed', lastAssistantSeq: null }),
  ])
}

const readPatch = (session: import('../src/step/session.js').SessionImpl) =>
  session.projectUIPatch.bind(session) as (
    ...args: [...Parameters<typeof session.projectUIPatch>, signal: AbortSignal]
  ) => ReturnType<typeof session.projectUIPatch>

describe('web projection holds one session-level lock across probe and compute', () => {
  it.each([
    ['history', 'head'],
    ['history', 'older cut'],
    ['patch', 'head'],
    ['patch', 'older cut'],
    ['patch fallback', 'head'],
  ] as const)(
    'cancels child scan pages for %s at the %s and drains active reads before the next patch',
    async (projection, path) => {
      const { storage, k, parent } = await setup(scripted(['unused']))
      const first = await spawnChild(parent, 'first')
      const sibling = await spawnChild(parent, 'sibling')
      await childTurn(k, first.key, 1, 510)
      await childTurn(k, sibling.key, 1)
      await parent.d.log.append(spawnTurn(1, [first.key, sibling.key]))
      const cut = parent.lastSeq
      if (path === 'older cut') await parent.d.log.append(spawnTurn(2, []))
      const control = new AbortController()
      const reason = new Error('child probe cancelled')
      let releaseFirst = () => {}
      let releaseSibling = () => {}
      const firstPage = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const siblingPage = new Promise<void>((resolve) => {
        releaseSibling = resolve
      })
      const scan = storage.scan.bind(storage)
      const pages: string[] = []
      vi.spyOn(storage, 'scan').mockImplementation(async (key, query) => {
        if (key === first.key || key === sibling.key) {
          pages.push(key)
          await (key === first.key ? firstPage : siblingPage)
        }
        return scan(key, query)
      })
      const opts = { surface: 'web' } as const
      const history = parent.projectUIHistory.bind(parent) as (
        ...args: [...Parameters<typeof parent.projectUIHistory>, { signal: AbortSignal }]
      ) => ReturnType<typeof parent.projectUIHistory>
      const full = parent.projectUI.bind(parent) as (
        ...args: [...Parameters<typeof parent.projectUI>, signal: AbortSignal]
      ) => ReturnType<typeof parent.projectUI>
      const project = (signal: AbortSignal) => {
        if (projection === 'history') return history(cut, 1, opts, { signal })
        if (projection === 'patch fallback') return full(cut, opts, signal)
        return readPatch(parent)(cut, cut, opts, signal)
      }
      const expectedPages =
        projection === 'history' || (projection === 'patch' && path === 'head')
          ? [first.key, sibling.key]
          : [first.key]
      let settled = false
      const pending = project(control.signal).then(
        () => {
          settled = true
        },
        (error: unknown) => {
          settled = true
          return error
        },
      )
      let patch: ReturnType<typeof parent.projectUIPatch> | undefined
      let patchReturned = false
      try {
        await vi.waitFor(() => expect(pages.slice().sort()).toEqual(expectedPages.slice().sort()))
        control.abort(reason)
        if (expectedPages.length === 2) releaseFirst()
        patch = parent.projectUIPatch(cut).then((result) => {
          patchReturned = true
          return result
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(settled).toBe(false)
        expect(patchReturned).toBe(false)
      } finally {
        releaseFirst()
        releaseSibling()
        await Promise.allSettled([pending, patch])
      }
      await expect(pending).resolves.toBe(reason)
      expect(pages.slice().sort()).toEqual(expectedPages.slice().sort())
      await expect(patch).resolves.toMatchObject({
        kind: 'patch',
        patch: { from: cut, upto: parent.lastSeq },
      })
      const resumed = await project(new AbortController().signal)
      const ordinary =
        projection === 'history'
          ? await parent.projectUIHistory(cut, 1, opts)
          : projection === 'patch fallback'
            ? await parent.projectUI(cut, opts)
            : await parent.projectUIPatch(cut, cut, opts)
      expect(resumed).toEqual(ordinary)
      const turns =
        'turns' in resumed
          ? resumed.turns
          : resumed.kind === 'replace'
            ? resumed.timeline.turns
            : resumed.patch.turnChanges.flatMap((change) => (change.op === 'upsert' ? [change.turn] : []))
      expect(subagentSpan(turns, first.key)?.children).toHaveLength(1)
      expect(subagentSpan(turns, sibling.key)?.children).toHaveLength(1)
    },
  )

  it.each([
    'opening',
    'opening slots',
    'history',
    'patch',
    'patch replacement',
    'cancellable patch',
    'cancellable replacement',
    'cancelled retry',
  ] as const)(
    '%s preserves the parent cut and child ownership when a new turn commits while the projection waits',
    async (surface) => {
      const { storage, k, parent } = await setup(scripted(['unused']))
      const first = await spawnChild(parent, 'first')
      const next = await spawnChild(parent, 'next')
      await childTurn(k, first.key, 1)
      await childTurn(k, next.key, 1)
      await parent.d.log.append(spawnTurn(1, [first.key]))
      const cut = parent.lastSeq
      const web = { surface: 'web' } as const
      const cancellable =
        surface === 'cancellable patch' ||
        surface === 'cancellable replacement' ||
        surface === 'cancelled retry'
      const retried =
        surface === 'patch replacement' ||
        surface === 'cancellable replacement' ||
        surface === 'cancelled retry'
      const control = new AbortController()
      const reason = new Error('patch retry superseded')
      const resumes = Array.from({ length: retried ? 2 : 1 }, () => {
        let resolve: () => void = () => undefined
        const promise = new Promise<void>((done) => {
          resolve = done
        })
        return { promise, resolve }
      })
      let paused = 0
      const pause = async () => {
        const resume = resumes[paused]
        if (resume) {
          paused += 1
          await resume.promise
        }
      }
      const lookup = storage.lookupByKey.bind(storage)
      vi.spyOn(storage, 'lookupByKey').mockImplementation(async (key) => {
        if (surface !== 'opening slots' && key === first.key) await pause()
        return lookup(key)
      })
      const scans = vi.spyOn(storage, 'scan')
      const project = async () => {
        if (surface === 'history') {
          const page = await parent.projectUIHistory(cut, 1, web)
          return { upto: page.cut, turns: page.turns }
        }
        if (cancellable || surface === 'patch' || surface === 'patch replacement') {
          const update = cancellable
            ? await readPatch(parent)(cut, undefined, web, control.signal)
            : await parent.projectUIPatch(cut, undefined, web)
          if (retried) {
            if (update.kind !== 'replace') throw new Error('expected a captured replacement')
            return update.timeline
          }
          if (update.kind !== 'patch') throw new Error('expected a live patch')
          return {
            upto: update.patch.upto,
            turns: update.patch.turnChanges.flatMap((change) =>
              change.op === 'upsert' ? [change.turn] : [],
            ),
          }
        }
        const { timeline } = await parent.projectUIOpening({
          ...web,
          maxNodes: 20,
          ...(surface === 'opening slots'
            ? {
                fills: async (_surface, trigger) => {
                  if (trigger.kind === 'tick') await pause()
                  return []
                },
              }
            : {}),
        })
        return timeline
      }
      const pending = project().then(
        (timeline) => ({ timeline }),
        (error: unknown) => ({ error }),
      )
      try {
        expect(await until(() => paused === 1)).toBe(true)
        await parent.d.log.append(spawnTurn(2, [next.key]))
        if (retried) {
          resumes[0]?.resolve()
          expect(await until(() => paused === 2)).toBe(true)
          await parent.d.log.append(spawnTurn(3, [next.key]))
          if (surface === 'cancelled retry') control.abort(reason)
        }
      } finally {
        for (const resume of resumes) resume.resolve()
      }
      const outcome = await pending
      if (surface === 'cancelled retry') {
        expect(outcome).toEqual({ error: reason })
        await expect(
          readPatch(parent)(cut, undefined, web, new AbortController().signal),
        ).resolves.toMatchObject({
          kind: 'patch',
          patch: { from: cut, upto: parent.lastSeq },
        })
        return
      }
      if ('error' in outcome) throw outcome.error
      const result = outcome.timeline
      // A complete live parent can supply the replacement even if both child probes raced.
      if (retried) expect(scans.mock.calls.some(([key]) => key === parent.key)).toBe(false)
      expect(subagentSpan(result.turns, first.key)?.children).toHaveLength(1)
      if (surface === 'history') {
        expect(result.upto).toBe(cut)
        expect(subagentSpan(result.turns, next.key)).toBeUndefined()
      } else {
        expect(result.upto).toBe(parent.lastSeq)
        expect(subagentSpan(result.turns, next.key)?.children).toHaveLength(1)
      }
    },
  )

  it('a client whose patch probed a child before it changed still gets the change on its next patch', async () => {
    const { storage, k, parent } = await setup(scripted(['unused']))
    const c1 = await spawnChild(parent, 'one')
    const c2 = await spawnChild(parent, 'two')
    await childTurn(k, c1.key, 1)
    await childTurn(k, c2.key, 1)
    // A terminal child keeps no live fold, so a change to it is folded into a new cache entry and
    // an earlier probe's view of it goes stale.
    const record = await storage.lookupByKey(c1.key)
    if (!record || !(await storage.casState(c1.key, record.stateRevision, 'cancelled')))
      throw new Error('could not end child 1')
    await parent.d.log.append(spawnTurn(1, [c1.key, c2.key]))
    const opening = await parent.projectUIOpening({ surface: 'web', maxNodes: 500, maxBytes: 1024 * 1024 })
    await parent.d.log.append([row('user/message', { content: [{ type: 'text', text: 'flush' }] })])
    const flushed = await parent.projectUIPatch(opening.timeline.upto, undefined, { surface: 'web' })
    if (flushed.kind !== 'patch') throw new Error('expected a live patch')
    const base = flushed.patch.upto

    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let armed = true
    const original = storage.scan.bind(storage)
    const scan = vi.spyOn(storage, 'scan').mockImplementation(async (key, q) => {
      if (key === c2.key && armed) {
        armed = false
        await gate
      }
      return original(key, q)
    })
    // Client B's patch reads child 1 (unchanged) and stops inside child 2's read.
    const b1 = parent.projectUIPatch(base, undefined, { surface: 'web' })
    expect(await until(() => !armed, 300)).toBe(true)
    // Child 1 changes; client A's patch may observe it; then the parent moves on.
    await childTurn(k, c1.key, 2)
    const a1 = parent.projectUIPatch(base, undefined, { surface: 'web' })
    await wait(20)
    await parent.d.log.append([row('user/message', { content: [{ type: 'text', text: 'moved on' }] })])
    release()
    const [b, a] = await Promise.all([b1, a1])
    scan.mockRestore()
    if (b.kind !== 'patch' || a.kind !== 'patch') throw new Error('expected live patches')
    const b2 = await parent.projectUIPatch(b.patch.upto, undefined, { surface: 'web' })
    if (b2.kind !== 'patch') throw new Error('expected a live patch')
    const full = await parent.projectUI()
    // Whatever client B saw last for turn 1 must be the current tree.
    const seen = [b, b2]
      .flatMap((update) => update.patch.turnChanges)
      .flatMap((change) => (change.op === 'upsert' && change.turn.id === 'turn:1' ? [change.turn] : []))
      .at(-1)
    expect(seen).toEqual(full.turns.find((turn) => turn.id === 'turn:1'))
    expect(seen && subagentSpan([seen], c1.key)?.children).toHaveLength(2)
  })

  it('a second web patch does not probe children while the first is still probing', async () => {
    const { storage, parent } = await setup(scripted(['child answer']))
    const handle = await spawnChild(parent, 'child work')
    await handle.run('child work')
    await parent.d.log.append(spawnTurn(1, [handle.key]))
    const opening = await parent.projectUIOpening({ surface: 'web', maxNodes: 500, maxBytes: 1024 * 1024 })

    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const original = storage.scan.bind(storage)
    const scan = vi.spyOn(storage, 'scan').mockImplementation(async (key, q) => {
      if (key === handle.key) await gate
      return original(key, q)
    })
    const childScans = () => scan.mock.calls.filter((call) => call[0] === handle.key).length

    const first = parent.projectUIPatch(opening.timeline.upto, undefined, { surface: 'web' })
    const probing = await until(() => childScans() === 1, 300)
    const second = parent.projectUIPatch(opening.timeline.upto, undefined, { surface: 'web' })
    await wait(20)
    const overlapped = childScans()
    release()
    await Promise.all([first, second])
    expect(probing).toBe(true)
    expect(overlapped).toBe(1)
    expect(childScans()).toBe(2)
  })
})

// ---------------------------------------------------------------------------------------------
// The cache itself, against a scripted child ledger.

const childEvent = (seq: number, type: string, data: Event['data']): Event => ({
  seq: seq as Seq,
  ts: new Date(Date.UTC(2026, 8, 24, 1, 0, seq)).toISOString(),
  id: `01K00000000000000000C${String(seq).padStart(5, '0')}`,
  type,
  data,
  actor,
  origin: 'system',
  trust: 'trusted',
})

/** `turns` whole child turns, numbered from `firstTurn`, starting right after `after`. */
function childTurns(after: number, turns: number, firstTurn = 1): Event[] {
  const out: Event[] = []
  let seq = after
  for (let t = firstTurn; t < firstTurn + turns; t += 1) {
    const effectId = `inf-${t}`
    out.push(childEvent(++seq, 'turn/start', { turn: t, trigger: 'prompt' }))
    out.push(childEvent(++seq, 'step/start', { turn: t, step: 1 }))
    out.push(childEvent(++seq, 'effect/intent', { effectId, kind: 'inference', replay: 'safe' }))
    out.push(
      childEvent(++seq, 'cost/ledger', {
        purpose: 'inference',
        effectId,
        tokens: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        creditSource: 'estimated',
        model: 'child-model',
        timing: { durationMs: 5 },
      }),
    )
    out.push(childEvent(++seq, 'step/end', { turn: t, step: 1 }))
    out.push(childEvent(++seq, 'turn/end', { reason: 'completed', lastAssistantSeq: null }))
  }
  return out
}

/** A child ledger the test edits between probes, served by a spyable source. */
function scriptedChildren(parentKey = 'parent', delay: (childKey: string) => number = () => 0) {
  const ledgers = new Map<string, { boundarySeq: Seq; state: string; parentKey: string; rows: Event[] }>()
  const source = {
    lookup: vi.fn(async (childKey: string) => {
      const ledger = ledgers.get(childKey)
      return ledger
        ? {
            parentKey: ledger.parentKey,
            boundarySeq: ledger.boundarySeq,
            state: ledger.state as ChildExecutionState,
          }
        : null
    }),
    scan: vi.fn(async (childKey: string, q: ScanQuery) => {
      // Microtask-sized pauses, so concurrent resolves interleave between each other's steps.
      for (let turn = delay(childKey); turn > 0; turn -= 1) await Promise.resolve()
      const rows = ledgers.get(childKey)?.rows ?? []
      return rows.filter((row) => row.seq >= (q.fromSeq ?? 1)).slice(0, q.limit)
    }),
  }
  const set = (childKey: string, boundarySeq: number, rows: Event[], state = 'running') =>
    ledgers.set(childKey, { boundarySeq: boundarySeq as Seq, state, parentKey, rows })
  return { ledgers, source, set }
}

async function expectedSpans(childKey: string, boundarySeq: number, rows: Event[]): Promise<UISpan[]> {
  const timeline = await projectUI(rows, { sessionKey: childKey, lane: 'main', afterSeq: boundarySeq as Seq })
  return timeline.turns.map((turn) => turn.trace).filter((span): span is UISpan => span !== undefined)
}

const scanStarts = (source: { scan: { mock: { calls: Array<[string, ScanQuery]> } } }, childKey: string) =>
  source.scan.mock.calls.filter((call) => call[0] === childKey).map((call) => call[1].fromSeq)

describe('ChildTraceCache', () => {
  afterEach(() => vi.restoreAllMocks())

  it('builds the same spans the old full fold did, and reads only new rows on the next probe', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('c', 4, childTurns(4, 2))
    const cache = new ChildTraceCache('parent', source)
    const first = await cache.resolve('c', 10 as Seq)
    expect(first?.spans).toEqual(await expectedSpans('c', 4, childTurns(4, 2)))
    expect(first?.changedAtParentSeq).toBe(10)
    expect(scanStarts(source, 'c')).toEqual([5])

    source.scan.mockClear()
    const apply = vi.spyOn(UIProjectionCell.prototype, 'apply')
    const again = await cache.resolve('c', 11 as Seq)
    expect(scanStarts(source, 'c')).toEqual([17])
    expect(apply).not.toHaveBeenCalled()
    expect(again?.spans).toEqual(first?.spans)
    expect(again?.changedAtParentSeq).toBe(10)

    const rows = childTurns(4, 3)
    const ledger = ledgers.get('c')
    if (ledger) ledger.rows = rows
    source.scan.mockClear()
    const grown = await cache.resolve('c', 12 as Seq)
    expect(scanStarts(source, 'c')).toEqual([17])
    expect(apply.mock.calls.reduce((sum, call) => sum + call[0].length, 0)).toBe(6)
    expect(grown?.spans).toEqual(await expectedSpans('c', 4, rows))
    expect(grown?.changedAtParentSeq).toBe(12)
  })

  it('pages a long child ledger in bounded reads', async () => {
    const { source, set } = scriptedChildren()
    const rows = childTurns(0, 120)
    set('c', 0, rows)
    const cache = new ChildTraceCache('parent', source)
    const found = await cache.resolve('c', 1 as Seq)
    expect(found?.spans).toEqual(await expectedSpans('c', 0, rows))
    for (const [, q] of source.scan.mock.calls) expect(q.limit).toBeLessThanOrEqual(500)
    expect(scanStarts(source, 'c')).toEqual([1, 501])
  })

  it('keeps the authorization gate on every probe', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('c', 0, childTurns(0, 1))
    const cache = new ChildTraceCache('parent', source)
    expect(await cache.resolve('c', 1 as Seq)).toBeDefined()
    const ledger = ledgers.get('c')
    if (ledger) ledger.parentKey = 'someone-else'
    expect(await cache.resolve('c', 2 as Seq)).toBeUndefined()
    ledgers.delete('c')
    expect(await cache.resolve('c', 3 as Seq)).toBeUndefined()
    expect(source.lookup).toHaveBeenCalledTimes(3)
  })

  it('rebuilds from the boundary when the boundary moves or the ledger skips a seq', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('c', 4, childTurns(4, 1))
    const cache = new ChildTraceCache('parent', source)
    await cache.resolve('c', 1 as Seq)

    set('c', 7, childTurns(7, 2, 5))
    source.scan.mockClear()
    const moved = await cache.resolve('c', 2 as Seq)
    expect(scanStarts(source, 'c')).toEqual([8])
    expect(moved?.spans).toEqual(await expectedSpans('c', 7, childTurns(7, 2, 5)))
    expect(moved?.changedAtParentSeq).toBe(2)

    // The next rows no longer continue the folded tail (seq 20 is missing), so the tail is rebuilt.
    const replaced = [...childTurns(7, 2, 5), ...childTurns(19, 1, 7)].map((row) =>
      row.seq >= 20 ? { ...row, seq: (row.seq + 1) as Seq } : row,
    )
    const ledger = ledgers.get('c')
    if (ledger) ledger.rows = replaced
    source.scan.mockClear()
    const rebuilt = await cache.resolve('c', 3 as Seq)
    expect(scanStarts(source, 'c')).toEqual([20, 8])
    // The cold fold refuses the non-contiguous ledger the same way the old full fold did.
    expect(rebuilt).toBeUndefined()

    const repaired = [...childTurns(7, 2, 5), ...childTurns(19, 1, 7)]
    if (ledger) ledger.rows = repaired
    const again = await cache.resolve('c', 4 as Seq)
    expect(again?.spans).toEqual(await expectedSpans('c', 7, repaired))
  })

  it('drops the live fold of a terminal child and rebuilds if the child writes again', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('c', 0, childTurns(0, 1), 'cancelled')
    const cache = new ChildTraceCache('parent', source)
    await cache.resolve('c', 1 as Seq)
    const ledger = ledgers.get('c')
    if (ledger) ledger.rows = childTurns(0, 2)
    source.scan.mockClear()
    const late = await cache.resolve('c', 2 as Seq)
    expect(scanStarts(source, 'c')).toEqual([7, 1])
    expect(late?.spans).toEqual(await expectedSpans('c', 0, childTurns(0, 2)))
    expect(late?.changedAtParentSeq).toBe(2)
  })

  it('evicts least recently used entries and live folds; an evicted child is rebuilt correctly', async () => {
    const { source, set, ledgers } = scriptedChildren()
    for (const key of ['a', 'b', 'c']) set(key, 0, childTurns(0, 1))
    const cache = new ChildTraceCache('parent', source, {
      maxEntries: 2,
      maxBytes: 8 * 1024 * 1024,
      maxCells: 1,
    })
    await cache.resolve('a', 1 as Seq)
    await cache.resolve('b', 1 as Seq)
    // Only one live fold is kept: 'a' lost its fold to 'b', so its new rows rebuild from the boundary.
    const a = ledgers.get('a')
    if (a) a.rows = childTurns(0, 2)
    source.scan.mockClear()
    expect((await cache.resolve('a', 2 as Seq))?.spans).toEqual(await expectedSpans('a', 0, childTurns(0, 2)))
    expect(scanStarts(source, 'a')).toEqual([7, 1])

    // A third entry pushes out the least recently used one ('b').
    await cache.resolve('c', 3 as Seq)
    source.scan.mockClear()
    expect((await cache.resolve('b', 4 as Seq))?.spans).toEqual(await expectedSpans('b', 0, childTurns(0, 1)))
    expect(scanStarts(source, 'b')).toEqual([1])

    // Over the byte bound the child just resolved stays; the others go.
    const tiny = new ChildTraceCache('parent', source, { maxEntries: 10, maxBytes: 16, maxCells: 8 })
    expect((await tiny.resolve('c', 1 as Seq))?.spans).toEqual(await expectedSpans('c', 0, childTurns(0, 1)))
    await tiny.resolve('b', 2 as Seq)
    source.scan.mockClear()
    await tiny.resolve('c', 3 as Seq)
    expect(scanStarts(source, 'c')).toEqual([1])
    await tiny.resolve('c', 4 as Seq)
    expect(scanStarts(source, 'c')).toEqual([1, 7])
  })

  it('falls back to a cold rebuild when an incremental read fails, and to nothing when that fails too', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('c', 0, childTurns(0, 1))
    const cache = new ChildTraceCache('parent', source)
    await cache.resolve('c', 1 as Seq)
    const ledger = ledgers.get('c')
    if (ledger) ledger.rows = childTurns(0, 2)
    const scan = source.scan.getMockImplementation()
    source.scan.mockImplementationOnce(async () => {
      throw new Error('transient')
    })
    source.scan.mockClear()
    expect((await cache.resolve('c', 2 as Seq))?.spans).toEqual(await expectedSpans('c', 0, childTurns(0, 2)))
    expect(scanStarts(source, 'c')).toEqual([7, 1])

    source.scan.mockImplementation(async () => {
      throw new Error('gone')
    })
    expect(await cache.resolve('c', 3 as Seq)).toBeUndefined()
    if (scan) source.scan.mockImplementation(scan)
    source.scan.mockClear()
    await cache.resolve('c', 4 as Seq)
    expect(scanStarts(source, 'c')).toEqual([1])
  })

  it('keeps its byte count true when resolves for different children interleave', async () => {
    const keys = Array.from({ length: 10 }, (_, i) => `k${i}`)
    // Uneven read delays so every round's resolves finish in a different order than they start.
    const { source, set } = scriptedChildren('parent', (key) => (Number(key.slice(1)) * 7) % 5)
    for (const key of keys) set(key, 0, childTurns(0, 1))
    const entryBytes = new TextEncoder().encode(
      JSON.stringify(await expectedSpans('k0', 0, childTurns(0, 1))),
    ).byteLength
    const cache = new ChildTraceCache('parent', source, { maxBytes: 3 * entryBytes, maxCells: 0 })
    for (let round = 1; round <= 3; round += 1)
      await Promise.all(keys.map((key) => cache.resolve(key, round as Seq)))
    const stats = cache.stats()
    expect(stats.bytes).toBe(stats.entries * entryBytes)
    expect(stats.entries).toBeLessThanOrEqual(3)
  })

  it('keeps the child it just resolved even when that child alone is over the byte bound', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('small', 0, childTurns(0, 1))
    set('big', 0, childTurns(0, 40))
    const small = new TextEncoder().encode(
      JSON.stringify(await expectedSpans('small', 0, childTurns(0, 1))),
    ).byteLength
    const cache = new ChildTraceCache('parent', source, { maxBytes: 2 * small, maxCells: 8 })
    await cache.resolve('small', 1 as Seq)
    await cache.resolve('big', 2 as Seq)
    source.scan.mockClear()
    // The big child is read from its tail, not folded again; the small one made room for it.
    expect((await cache.resolve('big', 3 as Seq))?.spans).toEqual(
      await expectedSpans('big', 0, childTurns(0, 40)),
    )
    expect(scanStarts(source, 'big')).toEqual([241])
    await cache.resolve('small', 4 as Seq)
    expect(scanStarts(source, 'small')).toEqual([1])
    // 'small' then pushed it out; folded again, it keeps its live fold and applies new rows.
    await cache.resolve('big', 5 as Seq)
    const big = ledgers.get('big')
    if (big) big.rows = childTurns(0, 41)
    source.scan.mockClear()
    const grown = await cache.resolve('big', 6 as Seq)
    expect(grown?.spans).toEqual(await expectedSpans('big', 0, childTurns(0, 41)))
    expect(scanStarts(source, 'big')).toEqual([241])
  })

  it('remembers when an evicted child last changed, so refolding the same rows is not a change', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('a', 0, childTurns(0, 1))
    set('b', 0, childTurns(0, 1))
    const cache = new ChildTraceCache('parent', source, { maxEntries: 1 })
    expect((await cache.resolve('a', 3 as Seq))?.changedAtParentSeq).toBe(3)
    await cache.resolve('b', 4 as Seq)
    source.scan.mockClear()
    // 'a' was evicted by 'b'; it is folded again, from the same rows, and did not change.
    expect((await cache.resolve('a', 9 as Seq))?.changedAtParentSeq).toBe(3)
    expect(scanStarts(source, 'a')).toEqual([1])
    await cache.resolve('b', 10 as Seq)
    const a = ledgers.get('a')
    if (a) a.rows = childTurns(0, 2)
    expect((await cache.resolve('a', 11 as Seq))?.changedAtParentSeq).toBe(11)
    // A moved boundary is a new fold even at the same tail.
    set('b', 1, childTurns(1, 1))
    const b = await cache.resolve('b', 12 as Seq)
    expect(b?.changedAtParentSeq).toBe(12)
  })

  it('counts the rows behind each live fold against the byte bound and drops older folds first', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('a', 0, childTurns(0, 1))
    set('b', 0, childTurns(0, 1))
    const spans = new TextEncoder().encode(
      JSON.stringify(await expectedSpans('a', 0, childTurns(0, 1))),
    ).byteLength
    const rows = childTurns(0, 1).reduce(
      (sum, row) => sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
      0,
    )
    // Room for both children's spans and one live fold, not two.
    const cache = new ChildTraceCache('parent', source, { maxBytes: 2 * spans + rows, maxCells: 8 })
    await cache.resolve('a', 1 as Seq)
    await cache.resolve('b', 2 as Seq)
    expect(cache.stats()).toMatchObject({ entries: 2, cells: 1 })
    source.scan.mockClear()
    // 'a' is still cached (read from its tail) but lost its fold, so its new rows are refolded.
    await cache.resolve('a', 3 as Seq)
    expect(scanStarts(source, 'a')).toEqual([7])
    const a = ledgers.get('a')
    if (a) a.rows = childTurns(0, 2)
    source.scan.mockClear()
    expect((await cache.resolve('a', 4 as Seq))?.spans).toEqual(await expectedSpans('a', 0, childTurns(0, 2)))
    expect(scanStarts(source, 'a')).toEqual([7, 1])
  })

  it('reuses the spans of turns that were already closed when new rows arrive', async () => {
    const { source, set, ledgers } = scriptedChildren()
    set('c', 0, childTurns(0, 2))
    const cache = new ChildTraceCache('parent', source)
    const first = [...((await cache.resolve('c', 1 as Seq))?.spans ?? [])]
    const ledger = ledgers.get('c')
    if (ledger) ledger.rows = childTurns(0, 3)
    const grown = await cache.resolve('c', 2 as Seq)
    expect(grown?.spans).toEqual(await expectedSpans('c', 0, childTurns(0, 3)))
    expect(grown?.spans[0]).toBe(first[0])
    expect(grown?.spans[1]).toBe(first[1])
    expect(grown?.bytes).toBe(new TextEncoder().encode(JSON.stringify(grown?.spans)).byteLength)
  })

  it('returns nothing for a child with no rows past its boundary yet', async () => {
    const { source, set } = scriptedChildren()
    set('c', 3, [])
    const cache = new ChildTraceCache('parent', source)
    expect(await cache.resolve('c', 1 as Seq)).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------
// Session projection through the cache.

describe('SessionImpl.projectUI through the child trace cache', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['patch', 'missing'],
    ['opening', 'missing'],
    ['older page', 'different parent'],
    ['full', 'missing'],
    ['full', 'scan fault'],
  ] as const)('clears child spans for every subscriber after %s observes %s', async (observer, cause) => {
    const { storage, k, parent } = await setup(scripted(['unused']))
    const child = await spawnChild(parent, 'child work')
    await childTurn(k, child.key, 1)
    await parent.d.log.append(spawnTurn(1, [child.key]))
    await parent.d.log.append(spawnTurn(2, [child.key]))
    const web = { surface: 'web' } as const
    const opening = await parent.projectUIOpening({ ...web, maxNodes: 20 })
    expect(subagentSpan(opening.timeline.turns, child.key)?.children).toHaveLength(1)
    const oldCut = opening.timeline.upto
    const readHistory = parent.projectUIHistory.bind(parent) as (
      ...args: [...Parameters<typeof parent.projectUIHistory>, { reader: string }?]
    ) => ReturnType<typeof parent.projectUIHistory>
    const reader = randomUUID()
    if (observer === 'older page') {
      const stamp = Symbol()
      parent.d.log.storage.historyReadStamp = async () => stamp
    }
    const readOlder = () => {
      const before = opening.startIndex + opening.timeline.nodes.length
      const opts = { ...web, limit: 200 }
      return observer === 'older page'
        ? readHistory(oldCut, before, opts, { reader })
        : readHistory(oldCut, before, opts)
    }
    await parent.d.log.append(
      Array.from({ length: 100 }, (_, i) =>
        row('user/message', { content: [{ type: 'text', text: `note ${i}` }] }),
      ),
    )
    await childTurn(k, child.key, 2)
    let head = parent.lastSeq
    const readPatch = async (after = head) => {
      const update = await parent.projectUIPatch(after, undefined, web)
      if (update.kind !== 'patch') throw new Error('expected a live patch')
      return update.patch
    }
    const upserts = (patch: Awaited<ReturnType<typeof readPatch>>) =>
      patch.turnChanges.flatMap((change) => (change.op === 'upsert' ? [change.turn] : []))
    const retained = upserts(await readPatch(oldCut))
    expect(subagentSpan(retained, child.key)?.children).toHaveLength(2)
    expect(subagentSpan((await readOlder()).turns, child.key)?.children).toHaveLength(2)
    if (cause === 'scan fault') {
      // A successful rebuild after the fault can reuse the original child's change stamp.
      await parent.d.log.append([row('user/message', { content: [{ type: 'text', text: 'before fault' }] })])
      const advance = await readPatch()
      expect(upserts(advance)).toEqual(retained.filter((turn) => turn.id === 'turn:1'))
      head = advance.upto
    }

    const lookup = storage.lookupByKey.bind(storage)
    const scan = storage.scan.bind(storage)
    let unavailable = true
    vi.spyOn(storage, 'lookupByKey').mockImplementation(async (key) => {
      const record = await lookup(key)
      if (!unavailable || key !== child.key || cause === 'scan fault') return record
      return cause === 'missing' || !record ? null : { ...record, parentKey: 'other-parent' }
    })
    const childScan = vi.spyOn(storage, 'scan').mockImplementation(async (key, query) => {
      if (unavailable && key === child.key && cause === 'scan fault') throw new Error('synthetic scan fault')
      return scan(key, query)
    })

    const read = {
      patch: async () => upserts(await readPatch()),
      opening: async () => (await parent.projectUIOpening({ ...web, maxNodes: 200 })).timeline.turns,
      'older page': async () => (await readOlder()).turns,
      full: async () => (await parent.projectUI(undefined, web)).turns,
    }
    const first = await read[observer]()
    for (const patch of [await readPatch(), await readPatch()]) {
      expect(patch).toMatchObject({ from: head, upto: head, changes: [] })
      const turns = upserts(patch)
      const clientTurn = turns.find((turn) => turn.id === 'turn:1') ?? retained[0]
      expect(subagentSpan(clientTurn ? [clientTurn] : [], child.key)?.children).toHaveLength(0)
      expect(turns.map((turn) => turn.id)).toEqual(['turn:1'])
      expect(clientTurn?.usage).toEqual(retained[0]?.usage)
    }
    expect(subagentSpan(first, child.key)?.children).toEqual([])
    expect(subagentSpan((await readOlder()).turns, child.key)?.children).toEqual([])
    if (cause !== 'scan fault') expect(childScan.mock.calls.filter(([key]) => key === child.key)).toEqual([])
    if (observer === 'older page')
      expect(childScan.mock.calls.filter(([key]) => key === parent.key)).toEqual([])

    unavailable = false
    expect(subagentSpan(await read[observer](), child.key)?.children).toHaveLength(2)
    for (const patch of [await readPatch(), await readPatch()]) {
      expect(upserts(patch)).toEqual(retained.filter((turn) => turn.id === 'turn:1'))
    }
    await parent.d.log.append([row('user/message', { content: [{ type: 'text', text: 'advance' }] })])
    await readPatch(head)
    expect(upserts(await readPatch(parent.lastSeq))).toEqual([])
  })

  it('keeps full projections byte-identical for every surface while a child grows and ends', async () => {
    const { storage, parent } = await setup(answerThenHang())
    const done = await spawnChild(parent, 'first')
    await done.run('first')
    const live = await spawnChild(parent, 'second')
    const slow = slowCommits(storage, () => live.key)
    const running = live.run('second').catch((error: unknown) => error)
    expect(
      await until(async () =>
        (await childRows(storage, live.key)).some((e) => e.type === 'assistant/output'),
      ),
    ).toBe(true)
    // The same child is spawned from two turns; only its first span gets the subtree.
    await parent.d.log.append(spawnTurn(1, [done.key, live.key]))
    await parent.d.log.append(spawnTurn(2, [done.key]))

    const surfaces = [undefined, 'tui', 'web', 'channel'] as const
    for (const surface of surfaces) {
      const { current, reference } = await uncachedProjection(parent, storage, surface)
      expect(JSON.stringify(current)).toBe(JSON.stringify(reference))
    }
    expect(subagentSpan((await parent.projectUI()).turns, live.key)?.children[0]?.status).toBe('running')

    slow.value = true
    await cancel(live)
    await running
    for (const surface of surfaces) {
      const { current, reference } = await uncachedProjection(parent, storage, surface)
      expect(JSON.stringify(current)).toBe(JSON.stringify(reference))
    }
    expect(subagentSpan((await parent.projectUI()).turns, live.key)?.children[0]?.status).toBe('cancelled')
  })

  it('reads only rows a child appended since the last projection and folds exactly those', async () => {
    const { storage, parent } = await setup(answerThenHang())
    const done = await spawnChild(parent, 'first')
    await done.run('first')
    const live = await spawnChild(parent, 'second')
    const slow = slowCommits(storage, () => live.key)
    const running = live.run('second').catch((error: unknown) => error)
    expect(
      await until(async () =>
        (await childRows(storage, live.key)).some((e) => e.type === 'assistant/output'),
      ),
    ).toBe(true)
    await parent.d.log.append(spawnTurn(1, [done.key, live.key]))
    await parent.projectUI()
    const before = await childRows(storage, live.key)
    const doneTail = (await childRows(storage, done.key)).at(-1)?.seq ?? 0

    slow.value = true
    await cancel(live)
    await running
    const after = await childRows(storage, live.key)
    const scan = vi.spyOn(storage, 'scan')
    const apply = vi.spyOn(UIProjectionCell.prototype, 'apply')
    await parent.projectUI()
    const starts = (key: string) =>
      scan.mock.calls.filter((call) => call[0] === key).map((call) => call[1].fromSeq)
    expect(starts(done.key)).toEqual([doneTail + 1])
    expect(starts(live.key)).toEqual([(before.at(-1)?.seq ?? 0) + 1])
    expect(apply.mock.calls.reduce((sum, call) => sum + call[0].length, 0)).toBe(after.length - before.length)

    scan.mockClear()
    apply.mockClear()
    await parent.projectUI()
    expect(starts(done.key)).toEqual([doneTail + 1])
    expect(starts(live.key)).toEqual([(after.at(-1)?.seq ?? 0) + 1])
    expect(apply).not.toHaveBeenCalled()
  })
})
