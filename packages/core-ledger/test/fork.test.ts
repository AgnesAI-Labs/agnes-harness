import { defaultIds } from '@agnes/core-common/ids'
import type { Event, EventInput, Seq } from '@agnes/core-common/types'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../src/log/memory-storage.js'
import {
  createForkBirthCapture,
  readForkBirthReceipt,
  SessionLogImpl,
  type Timers,
  takeForkBirthReceipt,
} from '../src/log/session-log.js'

const actor = {
  id: 'u',
  org: 'local',
  role: 'owner',
  deptPath: [],
  attrs: {},
} satisfies Event['actor']
const timers: Timers = { setTimeout: () => 0, clearTimeout: () => undefined }
const user = (text: string): EventInput => ({
  actor,
  origin: 'principal',
  trust: 'trusted',
  type: 'user/message',
  data: { content: [{ type: 'text', text }] },
})
const opener = {
  actor,
  agnesVersion: '0.0.1',
  preset: 'standard',
  resolvedProfileHash: null,
  writerRunId: 'child-run',
  lane: 'main',
}

const openParent = (storage: MemoryStorage, key = 'parent', onAppended?: (events: Event[]) => void) =>
  SessionLogImpl.open({
    storage,
    key,
    writerRunId: 'parent-run',
    ttlMs: 900,
    ids: defaultIds(),
    clock: () => Date.now(),
    timers,
    ...(onAppended ? { onAppended } : {}),
  })

const textOf = (event: Event): string | undefined =>
  (event.data as { content?: Array<{ text?: string }> } | null)?.content?.[0]?.text

