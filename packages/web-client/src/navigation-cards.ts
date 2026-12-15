import type { SessionNavigationCard } from '@agnes/protocol'
import type { Client, Session } from '@agnes/sdk/browser'
import type { SessionService } from './services-session.js'

export const NAVIGATION_CARDS_METHOD = '_agnes/v1/session.navigationCards'
const SESSION_EVENT_METHOD = '_agnes/v1/session.event'
const TURN_NAVIGATION_CARD_EVENT = 'x/core/turn-navigation-card'

const EMPTY_CARDS: readonly SessionNavigationCard[] = Object.freeze([])
const EMPTY_BY_TURN: ReadonlyMap<string, readonly SessionNavigationCard[]> = new Map()

export type NavigationCardsSnapshot = Readonly<{
  sessionId?: string
  cards: readonly SessionNavigationCard[]
  byTurn: ReadonlyMap<string, readonly SessionNavigationCard[]>
  loading: boolean
  supported: boolean | undefined
}>

type SessionNotificationListener = Parameters<Session['listeners']['add']>[0]

function sessionIdOf(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || !('sessionId' in payload)) return undefined
  return typeof payload.sessionId === 'string' ? payload.sessionId : undefined
}

function eventOf(params: Record<string, unknown>): { type: string; data?: unknown } | undefined {
  const event = params.event
  if (!event || typeof event !== 'object' || !('type' in event) || typeof event.type !== 'string')
    return undefined
  return 'data' in event ? { type: event.type, data: event.data } : { type: event.type }
}

function turnEndReason(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || !('reason' in data)) return undefined
  return typeof data.reason === 'string' ? data.reason : undefined
}

function turnStartTrigger(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || !('trigger' in data)) return undefined
  return typeof data.trigger === 'string' ? data.trigger : undefined
}

/** Event-driven reader for completed-turn session navigation cards; never polls while idle. */
export class NavigationCardsStore {
  private snapshot: NavigationCardsSnapshot = Object.freeze({
    cards: EMPTY_CARDS,
    byTurn: EMPTY_BY_TURN,
    loading: false,
    supported: undefined,
  })
  private readonly listeners = new Set<() => void>()
  private readonly stops: (() => void)[] = []
  private detach: (() => void) | undefined
  private generation = 0
  private baseline = 0
  private disposed = false
  private running = false
  private requested = false
  private supported: boolean | undefined
  private upto = 0
  private readonly cardsBySeq = new Map<number, SessionNavigationCard>()
  private sawCardEvent = false
  private checkNextTurnEnd = false
  private needsPublish = false
  private boundKey: string | undefined
  private boundHandle: Session | undefined

  constructor(
    private readonly client: Client,
    private readonly session: SessionService,
  ) {
    const switchSession = () => {
      if (this.disposed) return
      const id = this.session.sessionId
      const readiness = this.session.readiness.getSnapshot()
      const ready = !!id && readiness.status === 'ready'
      const handle = ready ? this.client.sessions?.get?.(id) : undefined
      const key = `${id ?? ''}:${readiness.status}:${readiness.epoch ?? 0}`
      if (key === this.boundKey && handle === this.boundHandle) return
      this.boundKey = key
      this.boundHandle = handle
      this.generation++
      this.dropBaseline()
      this.detach?.()
      this.detach = undefined

      if (ready && handle && typeof handle.navigationCards === 'function') {
        const listener: SessionNotificationListener = (method, params) => {
          if (method !== SESSION_EVENT_METHOD) return
          const event = eventOf(params)
          if (!event) return
          if (event.type === 'turn/start') {
            if (turnStartTrigger(event.data) !== 'approval-resume') this.checkNextTurnEnd = false
            return
          }
          if (event.type === TURN_NAVIGATION_CARD_EVENT) {
            this.sawCardEvent = true
            return
          }
          if (event.type === 'turn/end') {
            const reason = turnEndReason(event.data)
            if (reason === 'parked') return
            const shouldSync = this.sawCardEvent || this.checkNextTurnEnd
            this.sawCardEvent = false
            this.checkNextTurnEnd = false
            if (shouldSync && reason === 'completed') void this.refresh()
          }
        }
        handle.listeners?.add(listener)
        this.detach = () => {
          handle.listeners?.delete(listener)
        }
        if (this.supported === false) {
          this.publishEmpty(id, false)
          return
        }
        this.set({
          sessionId: id,
          cards: EMPTY_CARDS,
          byTurn: EMPTY_BY_TURN,
          loading: true,
          supported: this.supported,
        })
        void this.refresh()
        return
      }

      this.publishEmpty(id, this.supported)
    }

    this.stops.push(session.readiness.subscribe(switchSession))
    if (typeof session.subscribe === 'function') this.stops.push(session.subscribe(switchSession))
    if (typeof client.on === 'function') {
      this.stops.push(
        client.on('reconnected', () => {
          this.supported = undefined
          this.dropBaseline()
          void this.refresh()
        }),
      )
      for (const name of ['gap', 'generationChanged'] as const) {
        this.stops.push(
          client.on(name, (payload) => {
            const targetSessionId = sessionIdOf(payload)
            if (!targetSessionId || targetSessionId !== this.session.sessionId) return
            this.dropBaseline()
            void this.refresh()
          }),
        )
      }
    }
    switchSession()
  }

