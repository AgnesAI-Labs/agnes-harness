import { expect, it } from 'vitest'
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