describe('SessionLogImpl.forkInto', () => {
  it('keeps closed and copied captures unfilled and consumes a shared capture only once', async () => {
    const storage = new MemoryStorage(),
      parent = await openParent(storage)
    await parent.append([user('base')])
    const closed = createForkBirthCapture(),
      shared = createForkBirthCapture()
    closed.close()
    const logs: SessionLogImpl[] = []
    try {
      const noProof = await parent.forkInto(1, 'closed', { ...opener, birthCapture: closed.capture })
      logs.push(noProof)
      expect(
        takeForkBirthReceipt(closed.capture, noProof, {
          ...opener,
          parent,
          storage,
          key: 'closed',
          boundarySeq: 1,
        }),
      ).toBeUndefined()
      const copy = structuredClone(shared.capture)
      const copied = await parent.forkInto(1, 'copied', { ...opener, birthCapture: copy })
      logs.push(copied)
      expect(
        takeForkBirthReceipt(copy, copied, { ...opener, parent, storage, key: 'copied', boundarySeq: 1 }),
      ).toBeUndefined()
      const [first, second] = await Promise.all(
        ['first', 'second'].map((key) =>
          parent.forkInto(1, key, { ...opener, birthCapture: shared.capture }),
        ),
      )
      if (!first || !second) throw Error('missing actual parallel fork logs')
      logs.push(first, second)
      expect(
        takeForkBirthReceipt(shared.capture, first, {
          ...opener,
          parent,
          storage,
          key: 'first',
          boundarySeq: 1,
        }),
      ).toBeDefined()
      expect(
        takeForkBirthReceipt(shared.capture, second, {
          ...opener,
          parent,
          storage,
          key: 'second',
          boundarySeq: 1,
        }),
      ).toBeUndefined()
      await parent.append([user('ordinary parent still usable')])
      expect(parent.faulted).toBe(false)
    } finally {
      shared.close()
      for (const log of logs) await log.close()
      await parent.close()
    }
  })
  it('opens a child on the immutable parent prefix and writes session/start.parent first', async () => {
    const storage = new MemoryStorage()
    const parentEvents: Event[] = []
    const parent = await openParent(storage, 'parent', (events) => parentEvents.push(...events))
    await parent.append([user('one'), user('two'), user('excluded')])

    const scope = createForkBirthCapture()
    const child = await parent.forkInto(2, 'child', { ...opener, birthCapture: scope.capture })
    const expected = { ...opener, parent, storage, key: 'child', boundarySeq: 2 }
    const receipt = takeForkBirthReceipt(scope.capture, child, expected)
    if (!receipt) throw Error('missing actual normal fork receipt')
    const [normal] = await storage.scanIntegrity('child', { fromSeq: 3, toSeq: 3, limit: 1 })
    expect(readForkBirthReceipt(receipt, child, expected)).toEqual({
      ownStartSeq: 3,
      ownStartDigest: normal?.integrity?.digest,
    })
    expect(readForkBirthReceipt(structuredClone(receipt), child, expected)).toBeUndefined()
    expect(readForkBirthReceipt(receipt, parent, expected)).toBeUndefined()
    const { createForkBirthRecorder } = await import('../src/log/fork-birth-capture.js')
    const foreign = createForkBirthRecorder(),
      forged = foreign.create()
    const recording = foreign.claim(forged.capture, expected)
    if (!normal?.integrity) throw Error('missing actual integrity')
    recording?.record(child, opener.writerRunId, normal.event, normal.integrity.digest, normal.event.data, 3)
    const foreignReceipt = foreign.take(forged.capture, child, expected)
    if (!foreignReceipt) throw Error('foreign registry did not create its own fixture receipt')
    expect(readForkBirthReceipt(foreignReceipt, child, expected)).toBeUndefined()
    forged.close()
    for (const altered of [
      { key: 'foreign' },
      { boundarySeq: 1 },
      { lane: 'foreign' },
      { writerRunId: 'foreign' },
      {
        delegation: { kind: 'fork' as const, creationId: 'foreign', rootTaskId: 'root', generationDepth: 1 },
      },
      { storage: new MemoryStorage() },
    ])
      expect(readForkBirthReceipt(receipt, child, { ...expected, ...altered })).toBeUndefined()
    expect(
      readForkBirthReceipt(receipt, child, { ...expected, actor: { ...actor, id: 'foreign' } }),
    ).toBeUndefined()
    expect(takeForkBirthReceipt(scope.capture, child, expected)).toBeUndefined()
    scope.close()
    expect(readForkBirthReceipt(receipt, child, expected)).toBeUndefined()

    expect(child.parent).toEqual({ key: 'parent', boundarySeq: 2 })
    expect(child.lastSeq).toBe(5)
    const initial = await child.scan({ fromSeq: 1, limit: 10 })
    expect(initial.map((event) => [event.seq, event.type])).toEqual([
      [1, 'user/message'],
      [2, 'user/message'],
      [3, 'session/start'],
      [4, 'budget.state'],
      [5, 'inbox'],
    ])
    expect(initial[2]?.data).toEqual({
      key: 'child',
      parent: { key: 'parent', boundarySeq: 2 },
      resolvedProfileHash: null,
      preset: 'standard',
      agnesVersion: '0.0.1',
    })

    await child.append([user('child-only')])
    expect(parentEvents.map((event) => event.type)).toEqual(['user/message', 'user/message', 'user/message'])
    await parent.append([user('parent-only')])
    expect((await child.scan({ fromSeq: 1, limit: 10 })).map(textOf)).toEqual([
      'one',
      'two',
      undefined,
      undefined,
      undefined,
      'child-only',
    ])
    expect((await parent.scan({ fromSeq: 1, limit: 10 })).map(textOf)).toEqual([
      'one',
      'two',
      'excluded',
      'parent-only',
    ])

    await child.close()
    await parent.close()
  })

  it('rejects invalid boundaries before asking storage to create a child', async () => {
    const storage = new MemoryStorage()
    const parent = await openParent(storage)
    await parent.append([user('one')])
    const createChild = storage.createChild.bind(storage)
    let calls = 0
    storage.createChild = async (...args) => {
      calls += 1
      await createChild(...args)
    }

    for (const boundary of [0, -1, 2, 1.5, Number.NaN] as Seq[]) {
      await expect(parent.forkInto(boundary, `child-${String(boundary)}`, opener)).rejects.toMatchObject({
        code: 'E_SURFACE_RANGE',
      })
    }
    expect(calls).toBe(0)
    await parent.close()
  })

  it('propagates child-key conflicts without changing either ledger', async () => {
    const storage = new MemoryStorage()
    const parent = await openParent(storage)
    await parent.append([user('one'), user('two')])
    const child = await parent.forkInto(1, 'child', opener)
    await child.close()

    await expect(
      parent.forkInto(2, 'child', { ...opener, writerRunId: 'conflicting-child-run' }),
    ).rejects.toMatchObject({ code: 'E_STORAGE_FAULT' })
    const reopened = await parent.forkInto(1, 'child', { ...opener, writerRunId: 'reopened-child-run' })
    expect((await reopened.scan({ fromSeq: 1, limit: 10 })).map((event) => event.type)).toEqual([
      'user/message',
      'session/start',
      'budget.state',
      'inbox',
    ])
    await parent.append([user('parent-still-usable')])
    expect(parent.lastSeq).toBe(3)

    await reopened.close()
    await parent.close()
  })

  it('reopens the same durable fork twice without appending another origin boundary', async () => {
    const storage = new MemoryStorage()
    const parent = await openParent(storage)
    await parent.append([user('one')])
    const first = await parent.forkInto(1, 'child', opener)
    expect(first.latest('op.state')).toBeUndefined()
    expect(first.latest('budget.state')).toBeUndefined()
    expect(first.latest('inbox')).toBeUndefined()
    await first.close()

    const captured = createForkBirthCapture()
    const secondOpener = { ...opener, writerRunId: 'child-run-2', birthCapture: captured.capture }
    const second = await parent.forkInto(1, 'child', secondOpener)
    expect(
      takeForkBirthReceipt(captured.capture, second, {
        ...secondOpener,
        parent,
        storage,
        key: 'child',
        boundarySeq: 1,
      }),
    ).toBeUndefined()
    captured.close()
    await second.close()
    const third = await parent.forkInto(1, 'child', { ...opener, writerRunId: 'child-run-3' })
    const own = await third.scan({ fromSeq: 2, limit: 20 })
    expect(own.filter((event) => event.type === 'session/start')).toHaveLength(1)
    expect(own.map((event) => event.type)).toEqual(['session/start', 'budget.state', 'inbox'])

    await third.close()
    await parent.close()
  })

  it('pins current model selections once at the child origin for durable reopen', async () => {
    const storage = new MemoryStorage()
    const parent = await openParent(storage)
    await parent.append([user('one')])
    const selected = {
      ...opener,
      modelSelections: [{ slot: 'primary', route: 'alternate', model: 'model-b' }],
    }
    const first = await parent.forkInto(1, 'child', selected)
    await first.close()
    const reopened = await parent.forkInto(1, 'child', {
      ...selected,
      writerRunId: 'reopened-model-child',
    })
    const switches = await reopened.scan({ type: 'x/core/model-switch', limit: 10 })
    expect(switches).toHaveLength(1)
    expect(switches[0]?.data).toMatchObject({
      slot: 'primary',
      to: { route: 'alternate', model: 'model-b' },
      reason: 'fork-origin',
    })
    await reopened.close()
    await parent.close()
  })

  it('rejects self-forks as an existing-key conflict', async () => {
    const storage = new MemoryStorage()
    const parent = await openParent(storage)
    await parent.append([user('one')])

    await expect(parent.forkInto(1, parent.key, opener)).rejects.toMatchObject({
      code: 'E_STORAGE_FAULT',
    })
    expect((await parent.scan({ fromSeq: 1, limit: 10 })).map(textOf)).toEqual(['one'])
    await parent.close()
  })
})
