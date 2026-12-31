/** @vitest-environment happy-dom */
import { type ManagedInputListResult, META_KEY, rpcError } from '@agnes/protocol'
import { createClient, type JsonRpcRequest, memoryJournal, type WebSocketLike } from '@agnes/sdk/browser'
import { homeEntries, homeNavigation, reserveOwnerOnly } from '@agnes/web-client'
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
const COUNT = '_agnes/v1/managedInput.count'
const LIST = '_agnes/v1/managedInput.list'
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

const cleanups: (() => void | Promise<void>)[] = []
function legacyCaller(call: Call) {
  const initialized = Promise.resolve({ agnesVersion: 'test', capabilities: {} })
  return reserveOwnerOnly({
    call,
    notify: async () => {},
    initialize: () => initialized,
    isClosed: false,
    on: () => () => {},
  })
}

function register(call: ReturnType<typeof reserveOwnerOnly>) {
  const dispose = registerOwnerInputEntry(call)
  cleanups.push(dispose)
  return dispose
}

type SocketEvent = Parameters<WebSocketLike['addEventListener']>[0]
type SocketListener = Parameters<WebSocketLike['addEventListener']>[1]

class InputSocket implements WebSocketLike {
  readonly bufferedAmount = 0
  readyState = 1
  readonly requests: JsonRpcRequest[] = []
  private readonly listeners = new Map<SocketEvent, Set<SocketListener>>()

  addEventListener(event: SocketEvent, listener: SocketListener) {
    const listeners = this.listeners.get(event) ?? new Set<SocketListener>()
    listeners.add(listener)
    this.listeners.set(event, listeners)
  }

  removeEventListener(event: SocketEvent, listener: SocketListener) {
    this.listeners.get(event)?.delete(listener)
  }

  send(frame: string) {
    this.requests.push(JSON.parse(frame) as JsonRpcRequest)
  }

  close() {
    this.readyState = 3
    for (const listener of this.listeners.get('close') ?? []) listener({})
  }

  reply(body: { result: unknown } | { error: ReturnType<typeof rpcError> }, request = this.requests.at(-1)) {
    if (!request) throw new Error('No request to answer')
    const data = JSON.stringify({ jsonrpc: '2.0', id: request.id, ...body })
    for (const listener of this.listeners.get('message') ?? []) listener({ data })
  }

  initialized(managedInputCount?: unknown) {
    this.reply({
      result: { protocolVersion: 1, agentCapabilities: { _meta: { [META_KEY]: { managedInputCount } } } },
    })
  }

  get methods() {
    return this.requests.map((request) => request.method)
  }
}

function pageConnection() {
  const sockets: InputSocket[] = []
  vi.stubGlobal(
    'WebSocket',
    class extends InputSocket {
      constructor() {
        super()
        sockets.push(this)
      }
    },
  )
  const client = createClient({
    transport: { kind: 'ws', url: 'ws://owner-input.test/' },
    journal: memoryJournal(),
    reconnect: { baseMs: 10, jitter: 0 },
    timeouts: { request: 1000 },
  })
  const call = reserveOwnerOnly(client)
  cleanups.push(() => client.close())
  return { client, call, sockets }
}

async function openOwnerPage() {
  await vi.waitFor(() => expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(4))
  const badge = mountOwnerPage()
  await vi.waitFor(() => expect(buttons('Discard')).toHaveLength(1))
  return badge
}

function mountOwnerPage() {
  const entry = homeEntries.get(OWNER_INPUT_ENTRY)
  if (!entry?.badge) throw new Error('missing owner input entry')
  const Page = entry.component
  renderRegion(document.body, <Page context={{ t: (key) => key }} />)
  return entry.badge
}

