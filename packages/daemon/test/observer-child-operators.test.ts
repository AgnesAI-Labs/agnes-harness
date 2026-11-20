import { MemorySessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import { expect, it } from 'vitest'
import { createObserverChildOperators } from '../src/supervisor/observer-child-operators.js'

const link = {},
  otherLink = {}
const identity = (overrides: Record<string, unknown> = {}) => ({
  parentId: 'parent',
  creationId: 'parent:main:t1:1',
  childIncarnation: 'a'.repeat(64),
  principal: 'local-owner',
  worker: { link, generation: 1 },
  host: 'b'.repeat(64),
  ...overrides,
})
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const flush = () => new Promise((resolve) => setImmediate(resolve))

it('A2 registers atomically: new, exact retry, ordinary row, conflict', () => {
  const ownership = new MemorySessionPrincipalOwnership()
  const operators = createObserverChildOperators(ownership)
  expect(operators.register('parent/a', identity())).toEqual({ result: 'new' })
  expect(operators.register('parent/a', identity())).toEqual({ result: 'retry' })
  expect(operators.get('parent/a')).toMatchObject({ parentId: 'parent', principal: 'local-owner' })
  for (const changed of [
    { childIncarnation: 'c'.repeat(64) },
    { parentId: 'other' },
    { creationId: 'other' },
    { principal: 'someone-else' },
    { worker: { link: otherLink, generation: 1 } },
    { worker: { link, generation: 2 } },
    { host: 'd'.repeat(64) },
  ])
    expect(operators.register('parent/a', identity(changed))).toEqual({
      result: 'refused',
      reason: 'conflict',
    })
  // Any ordinary row, pending or active, refuses and stays exactly as it was.
  expect(ownership.bindNew('parent/b', 'local-owner')).toBe(true)
  expect(operators.register('parent/b', identity())).toEqual({ result: 'refused', reason: 'ordinaryRow' })
  expect(ownership.reservationState('parent/b')).toBe('pending')
  expect(ownership.activateNew('parent/b', 'local-owner')).toBe(true)
  expect(operators.register('parent/b', identity())).toEqual({ result: 'refused', reason: 'ordinaryRow' })
  expect(ownership.resolve('parent/b')).toEqual({ active: true, principalId: 'local-owner' })
  expect(operators.get('parent/b')).toBeUndefined()
  // An ordinary row that appears after registration hides the entry from every later step.
  expect(ownership.bindNew('parent/a', 'local-owner')).toBe(true)
  expect(operators.get('parent/a')).toBeUndefined()
  // Operator entries never reach the ordinary reads.
  expect(ownership.activeSessionIds('local-owner')).toEqual(['parent/b'])
})

it('A2 refuses the 513th entry and re-checks stale entries before refusing for capacity', async () => {
  const ownership = new MemorySessionPrincipalOwnership()
  let current = (entry: { worker: { generation: number } }) => entry.worker.generation === 1
  const operators = createObserverChildOperators(ownership, {
    current: (entry) => current(entry),
    drained: () => Promise.resolve(),
  })
  for (let n = 0; n < 512; n++)
    expect(operators.register(`parent/${n}`, identity())).toEqual({ result: 'new' })
  expect(operators.size()).toBe(512)
  expect(operators.register('parent/full', identity())).toEqual({ result: 'refused', reason: 'capacity' })
  // A retry of an existing entry is not a new entry.
  expect(operators.register('parent/0', identity())).toEqual({ result: 'retry' })
  // Entries of a replaced Worker are removed by the re-check, after their referenced work drains.
  current = () => false
  expect(operators.register('parent/full', identity({ worker: { link, generation: 2 } }))).toEqual({
    result: 'refused',
    reason: 'capacity',
  })
  await flush()
  current = (entry) => entry.worker.generation === 2
  expect(operators.register('parent/full', identity({ worker: { link, generation: 2 } }))).toEqual({
    result: 'new',
  })
  expect(operators.size()).toBe(1)
})

it('A2 keeps an unknown-outcome entry inert until an exact retry or removal', () => {
  const operators = createObserverChildOperators(new MemorySessionPrincipalOwnership())
  expect(operators.register('parent/a', identity())).toEqual({ result: 'new' })
  operators.inert('parent/a', identity())
  // Inert grants nothing and still blocks a different attempt.
  expect(operators.get('parent/a')).toBeUndefined()
  expect(operators.register('parent/a', identity({ childIncarnation: 'c'.repeat(64) }))).toEqual({
    result: 'refused',
    reason: 'conflict',
  })
  // A different identity cannot make it inert either.
  operators.inert('parent/a', identity({ principal: 'other' }))
  expect(operators.register('parent/a', identity())).toEqual({ result: 'retry' })
  expect(operators.get('parent/a')).toMatchObject({ childIncarnation: 'a'.repeat(64) })
})

it('A2/A6 removes an entry only after its referenced work drains (liveness, Worker/Host change, revoke)', async () => {
  const work = deferred()
  const operators = createObserverChildOperators(new MemorySessionPrincipalOwnership(), {
    current: () => true,
    drained: () => work.promise,
  })
  expect(operators.register('parent/a', identity())).toEqual({ result: 'new' })
  expect(operators.register('parent/b', identity())).toEqual({ result: 'new' })
  // The child is no longer live (or has another incarnation): unusable at once, removed after drain.
  operators.remove('parent/a')
  expect(operators.get('parent/a')).toBeUndefined()
  expect(operators.size()).toBe(2)
  expect(operators.register('parent/a', identity())).toEqual({ result: 'refused', reason: 'conflict' })
  await flush()
  expect(operators.size()).toBe(2)
  work.resolve()
  await flush()
  expect(operators.size()).toBe(1)
  expect(operators.register('parent/a', identity({ childIncarnation: 'c'.repeat(64) }))).toEqual({
    result: 'new',
  })
  // A Worker or Host change, or an owner fence, removes every entry.
  operators.removeAll()
  expect(operators.get('parent/b')).toBeUndefined()
  await flush()
  expect(operators.size()).toBe(0)
})

it('A2 offers no child branch when the ownership index cannot prove that no ordinary row exists', () => {
  const ownership = new MemorySessionPrincipalOwnership() as Partial<MemorySessionPrincipalOwnership>
  const operators = createObserverChildOperators({ ...ownership, reservationState: undefined } as never)
  expect(operators.supported()).toBe(false)
  expect(operators.register('parent/a', identity())).toEqual({ result: 'refused', reason: 'ordinaryRow' })
  expect(operators.get('parent/a')).toBeUndefined()
})
