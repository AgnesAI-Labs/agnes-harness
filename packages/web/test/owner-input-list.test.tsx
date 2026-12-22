/** @vitest-environment happy-dom */
import type { ManagedInputListResult } from '@agnes/protocol'
import { homeEntries, homeNavigation } from '@agnes/web-client'
import { renderRegion, unmountRegion } from '@agnes/web-ui'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OWNER_INPUT_ENTRY, registerOwnerInputEntry } from '../src/owner-input-list.js'
import { registerBuiltinHomeEntries } from '../src/pages/entries.js'

vi.mock('../src/pages/admin-api.js', () => ({
  homeAdmin: async () => ({ api: { candidatesList: async () => ({ candidates: [] }) } }),
}))

const parked = (sessionId: string | null, receiptId: string, text: string) => ({
  sessionId,
  receiptId,
  service: 'companion',
  kind: 'message' as const,
  text,
  at: '2026-11-14T02:00:00.000Z',
  attempts: 5,
})

const listed = (): ManagedInputListResult => ({
  inputs: [
    {
      sessionId: 's1',
      key: 'k1',
      kind: 'ownerMessage',
      state: 'needsOwner',
      reason: 'pairingChanged',
      version: 2,
      at: '2026-11-14T01:00:00.000Z',
    },
    {
      sessionId: 's2',
      key: 'k/2',
      kind: 'ownerMessage',
      state: 'enqueued',
      reason: 'busy',
      version: 2,
      at: '2026-11-14T01:00:00.000Z',
      held: 'gatesUnreadable',
    },
  ],
  parkedReceipts: [
    parked('s1', 'a'.repeat(64), 'are you still there?'),
    parked(null, 'b'.repeat(64), 'orphan'),
  ],
})

type Call = <T>(method: string, params: unknown) => Promise<T>
const empty: ManagedInputListResult = { inputs: [], parkedReceipts: [] }
function pendingList() {
  let resolve!: (list: ManagedInputListResult) => void
  let reject!: (error: Error) => void
  const promise = new Promise<ManagedInputListResult>((accept, refuse) => {
    resolve = accept
    reject = refuse
  })
  return { promise, resolve, reject }
}
const flush = () => vi.advanceTimersByTimeAsync(0)
const bodyText = () => document.body.textContent ?? ''
const buttons = (label: string) =>
  [...document.body.querySelectorAll('button')].filter((item) => item.textContent?.trim() === label)

const cleanups: (() => void)[] = []
function register(call: Call) {
  const dispose = registerOwnerInputEntry(call)
  cleanups.push(dispose)
  return dispose
}

async function openOwnerPage() {
  await vi.waitFor(() => expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(4))
  const entry = homeEntries.get(OWNER_INPUT_ENTRY)
  if (!entry?.badge) throw new Error('missing owner input entry')
  const Page = entry.component
  renderRegion(document.body, <Page context={{ t: (key) => key }} />)
  await vi.waitFor(() => expect(buttons('Discard')).toHaveLength(1))
  return entry.badge
}

beforeEach(() => {
  const lang = document.documentElement.lang
  document.documentElement.lang = 'en'
  return () => {
    document.documentElement.lang = lang
  }
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  unmountRegion(document.body)
  document.body.replaceChildren()
  homeNavigation.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('lists every input waiting on the owner and every parked message without a key, and redelivers in place', async () => {
  let list = listed()
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === '_agnes/v1/managedInput.decide') {
      list = { ...list, parkedReceipts: list.parkedReceipts.slice(1) }
      return { receipt: 'pending' }
    }
    expect(params).toEqual({})
    return list
  })
  register(call as Call)
  const badge = await openOwnerPage()
  expect(bodyText()).toContain('are you still there?')
  expect(call).toHaveBeenCalledWith('_agnes/v1/managedInput.list', {})
  for (const shown of [
    'Waiting for your decision',
    'pairingChanged',
    'Held: the session checks could not be read',
    'orphan',
    'has no managed session to act through',
  ])
    expect(bodyText()).toContain(shown)
  // Each input opens its own session's review panel.
  const links = [...document.body.querySelectorAll<HTMLAnchorElement>('a.owner-input-review-link')]
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/?session=s1&ownerInput=k1',
    '/?session=s2&ownerInput=k%2F2',
  ])
  // Only the message with a session of its service has actions; they act through that session.
  expect(buttons('Redeliver')).toHaveLength(1)
  buttons('Redeliver')[0]?.click()
  await vi.waitFor(() => expect(bodyText()).not.toContain('are you still there?'))
  expect(call).toHaveBeenCalledWith('_agnes/v1/managedInput.decide', {
    sessionId: 's1',
    target: { kind: 'receipt', receiptId: 'a'.repeat(64), decision: 'redeliver' },
  })
  expect(badge.getSnapshot()).toBe(3)
})

