import { expect, it } from 'vitest'
import {
  createObserverOriginDiscovery,
  createObserverOriginRecovery,
} from '../src/supervisor/observer-origin-recovery.js'
import { createObserverSourceBudget } from '../src/supervisor/observer-source-budget.js'

it('holds one page lease across generations and refuses callback recursion without deadlock', async () => {
  let owner = { generation: 1, link: {} },
    live = 0,
    peak = 0
  const budget = createObserverSourceBudget({ owner: () => owner, acquireOwner: async () => owner })
  const controller = new AbortController()
  const release = await budget.acquire(controller.signal)
  live++
  peak = Math.max(peak, live)
  owner = { generation: 2, link: {} }
  let entered = false
  const authority = budget.authority('s', controller.signal, async () => {
    entered = true
    live++
    peak = Math.max(peak, live)
    live--
  })
  await Promise.resolve()
  expect(entered).toBe(false)
  await expect(
    budget.callback(() => budget.authority('s', controller.signal, async () => {})),
  ).rejects.toThrow('observerRecursiveSource')
  live--
  release()
  await authority
  expect(peak).toBe(1)
})
it('admits only the exact active authority session and authenticated current Worker for nested reads', async () => {
  const owner = { generation: 1, link: {} },
    signal = new AbortController().signal
  const budget = createObserverSourceBudget({ owner: () => owner, acquireOwner: async () => owner })
  await expect(budget.nested('s', owner, signal, async () => {})).rejects.toThrow(
    'observerSourceReentryDenied',
  )
  await budget.authority('s', signal, async () => {
    await expect(budget.nested('other', owner, signal, async () => {})).rejects.toThrow(
      'observerSourceReentryDenied',
    )
    await expect(budget.nested('s', { ...owner, generation: 0 }, signal, async () => {})).rejects.toThrow(
      'observerSourceReentryDenied',
    )
    await expect(budget.nested('s', { ...owner, link: {} }, signal, async () => {})).rejects.toThrow(
      'observerSourceReentryDenied',
    )
    expect(await budget.nested('s', owner, signal, async () => 'read')).toBe('read')
  })
})

it('refuses a captured recovery owner lost while waiting without acquiring or dispatching a replacement', async () => {
  const original = { generation: 1, link: {} }
  let owner = original,
    acquired = 0,
    dispatched = 0
  const budget = createObserverSourceBudget({
    owner: () => owner,
    acquireOwner: async () => {
      acquired++
      return owner
    },
  })
  const signal = new AbortController().signal,
    release = await budget.acquire(signal)
  const pending = budget.authority(
    's',
    signal,
    async () => {
      dispatched++
    },
    original,
  )
  const refused = expect(pending).rejects.toThrow('observerOwnerChanged')
  owner = { generation: 2, link: {} }
  release()
  await refused
  expect(acquired).toBe(0)
  expect(dispatched).toBe(0)
  expect(await budget.authority('s', signal, async () => 'new ordinary source')).toBe('new ordinary source')
  expect(acquired).toBe(1)
})

it.each(['registry-missing', 'owner-lost-waiting'] as const)(
  'does not cold-open or dispatch repair for %s',
  async (mode) => {
    const original = { generation: 1, link: {} }
    let owner = original,
      coldAcquisitions = 0,
      dispatched = 0,
      lookedUp = 0
    const budget = createObserverSourceBudget({
      owner: () => owner,
      acquireOwner: async () => {
        coldAcquisitions++
        return owner
      },
    })
    const signal = new AbortController().signal
    const release = mode === 'owner-lost-waiting' ? await budget.acquire(signal) : () => {}
    const discover = createObserverOriginDiscovery({
      pool: { businessWorker: () => owner } as never,
      budget,
      signal,
      existingSession: async () => {
        lookedUp++
        return undefined
      },
    })
    const pending = discover('missing', 1, signal).then(() => {
      dispatched++
    })
    const refused = expect(pending).rejects.toThrow(
      mode === 'registry-missing' ? 'observerSourceUnsupported' : 'observerOwnerChanged',
    )
    if (mode === 'owner-lost-waiting') owner = { generation: 2, link: {} }
    release()
    await refused
    expect(coldAcquisitions).toBe(0)
    expect(dispatched).toBe(0)
    expect(lookedUp).toBe(mode === 'registry-missing' ? 1 : 0)
  },
)

it('refuses a closed own-birth reply for a foreign target before acquiring its source', async () => {
  const owner = { generation: 1, link: {} },
    signal = new AbortController().signal
  const budget = createObserverSourceBudget({ owner: () => owner, acquireOwner: async () => owner })
  let acquired = 0
  const recovery = createObserverOriginRecovery({
    pool: { businessWorker: () => owner } as never,
    budget,
    client: {
      readOwned: () => ({
        snapshot: async () => {
          acquired++
          throw Error('foreign source must not open')
        },
      }),
      backend: async (
        id: string,
        operation: string,
        input: unknown,
        _signal: AbortSignal,
        original: unknown,
      ) => {
        expect({ id, operation, input, original }).toEqual({
          id: 'target',
          operation: 'origin.child',
          input: { version: 3, kind: 'own-birth' },
          original: owner,
        })
        return {
          version: 3,
          kind: 'own-birth',
          sessionId: 'foreign',
          record: { lane: 'main', ownStartSeq: 1, ownStartDigest: 'a'.repeat(64), parent: null },
        }
      },
    } as never,
    mixed: async () => {
      throw Error('foreign reply cannot reach mixed proof')
    },
  })
  await expect(
    budget.authority(
      'target',
      signal,
      () =>
        budget.nested('target', owner, signal, () =>
          recovery(
            'target',
            { from: { originSeal: null }, target: { seq: 1, streamId: 'local' } } as never,
            signal,
          ),
        ),
      owner,
    ),
  ).rejects.toThrow('observerBirthMismatch')
  expect(acquired).toBe(0)
})
