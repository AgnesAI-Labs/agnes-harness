import { Context } from '@agnes/cordis'
import type { SessionNavigationCard, SessionNavigationCardsResult } from '@agnes/protocol'
import type { Client, Session } from '@agnes/sdk/browser'
import { expect, it, vi } from 'vitest'
import { NAVIGATION_CARDS_METHOD, NavigationCardsStore } from '../src/navigation-cards.js'
import { SessionService } from '../src/services-session.js'

type SessionListener = Parameters<Session['listeners']['add']>[0]

function makeCard(
  seq: number,
  completedSeq: number,
  turnId: string,
  surfaceId: string,
  packageId = '@acme/studio',
): SessionNavigationCard {
  return {
    seq,
    completedSeq,
    turnId,
    packageId,
    source: { kind: 'tool', toolUseId: `tool-${seq}`, callSeq: seq - 1 },
    surface: {
      id: surfaceId,
      revision: 1,
      title: `Card ${surfaceId}`,
      summary: `Summary for ${surfaceId}`,
      placement: { inline: true, workbench: false },
      components: [
        {
          id: 'detail',
          kind: 'detail-card',
          dataKey: 'card',
          fields: [{ key: 'task', label: 'Task' }],
        },
      ],
      data: { card: { task: surfaceId } },
      actions: [],
    },
    navigation: {
      label: `Open ${surfaceId}`,
      pageId: 'tasks',
      selection: { taskId: surfaceId },
    },
  }
}

function createHarness(options: {
  sessionId?: string
  readiness?: 'connecting' | 'ready' | 'history-only'
  methods?: readonly string[]
  apisReject?: boolean
  pages?: (params: { afterSeq?: number }) => SessionNavigationCardsResult
}) {
  const ctx = new Context()
  const session = new SessionService(ctx, options.sessionId)
  if (options.sessionId && options.readiness) session.setSession(options.sessionId, options.readiness)
  const sessionListeners = new Set<SessionListener>()
  const clientListeners = new Map<string, Set<(payload: unknown) => void>>()
  let currentMethods: readonly string[] = options.methods ?? [NAVIGATION_CARDS_METHOD]
  let rejectApis = options.apisReject ?? false
  const apis = vi.fn(async () => {
    if (rejectApis) throw new Error('apis unavailable')
    return { families: [{ name: 'session', methods: [...currentMethods] }] }
  })
  const navigationCards = vi.fn(async (params: { afterSeq?: number } = {}) =>
    options.pages
      ? options.pages(params)
      : { sessionId: options.sessionId ?? 's1', upto: params.afterSeq ?? 0, items: [] },
  )
  const handle = {
    id: options.sessionId ?? 's1',
    listeners: sessionListeners,
    navigationCards,
  }
  const client = {
    apis,
    sessions: {
      get: (id: string) => (id === handle.id ? handle : undefined),
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      let bucket = clientListeners.get(event)
      if (!bucket) {
        bucket = new Set()
        clientListeners.set(event, bucket)
      }
      bucket.add(listener)
      return () => {
        bucket.delete(listener)
        if (bucket.size === 0) clientListeners.delete(event)
      }
    },
  } as unknown as Client

  const emitSessionEvent = (type: string, data?: unknown, seq = 1) => {
    for (const listener of sessionListeners) {
      listener(
        '_agnes/v1/session.event',
        { event: { seq, type, ...(data !== undefined ? { data } : {}) } },
        undefined,
      )
    }
  }
  const emitClientEvent = (event: string, payload?: unknown) => {
    for (const listener of clientListeners.get(event) ?? []) listener(payload)
  }

  return {
    ctx,
    session,
    client,
    apis,
    navigationCards,
    sessionListeners,
    clientListeners,
    emitSessionEvent,
    emitClientEvent,
    completePrompt(seq: number) {
      emitSessionEvent('turn/start', { trigger: 'prompt' }, seq)
      emitSessionEvent('turn/end', { reason: 'completed' }, seq + 1)
    },
    setMethods(next: readonly string[]) {
      currentMethods = next
      rejectApis = false
    },
  }
}