  getSnapshot = (): NavigationCardsSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  refresh = async (): Promise<void> => {
    this.requested = true
    if (this.running || this.disposed) return
    this.running = true
    try {
      while (this.requested && !this.disposed) {
        this.requested = false
        const generation = this.generation
        const baseline = this.baseline
        const sessionId = this.session.sessionId
        if (!sessionId || this.session.readiness.getSnapshot().status !== 'ready') continue
        const handle = this.client.sessions?.get?.(sessionId)
        if (!handle || typeof handle.navigationCards !== 'function') {
          this.publishEmpty(sessionId, this.supported)
          continue
        }
        if (this.supported === undefined) {
          const probe = await this.probeSupport()
          if (this.disposed || generation !== this.generation) continue
          if (baseline !== this.baseline) {
            this.requested = true
            continue
          }
          if (probe === 'failed') {
            this.publishCurrent(sessionId, undefined)
            continue
          }
          this.supported = probe === 'supported'
        }
        if (!this.supported) {
          this.publishEmpty(sessionId, false)
          continue
        }
        let changed = false
        try {
          let afterSeq: number | undefined = this.upto
          const seenCursors = new Set<number>()
          while (afterSeq !== undefined) {
            const page = await handle.navigationCards({ afterSeq })
            if (this.disposed || generation !== this.generation || baseline !== this.baseline) break
            if (page.upto > this.upto) this.upto = page.upto
            for (const item of page.items) {
              const existing = this.cardsBySeq.get(item.seq)
              if (!existing || existing.completedSeq !== item.completedSeq) {
                this.cardsBySeq.set(item.seq, item)
                changed = true
              }
            }
            if (page.nextAfterSeq === undefined) break
            if (page.nextAfterSeq <= afterSeq || seenCursors.has(page.nextAfterSeq)) break
            seenCursors.add(page.nextAfterSeq)
            afterSeq = page.nextAfterSeq
          }
          if (this.disposed || generation !== this.generation) continue
          if (baseline !== this.baseline) {
            this.requested = true
            continue
          }
          if (
            changed ||
            this.needsPublish ||
            this.snapshot.loading ||
            this.snapshot.sessionId !== sessionId ||
            this.snapshot.supported !== true
          ) {
            this.publishCurrent(sessionId, true)
          }
        } catch {
          if (this.disposed || generation !== this.generation) continue
          if (baseline !== this.baseline) {
            this.requested = true
            continue
          }
          if (
            changed ||
            this.needsPublish ||
            this.snapshot.loading ||
            this.snapshot.sessionId !== sessionId ||
            this.snapshot.supported !== this.supported
          ) {
            this.publishCurrent(sessionId, this.supported)
          }
        }
      }
    } finally {
      this.running = false
    }
  }

  dispose = (): void => {
    this.disposed = true
    this.generation++
    this.detach?.()
    this.detach = undefined
    for (const stop of this.stops) stop()
    this.stops.length = 0
    this.listeners.clear()
  }

  private dropBaseline(): void {
    this.baseline++
    this.upto = 0
    this.cardsBySeq.clear()
    this.sawCardEvent = false
    this.checkNextTurnEnd = true
    this.needsPublish = true
  }

  private async probeSupport(): Promise<'supported' | 'unsupported' | 'failed'> {
    if (typeof this.client.apis !== 'function') return 'unsupported'
    try {
      const apis = await this.client.apis()
      return apis.families.some((family) => family.methods.includes(NAVIGATION_CARDS_METHOD))
        ? 'supported'
        : 'unsupported'
    } catch {
      return 'failed'
    }
  }

  private publishEmpty(sessionId: string | undefined, supported: boolean | undefined): void {
    this.needsPublish = false
    this.set({
      ...(sessionId ? { sessionId } : {}),
      cards: EMPTY_CARDS,
      byTurn: EMPTY_BY_TURN,
      loading: false,
      supported,
    })
  }

  private publishCurrent(sessionId: string, supported: boolean | undefined): void {
    this.needsPublish = false
    if (this.cardsBySeq.size === 0) {
      this.publishEmpty(sessionId, supported)
      return
    }
    const cards = [...this.cardsBySeq.values()].sort((a, b) => a.seq - b.seq)
    const grouped = new Map<string, SessionNavigationCard[]>()
    for (const card of cards) {
      let bucket = grouped.get(card.turnId)
      if (!bucket) {
        bucket = []
        grouped.set(card.turnId, bucket)
      }
      bucket.push(card)
    }
    const byTurn = new Map<string, readonly SessionNavigationCard[]>()
    for (const [turnId, bucket] of grouped) byTurn.set(turnId, Object.freeze(bucket))
    this.set({
      sessionId,
      cards: Object.freeze(cards),
      byTurn,
      loading: false,
      supported,
    })
  }

  private set(next: NavigationCardsSnapshot): void {
    const prev = this.snapshot
    if (
      prev.sessionId === next.sessionId &&
      prev.loading === next.loading &&
      prev.supported === next.supported &&
      prev.cards === next.cards &&
      prev.byTurn === next.byTurn
    )
      return
    this.snapshot = Object.freeze(next)
    for (const listener of this.listeners) listener()
  }
}
