import type { Event, Seq } from '@agnes/core-common/types'
import { NAVIGATION_CARD_LIMITS, normalize, type SessionNavigationCard } from '@agnes/protocol'
import {
  TURN_NAVIGATION_CARD_EVENT,
  type TurnNavigationCard,
  turnNavigationCardOf,
} from '../log/navigation-card.js'
import { type ScanRead, scanPages } from '../log/scan-pages.js'

const PROJECTION_ROWS = ['turn/start', 'turn/end', TURN_NAVIGATION_CARD_EVENT]

export type NavigationCardsRange = { lane: string; afterSeq: Seq; toSeq: Seq }
export type NavigationCardsPage = { upto: Seq; items: SessionNavigationCard[] }
export type NavigationCardsPageOptions = {
  /** Stable identity of one append-only session incarnation. Omit for stateless reads. */
  checkpointOwner?: object
  limit: number
  fits: (items: SessionNavigationCard[]) => boolean
}

type PendingCandidate = { seq: Seq; entry: TurnNavigationCard }
function newProjection() {
  return {
    physicalTurns: new Map<number, string>(),
    pendingByTurn: new Map<string, PendingCandidate[]>(),
    promotedCountByTurn: new Map<string, number>(),
    seenCardKeys: new Set<string>(),
    currentTurnId: undefined as string | undefined,
  }
}

// Hold only the logical turn index, dedup keys and unresolved turns. Never retain returned pages.
const checkpoints = new WeakMap<
  object,
  {
    lane: string
    cursor: Seq
    head: Seq
    fromSeq: Seq
    state: ReturnType<typeof newProjection>
  }
>()

export function projectNavigationCards(
  read: ScanRead<Event>,
  range: NavigationCardsRange,
): Promise<SessionNavigationCard[]>
export function projectNavigationCards(
  read: ScanRead<Event>,
  range: NavigationCardsRange,
  page: NavigationCardsPageOptions,
): Promise<NavigationCardsPage>
export async function projectNavigationCards(
  read: ScanRead<Event>,
  range: NavigationCardsRange,
  page?: NavigationCardsPageOptions,
): Promise<SessionNavigationCard[] | NavigationCardsPage> {
  const { lane, afterSeq, toSeq } = range
  const cursor = Math.max(0, afterSeq)
  if (toSeq < 1 || cursor >= toSeq) return page ? { upto: toSeq, items: [] } : []

  const owner = page?.checkpointOwner
  const previous = owner && checkpoints.get(owner)
  // Take exclusive ownership before the first await. Concurrent scans rebuild independently.
  if (owner) checkpoints.delete(owner)
  const resume = previous && previous.lane === lane && previous.cursor === cursor && previous.head <= toSeq
  const state = resume ? previous.state : newProjection()
  const { physicalTurns, pendingByTurn, promotedCountByTurn, seenCardKeys } = state
  const items: SessionNavigationCard[] = []
  const limit = page ? Math.max(0, Math.floor(page.limit)) : Infinity
  let upto = cursor
  function save(cursor: Seq, fromSeq: Seq) {
    if (owner) checkpoints.set(owner, { lane, cursor, head: toSeq, fromSeq, state })
  }

  for await (const rows of scanPages(
    read,
    {
      fromSeq: resume ? previous.fromSeq : 1,
      toSeq,
      lane,
      type: PROJECTION_ROWS,
      order: 'asc',
    },
    page ? 64 : undefined,
  )) {
    for (const row of rows) {
      if (row.type === TURN_NAVIGATION_CARD_EVENT) {
        if (state.currentTurnId === undefined) continue
        const entry = turnNavigationCardOf(row)
        if (!entry) continue
        let bucket = pendingByTurn.get(state.currentTurnId)
        if (!bucket) {
          bucket = []
          pendingByTurn.set(state.currentTurnId, bucket)
        }
        bucket.push({ seq: row.seq, entry })
        continue
      }

      if (row.type === 'turn/start') {
        const event = normalize(row)
        const data = event.data as {
          turn?: unknown
          trigger?: unknown
          continues?: { turn?: unknown }
        } | null
        const turnNumber = data?.turn
        if (typeof turnNumber !== 'number' || !Number.isSafeInteger(turnNumber) || turnNumber < 1) {
          state.currentTurnId = undefined
          continue
        }
        const continuedTurn =
          data?.trigger === 'approval-resume' && data.continues && typeof data.continues === 'object'
            ? data.continues.turn
            : undefined
        const continuedId = typeof continuedTurn === 'number' ? physicalTurns.get(continuedTurn) : undefined
        if (continuedId !== undefined) {
          physicalTurns.set(turnNumber, continuedId)
          state.currentTurnId = continuedId
        } else {
          const turnId = `turn:${turnNumber}`
          physicalTurns.set(turnNumber, turnId)
          state.currentTurnId = turnId
          if (!pendingByTurn.has(turnId)) pendingByTurn.set(turnId, [])
        }
        continue
      }

      if (row.type === 'turn/end') {
        if (state.currentTurnId === undefined) continue
        const event = normalize(row)
        const turnId = state.currentTurnId
        const reason = (event.data as { reason?: unknown } | null)?.reason
        const candidates = pendingByTurn.get(turnId)
        if (reason !== 'completed' || !candidates?.length) {
          state.currentTurnId = undefined
          if (reason !== 'parked') pendingByTurn.delete(turnId)
          continue
        }

        const keys = new Set<string>()
        let count = promotedCountByTurn.get(turnId) ?? 0
        const promoted: SessionNavigationCard[] = []
        for (const { seq, entry } of candidates) {
          if (count >= NAVIGATION_CARD_LIMITS.maxCardsPerTurn) break
          const cardKey = `${entry.packageId}\0${entry.card.surface.id}`
          if (seenCardKeys.has(cardKey) || keys.has(cardKey)) continue
          keys.add(cardKey)
          count += 1
          if (event.seq <= cursor) continue
          promoted.push({
            seq,
            completedSeq: event.seq,
            turnId,
            packageId: entry.packageId,
            source: structuredClone(entry.source),
            surface: structuredClone(entry.card.surface),
            navigation: structuredClone(entry.card.navigation),
          })
        }
        if (promoted.length) {
          if (page && (items.length + promoted.length > limit || !page.fits([...items, ...promoted]))) {
            // Replay just this turn/end with its candidates intact, even if the next limit changes.
            save(upto, row.seq)
            return { upto, items }
          }
          items.push(...promoted)
          upto = event.seq
        }
        state.currentTurnId = undefined
        pendingByTurn.delete(turnId)
        for (const key of keys) seenCardKeys.add(key)
        promotedCountByTurn.set(turnId, count)
      }
    }
  }

  save(toSeq, toSeq + 1)
  return page ? { upto: toSeq, items } : items
}