it('probes apis.list, silently degrades on older daemons, and re-probes after reconnect', async () => {
  const card = makeCard(4, 6, 'turn:1', 'job-1')
  const harness = createHarness({
    sessionId: 's1',
    readiness: 'ready',
    methods: ['_agnes/v1/session.deliverables'],
    pages: () => ({ sessionId: 's1', upto: 6, items: [card] }),
  })
  const store = new NavigationCardsStore(harness.client, harness.session)
  try {
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
    harness.emitSessionEvent('x/core/turn-navigation-card', {}, 4)
    harness.emitSessionEvent('turn/end', { reason: 'completed' }, 6)
    harness.completePrompt(7)
    expect(harness.apis).toHaveBeenCalledTimes(1)
    expect(harness.navigationCards).not.toHaveBeenCalled()
    expect(store.getSnapshot()).toMatchObject({
      sessionId: 's1',
      cards: [],
      loading: false,
      supported: false,
    })
    expect(store.getSnapshot().byTurn.size).toBe(0)

    harness.setMethods(['_agnes/v1/session.deliverables', NAVIGATION_CARDS_METHOD])
    harness.emitClientEvent('reconnected', { attempts: 1 })
    await vi.waitFor(() => expect(store.getSnapshot().cards).toHaveLength(1))
    expect(harness.apis).toHaveBeenCalledTimes(2)
    expect(harness.navigationCards).toHaveBeenCalledTimes(1)
    expect(harness.navigationCards).toHaveBeenCalledWith({ afterSeq: 0 })
    expect(store.getSnapshot().supported).toBe(true)
    expect(
      store
        .getSnapshot()
        .byTurn.get('turn:1')
        ?.map((item) => item.surface.id),
    ).toEqual(['job-1'])
  } finally {
    store.dispose()
    await harness.ctx.fiber.dispose()
  }
})

it('retries after a transient apis.list failure without calling session.navigationCards while unavailable', async () => {
  const card = makeCard(4, 6, 'turn:1', 'recovered-1')
  const harness = createHarness({
    sessionId: 's1',
    readiness: 'ready',
    apisReject: true,
    pages: () => ({ sessionId: 's1', upto: 6, items: [card] }),
  })
  const store = new NavigationCardsStore(harness.client, harness.session)
  try {
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
    expect(harness.apis).toHaveBeenCalledTimes(1)
    expect(harness.navigationCards).not.toHaveBeenCalled()
    expect(store.getSnapshot().supported).toBeUndefined()
    expect(store.getSnapshot().cards).toEqual([])

    harness.setMethods([NAVIGATION_CARDS_METHOD])
    harness.completePrompt(7)
    harness.completePrompt(9)
    await vi.waitFor(() => expect(store.getSnapshot().cards).toEqual([card]))
    harness.completePrompt(11)
    expect(harness.apis).toHaveBeenCalledTimes(2)
    expect(harness.navigationCards).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().supported).toBe(true)
  } finally {
    store.dispose()
    await harness.ctx.fiber.dispose()
  }
})

