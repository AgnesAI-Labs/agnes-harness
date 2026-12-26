import { realpathSync } from 'node:fs'
import { DEFAULT_LIMITS } from '@agnes/daemon-foundation/local/attached'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { JobsPort, SessionLister, SessionMetaRow } from '@agnes/daemon-foundation/local/ports'
import { MemoryTickets } from '@agnes/daemon-foundation/storage/lister'
import {
  MemorySessionPrincipalOwnership,
  SessionPrincipalOwnershipIndex,
} from '@agnes/daemon-foundation/storage/session-ownership'
import { withSessionPromptTitles } from '@agnes/daemon-foundation/storage/sidebar-sessions'
import { sessionKey as canonicalSessionKey, SCAN_PAGE_MAX } from '@agnes/host'
import {
  type EventEnvelope,
  META_KEY,
  rpcError,
  UI_PROJECTION_MIN_MAX_BYTES,
  UI_PROJECTION_RESYNC_REQUIRED,
  type UITimeline,
} from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import { registerAcp } from '../src/local/methods/acp.js'
import { type AgnesContext, registerAgnes } from '../src/local/methods/agnes.js'
import { registerSessionList } from '../src/local/methods/session-list.js'
import type { SessionEntry } from '../src/local/sessions.js'
import { openTestHost } from './host.js'

const initialize = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
  },
}

const meta = (sessionId: string): SessionMetaRow => ({
  sessionId,
  createdAt: '2026-09-18T00:00:00.000Z',
  lastSeq: 1,
  generation: 1,
  preset: 'standard',
})

const historyMethod = 'session.projectUIHistory'
const browseMethod = 'session.workspace.browse'
const openingMethod = 'session.projectUIOpening'
const cancelledHistory = { error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLED' } } }
const deniedHistory = { error: { message: 'CAPABILITY_DENIED' } }
const unavailableHistory = { error: { data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } } }

type HistoryAccess = { reader?: string; signal: AbortSignal; binding?: symbol; cancelBinding?: symbol }

function deferredStep() {
  let release = () => {}
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  return { done, release }
}

function historyOwnerRpc(lastSeq = SCAN_PAGE_MAX + 1) {
  const sessionId = 'attached-history'
  const principal = 'local'
  const clock = () => 0
  const ownership = new MemorySessionPrincipalOwnership()
  ownership.bindNew(sessionId, principal)
  ownership.activateNew(sessionId, principal)
  const connectors: LocalEndpoint[] = []
  const state = {
    lastSeq,
    present: true,
    stamp: Symbol() as symbol | undefined,
    binding: Symbol() as symbol | undefined,
  }
  const worker = { binding: Symbol(), methods: [] as string[] }
  const cancellation = { workerBinding: worker.binding, historyBinding: Symbol() as symbol | undefined }
  const node = (index: number): UITimeline['nodes'][number] => ({
    id: `node-${index}`,
    kind: 'user',
    seq: index + 1,
    content: [{ type: 'text', text: `history ${index}` }],
  })
  const timeline = (): UITimeline => ({
    sessionId,
    generation: 1,
    upto: state.lastSeq,
    opState: null,
    nodes: [node(11)],
    turns: [],
  })
  const page = (cut: number, beforeIndex: number) => ({
    sessionId,
    cut,
    nodes: [node(beforeIndex - 1)],
    turns: [],
    hasEarlier: beforeIndex > 1,
    startIndex: beforeIndex - 1,
    totalNodes: 12,
  })
  const projectUIHistory = vi.fn(
    async (cut: number, beforeIndex: number, _options: object, _access?: HistoryAccess) =>
      page(cut, beforeIndex),
  )
  const scan = vi.fn(async (): Promise<EventEnvelope[]> => [])
  const projectUIOpening = vi.fn(async () => ({
    timeline: timeline(),
    hasEarlier: true,
    startIndex: 11,
    totalNodes: 12,
  }))
  const projectUIPatch = vi.fn(async (after: number) => ({
    kind: 'patch',
    patch: {
      sessionId,
      from: after,
      upto: after,
      totalNodes: 12,
      changes: [],
      turnChanges: [],
      opState: null,
    },
  }))
  const session = {
    get lastSeq() {
      return state.lastSeq
    },
    scan,
    projectUIOpening,
    projectUIPatch,
    projectUIHistory,
    get sessionReadCancellationBinding() {
      return cancellation.workerBinding
    },
    get sessionReadCancellationMethods() {
      return worker.methods
    },
    get historyReadCancellationBinding() {
      return cancellation.historyBinding
    },
    get historyCutReaderBinding() {
      return state.binding
    },
  } as unknown as SessionEntry['session']
  const entry = { key: sessionId, session, generation: 1, ac: new AbortController(), fenced: false }
  // The supervisor hands back distinct views of the same registry entry.
  const view = (): SessionEntry =>
    ({ ...entry, sameEntry: (other: SessionEntry) => other.ac === entry.ac }) as SessionEntry
  let requestId = 1
  const call = (ep: LocalEndpoint, method: string, params: object) =>
    ep.handle({ jsonrpc: '2.0', id: ++requestId, method: `_agnes/v1/session.${method}`, params })
  const connect = () => {
    const ep = new LocalEndpoint({ clock, principalId: principal })
    connectors.push(ep)
    const profileHashForSession = vi.fn(async (): Promise<string | null> => null)
    const readOwnerStamp = vi.fn(() => state.stamp)
    const cx = {
      auth: { config: { transport: 'unix' }, nonces: { consume: () => true }, clock },
      clock,
      authKind: 'local',
      credentialKind: 'local',
      host: {
        profile: { name: 'local-dev', presets: { default: 'standard', allowed: ['standard'] }, provider: {} },
      },
      registry: {
        get: () => (state.present ? view() : undefined),
        require: () => {
          if (!state.present) throw rpcError('SESSION_NOT_FOUND', { sessionId })
          return view()
        },
        previewSnapshot: async () => [],
      },
      sessionOwnership: ownership,
      sessionReadCancellationWorker: () => ({
        sessionReadCancellationBinding: worker.binding,
        sessionReadCancellationMethods: worker.methods,
      }),
      workspaces: { admitsExtraRoots: false, sessionPath: () => undefined },
      limits: DEFAULT_LIMITS,
      agnesVersion: '0.0.0',
      profileHashForSession,
      readOwnerStamp,
    } as unknown as AgnesContext
    const feeds = new Map()
    const attached = new Map()
    registerAcp(ep, cx, feeds, attached)
    registerAgnes(ep, cx, feeds, attached)
    return {
      ep,
      profileHashForSession,
      readOwnerStamp,
      overload() {
        vi.spyOn(ep, 'pending').mockReturnValueOnce({
          events: DEFAULT_LIMITS.subscribeBufferEvents,
          bytes: 0,
        })
        attached.get(sessionId)?.onEvent({
          v: 1,
          type: 'user/message',
          seq: state.lastSeq + 1,
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          actor: { id: principal, org: 'local', role: 'owner', deptPath: [], attrs: {} },
          origin: 'principal',
          trust: 'untrusted',
          lane: 'main',
          ts: '2026-11-20T00:00:00Z',
          data: { content: [{ type: 'text', text: 'overloaded feed' }] },
        })
      },
    }
  }
  const open = async (ep: LocalEndpoint) => {
    const reply = (await call(ep, 'projectUIOpening', { sessionId, maxNodes: 1 })) as {
      result: { history: { cursor: string } }
    }
    expect(reply).toHaveProperty('result.history.cursor', expect.any(String))
    return reply.result.history.cursor
  }
  const changeOwner = (active: boolean) => {
    expect(
      active ? ownership.activateNew(sessionId, principal) : ownership.withdraw(sessionId, principal),
    ).toBe(true)
    state.stamp = Symbol()
  }
  return {
    sessionId,
    page,
    state,
    worker,
    cancellation,
    scan,
    projectUIOpening,
    projectUIPatch,
    projectUIHistory,
    lastAccess: () => projectUIHistory.mock.lastCall?.[3],
    entry,
    connect,
    open,
    opening: (ep: LocalEndpoint) => call(ep, 'projectUIOpening', { sessionId, maxNodes: 1 }),
    patch: (ep: LocalEndpoint, after: number) => call(ep, 'projectUIPatch', { sessionId, after }),
    changeOwner,
    close: async () => Promise.all(connectors.map((ep) => ep.close())),
    attach: (ep: LocalEndpoint, replay = false) =>
      call(ep, 'attach', {
        sessionId,
        cursor: { fromSeq: replay ? 0 : state.lastSeq, generation: entry.generation },
      }),
    detach: (ep: LocalEndpoint) => call(ep, 'detach', { sessionId }),
    history: (ep: LocalEndpoint, cursor: string, extra = {}) =>
      call(ep, 'projectUIHistory', { sessionId, cursor, limit: 1, ...extra }),
    historyRequest: (cursor: string, readRequestId: unknown, extra = {}) => ({
      jsonrpc: '2.0' as const,
      id: ++requestId,
      method: `_agnes/v1/${historyMethod}`,
      params: { sessionId, cursor, limit: 1, ...extra },
      _meta: { [META_KEY]: { readRequestId } },
    }),
    cancel: (ep: LocalEndpoint, readRequestId: string) =>
      call(ep, 'read.cancel', { sessionId, requestId: readRequestId }),
  }
}