beforeEach(() => {
  const lang = document.documentElement.lang
  document.documentElement.lang = 'en'
  return () => {
    document.documentElement.lang = lang
  }
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  unmountRegion(document.body)
  document.body.replaceChildren()
  homeNavigation.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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
  register(legacyCaller(call as Call))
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

it('takes the error line away once reading again works', async () => {
  let reachable = true
  const call = vi.fn(async (_method: string, _params: unknown) => {
    if (!reachable) throw new Error('offline')
    return listed()
  })
  register(legacyCaller(call as Call))
  await vi.waitFor(() => expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(4))
  reachable = false
  mountOwnerPage()
  await vi.waitFor(() => expect(bodyText()).toContain('The list could not be read.'))
  reachable = true
  buttons('Read again')[0]?.click()
  await vi.waitFor(() => expect(bodyText()).toContain('are you still there?'))
  expect(bodyText()).not.toContain('The list could not be read.')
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
  const dispose = register(legacyCaller(call as unknown as Call))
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
  register(legacyCaller(call as unknown as Call))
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
  const dispose = register(legacyCaller(call as unknown as Call))
  await flush()
  expect(call).toHaveBeenCalledTimes(1)
  homeNavigation.open('agents')
  dispose()
  pending.resolve(listed())
  await flush()
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()
  expect(call).toHaveBeenCalledTimes(1)

  const stop = vi.fn(register(legacyCaller(call as unknown as Call)))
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
  const dispose = register(
    legacyCaller(((method: string) => {
      if (method === '_agnes/v1/managedInput.list') return list()
      if (method === '_agnes/v1/managedInput.decide') {
        result = reload.promise
        return Promise.resolve({ receipt: 'discarded' })
      }
      throw new Error(method)
    }) as Call),
  )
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
  register(legacyCaller(replacement as unknown as Call))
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
  const owned = registerBuiltinHomeEntries(legacyCaller(call as unknown as Call))
  try {
    await vi.waitFor(() => expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(1))
  } finally {
    owned()
  }
})

it.each([true, undefined])(
  'loads the first badge after initialize (count capability %s)',
  async (capability) => {
    vi.useFakeTimers()
    const { call, sockets } = pageConnection()
    register(call)
    await flush()
    const [socket] = sockets
    expect(socket?.methods).toEqual(['initialize'])
    expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()
    socket?.initialized(capability)
    await flush()
    const method = capability ? COUNT : LIST
    expect(socket?.methods).toEqual(['initialize', method])
    expect(socket?.requests.at(-1)?.params).toEqual({})
    socket?.reply({ result: capability ? { count: 4 } : listed() })
    await flush()
    expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(4)
  },
)

it('counts on navigation with one catch-up, and loads the details once with list', async () => {
  vi.useFakeTimers()
  const { call, sockets } = pageConnection()
  register(call)
  await flush()
  const [socket] = sockets
  if (!socket) throw new Error('No owner socket')
  socket.initialized(true)
  await flush()
  socket.reply({ result: { count: 4 } })
  await flush()
  const entry = homeEntries.get(OWNER_INPUT_ENTRY)
  if (!entry) throw new Error('Missing owner entry')

  homeNavigation.open(OWNER_INPUT_ENTRY)
  await flush()
  const openingCount = socket.requests.at(-1)
  expect(socket.methods).toEqual(['initialize', COUNT, COUNT])
  mountOwnerPage()
  await vi.waitFor(() => expect(socket.methods).toEqual(['initialize', COUNT, COUNT, LIST]))
  socket.reply({ result: listed() })
  await vi.waitFor(() => expect(bodyText()).toContain('are you still there?'))
  expect(bodyText()).toContain('orphan')
  for (let i = 0; i < 100; i++) homeNavigation.open(i % 2 ? 'agents' : 'plugins')
  await flush()
  expect(socket.methods).toEqual(['initialize', COUNT, COUNT, LIST])
  socket.reply({ result: { count: 256 } }, openingCount)
  await flush()
  expect(entry.badge?.getSnapshot()).toBe(256)
  expect(socket.methods).toEqual(['initialize', COUNT, COUNT, LIST, COUNT])
  socket.reply({ result: { count: 512 } })
  await flush()
  expect(entry.badge?.getSnapshot()).toBe(512)
  expect(socket.methods).toEqual(['initialize', COUNT, COUNT, LIST, COUNT])
})

it.each([true, undefined])(
  'clears failed reads with no extra request (count capability %s)',
  async (capability) => {
    vi.useFakeTimers()
    const { call, sockets } = pageConnection()
    register(call)
    await flush()
    const [socket] = sockets
    if (!socket) throw new Error('No owner socket')
    socket.initialized(capability)
    await flush()
    const method = capability ? COUNT : LIST
    const valid = capability ? { count: 4 } : listed()
    socket.reply({ result: valid })
    await flush()
    const badge = homeEntries.get(OWNER_INPUT_ENTRY)?.badge
    expect(badge?.getSnapshot()).toBe(4)

    const malformed = capability
      ? [{ count: -1 }, { count: 513 }, { count: 0.5 }, { count: '1' }, { count: 1, extra: [] }]
      : [{ ...listed(), parkedReceipts: [{ ...parked(null, 'c'.repeat(64), 'malformed'), attempts: -1 }] }]
    let reads = 1
    for (const failure of [
      ...malformed.map((result) => ({ result })),
      { error: rpcError('CAPABILITY_DENIED') },
      { error: rpcError('METHOD_NOT_FOUND') },
      undefined,
    ]) {
      homeNavigation.open('agents')
      await flush()
      if (failure) socket.reply(failure)
      await vi.advanceTimersByTimeAsync(1000)
      reads++
      expect(badge?.getSnapshot()).toBe(0)
      expect(socket.methods).toEqual(['initialize', ...Array(reads).fill(method)])

      homeNavigation.close()
      await flush()
      socket.reply({ result: valid })
      await flush()
      reads++
      expect(badge?.getSnapshot()).toBe(4)
    }
    homeNavigation.open('plugins')
    await flush()
    socket.reply({ result: capability ? { count: 0 } : empty })
    await flush()
    expect(badge?.getSnapshot()).toBe(0)
    expect(socket.methods).toEqual(['initialize', ...Array(reads + 1).fill(method)])
  },
)

it.each([true, undefined])(
  'does not dispatch an old count on a replacement connection (capability %s)',
  async (capability) => {
    vi.useFakeTimers()
    const { client, call, sockets } = pageConnection()
    const initialize = client.initialize.bind(client)
    vi.spyOn(client, 'initialize')
      .mockImplementationOnce(initialize)
      .mockImplementationOnce(() => {
        sockets[0]?.close()
        return initialize()
      })
    register(call)
    await flush()
    const [old] = sockets
    if (!old) throw new Error('No initial owner socket')
    old.initialized(true)
    await flush()
    const replacement = sockets[1]
    if (!replacement) throw new Error('No replacement owner socket')
    expect(old.methods).toEqual(['initialize'])
    expect(replacement.methods).toEqual(['initialize'])
    replacement.initialized(capability)
    await vi.advanceTimersByTimeAsync(10)
    expect(replacement.methods).toEqual(['initialize'])
    expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()

    homeNavigation.open('agents')
    await flush()
    expect(replacement.methods).toEqual(['initialize', capability ? COUNT : LIST])
    replacement.reply({ result: capability ? { count: 4 } : listed() })
    await flush()
    expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(4)
  },
)

it('drops a list result settling as its connection closes and negotiates count on the next refresh', async () => {
  vi.useFakeTimers()
  const { call, sockets } = pageConnection()
  register(call)
  await flush()
  const [old] = sockets
  if (!old) throw new Error('No initial owner socket')
  old.initialized()
  await flush()
  expect(old.methods).toEqual(['initialize', LIST])
  old.reply({ result: listed() })
  old.close()
  await vi.advanceTimersByTimeAsync(10)
  const replacement = sockets[1]
  if (!replacement) throw new Error('No replacement owner socket')
  expect(replacement.methods).toEqual(['initialize'])
  expect(homeEntries.get(OWNER_INPUT_ENTRY)).toBeUndefined()
  replacement.initialized(true)
  await flush()
  expect(replacement.methods).toEqual(['initialize'])
  homeNavigation.open('agents')
  await flush()
  replacement.reply({ result: { count: 256 } })
  old.reply({ result: listed() })
  await flush()
  expect(replacement.methods).toEqual(['initialize', COUNT])
  expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(256)
})

it('suppresses dispatch after becoming hidden during initialize and ignores a disposed mount on the same connection', async () => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state)
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const { call, sockets } = pageConnection()
  const dispose = register(call)
  await flush()
  const [socket] = sockets
  if (!socket) throw new Error('No owner socket')
  show('hidden')
  socket.initialized(true)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(socket.methods).toEqual(['initialize'])
  show('visible')
  await flush()
  expect(socket.methods).toEqual(['initialize', COUNT])
  const old = socket.requests.at(-1)
  homeNavigation.open('agents')
  dispose()

  register(call)
  await flush()
  expect(socket.methods).toEqual(['initialize', COUNT, COUNT])
  socket.reply({ result: { count: 256 } })
  await flush()
  socket.reply({ result: { count: 512 } }, old)
  await flush()
  expect(homeEntries.get(OWNER_INPUT_ENTRY)?.badge?.getSnapshot()).toBe(256)
  expect(socket.methods).toEqual(['initialize', COUNT, COUNT])
})