it.each([false, true])(
  'retains fetched pages and resumes at the last upto (new card during retry: %s)',
  async (newCard) => {
    const card1 = makeCard(3, 5, 'turn:1', 'page-1-card')
    const card2 = makeCard(7, 9, 'turn:2', 'page-2-card')
    const card3 = makeCard(13, 14, 'turn:4', 'next-card')
    const harness = createHarness({ sessionId: 's1', readiness: 'ready' })
    harness.navigationCards
      .mockResolvedValueOnce({ sessionId: 's1', upto: 5, items: [card1], nextAfterSeq: 5 })
      .mockRejectedValueOnce(new Error('page 2 failed'))
      .mockResolvedValueOnce({ sessionId: 's1', upto: 9, items: [card2] })
      .mockResolvedValueOnce({ sessionId: 's1', upto: 14, items: [card3] })
    const store = new NavigationCardsStore(harness.client, harness.session)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
      expect(store.getSnapshot().cards).toEqual([card1])
      expect(harness.navigationCards).toHaveBeenCalledTimes(2)
      harness.completePrompt(10)
      harness.emitSessionEvent('turn/start', { trigger: 'prompt' }, 12)
      if (newCard) harness.emitSessionEvent('x/core/turn-navigation-card', {}, 13)
      harness.emitSessionEvent('turn/end', { reason: 'completed' }, 14)
      await vi.waitFor(() =>
        expect(store.getSnapshot().cards).toEqual(newCard ? [card1, card2, card3] : [card1, card2]),
      )
      harness.completePrompt(15)
      expect(harness.navigationCards.mock.calls.map(([p]) => p?.afterSeq)).toEqual(
        newCard ? [0, 5, 5, 9] : [0, 5, 5],
      )
    } finally {
      store.dispose()
      await harness.ctx.fiber.dispose()
    }
  },
)

it('drains paginated initial cards and uses strict event-driven incremental sync with zero idle polling', async () => {
  const card1 = makeCard(5, 10, 'turn:1', 'job-a')
  const card2 = makeCard(3, 10, 'turn:1', 'job-b')
  const card3 = makeCard(15, 20, 'turn:2', 'job-c')
  let includeTurn2 = false
  const harness = createHarness({
    sessionId: 's1',
    readiness: 'ready',
    pages: ({ afterSeq = 0 }) => {
      if (afterSeq === 0) return { sessionId: 's1', upto: 10, items: [card2], nextAfterSeq: 10 }
      if (afterSeq === 10 && !includeTurn2) return { sessionId: 's1', upto: 12, items: [card1] }
      if (afterSeq === 12 && includeTurn2) return { sessionId: 's1', upto: 20, items: [card3] }
      return { sessionId: 's1', upto: Math.max(afterSeq, 20), items: [] }
    },
  })
  const store = new NavigationCardsStore(harness.client, harness.session)
  try {
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
    expect(harness.navigationCards.mock.calls.map(([p]) => p)).toEqual([{ afterSeq: 0 }, { afterSeq: 10 }])
    expect(store.getSnapshot().cards.map((item) => item.seq)).toEqual([3, 5])
    expect(
      store
        .getSnapshot()
        .byTurn.get('turn:1')
        ?.map((item) => item.surface.id),
    ).toEqual(['job-b', 'job-a'])

    const stableSnapshot = store.getSnapshot()
    const notifications = vi.fn()
    const unsubscribe = store.subscribe(notifications)

    harness.emitSessionEvent('turn/start', { turn: 2, trigger: 'prompt' }, 12)
    harness.emitSessionEvent('turn/end', { reason: 'completed' }, 13)
    await Promise.resolve()
    expect(harness.navigationCards).toHaveBeenCalledTimes(2)
    expect(store.getSnapshot()).toBe(stableSnapshot)
    expect(notifications).not.toHaveBeenCalled()

    includeTurn2 = true
    harness.emitSessionEvent('x/core/turn-navigation-card', {}, 15)
    harness.emitSessionEvent('turn/end', { reason: 'parked' }, 16)
    await Promise.resolve()
    expect(harness.navigationCards).toHaveBeenCalledTimes(2)

    harness.navigationCards.mockRejectedValueOnce(new Error('read unavailable'))
    harness.emitSessionEvent('turn/start', { trigger: 'approval-resume' }, 17)
    harness.emitSessionEvent('turn/end', { reason: 'completed' }, 20)
    await Promise.resolve()
    expect(harness.navigationCards).toHaveBeenCalledTimes(3)
    expect(store.getSnapshot()).toBe(stableSnapshot)
    expect(notifications).not.toHaveBeenCalled()

    harness.emitSessionEvent('turn/start', { trigger: 'prompt' }, 21)
    harness.emitSessionEvent('turn/end', { reason: 'error' }, 22)
    harness.emitSessionEvent('turn/start', { trigger: 'prompt' }, 23)
    harness.emitSessionEvent('turn/end', { reason: 'aborted' }, 24)
    expect(harness.navigationCards).toHaveBeenCalledTimes(3)
    harness.completePrompt(25)
    await vi.waitFor(() => expect(store.getSnapshot().cards).toHaveLength(3))
    expect(harness.navigationCards).toHaveBeenCalledTimes(4)
    expect(harness.navigationCards).toHaveBeenLastCalledWith({ afterSeq: 12 })
    expect(
      store
        .getSnapshot()
        .byTurn.get('turn:2')
        ?.map((item) => item.surface.id),
    ).toEqual(['job-c'])

    harness.emitSessionEvent('x/core/turn-navigation-card', {}, 27)
    harness.emitSessionEvent('turn/end', { reason: 'aborted' }, 28)
    harness.completePrompt(29)
    await Promise.resolve()
    expect(harness.navigationCards).toHaveBeenCalledTimes(4)

    const beforeNoOp = store.getSnapshot()
    notifications.mockClear()
    await store.refresh()
    expect(store.getSnapshot()).toBe(beforeNoOp)
    expect(notifications).not.toHaveBeenCalled()
    unsubscribe()
  } finally {
    store.dispose()
    expect(harness.sessionListeners.size).toBe(0)
    expect(harness.clientListeners.size).toBe(0)
    await harness.ctx.fiber.dispose()
  }
})