it('recovers a retired projection runtime while preserving owner refusals', async () => {
  const h = historyOwnerRpc()
  try {
    const { ep } = h.connect()
    await ep.handle(initialize)
    h.state.present = false
    await expect(h.opening(ep)).resolves.toHaveProperty('error.message', 'OVERLOADED')
    await expect(h.patch(ep, 0)).resolves.toHaveProperty('error.message', 'OVERLOADED')
    h.state.present = true
    await h.open(ep)

    const opening = h.projectUIOpening.getMockImplementation()
    if (!opening) throw new Error('missing mock opening')
    h.projectUIOpening.mockImplementationOnce(async () => {
      h.entry.ac = new AbortController()
      return opening()
    })
    await expect(h.opening(ep)).resolves.toHaveProperty('error.message', 'OVERLOADED')
    await h.open(ep)

    const patch = h.projectUIPatch.getMockImplementation()
    if (!patch) throw new Error('missing mock patch')
    h.projectUIPatch.mockImplementationOnce(async (after) => {
      h.entry.ac = new AbortController()
      return patch(after)
    })
    await expect(h.patch(ep, h.state.lastSeq)).resolves.toHaveProperty(
      'error.data.code',
      UI_PROJECTION_RESYNC_REQUIRED,
    )
    await h.open(ep)
    h.entry.fenced = true
    await expect(h.opening(ep)).resolves.toHaveProperty('error.message', 'CAPABILITY_DENIED')
    await expect(h.patch(ep, h.state.lastSeq)).resolves.toHaveProperty('error.message', 'CAPABILITY_DENIED')
    h.entry.fenced = false
    h.changeOwner(false)
    await expect(h.opening(ep)).resolves.toHaveProperty('error.message', 'CAPABILITY_DENIED')
    await expect(h.patch(ep, h.state.lastSeq)).resolves.toHaveProperty('error.message', 'CAPABILITY_DENIED')
  } finally {
    await h.close()
  }
})

