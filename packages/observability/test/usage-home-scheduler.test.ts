import { expect, it } from 'vitest'
import { createUsageHomeScheduler } from '../src/usage-home-scheduler.js'
import { deferred, signal } from './usage-sender-fixtures.js'

it('runs at most two sessions and gives an already queued session the next released slot', async () => {
  const scheduler = createUsageHomeScheduler(),
    first = deferred(),
    second = deferred()
  const starts: string[] = []
  let count = 0,
    peak = 0
  const work = (key: string, wait = Promise.resolve()) =>
    scheduler.run(key, signal(), async () => {
      starts.push(key)
      peak = Math.max(peak, ++count)
      await wait
      count--
    })
  const a = work('a', first.promise),
    b = work('b', second.promise),
    c = work('c')
  await Promise.resolve()
  expect(starts).toEqual(['a', 'b'])
  first.resolve()
  await a
  await work('a')
  second.resolve()
  await Promise.all([b, c])
  expect(starts).toEqual(['a', 'b', 'c', 'a'])
  expect(peak).toBe(2)
})

it('bounds queued keys and cancellation removes only the cancelled work', async () => {
  const scheduler = createUsageHomeScheduler(),
    held = deferred(),
    cancel = new AbortController()
  const pending = Array.from({ length: 1024 }, (_, i) =>
    scheduler.run(String(i), i === 2 ? cancel.signal : signal(), () => held.promise),
  )
  await expect(scheduler.run('overflow', signal(), async () => {})).rejects.toThrow('usageDeliveryBusy')
  const cancelled = expect(pending[2]).rejects.toThrow('usageDeliveryStopped')
  cancel.abort()
  await cancelled
  const replacement = scheduler.run('replacement', signal(), async () => {})
  held.resolve()
  await Promise.all([...pending.filter((_p, i) => i !== 2), replacement])
})

it('retains the bounded session work key while its network slots are released for backoff', async () => {
  const scheduler = createUsageHomeScheduler(),
    release = deferred()
  const held = Array.from({ length: 1024 }, (_, i) =>
    scheduler.session(String(i), signal(), async () => release.promise),
  )
  try {
    await expect(scheduler.session('overflow', signal(), async () => {})).rejects.toThrow('usageDeliveryBusy')
  } finally {
    release.resolve()
    await Promise.all(held)
  }
})