it.each(['gap', 'generationChanged'] as const)(
  'ignores %s for other sessions and resets baseline from 0 for the current session',
  async (eventName) => {
    const initialCard = makeCard(3, 8, 'turn:1', 'before')
    const rewrittenCard = makeCard(2, 5, 'turn:1', 'after')
    let rewritten = false
    const harness = createHarness({
      sessionId: 's1',
      readiness: 'ready',
      pages: () => ({
        sessionId: 's1',
        upto: rewritten ? 5 : 8,
        items: [rewritten ? rewrittenCard : initialCard],
      }),
    })
    const store = new NavigationCardsStore(harness.client, harness.session)
    try {
      await vi.waitFor(() => expect(store.getSnapshot().cards).toHaveLength(1))
      expect(store.getSnapshot().cards[0]?.surface.id).toBe('before')

      harness.emitClientEvent(eventName, { sessionId: 'other-session', generation: 2, earliestSeq: 1 })
      await Promise.resolve()
      expect(harness.navigationCards).toHaveBeenCalledTimes(1)
      expect(store.getSnapshot().cards[0]?.surface.id).toBe('before')

      const pending = Promise.withResolvers<SessionNavigationCardsResult>()
      harness.navigationCards.mockImplementationOnce(() => pending.promise)
      const read = store.refresh()
      rewritten = true
      harness.emitClientEvent(eventName, { sessionId: 's1', generation: 2, earliestSeq: 1 })
      await vi.waitFor(() => expect(store.getSnapshot().cards[0]?.surface.id).toBe('after'))
      pending.reject(new Error('stale read failed'))
      await read
      harness.completePrompt(6)
      expect(harness.navigationCards).toHaveBeenCalledTimes(3)
      expect(harness.navigationCards).toHaveBeenLastCalledWith({ afterSeq: 0 })
    } finally {
      store.dispose()
      await harness.ctx.fiber.dispose()
    }
  },
)