describe('private reader for authenticated attached history', () => {
  const denied = { error: { message: 'CAPABILITY_DENIED' } }

  it('gives ten pages one reader and rotates it after a completed ownership cycle', async () => {
    const h = historyOwnerRpc()
    const { ep, readOwnerStamp } = h.connect()
    try {
      await ep.handle(initialize)
      const firstCursor = await h.open(ep)
      h.state.lastSeq++
      await expect(h.history(ep, firstCursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      await expect(h.attach(ep)).resolves.toHaveProperty('result.generation', 1)
      let cursor = firstCursor
      const readers = new Set<string | undefined>()
      for (let i = 0; i < 10; i++) {
        const result = (await h.history(ep, cursor)) as { result: { cursor: string; startIndex: number } }
        expect(result.result).toMatchObject({
          cut: SCAN_PAGE_MAX + 1,
          nodes: [{ id: `node-${10 - i}` }],
          startIndex: 10 - i,
          totalNodes: 12,
          hasEarlier: true,
        })
        readers.add(h.lastAccess()?.reader)
        cursor = result.result.cursor
      }
      const [reader] = [...readers]
      expect(reader).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
      expect(readers.size).toBe(1)
      expect(h.lastAccess()?.binding).toBe(h.state.binding)

      h.changeOwner(false)
      h.changeOwner(true)
      const resumed = await h.history(ep, cursor)
      expect(resumed).toMatchObject({
        result: { startIndex: 0, nodes: [{ id: 'node-0' }], hasEarlier: false },
      })
      expect(resumed).not.toHaveProperty('result.cursor')
      expect(h.lastAccess()?.reader).toEqual(expect.any(String))
      expect(h.lastAccess()?.reader).not.toBe(reader)
      expect(JSON.stringify(resumed)).not.toContain(h.lastAccess()?.reader)

      readOwnerStamp.mockImplementationOnce(() => {
        throw new Error('stamp unavailable')
      })
      await expect(h.history(ep, firstCursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      readOwnerStamp.mockReturnValueOnce(Symbol('unstable sample'))
      await expect(h.history(ep, firstCursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      h.state.binding = undefined
      readOwnerStamp.mockClear()
      await expect(h.history(ep, firstCursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      expect(readOwnerStamp).not.toHaveBeenCalled()
      await expect(h.history(ep, firstCursor, { historyCutReader: reader })).resolves.toMatchObject({
        error: { code: -32602 },
      })
    } finally {
      await h.close()
    }
  })

  it('uses the signed ledger cut to choose the worker call and avoids sampling outside the window', async () => {
    const h = historyOwnerRpc(151)
    const { ep, readOwnerStamp } = h.connect()
    h.worker.methods = [browseMethod, historyMethod]
    try {
      await ep.handle(initialize)
      const cuts = [151, SCAN_PAGE_MAX - 1, SCAN_PAGE_MAX, SCAN_PAGE_MAX + 1, 10_000, 10_001]
      const cursors = new Map<number, string>()
      await expect(h.attach(ep)).resolves.toHaveProperty('result.generation', 1)
      for (const cut of cuts) {
        h.state.lastSeq = cut
        const cursor = await h.open(ep)
        cursors.set(cut, cursor)
        if (cut === 10_000) {
          await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.cut', cut)
          expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
          expect(readOwnerStamp).not.toHaveBeenCalled()
          await expect(ep.handle(h.historyRequest(cursor, 'head'))).resolves.toHaveProperty('result.cut', cut)
          expect(h.lastAccess()).toMatchObject({ cancelBinding: h.cancellation.historyBinding })
          expect(h.lastAccess()?.reader).toBeUndefined()
          expect(readOwnerStamp).not.toHaveBeenCalled()
        }
      }
      h.state.lastSeq++
      for (const [cut, cursor] of cursors) {
        readOwnerStamp.mockClear()
        await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.cut', cut)
        if (cut === SCAN_PAGE_MAX + 1 || cut === 10_000) {
          expect(h.lastAccess()?.reader).toEqual(expect.any(String))
          expect(readOwnerStamp).toHaveBeenCalled()
        } else {
          expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
          expect(readOwnerStamp).not.toHaveBeenCalled()
        }
        const reader = h.lastAccess()?.reader
        readOwnerStamp.mockClear()
        await expect(ep.handle(h.historyRequest(cursor, 'paged'))).resolves.toHaveProperty('result.cut', cut)
        expect(h.lastAccess()).toMatchObject({ cancelBinding: h.cancellation.historyBinding })
        expect(h.lastAccess()?.reader).toBe(reader)
        if (reader === undefined) expect(readOwnerStamp).not.toHaveBeenCalled()
      }

      h.projectUIHistory.mockClear()
      await expect(h.history(ep, 'invalid')).resolves.toHaveProperty('error.message', 'INVALID_PARAMS')
      h.changeOwner(false)
      await expect(h.history(ep, 'invalid')).resolves.toMatchObject(denied)
      expect(h.projectUIHistory).not.toHaveBeenCalled()
      expect(readOwnerStamp).not.toHaveBeenCalled()
      h.changeOwner(true)
      readOwnerStamp.mockImplementationOnce(() => {
        h.changeOwner(false)
        return h.state.stamp
      })
      const eligible = cursors.get(SCAN_PAGE_MAX + 1)
      if (!eligible) throw new Error('missing eligible history cursor')
      await expect(h.history(ep, eligible)).resolves.toMatchObject(denied)
      expect(h.projectUIHistory).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })

  it('requires an independently authenticated local attach on the new connection', async () => {
    const h = historyOwnerRpc()
    const { ep } = h.connect()
    const { ep: reconnect } = h.connect()
    try {
      await ep.handle(initialize)
      const cursor = await h.open(ep)
      h.state.lastSeq++
      await h.attach(ep)
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      const reader = h.lastAccess()?.reader
      expect(reader).toEqual(expect.any(String))
      await ep.close()
      await expect(h.history(reconnect, cursor)).resolves.toMatchObject({
        error: { data: { code: 'NOT_INITIALIZED' } },
      })
      await reconnect.handle(initialize)
      await expect(h.history(reconnect, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      const listener = reconnect.conn.localListener
      delete reconnect.conn.localListener
      await expect(h.attach(reconnect)).resolves.toHaveProperty('result.generation', 1)
      await expect(h.history(reconnect, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      if (listener) reconnect.conn.localListener = listener
      await h.attach(reconnect)
      await expect(h.history(reconnect, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.lastAccess()?.reader).toEqual(expect.any(String))
      expect(h.lastAccess()?.reader).not.toBe(reader)
    } finally {
      await h.close()
    }
  })

  it('admits only the current completed attachment, including replay and profile lookup', async () => {
    const h = historyOwnerRpc()
    const { ep, profileHashForSession } = h.connect()
    const replay = deferredStep()
    const staleProfile = deferredStep()
    const winningProfile = deferredStep()
    const failedProfile = deferredStep()
    try {
      await ep.handle(initialize)
      const cursor = await h.open(ep)
      h.state.lastSeq++
      h.scan.mockImplementationOnce(async () => {
        await replay.done
        throw rpcError('INTERNAL_ERROR')
      })
      const failedReplay = h.attach(ep, true)
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      replay.release()
      await expect(failedReplay).resolves.toHaveProperty('error')
      profileHashForSession.mockImplementationOnce(async () => {
        throw rpcError('INTERNAL_ERROR')
      })
      await expect(h.attach(ep)).resolves.toHaveProperty('error')
      profileHashForSession.mockResolvedValueOnce(undefined as unknown as null)
      await expect(h.attach(ep)).resolves.toMatchObject({ error: { data: { code: 'RESULT_INVALID' } } })
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)

      profileHashForSession
        .mockImplementationOnce(async () => {
          await staleProfile.done
          return 'slower'
        })
        .mockImplementationOnce(async () => {
          await winningProfile.done
          return 'winner'
        })
      const stale = h.attach(ep)
      const winning = h.attach(ep)
      staleProfile.release()
      await stale
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      winningProfile.release()
      await expect(winning).resolves.toHaveProperty('result.resolvedProfileHash', 'winner')
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.lastAccess()?.reader).toEqual(expect.any(String))

      profileHashForSession.mockImplementationOnce(async () => {
        await failedProfile.done
        throw rpcError('INTERNAL_ERROR')
      })
      const staleFailure = h.attach(ep)
      await expect(h.attach(ep)).resolves.toHaveProperty('result.generation', 1)
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      const reader = h.lastAccess()?.reader
      expect(reader).toEqual(expect.any(String))
      failedProfile.release()
      await expect(staleFailure).resolves.toHaveProperty('error')
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.lastAccess()?.reader).toBe(reader)
    } finally {
      replay.release()
      staleProfile.release()
      winningProfile.release()
      failedProfile.release()
      await h.close()
    }
  })

  it('rechecks the Owner after the read and immediately before sending', async () => {
    const h = historyOwnerRpc(151)
    const { ep, readOwnerStamp } = h.connect()
    const workerReturned = deferredStep()
    const smallWorker = deferredStep()
    const nextWorkerPage = deferredStep()
    const lateSmallPage = deferredStep()
    try {
      await ep.handle(initialize)
      const smallCursor = await h.open(ep)
      h.state.lastSeq = SCAN_PAGE_MAX + 1
      const cursor = await h.open(ep)
      h.state.lastSeq++
      await h.attach(ep)
      const smallReady = await h.history(ep, smallCursor)
      const ready = await h.history(ep, cursor)
      expect(ready).toHaveProperty('result.nodes')
      expect(smallReady).toHaveProperty('result.nodes')
      h.projectUIHistory.mockImplementationOnce(async (cut, beforeIndex) => {
        await workerReturned.done
        return h.page(cut, beforeIndex)
      })
      const pending = h.history(ep, cursor)
      const interrupted = h.lastAccess()
      h.projectUIHistory.mockImplementationOnce(async (cut, beforeIndex) => {
        await smallWorker.done
        return h.page(cut, beforeIndex)
      })
      const smallPending = h.history(ep, smallCursor)
      await expect(
        ep.handle({
          jsonrpc: '2.0',
          id: 'history-cancel',
          method: '_agnes/v1/session.read.cancel',
          params: { sessionId: h.sessionId, requestId: 'history-cancel' },
        }),
      ).resolves.toMatchObject({ error: { data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } } })
      expect(interrupted?.signal.aborted).toBe(false)
      h.changeOwner(false)
      readOwnerStamp.mockClear()
      smallWorker.release()
      await expect(smallPending).resolves.toMatchObject(denied)
      expect(readOwnerStamp).not.toHaveBeenCalled()
      expect(interrupted?.signal.aborted).toBe(true)
      workerReturned.release()
      await expect(pending).resolves.toMatchObject(denied)
      if (!ready || !smallReady) throw new Error('missing history response')
      expect(ep.beforeSend(ready)).toMatchObject(denied)
      expect(ep.beforeSend(smallReady)).toMatchObject(denied)
      h.projectUIHistory.mockClear()
      await expect(h.history(ep, cursor)).resolves.toMatchObject(denied)
      await expect(h.history(ep, smallCursor)).resolves.toMatchObject(denied)
      expect(h.projectUIHistory).not.toHaveBeenCalled()
      h.changeOwner(true)
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      expect(ep.beforeSend(ready)).toMatchObject(denied)
      expect(ep.beforeSend(smallReady)).toMatchObject(denied)

      h.projectUIHistory.mockImplementationOnce(async (cut, beforeIndex) => {
        await nextWorkerPage.done
        return h.page(cut, beforeIndex)
      })
      const previousReader = h.lastAccess()?.reader
      const callsBeforeWrite = h.projectUIHistory.mock.calls.length
      const beforeWrite = h.history(ep, cursor)
      h.projectUIHistory.mockImplementationOnce(async (cut, beforeIndex) => {
        await lateSmallPage.done
        return h.page(cut, beforeIndex)
      })
      readOwnerStamp.mockClear()
      const lateSmall = h.history(ep, smallCursor)
      expect(readOwnerStamp).not.toHaveBeenCalled()
      h.state.stamp = Symbol() // A write elsewhere in the database.
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      const newerReader = h.lastAccess()?.reader
      expect(newerReader).toEqual(expect.any(String))
      expect(newerReader).not.toBe(previousReader)
      nextWorkerPage.release()
      await expect(beforeWrite).resolves.toHaveProperty('result.nodes')
      readOwnerStamp.mockClear()
      lateSmallPage.release()
      await expect(lateSmall).resolves.toHaveProperty('result.cut', 151)
      expect(readOwnerStamp).not.toHaveBeenCalled()
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      expect(h.projectUIHistory.mock.calls.length).toBe(callsBeforeWrite + 4)
      expect(h.lastAccess()?.reader).toBe(newerReader)
    } finally {
      workerReturned.release()
      smallWorker.release()
      nextWorkerPage.release()
      lateSmallPage.release()
      await h.close()
    }
  })

  it.each([
    ['reattach', SCAN_PAGE_MAX + 1],
    ['detach', SCAN_PAGE_MAX + 1],
    ['overload', SCAN_PAGE_MAX + 1],
    ['retire', SCAN_PAGE_MAX + 1],
    ['disconnect', SCAN_PAGE_MAX + 1],
    ['reattach', 151],
    ['detach', 151],
    ['overload', 151],
    ['retire', 151],
    ['disconnect', 151],
  ] as const)('suppresses in-flight and queued pages on %s at cut %i', async (invalidate, cut) => {
    const h = historyOwnerRpc(cut)
    const { ep, overload, readOwnerStamp } = h.connect()
    const workerReturned = deferredStep()
    try {
      await ep.handle(initialize)
      const cursor = await h.open(ep)
      h.state.lastSeq++
      await h.attach(ep)
      const queued = await h.history(ep, cursor)
      expect(queued).toHaveProperty('result.nodes')
      h.projectUIHistory.mockImplementationOnce(async (cut, beforeIndex) => {
        await workerReturned.done
        return h.page(cut, beforeIndex)
      })
      const pending = h.history(ep, cursor)
      const active = h.lastAccess()
      if (cut > SCAN_PAGE_MAX) expect(active?.signal.aborted).toBe(false)
      else expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      if (invalidate === 'reattach') await h.attach(ep)
      if (invalidate === 'detach') await h.detach(ep)
      if (invalidate === 'overload') overload()
      if (invalidate === 'retire') {
        h.entry.ac.abort()
        h.entry.ac = new AbortController()
        h.entry.generation++
      }
      if (invalidate === 'disconnect') await ep.close()
      if (active) expect(active.signal.aborted).toBe(true)
      workerReturned.release()
      await expect(pending).resolves.toMatchObject(
        invalidate === 'retire' ? { error: { message: 'GENERATION_STALE' } } : denied,
      )
      if (!queued) throw new Error('missing history response')
      expect(ep.beforeSend(queued)).toMatchObject(denied)
      if (cut <= SCAN_PAGE_MAX) expect(readOwnerStamp).not.toHaveBeenCalled()
    } finally {
      workerReturned.release()
      await h.close()
    }
  })
})

describe('negotiated history cancellation', () => {
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('keeps reader=%s and explicit cancellation=%s independent', async (reader, cancellable) => {
    const h = historyOwnerRpc()
    const { ep, readOwnerStamp } = h.connect()
    if (!reader) h.state.binding = undefined
    h.worker.methods = cancellable ? [browseMethod, historyMethod] : [browseMethod]
    try {
      const initialized = await ep.handle(initialize)
      expect
        .soft(initialized)
        .toHaveProperty(
          ['result', 'agentCapabilities', '_meta', META_KEY, 'sessionReadCancellation'],
          h.worker.methods,
        )
      const cursor = await h.open(ep)
      h.state.lastSeq++
      await h.attach(ep)
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.nodes')
      const ordinaryReader = h.lastAccess()?.reader
      if (reader) expect(ordinaryReader).toEqual(expect.any(String))
      else expect(h.projectUIHistory.mock.lastCall).toHaveLength(3)
      readOwnerStamp.mockClear()
      h.projectUIHistory.mockClear()
      const request = h.historyRequest(cursor, 'same-page')
      const ready = await ep.handleForSend(request)
      if (!cancellable) {
        expect.soft(ready).toMatchObject(unavailableHistory)
        expect(h.projectUIHistory).not.toHaveBeenCalled()
        expect(readOwnerStamp).not.toHaveBeenCalled()
        return
      }
      expect.soft(ready).toHaveProperty('result.nodes')
      expect.soft(h.lastAccess()?.cancelBinding).toBe(h.cancellation.historyBinding)
      expect.soft(h.lastAccess()?.reader).toBe(ordinaryReader)
      if (!reader) expect(readOwnerStamp).not.toHaveBeenCalled()
      if (!ready) throw new Error('missing history response')
      await expect(h.cancel(ep, 'same-page')).resolves.toHaveProperty('result', {})
      expect.soft(ep.beforeSend(ready)).toMatchObject(cancelledHistory)
      ep.finishSend(ready, false)
      await expect(ep.handle(request)).resolves.toHaveProperty('result.nodes')
      expect(h.lastAccess()?.reader).toBe(ordinaryReader)
      if (reader) {
        const queued = await ep.handleForSend(request)
        if (!queued) throw new Error('missing history response')
        expect(queued).toHaveProperty('result.nodes')
        h.state.binding = undefined
        await expect(h.cancel(ep, 'same-page')).resolves.toHaveProperty('result', {})
        expect(ep.beforeSend(queued)).toMatchObject(cancelledHistory)
        ep.finishSend(queued, false)
        await expect(ep.handle(request)).resolves.toHaveProperty('result.nodes')
        expect(h.lastAccess()?.reader).toBeUndefined()
      }
    } finally {
      await h.close()
    }
  })

  it('requires the browse offer at initialize and the same worker and session binding on dispatch', async () => {
    const h = historyOwnerRpc(151)
    const { ep: old } = h.connect()
    const { ep } = h.connect()
    try {
      h.worker.methods = [historyMethod]
      await expect(old.handle(initialize)).resolves.not.toHaveProperty([
        'result',
        'agentCapabilities',
        '_meta',
        META_KEY,
        'sessionReadCancellation',
      ])
      h.worker.methods = [browseMethod, historyMethod]
      await ep.handle(initialize)
      const cursor = await h.open(ep)
      const request = h.historyRequest(cursor, 'small-head')
      await expect(old.handle(request)).resolves.toMatchObject(unavailableHistory)
      await expect(ep.handle(h.historyRequest(cursor, null))).resolves.toHaveProperty(
        'error.message',
        'INVALID_PARAMS',
      )
      await expect(ep.handle(h.historyRequest('invalid', 'small-head'))).resolves.toHaveProperty(
        'error.message',
        'INVALID_PARAMS',
      )
      expect(h.projectUIHistory).not.toHaveBeenCalled()
      await expect(ep.handle(request)).resolves.toHaveProperty('result.cut', 151)
      expect(h.lastAccess()).toMatchObject({ cancelBinding: h.cancellation.historyBinding })
      expect(h.lastAccess()?.reader).toBeUndefined()
      h.projectUIHistory.mockClear()
      const prepared = await ep.handleForSend(request)
      if (!prepared) throw new Error('missing history response')
      const retiredAccess = h.lastAccess()
      h.projectUIHistory.mockClear()
      h.cancellation.historyBinding = Symbol('replacement on same worker')
      await expect(h.cancel(ep, 'small-head')).resolves.toMatchObject(unavailableHistory)
      expect(retiredAccess?.signal.aborted).toBe(false)
      expect(ep.beforeSend(prepared)).toMatchObject(deniedHistory)
      ep.finishSend(prepared, false)
      await expect(ep.handle(request)).resolves.toHaveProperty('result.cut', 151)
      expect(h.lastAccess()?.cancelBinding).toBe(h.cancellation.historyBinding)
      h.projectUIHistory.mockClear()
      h.cancellation.historyBinding = undefined
      await expect(ep.handle(request)).resolves.toMatchObject(unavailableHistory)
      await expect(h.history(ep, cursor)).resolves.toHaveProperty('result.cut', 151)
      h.projectUIHistory.mockClear()
      h.cancellation.historyBinding = Symbol('history on current session')
      h.cancellation.workerBinding = Symbol('wrong process')
      await expect(ep.handle(request)).resolves.toMatchObject(unavailableHistory)
      h.cancellation.workerBinding = h.worker.binding
      h.worker.binding = Symbol('replacement worker')
      await expect(ep.handle(request)).resolves.toMatchObject(unavailableHistory)
      expect(h.projectUIHistory).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })

  it('refuses a prepared reply after replacement by a different session on the same worker', async () => {
    const h = historyOwnerRpc(151)
    h.worker.methods = [browseMethod, historyMethod]
    const { ep } = h.connect()
    try {
      await ep.handle(initialize)
      const cursor = await h.open(ep)
      const request = h.historyRequest(cursor, 'same-generation')
      const ready = await ep.handleForSend(request)
      if (!ready) throw new Error('missing history response')
      expect(ready).toHaveProperty('result.nodes')
      const oldAccess = h.lastAccess()
      // Preserve the worker, public generation and controller to isolate the session identity check.
      const binding = Symbol('replacement session')
      h.entry.session = Object.create(h.entry.session, { historyReadCancellationBinding: { value: binding } })
      await expect(h.cancel(ep, 'same-generation')).resolves.toHaveProperty('result', {})
      expect(oldAccess?.signal.aborted).toBe(false)
      expect(ep.beforeSend(ready)).toMatchObject(deniedHistory)
      ep.finishSend(ready, false)
      await expect(ep.handle(request)).resolves.toHaveProperty('result.nodes')
      expect(h.lastAccess()?.cancelBinding).toBe(binding)
    } finally {
      await h.close()
    }
  })

  it.each([
    'cancel',
    'revoke after cancel',
    'revoke then restore',
    'reattach',
    'retire',
    'disconnect',
  ] as const)('rechecks a history read still running in the worker on %s', async (event) => {
    const h = historyOwnerRpc(151)
    h.state.binding = undefined
    h.worker.methods = [browseMethod, historyMethod]
    const { ep } = h.connect()
    const worker = deferredStep()
    try {
      await ep.handle(initialize)
      const cursor = await h.open(ep)
      if (event === 'reattach') await h.attach(ep)
      const request = h.historyRequest(cursor, 'in-flight')
      h.projectUIHistory.mockImplementationOnce(async (cut, beforeIndex) => {
        await worker.done
        return h.page(cut, beforeIndex)
      })
      const pending = ep.handleForSend(request)
      const access = h.lastAccess()
      expect(access?.signal.aborted).toBe(false)
      if (event === 'cancel' || event === 'revoke after cancel') {
        await expect(h.cancel(ep, 'in-flight')).resolves.toHaveProperty('result', {})
        if (event === 'revoke after cancel') h.changeOwner(false)
      } else if (event === 'revoke then restore') {
        h.changeOwner(false)
        await expect(h.cancel(ep, 'in-flight')).resolves.toMatchObject(deniedHistory)
        h.changeOwner(true)
      } else if (event === 'reattach') {
        await h.attach(ep)
      } else if (event === 'retire') {
        h.entry.ac.abort()
        h.entry.ac = new AbortController()
        h.entry.generation++
        await expect(h.cancel(ep, 'in-flight')).resolves.toHaveProperty('error.message', 'GENERATION_STALE')
      } else {
        await ep.close()
      }
      expect.soft(access?.signal.aborted).toBe(true)
      worker.release()
      const expected =
        event === 'cancel'
          ? cancelledHistory
          : event === 'retire'
            ? { error: { message: 'GENERATION_STALE' } }
            : deniedHistory
      await expect(pending).resolves.toMatchObject(expected)
      if (event === 'revoke after cancel') h.changeOwner(true)
      if (event !== 'disconnect' && event !== 'retire') {
        await expect(ep.handle(request)).resolves.toHaveProperty('result.nodes')
      }
    } finally {
      worker.release()
      await h.close()
    }
  })

  it('frees the shared ID after an oversized result, read failure or discarded response', async () => {
    const h = historyOwnerRpc(151)
    h.worker.methods = [browseMethod, historyMethod]
    const { ep } = h.connect()
    try {
      await ep.handle(initialize)
      const cursor = await h.open(ep)
      const request = h.historyRequest(cursor, 'retry', { maxBytes: UI_PROJECTION_MIN_MAX_BYTES })
      h.projectUIHistory.mockImplementationOnce(async (cut, beforeIndex) => {
        const page = h.page(cut, beforeIndex)
        const [node] = page.nodes
        if (!node) throw new Error('missing fixture node')
        return {
          ...page,
          nodes: [
            { ...node, content: [{ type: 'text' as const, text: 'x'.repeat(UI_PROJECTION_MIN_MAX_BYTES) }] },
          ],
        }
      })
      await expect(ep.handleForSend(request)).resolves.toHaveProperty(
        'error.data.code',
        'UI_PROJECTION_NODE_TOO_LARGE',
      )
      h.projectUIHistory.mockRejectedValueOnce({ code: 'E_ENVELOPE' })
      await expect(ep.handleForSend(request)).resolves.toHaveProperty('error.message', 'CURSOR_OUT_OF_RANGE')
      h.projectUIHistory.mockRejectedValueOnce(
        rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }),
      )
      await expect(ep.handleForSend(request)).resolves.toMatchObject(deniedHistory)
      const ready = await ep.handleForSend(request)
      if (!ready) throw new Error('missing history response')
      expect(ready).toHaveProperty('result.nodes')
      ep.finishSend(ready, false)
      const { id: _id, ...notification } = request
      await expect(ep.handleForSend(notification)).resolves.toBeUndefined()
      await expect(ep.handle(request)).resolves.toHaveProperty('result.nodes')
    } finally {
      await h.close()
    }
  })

  it('shares request IDs with opening until settlement and ignores an older response disposal', async () => {
    const h = historyOwnerRpc(151)
    const { ep } = h.connect()
    const { ep: other } = h.connect()
    h.worker.methods = [browseMethod, openingMethod, historyMethod]
    try {
      await ep.handle(initialize)
      await other.handle(initialize)
      const cursor = await h.open(ep)
      const request = h.historyRequest(cursor, 'shared')
      const opening = { ...request, method: `_agnes/v1/${openingMethod}`, params: { sessionId: h.sessionId } }
      const ready = await ep.handleForSend(request)
      if (!ready) throw new Error('missing history response')
      expect.soft(ready).toHaveProperty('result.nodes')
      await expect.soft(ep.handle(opening)).resolves.toHaveProperty('error.message', 'INVALID_PARAMS')
      const sibling = await other.handleForSend(request)
      if (!sibling) throw new Error('missing sibling response')
      await expect(h.cancel(ep, 'shared')).resolves.toHaveProperty('result', {})
      expect.soft(ep.beforeSend(ready)).toMatchObject(cancelledHistory)
      expect.soft(other.beforeSend(sibling)).toBe(sibling)
      const next = await ep.handleForSend(opening)
      if (!next) throw new Error('missing opening response')
      ep.finishSend(ready, false)
      await expect.soft(ep.handle(request)).resolves.toHaveProperty('error.message', 'INVALID_PARAMS')
      ep.finishSend(next, false)
      other.finishSend(sibling, true)
      await expect(ep.handle(request)).resolves.toHaveProperty('result.nodes')
    } finally {
      await h.close()
    }
  })
})

describe('authenticated session ownership RPC guard', () => {
  it.each([true, false])(
    'advertises available prompt labels and preserves ordinary title reads (supported=%s)',
    async (supported) => {
      const h = await openTestHost()
      const ownership = new MemorySessionPrincipalOwnership()
      ownership.bindNew('title-session', 'owner')
      ownership.activateNew('title-session', 'owner')
      let savedTitle: string | undefined
      const scan = vi.fn(
        async (): Promise<EventEnvelope[]> => [
          {
            v: 1,
            type: 'user/message',
            seq: 1,
            id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
            actor: { id: 'owner', org: 'local', role: 'owner', deptPath: [], attrs: {} },
            origin: 'principal',
            trust: 'untrusted',
            lane: 'main',
            ts: '2026-11-20T00:00:00Z',
            data: { content: [{ type: 'text', text: '首条问题' }] },
          },
        ],
      )
      const lister = withSessionPromptTitles(
        {
          async list() {
            return { items: [{ ...meta('title-session'), ...(savedTitle ? { title: savedTitle } : {}) }] }
          },
        },
        supported ? scan : undefined,
      )
      const endpoint = h.endpoint({
        lister,
        sessionOwnership: ownership,
        identity: { principalId: 'owner', authKind: 'local', credentialKind: 'local' },
      })
      try {
        const initialized = (await endpoint.handle(initialize)) as {
          result: { agentCapabilities: { _meta: { 'ai.agnes.harness': { sessionPromptTitles?: boolean } } } }
        }
        expect(initialized.result.agentCapabilities._meta['ai.agnes.harness'].sessionPromptTitles).toBe(
          supported ? true : undefined,
        )
        const read = (params: unknown) =>
          endpoint.handle({ jsonrpc: '2.0', id: 2, method: '_agnes/v1/session.list', params }) as Promise<{
            result: { items: SessionMetaRow[] }
          }>
        for (const params of [{}, { includePromptTitles: false }])
          expect((await read(params)).result.items[0]?.title).toBeUndefined()
        expect(scan).not.toHaveBeenCalled()
        expect((await read({ includePromptTitles: true })).result.items[0]?.title).toBe(
          supported ? '首条问题' : undefined,
        )
        expect((await read({})).result.items[0]?.title).toBeUndefined()
        savedTitle = '迟到的模型标题'
        expect((await read({})).result.items[0]?.title).toBe('迟到的模型标题')
      } finally {
        lister.close()
        await endpoint.close()
        await h.close()
      }
    },
  )
  it('binds sidebar queries to the authenticated principal and refuses unavailable list modes', async () => {
    const h = await openTestHost()
    const groups = vi.fn(async () => ({ items: [], ready: true }))
    const list = vi.fn(async () => ({ items: [], total: 0, revision: 'v1' }))
    const legacy = vi.fn(async () => ({ items: [] }))
    const sessionOwnership = new MemorySessionPrincipalOwnership()
    const enumerate = vi.spyOn(sessionOwnership, 'activeSessionIds')
    const endpoint = h.endpoint({
      identity: { principalId: 'sidebar-owner', authKind: 'jwt', credentialKind: 'jwt' },
      sidebarSessions: { groups, list },
      sessionOwnership,
      lister: { list: legacy },
    })
    try {
      const initialized = await endpoint.handle(initialize)
      const capabilities = ['result', 'agentCapabilities', '_meta', 'ai.agnes.harness']
      expect(initialized).toHaveProperty(capabilities)
      for (const capability of ['sessionExactLookup', 'sessionArchivedList'])
        expect(initialized).not.toHaveProperty([...capabilities, capability])
      const read = (params: unknown) =>
        endpoint.handle({ jsonrpc: '2.0', id: 3, method: '_agnes/v1/session.list', params })
      await expect(
        endpoint.handle({ jsonrpc: '2.0', id: 2, method: '_agnes/v1/session.groups', params: {} }),
      ).resolves.toMatchObject({ result: { ready: true } })
      expect(groups).toHaveBeenCalledWith('sidebar-owner')
      const sidebar = { groupId: 'unassigned' }
      await expect(read({ sidebar, limit: 5 })).resolves.toMatchObject({
        result: { total: 0, revision: 'v1' },
      })
      expect(list).toHaveBeenCalledWith('sidebar-owner', { groupId: 'unassigned', limit: 5 })
      for (const [params, code] of [
        [{ q: { exactSessionId: 'known' } }, 'SESSION_EXACT_LOOKUP_UNAVAILABLE'],
        [{ q: { archivedOnly: true } }, 'SESSION_ARCHIVED_LIST_UNAVAILABLE'],
        [{ q: { archivedOnly: true, text: 'match' }, cursor: 'opaque' }, 'SESSION_ARCHIVED_LIST_UNAVAILABLE'],
      ] as const)
        await expect.soft(read(params)).resolves.toMatchObject({
          error: { message: 'SEMANTIC_REJECTED', data: { code } },
        })
      for (const params of [
        { sidebar, q: {} },
        { sidebar, limit: 6 },
        { sidebar, principalId: 'foreign' },
        { sidebar, q: { archivedOnly: true } },
        { q: { archivedOnly: true, exactSessionId: 'known' } },
        { q: { archivedOnly: false } },
      ])
        await expect(read(params)).resolves.toMatchObject({ error: { message: 'INVALID_PARAMS' } })
      expect(list).toHaveBeenCalledTimes(1)
      expect(enumerate).not.toHaveBeenCalled()
      expect(legacy).not.toHaveBeenCalled()
    } finally {
      await endpoint.close()
      await h.close()
    }
  })
  it.each([
    'withdraw',
    'restore',
    'lookahead',
    'handoff',
    'handoff-cursor',
    'cancel',
    'repeat',
    'corrupt',
    'empty',
  ] as const)('revalidates an archive page after enrichment and at handoff: %s', async (change) => {
    const h = await openTestHost()
    const endpoint = new LocalEndpoint({ clock: Date.now, principalId: 'owner' })
    const seed = ['a-page', 'ab-new', 'b-lookahead', 'c-next', 'd-last']
    const active = new Set(seed)
    active.delete('ab-new')
    let corrupt = false
    const entered = deferredStep()
    const resume = deferredStep()
    const ownership = new MemorySessionPrincipalOwnership()
    const lister: SessionLister = {
      async list({ sessionIds = [], includePromptTitles }) {
        if (sessionIds.includes('a-page')) {
          entered.release()
          await resume.done
        }
        return {
          items: sessionIds.map((key) => ({
            ...meta(key),
            archived: true,
            ...(includePromptTitles ? { title: `Title for ${key}` } : {}),
          })),
        }
      },
    }
    const archive = {
      decode: (cursor: string | undefined) => {
        if (cursor === undefined) return undefined
        const [at, key] = JSON.parse(cursor) as [string, string]
        return { at, key }
      },
      candidates: (principalId: string, q: { after: { key: string } | undefined; limit: number }) => {
        expect(principalId).toBe('owner')
        const keys = change === 'repeat' && q.after ? seed : seed.filter((key) => active.has(key))
        return keys
          .filter((key) => !q.after || change === 'repeat' || key > q.after.key)
          .slice(0, q.limit)
          .map((key) => ({ key, at: '' }))
      },
      activeIds: (principalId: string, keys: readonly string[]) => {
        expect(principalId).toBe('owner')
        if (corrupt) throw new Error('synthetic private owner data')
        return keys.filter((key) => active.has(key))
      },
    }
    endpoint.conn.initialized = true
    registerSessionList(endpoint, {
      workspaces: h.workspaces,
      sessionOwnership: ownership,
      lister,
      sessionArchivedList: archive,
    })
    try {
      const read = (cursor?: string) =>
        endpoint.handleForSend({
          jsonrpc: '2.0',
          id: 1,
          method: '_agnes/v1/session.list',
          params: {
            q: { archivedOnly: true },
            limit: 1,
            includePromptTitles: true,
            ...(cursor && { cursor }),
          },
        })
      const first = read()
      // An unsupported request can settle before entering the asynchronous lister.
      expect(await Promise.race([entered.done.then(() => 'entered'), first])).toBe('entered')
      if (change === 'withdraw' || change === 'restore' || change === 'repeat') active.delete('a-page')
      if (change === 'restore' || change === 'lookahead') active.delete('b-lookahead')
      if (change === 'restore') active.add('ab-new')
      if (change === 'empty') active.clear()
      corrupt = change === 'corrupt'
      if (change === 'cancel') await endpoint.close()
      resume.release()
      const ready = await first
      if (!ready) throw new Error('missing archive response')
      if (change === 'handoff') active.delete('b-lookahead')
      if (change === 'handoff-cursor') active.delete('a-page')
      const response = endpoint.beforeSend(ready)
      endpoint.finishSend(ready, response === ready)
      if (
        change.startsWith('handoff') ||
        change === 'cancel' ||
        change === 'repeat' ||
        change === 'corrupt'
      ) {
        expect(response).toHaveProperty('error.message', 'CAPABILITY_DENIED')
        expect(JSON.stringify(response)).not.toMatch(/a-page|b-lookahead|private owner data/)
        if (change.startsWith('handoff')) {
          const key = change === 'handoff' ? 'a-page' : 'b-lookahead'
          await expect(read()).resolves.toHaveProperty('result.next', JSON.stringify(['', key]))
        }
        if (change === 'corrupt') {
          active.clear()
          await expect(read()).resolves.toHaveProperty('error.message', 'CAPABILITY_DENIED')
        }
      } else if (change === 'empty') {
        expect(response).toHaveProperty('result', { items: [] })
      } else {
        const key = change === 'withdraw' ? 'b-lookahead' : change === 'restore' ? 'ab-new' : 'a-page'
        const next = JSON.stringify(['', key])
        expect(response).toHaveProperty('result', {
          items: [{ ...meta(key), archived: true, title: `Title for ${key}` }],
          next,
        })
        await expect(read(next)).resolves.toHaveProperty('result.items.0.sessionId', 'c-next')
      }
    } finally {
      resume.release()
      await endpoint.close()
      await h.close()
    }
  })
  it('keeps the Host canonical session key when the client does not supply one', async () => {
    const h = await openTestHost()
    const endpoint = h.endpoint()
    try {
      await endpoint.handle(initialize)
      const actor = await h.host.resolveActor({ kind: 'local' }, 'session')
      await expect(
        endpoint.handle({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/new',
          params: { cwd: h.dataDir, mcpServers: [] },
        }),
      ).resolves.toMatchObject({
        result: { sessionId: canonicalSessionKey(h.host.profile, actor, realpathSync.native(h.dataDir)) },
      })
    } finally {
      await endpoint.close()
      await h.close()
    }
  })

  it('allows same-principal reconnect and denies another principal across session entry points', async () => {
    const h = await openTestHost()
    const owner = h.endpoint({ pollMs: 5 })
    const reconnect = h.endpoint({ pollMs: 5 })
    const stranger = h.endpoint({
      pollMs: 5,
      identity: { principalId: 'other-principal', authKind: 'jwt', credentialKind: 'jwt' },
    })
    try {
      for (const endpoint of [owner, reconnect, stranger]) {
        const handshake = await endpoint.handle(initialize)
        expect(handshake).toMatchObject({ result: { protocolVersion: 1 } })
        for (const capability of ['sessionReferenceFolders', 'sessionReadCancellation', 'workspaceListBatch'])
          expect(handshake).not.toHaveProperty(['result', 'agentCapabilities', '_meta', META_KEY, capability])
      }
      const created = (await owner.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: h.dataDir, mcpServers: [] },
      })) as { result: { sessionId: string } }
      const sessionId = created.result.sessionId
      await owner.close()
      await expect(
        reconnect.handle({
          jsonrpc: '2.0',
          id: 3,
          method: 'session/load',
          params: { sessionId, cwd: h.dataDir, mcpServers: [] },
        }),
      ).resolves.toMatchObject({ result: {} })
      await expect(
        reconnect.handle({ jsonrpc: '2.0', id: 5, method: '_agnes/v1/session.tools', params: { sessionId } }),
      ).resolves.toMatchObject({
        result: { sessionId, tools: expect.any(Array), resources: expect.any(Array) },
      })
      const cancelRead = {
        method: '_agnes/v1/session.read.cancel',
        params: { sessionId, requestId: 'read-cancel' },
      }
      await expect.soft(reconnect.handle({ jsonrpc: '2.0', id: 6, ...cancelRead })).resolves.toMatchObject({
        error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } },
      })
      const batchList = {
        method: '_agnes/v1/session.workspace.listBatch',
        params: { sessionId, items: [{ path: '', requestId: 'root-list' }] },
      }
      await expect.soft(reconnect.handle({ jsonrpc: '2.0', id: 7, ...batchList })).resolves.toMatchObject({
        error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE' } },
      })
      await expect
        .soft(
          reconnect.handle({
            jsonrpc: '2.0',
            id: 8,
            ...batchList,
            _meta: { [META_KEY]: { readRequestId: 'whole-batch' } },
          }),
        )
        .resolves.toHaveProperty('error.message', 'INVALID_PARAMS')
      await expect
        .soft(
          reconnect.handle({
            jsonrpc: '2.0',
            id: 9,
            ...batchList,
            params: { ...batchList.params, items: [] },
          }),
        )
        .resolves.toHaveProperty('error.message', 'INVALID_PARAMS')
      await expect
        .soft(
          reconnect.handle({
            jsonrpc: '2.0',
            id: 10,
            ...batchList,
            method: '_agnes/v1/session.workspace.list',
            params: { sessionId, path: '' },
          }),
        )
        .resolves.toHaveProperty('result.path', '')
      for (const request of [
        { method: 'session/load', params: { sessionId, cwd: h.dataDir, mcpServers: [] } },
        { method: '_agnes/v1/session.open', params: { sessionId, cwd: h.dataDir, requestId: 'stranger' } },
        { method: 'session/prompt', params: { sessionId, prompt: [] } },
        { method: '_agnes/v1/session.setYolo', params: { sessionId, enabled: true } },
        {
          method: '_agnes/v1/session.setToolFilter',
          params: { sessionId, commandId: 'stranger-filter', deny: ['read'] },
        },
        { method: '_agnes/v1/session.attach', params: { sessionId } },
        { method: '_agnes/v1/session.tools', params: { sessionId } },
        { method: '_agnes/v1/session.deliverables', params: { sessionId } },
        { method: '_agnes/v1/session.navigationCards', params: { sessionId } },
        { method: '_agnes/v1/session.workspace.list', params: { sessionId } },
        batchList,
        { method: '_agnes/v1/session.workspace.browse', params: { sessionId } },
        cancelRead,
        {
          method: '_agnes/v1/session.references.search',
          params: { sessionId, query: '', includeFolders: true },
        },
        {
          method: '_agnes/v1/session.references.searchCancelable',
          params: { sessionId, query: '', includeFolders: true, requestId: 'stranger-reference' },
        },
        { method: '_agnes/v1/session.workspace.changes', params: { sessionId } },
        { method: '_agnes/v1/session.workspace.changeSummary', params: { sessionId, mode: 'count' } },
        { method: '_agnes/v1/session.workspace.read', params: { sessionId, path: 'report.md' } },
        {
          method: '_agnes/v1/session.workspace.readIfChanged',
          params: { sessionId, path: 'report.md', revision: 'a'.repeat(64) },
        },
        { method: '_agnes/v1/session.undo.preview', params: { sessionId } },
        { method: '_agnes/v1/session.undo', params: { sessionId, turn: 1, commandId: 'stranger-undo' } },
        { method: '_agnes/v1/session.fileUpload', params: { sessionId, operation: 'limits' } },
        { method: '_agnes/v1/session.fork', params: { sessionId, at: 1 } },
      ])
        await expect(stranger.handle({ jsonrpc: '2.0', id: 4, ...request })).resolves.toMatchObject({
          error: { data: { code: 'CAPABILITY_DENIED', reason: 'session owner unavailable' } },
        })
    } finally {
      await Promise.all([owner.close(), reconnect.close(), stranger.close()])
      await h.close()
    }
  })

  it('does not let session/load claim a legacy session with no owner binding', async () => {
    const h = await openTestHost()
    const legacyKey = 'agnes:local:default:daemon:dm:legacy-unowned'
    const legacy = await h.host.createSession({ key: legacyKey, cwd: h.dataDir })
    await legacy.close()
    const endpoint = h.endpoint({ pollMs: 5 })
    try {
      await endpoint.handle(initialize)
      await expect(
        endpoint.handle({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/load',
          params: { sessionId: legacyKey, cwd: h.dataDir, mcpServers: [] },
        }),
      ).resolves.toMatchObject({
        error: { data: { code: 'CAPABILITY_DENIED', reason: 'session owner unavailable' } },
      })
      await expect(
        endpoint.handle({
          jsonrpc: '2.0',
          id: 3,
          method: 'session/new',
          params: {
            cwd: h.dataDir,
            mcpServers: [],
            _meta: { 'ai.agnes.harness': { sessionKey: legacyKey } },
          },
        }),
      ).resolves.toMatchObject({
        error: { data: { code: 'CAPABILITY_DENIED', reason: 'session owner unavailable' } },
      })
    } finally {
      await endpoint.close()
      await h.close()
    }
  })

  it('does not reserve an explicit session key before workspace validation succeeds', async () => {
    const h = await openTestHost()
    const first = h.endpoint({ pollMs: 5 })
    const second = h.endpoint({
      pollMs: 5,
      identity: { principalId: 'other-principal', authKind: 'jwt', credentialKind: 'jwt' },
    })
    const sessionKey = 'agnes:local:default:daemon:dm:not-squatted'
    try {
      await first.handle(initialize)
      await second.handle(initialize)
      await expect(
        first.handle({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/new',
          params: {
            cwd: '',
            mcpServers: [],
            _meta: { 'ai.agnes.harness': { sessionKey } },
          },
        }),
      ).resolves.toHaveProperty('error')
      await expect(
        second.handle({
          jsonrpc: '2.0',
          id: 3,
          method: 'session/new',
          params: {
            cwd: h.dataDir,
            mcpServers: [],
            _meta: { 'ai.agnes.harness': { sessionKey } },
          },
        }),
      ).resolves.toMatchObject({ result: { sessionId: sessionKey } })
    } finally {
      await Promise.all([first.close(), second.close()])
      await h.close()
    }
  })

  it('keeps a failed open reservation retryable only by the same authenticated owner', async () => {
    const h = await openTestHost()
    const owner = h.endpoint({ pollMs: 5 })
    const stranger = h.endpoint({
      pollMs: 5,
      identity: { principalId: 'other-principal', authKind: 'jwt', credentialKind: 'jwt' },
    })
    const sessionKey = 'agnes:local:default:daemon:dm:retry-owned-reservation'
    const createSession = vi.spyOn(h.host, 'createSession')
    createSession.mockRejectedValueOnce(new Error('injected open failure'))
    const request = {
      jsonrpc: '2.0' as const,
      id: 2,
      method: 'session/new',
      params: {
        cwd: h.dataDir,
        mcpServers: [],
        _meta: { 'ai.agnes.harness': { sessionKey } },
      },
    }
    try {
      await owner.handle(initialize)
      await stranger.handle(initialize)
      await expect(owner.handle(request)).resolves.toHaveProperty('error')
      await expect(stranger.handle({ ...request, id: 3 })).resolves.toMatchObject({
        error: { data: { code: 'CAPABILITY_DENIED', reason: 'session owner unavailable' } },
      })
      await expect(owner.handle({ ...request, id: 4 })).resolves.toMatchObject({
        result: { sessionId: sessionKey },
      })
    } finally {
      createSession.mockRestore()
      await Promise.all([owner.close(), stranger.close()])
      await h.close()
    }
  })

  it('authorizes jobs from stored job ownership and hides foreign jobs', async () => {
    const h = await openTestHost()
    const jobSessions = new Map<string, string>()
    const poll = vi.fn(async () => ({ status: 'waiting', secret: 'must-not-leak' }))
    const cancel = vi.fn(async () => undefined)
    const jobs: JobsPort = {
      enqueue: async (raw) => {
        const spec = raw as { idempotencyKey: string; sessionKey: string }
        jobSessions.set(spec.idempotencyKey, spec.sessionKey)
        return { jobId: spec.idempotencyKey }
      },
      sessionKey: async (jobId) => jobSessions.get(jobId),
      poll,
      cancel,
    }
    const owner = h.endpoint({ jobs })
    const stranger = h.endpoint({
      jobs,
      identity: { principalId: 'other-principal', authKind: 'jwt', credentialKind: 'jwt' },
    })
    try {
      await owner.handle(initialize)
      await stranger.handle(initialize)
      const created = (await owner.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: h.dataDir, mcpServers: [] },
      })) as { result: { sessionId: string } }
      const spec = {
        idempotencyKey: 'owned-job',
        sessionKey: created.result.sessionId,
        payload: { prompt: 'later' },
        schedule: { kind: 'once' },
      }
      await expect(
        owner.handle({ jsonrpc: '2.0', id: 3, method: '_agnes/v1/jobs.enqueue', params: spec }),
      ).resolves.toMatchObject({ result: { jobId: 'owned-job' } })
      for (const method of ['_agnes/v1/jobs.poll', '_agnes/v1/jobs.cancel'])
        await expect(
          stranger.handle({ jsonrpc: '2.0', id: 4, method, params: { jobId: 'owned-job' } }),
        ).resolves.toMatchObject({ error: { data: { code: 'SESSION_NOT_FOUND', jobId: 'owned-job' } } })
      await expect(
        stranger.handle({ jsonrpc: '2.0', id: 5, method: '_agnes/v1/jobs.enqueue', params: spec }),
      ).resolves.toMatchObject({ error: { data: { code: 'CAPABILITY_DENIED' } } })
      await expect(
        stranger.handle({
          jsonrpc: '2.0',
          id: 6,
          method: '_agnes/v1/submit',
          params: { clientId: 'x', commandId: 'x', kind: 'jobs.enqueue', payload: spec },
        }),
      ).resolves.toMatchObject({ error: { data: { code: 'CAPABILITY_DENIED' } } })
      expect(poll).not.toHaveBeenCalled()
      expect(cancel).not.toHaveBeenCalled()
    } finally {
      await Promise.all([owner.close(), stranger.close()])
      await h.close()
    }
  })

  it('does not let an unknown submit id pass authorization into the journal', async () => {
    const h = await openTestHost()
    const begin = vi.fn(async () => ({ state: 'new' as const }))
    const endpoint = h.endpoint({
      journal: {
        begin,
        complete: async () => undefined,
        abandon: async () => undefined,
        ack: async () => false,
        gc: async () => 0,
      },
    })
    try {
      await endpoint.handle(initialize)
      await expect(
        endpoint.handle({
          jsonrpc: '2.0',
          id: 2,
          method: '_agnes/v1/submit',
          params: {
            clientId: 'x',
            commandId: 'x',
            kind: 'steer',
            payload: { sessionId: 'unknown-session', content: [] },
          },
        }),
      ).resolves.toMatchObject({ error: { data: { code: 'SESSION_NOT_FOUND' } } })
      expect(begin).not.toHaveBeenCalled()
    } finally {
      await endpoint.close()
      await h.close()
    }
  })

  it('refuses a foreign approval without exposing session identity', async () => {
    const h = await openTestHost()
    const tickets = new MemoryTickets()
    const owner = h.endpoint({ tickets })
    const stranger = h.endpoint({
      tickets,
      identity: { principalId: 'other-principal', authKind: 'jwt', credentialKind: 'jwt' },
    })
    try {
      await owner.handle(initialize)
      await stranger.handle(initialize)
      const created = (await owner.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: h.dataDir, mcpServers: [] },
      })) as { result: { sessionId: string } }
      tickets.put('foreign-ticket', created.result.sessionId, Date.now() + 60_000, h.dataDir)
      const session = h.host.kernel.get(created.result.sessionId)!
      const handle = await session.decisions.port(session.loopDecisionSource()).request({
        key: 'known-live-decision',
        purpose: 'tool.permission',
        subject: { path: 'synthetic.md' },
        prompt: 'Review',
        options: ['allowed-once', 'rejected'],
      })
      for (const option of ['allowed-once', 'rejected']) {
        const response = await stranger.handle({
          jsonrpc: '2.0',
          id: 3,
          method: '_agnes/v1/approval.decide',
          params: {
            sessionId: created.result.sessionId,
            id: handle.id,
            revision: 1,
            commandId: 'c',
            response: { option, value: null },
          },
        })
        expect(response).toMatchObject({
          error: { data: { code: 'APPROVAL_REJECTED', reason: 'DECISION_NOT_FOUND' } },
        })
        expect(JSON.stringify(response)).not.toContain(created.result.sessionId)
      }
      expect((await session.decisions.get(handle)).result).toBeNull()
    } finally {
      await Promise.all([owner.close(), stranger.close()])
      await h.close()
    }
  })

  it('limits list reads to verified candidates and distinguishes an empty page from unavailable selection', async () => {
    const h = await openTestHost()
    const tables = sqliteTables()
    const table = tables.table('session_principal_ownership')
    const ownership = new SessionPrincipalOwnershipIndex(table)
    const endpoints: LocalEndpoint[] = []
    const candidates = vi.fn((principal: string, query: { q?: string }) => {
      expect(principal).toBe('owner')
      if (query.q === 'failure') throw new Error('storage failed')
      if (query.q === 'fallback') return undefined
      if (query.q === 'empty') return []
      return ['foreign', 'pending', 'missing', 'own', 'own']
    })
    const rows = vi.fn<SessionLister['list']>(async ({ sessionIds = [], q }) => {
      if (q === undefined)
        return { items: ['own-other', 'foreign', 'own', 'own'].map(meta), cursor: 'opaque' }
      const ids = sessionIds.includes('outside') ? sessionIds : [...sessionIds, 'outside']
      return { items: [...ids, 'foreign'].map(meta) }
    })
    const read = (sessionOwnership?: SessionPrincipalOwnershipIndex | MemorySessionPrincipalOwnership) => {
      const ep = new LocalEndpoint({ clock: Date.now, principalId: 'owner' })
      endpoints.push(ep)
      ep.conn.initialized = true
      registerSessionList(ep, {
        workspaces: h.workspaces,
        ...(sessionOwnership ? { sessionOwnership } : {}),
        sessionPageCandidates: candidates,
        lister: { list: rows },
      })
      return (query: string | { exactSessionId: string }) =>
        ep.handle({
          jsonrpc: '2.0',
          id: 2,
          method: '_agnes/v1/session.list',
          params:
            typeof query === 'string'
              ? { q: { text: query } }
              : { q: query, limit: 50, includePromptTitles: true },
        })
    }
    try {
      for (const key of ['own', 'own-other', 'outside', 'foreign', 'pending']) {
        const principal = key === 'foreign' ? 'other' : 'owner'
        ownership.bindNew(key, principal)
        if (key !== 'pending') ownership.activateNew(key, principal)
      }
      const list = read(ownership)
      const enumerate = vi.spyOn(ownership, 'activeSessionIds')
      for (const exactSessionId of ['missing', 'foreign', 'pending', 'ow'])
        await expect(list({ exactSessionId })).resolves.toHaveProperty('result', { items: [] })
      expect(rows).not.toHaveBeenCalled()
      await expect(list({ exactSessionId: 'own' })).resolves.toHaveProperty('result', {
        items: [meta('own')],
      })
      expect(rows).toHaveBeenCalledWith({ sessionIds: ['own'], limit: 1, includePromptTitles: true })
      expect(candidates).not.toHaveBeenCalled()
      expect(enumerate).not.toHaveBeenCalled()
      await expect(list('page')).resolves.toMatchObject({ result: { items: [meta('own')] } })
      await expect(list('empty')).resolves.toMatchObject({ result: { items: [] } })
      await expect(list('fallback')).resolves.toMatchObject({
        result: { items: [meta('outside'), meta('own'), meta('own-other')] },
      })
      const denied = { error: { data: { code: 'CAPABILITY_DENIED' } } }
      await expect(list('failure')).resolves.toMatchObject(denied)
      await expect(read()('failure')).resolves.toMatchObject({ result: { items: [] } })
      const memory = new MemorySessionPrincipalOwnership()
      memory.bindNew('own', 'owner')
      memory.activateNew('own', 'owner')
      const legacy = read(memory)
      await expect(legacy('failure')).resolves.toMatchObject({ result: { items: [meta('own')] } })
      await expect(legacy({ exactSessionId: 'own' })).resolves.toMatchObject({
        error: { data: { code: 'SESSION_EXACT_LOOKUP_UNAVAILABLE' } },
      })
      table.exec(
        "UPDATE session_principal_ownership SET reservation_kind = 'broken' WHERE session_id = 'outside'",
      )
      await expect(list('empty')).resolves.toMatchObject(denied)
      await expect(list({ exactSessionId: 'own' })).resolves.toMatchObject(denied)
    } finally {
      await Promise.all(endpoints.map((ep) => ep.close()))
      await tables.close()
      await h.close()
    }
  })

  it.each([
    'withdraw',
    'withdraw-cursor',
    'withdraw-twice',
    'withdraw-handoff',
    'outside-cursor',
    'corrupt',
    'corrupt-empty',
    'withdraw-exact',
    'corrupt-exact',
    'corrupt-empty-exact',
  ])('rechecks ownership during a custom list read: %s', async (change) => {
    const h = await openTestHost()
    const tables = sqliteTables()
    const table = tables.table('session_principal_ownership')
    const ownership = new SessionPrincipalOwnershipIndex(table)
    for (const key of ['own-key', 'keeping', 'foreign', 'pending']) {
      const principal = key === 'foreign' ? 'other' : 'owner'
      ownership.bindNew(key, principal)
      if (key !== 'pending') ownership.activateNew(key, principal)
    }
    const exact = change.endsWith('-exact')
    const lister: SessionLister = {
      async list(query) {
        expect(query).not.toHaveProperty('principalId')
        const ids = query.sessionIds ?? []
        if (change === 'withdraw-twice' && ids.length === 1 && ids.includes('keeping')) {
          ownership.withdraw('keeping', 'owner')
          return { items: ids.map(meta), cursor: 'next' }
        }
        if (!ids.includes('own-key')) return { items: ids.map(meta) }
        expect(ids).toEqual(exact ? ['own-key'] : ['keeping', 'own-key'])
        if (change === 'outside-cursor') return { items: [meta('foreign')], cursor: 'opaque' }
        if (change === 'withdraw-handoff') return { items: ids.map(meta), cursor: 'opaque' }
        if (change.startsWith('corrupt')) {
          table.exec(
            "UPDATE session_principal_ownership SET reservation_kind = 'broken' WHERE session_id = 'own-key'",
          )
          return { items: change.startsWith('corrupt-empty') ? [] : ids.map(meta) }
        }
        ownership.withdraw('own-key', 'owner')
        if (change === 'withdraw-cursor' || change === 'withdraw-twice' || exact)
          return { items: ids.map(meta), cursor: JSON.stringify(['time', 'own-key']) }
        ownership.activateNew('pending', 'owner')
        return { items: [...ids, 'foreign', 'pending'].map(meta) }
      },
    }
    const endpoint = exact
      ? new LocalEndpoint({ clock: Date.now, principalId: 'owner' })
      : h.endpoint({
          identity: { principalId: 'owner', authKind: 'jwt', credentialKind: 'jwt' },
          sessionOwnership: ownership,
          lister,
        })
    try {
      if (exact) {
        endpoint.conn.initialized = true
        registerSessionList(endpoint, {
          workspaces: h.workspaces,
          sessionOwnership: ownership,
          lister,
          sessionPageCandidates: () => undefined,
        })
      } else await endpoint.handle(initialize)
      const params = exact ? { q: { exactSessionId: 'own-key' } } : {}
      const request = { jsonrpc: '2.0' as const, id: 2, method: '_agnes/v1/session.list', params }
      let response: unknown
      if (change === 'withdraw-handoff') {
        const ready = await endpoint.handleForSend(request)
        if (!ready) throw new Error('missing list response')
        ownership.withdraw('own-key', 'owner')
        response = endpoint.beforeSend(ready)
        endpoint.finishSend(ready, false)
      } else response = await endpoint.handle(request)
      const kept = { result: { items: [meta('keeping')] } }
      if (change === 'withdraw-exact') expect(response).toHaveProperty('result', { items: [] })
      else if (change === 'withdraw' || change === 'withdraw-cursor') {
        expect(response).toMatchObject(kept)
        expect(response).not.toHaveProperty('result.next')
      } else {
        expect(response).toMatchObject({
          error: { data: { code: 'CAPABILITY_DENIED' } },
        })
        if (change !== 'withdraw-handoff')
          expect(response).toHaveProperty('error.data.reason', 'session owner unavailable')
        expect(response).not.toHaveProperty('result.next')
        expect(JSON.stringify(response)).not.toContain('own-key')
        expect(JSON.stringify(response)).not.toContain('foreign')
      }
    } finally {
      await endpoint.close()
      await tables.close()
      await h.close()
    }
  })

  it('fills owner-scoped list pages without exposing or counting foreign rows', async () => {
    const h = await openTestHost()
    let ownerOne = ''
    let ownerTwo = ''
    let foreign = ''
    const lister: SessionLister = {
      list: async ({ cursor, limit = 50, sessionIds = [] }) => {
        expect(sessionIds).toEqual([ownerOne, ownerTwo])
        expect(sessionIds).not.toContain(foreign)
        const offset = cursor ? Number(cursor) : 0
        const rows = sessionIds.map(meta)
        const items = rows.slice(offset, offset + limit)
        return {
          items,
          ...(offset + limit < rows.length ? { cursor: String(offset + limit) } : {}),
        }
      },
    }
    const owner = h.endpoint({ lister })
    const stranger = h.endpoint({
      identity: { principalId: 'other-principal', authKind: 'jwt', credentialKind: 'jwt' },
    })
    const create = async (endpoint: typeof owner, sessionKey: string): Promise<string> => {
      const response = (await endpoint.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: {
          cwd: h.dataDir,
          mcpServers: [],
          _meta: { 'ai.agnes.harness': { sessionKey } },
        },
      })) as { result: { sessionId: string } }
      return response.result.sessionId
    }
    try {
      await owner.handle(initialize)
      await stranger.handle(initialize)
      ownerOne = await create(owner, 'agnes:test:owner-one')
      ownerTwo = await create(owner, 'agnes:test:owner-two')
      foreign = await create(stranger as typeof owner, 'agnes:test:foreign')
      const first = await owner.handle({
        jsonrpc: '2.0',
        id: 3,
        method: '_agnes/v1/session.list',
        params: { limit: 1 },
      })
      expect(first).toMatchObject({ result: { items: [{ sessionId: ownerOne }], next: '1' } })
      expect(JSON.stringify(first)).not.toContain(foreign)
      await expect(
        owner.handle({
          jsonrpc: '2.0',
          id: 4,
          method: '_agnes/v1/session.list',
          params: { limit: 1, cursor: '1' },
        }),
      ).resolves.toMatchObject({ result: { items: [{ sessionId: ownerTwo }] } })
    } finally {
      await Promise.all([owner.close(), stranger.close()])
      await h.close()
    }
  })

  it('keeps a failed fork reservation retryable only as the same fork, never session/new', async () => {
    const h = await openTestHost()
    const endpoint = h.endpoint()
    const childKey = 'agnes:test:failed-fork-child'
    try {
      await endpoint.handle(initialize)
      const created = (await endpoint.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: h.dataDir, mcpServers: [] },
      })) as { result: { sessionId: string } }
      const fork = {
        jsonrpc: '2.0' as const,
        id: 3,
        method: '_agnes/v1/session.fork',
        params: { sessionId: created.result.sessionId, at: 1, childKey },
      }
      await expect(endpoint.handle(fork)).resolves.toMatchObject({
        error: { data: { code: 'SEMANTIC_REJECTED' } },
      })
      await expect(endpoint.handle({ ...fork, id: 4 })).resolves.toMatchObject({
        error: { data: { code: 'SEMANTIC_REJECTED' } },
      })
      await expect(
        endpoint.handle({
          jsonrpc: '2.0',
          id: 5,
          method: 'session/new',
          params: {
            cwd: h.dataDir,
            mcpServers: [],
            _meta: { 'ai.agnes.harness': { sessionKey: childKey } },
          },
        }),
      ).resolves.toMatchObject({ error: { data: { code: 'CAPABILITY_DENIED' } } })
    } finally {
      await endpoint.close()
      await h.close()
    }
  })
})