it('the home entry appears with its count once something waits on the owner, and not before', async () => {
  vi.useFakeTimers()
  const initial = pendingList()
  const catchUp = pendingList()
  const call = vi
    .fn(async () => listed())
    .mockImplementationOnce(() => {
      homeNavigation.open('agents')
      return initial.promise
    })
    .mockReturnValueOnce(catchUp.promise)
  const dispose = register(call as unknown as Call)
  await flush()
  for (let i = 0; i < 100; i++) homeNavigation.open('agents')
  await flush()
  expect(call).toHaveBeenCalledTimes(1)
  initial.resolve(empty)
  await flush()
  expect(call).toHaveBeenCalledTimes(2)
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()

  for (let i = 0; i < 100; i++) homeNavigation.open('plugins')
  await flush()
  expect(call).toHaveBeenCalledTimes(2)
  catchUp.resolve(empty)
  await flush()
  expect(call).toHaveBeenCalledTimes(3)
  const entry = homeEntries.get(OWNER_INPUT_ENTRY)
  expect(entry).toMatchObject({ placement: 'primary', titleKey: 'home.entry.ownerInputs' })
  expect(entry?.badge?.getSnapshot()).toBe(4)

  call.mockResolvedValueOnce(empty)
  homeNavigation.close()
  await flush()
  expect(entry?.badge?.getSnapshot()).toBe(0)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(entry?.badge?.getSnapshot()).toBe(4)
  const refused = pendingList()
  call.mockReturnValueOnce(refused.promise)
  homeNavigation.open('agents')
  await flush()
  refused.reject(new Error('CAPABILITY_DENIED'))
  await flush()
  expect(entry?.badge?.getSnapshot()).toBe(0)
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBe(entry)
  expect(call).toHaveBeenCalledTimes(6)
  dispose()
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()
})

it('pauses badge reads while hidden and coalesces changes on return', async () => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state)
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const pending = pendingList()
  const call = vi.fn(async () => listed()).mockReturnValueOnce(pending.promise)
  register(call as unknown as Call)
  homeNavigation.open('agents')
  await vi.advanceTimersByTimeAsync(300_000)
  expect(call).not.toHaveBeenCalled()
  show('visible')
  await flush()
  expect(call).toHaveBeenCalledTimes(1)
  homeNavigation.close()
  show('hidden')
  pending.resolve(empty)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(call).toHaveBeenCalledTimes(1)
  show('visible')
  await flush()
  expect(call).toHaveBeenCalledTimes(2)
  expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(4)
})

it('cancels queued reads and never registers after disposal during the initial read', async () => {
  vi.useFakeTimers()
  const pending = pendingList()
  const call = vi.fn(() => pending.promise)
  const dispose = register(call as unknown as Call)
  await flush()
  expect(call).toHaveBeenCalledTimes(1)
  homeNavigation.open('agents')
  dispose()
  pending.resolve(listed())
  await flush()
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()
  expect(call).toHaveBeenCalledTimes(1)

  const stop = vi.fn(register(call as unknown as Call))
  cleanups.push(
    homeEntries.subscribe(() => {
      if (homeEntries.get(OWNER_INPUT_ENTRY)) stop()
    }),
  )
  await flush()
  expect(stop).toHaveBeenCalled()
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()
})

it('lets an unchanged count take over and ignores late badge and page responses', async () => {
  vi.useFakeTimers()
  const stale = pendingList()
  const reload = pendingList()
  let result = Promise.resolve(listed())
  const list = vi.fn(() => result)
  const dispose = register(((method: string) => {
    if (method === '_agnes/v1/managedInput.list') return list()
    if (method === '_agnes/v1/managedInput.decide') {
      result = reload.promise
      return Promise.resolve({ receipt: 'discarded' })
    }
    throw new Error(method)
  }) as Call)
  const badge = await openOwnerPage()
  const changed = vi.fn()
  cleanups.push(badge.subscribe(changed))
  list.mockClear()
  result = stale.promise
  homeNavigation.open('agents')
  await flush()
  buttons('Discard')[0]?.click()
  await flush()
  expect(list).toHaveBeenCalledTimes(2)
  const replacement = vi.fn(async () => listed())
  register(replacement as unknown as Call)
  await flush()
  expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge).toBe(badge)
  dispose()
  unmountRegion(document.body)
  list.mockClear()
  homeNavigation.close()
  await flush()
  const current = homeEntries.get(OWNER_INPUT_ENTRY)
  expect(current?.badge?.getSnapshot()).toBe(4)
  expect(current?.badge).not.toBe(badge)
  dispose()
  stale.reject(new Error('CAPABILITY_DENIED'))
  reload.resolve(empty)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(list).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
  expect(badge.getSnapshot()).toBe(4)
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBe(current)
  expect(current?.badge?.getSnapshot()).toBe(4)
  expect(replacement).toHaveBeenCalledTimes(3)
})

it("the built-in home entries include the owner input list only with the page's owner-only caller", async () => {
  const call = vi.fn(async () => ({ inputs: [], parkedReceipts: [parked(null, 'c'.repeat(64), 'x')] }))
  const plain = registerBuiltinHomeEntries()
  try {
    await Promise.resolve()
    expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()
  } finally {
    plain()
  }
  const owned = registerBuiltinHomeEntries(call as unknown as Call)
  try {
    await vi.waitFor(() => expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(1))
  } finally {
    owned()
  }
})