it('loads the new session while the previous session is still reading and ignores late cards', async () => {
  const old = createHarness({ sessionId: 's1', readiness: 'ready' })
  const card = makeCard(3, 5, 'turn:1', 'new')
  const next = createHarness({ sessionId: 's2', pages: () => ({ sessionId: 's2', upto: 5, items: [card] }) })
  const pending = Promise.withResolvers<SessionNavigationCardsResult>()
  old.navigationCards.mockImplementationOnce(() => pending.promise)
  const lookup = old.client.sessions.get.bind(old.client.sessions)
  vi.spyOn(old.client.sessions, 'get').mockImplementation((id) => lookup(id) ?? next.client.sessions.get(id))
  const store = new NavigationCardsStore(old.client, old.session)
  try {
    await vi.waitFor(() => expect(old.navigationCards).toHaveBeenCalled())
    old.session.setSession('s2', 'ready')
    await vi.waitFor(() =>
      expect(store.getSnapshot()).toMatchObject({ sessionId: 's2', loading: false, cards: [card] }),
    )
    next.navigationCards.mockRejectedValueOnce(new Error('new session read failed'))
    next.emitSessionEvent('x/core/turn-navigation-card', {}, 6)
    next.emitSessionEvent('turn/end', { reason: 'completed' }, 8)
    pending.resolve({ sessionId: 's1', upto: 8, items: [makeCard(6, 8, 'turn:2', 'old')] })
    await pending.promise
    expect(store.getSnapshot().cards).toEqual([card])
    next.completePrompt(9)
    expect(next.navigationCards.mock.calls.map(([p]) => p?.afterSeq)).toEqual([0, 5, 5])
  } finally {
    pending.resolve({ sessionId: 's1', upto: 0, items: [] })
    store.dispose()
    await old.ctx.fiber.dispose()
    await next.ctx.fiber.dispose()
  }
})

it('issues zero requests during history-only preview and loads cleanly once ready', async () => {
  const card = makeCard(3, 5, 'turn:1', 'preview-card')
  const harness = createHarness({
    sessionId: 's1',
    readiness: 'history-only',
    pages: () => ({ sessionId: 's1', upto: 5, items: [card] }),
  })
  const store = new NavigationCardsStore(harness.client, harness.session)
  try {
    await Promise.resolve()
    expect(harness.apis).not.toHaveBeenCalled()
    expect(harness.navigationCards).not.toHaveBeenCalled()
    expect(store.getSnapshot()).toMatchObject({
      sessionId: 's1',
      cards: [],
      loading: false,
    })

    harness.session.setReadiness('ready', 's1')
    await vi.waitFor(() => expect(store.getSnapshot().cards).toHaveLength(1))
    expect(harness.apis).toHaveBeenCalledTimes(1)
    expect(harness.navigationCards).toHaveBeenCalledWith({ afterSeq: 0 })
  } finally {
    store.dispose()
    await harness.ctx.fiber.dispose()
  }
})

it('syncs on turn/end when attached mid-turn after a handoff wake or approval pause', async () => {
  const handoffCard = makeCard(9, 14, 'turn:1', 'handoff-started')
  let completed = false
  const harness = createHarness({
    sessionId: 's1',
    readiness: 'ready',
    pages: ({ afterSeq = 0 }) => {
      if (!completed) return { sessionId: 's1', upto: 10, items: [] }
      if (afterSeq < 14) return { sessionId: 's1', upto: 14, items: [handoffCard] }
      return { sessionId: 's1', upto: 14, items: [] }
    },
  })
  const store = new NavigationCardsStore(harness.client, harness.session)
  try {
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false))
    expect(harness.navigationCards).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().cards).toEqual([])

    harness.emitSessionEvent('turn/start', { turn: 2, trigger: 'approval-resume' }, 11)
    completed = true
    harness.emitSessionEvent('turn/end', { reason: 'completed' }, 14)
    await vi.waitFor(() => expect(store.getSnapshot().cards).toHaveLength(1))
    expect(harness.navigationCards).toHaveBeenCalledTimes(2)
    expect(harness.navigationCards).toHaveBeenLastCalledWith({ afterSeq: 10 })
    expect(store.getSnapshot().byTurn.get('turn:1')?.[0]?.surface.id).toBe('handoff-started')

    harness.emitSessionEvent('turn/start', { turn: 3, trigger: 'prompt' }, 15)
    harness.emitSessionEvent('turn/end', { reason: 'completed' }, 18)
    await Promise.resolve()
    expect(harness.navigationCards).toHaveBeenCalledTimes(2)
  } finally {
    store.dispose()
    await harness.ctx.fiber.dispose()
  }
})