it.each(['pending', 'missing', 'foreign', 'host-refusal'] as const)(
  'does not activate scheduled-owner recovery for %s',
  async (mode) => {
    const { MemorySessionPrincipalOwnership } = await import(
      '@agnes/daemon-foundation/storage/session-ownership'
    )
    const { ManagedChatAuthority } = await import('@agnes/daemon-foundation/storage/managed-chat-authority')
    const { MemoryWorkspaceBindings, MemoryWorkspaceStore, WorkspaceCatalog, workspaceIdFor } = await import(
      '@agnes/daemon-foundation/storage/workspaces'
    )
    const { MemorySessionWorkspaces } = await import('@agnes/daemon-foundation/storage/lister')
    const { resolveWorkspaceDirectory } = await import('@agnes/host')
    const h = await openTestHost()
    const root = realpathSync(h.dataDir)
    const ownership = new MemorySessionPrincipalOwnership()
    const bindings = new MemoryWorkspaceBindings()
    const authority = new ManagedChatAuthority(undefined, bindings, root)
    await authority.initialize({ bindings: [], schedules: [{ scheduleId: 'task', targetRoot: root }] })
    const workspaces = new WorkspaceCatalog(
      new MemoryWorkspaceStore(),
      new MemorySessionWorkspaces(),
      resolveWorkspaceDirectory,
      Date.now,
      bindings,
      { legacy: root },
      undefined,
      authority,
    )
    await workspaces.add(root)
    const key = `scheduled-${mode}`
    ownership.bindNew(key, 'intended')
    if (mode !== 'missing')
      authority.reserveScheduledBinding({
        runId: 'run',
        jobKey: 'job',
        taskId: 'task',
        revision: 1,
        sessionKey: key,
        root,
      })
    bindings.putIfAbsent({
      sessionKey: key,
      workspaceId: workspaceIdFor(root),
      revision: 1,
      canonicalRoot: root,
    })
    if (mode === 'foreign' || mode === 'host-refusal') authority.commitScheduledBinding(key)
    const endpoint = h.endpoint({
      workspaces,
      sessionOwnership: ownership,
      identity: {
        principalId: mode === 'foreign' ? 'other' : 'intended',
        authKind: 'local',
        credentialKind: 'local',
      },
    })
    const denied =
      mode === 'host-refusal'
        ? vi.spyOn(h.host, 'createSession').mockRejectedValue(new Error('Host policy refused'))
        : undefined
    try {
      await endpoint.handle(initialize)
      const response = await endpoint.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/load',
        params: { sessionId: key, cwd: root, mcpServers: [] },
      })
      expect(response).toHaveProperty('error')
      expect(ownership.resolve(key)).toBeUndefined()
      expect(ownership.ownsNewReservation(key, 'intended')).toBe(true)
      if (denied) expect(denied).toHaveBeenCalled()
    } finally {
      denied?.mockRestore()
      await endpoint.close()
      await h.close()
    }
  },
)
