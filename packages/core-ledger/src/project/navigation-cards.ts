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
  limit: number
  fits: (items: SessionNavigationCard[]) => boolean
}

type PendingCandidate = { seq: Seq; entry: TurnNavigationCard }
type CompletedTurnCards = { completedSeq: Seq; cards: SessionNavigationCard[] }

/**
 * Completion-gated projection of session navigation cards on one lane.
 *
 * Always folds from sequence 1 through `toSeq` so forked ancestry prefixes, approval-resume logical
 * turn continuations (`parked` -> `approval-resume`), and branch-wide first-write-wins deduplication
 * on `(packageId, surface.id)` are exact. Cards are promoted only when their logical turn ends with
 * `reason === 'completed'`, anchored at `completedSeq = turnEnd.seq`. Pagination never splits a
 * single completed turn across `upto`.
 */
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

  const physicalTurns = new Map<number, string>()
  const pendingByTurn = new Map<string, PendingCandidate[]>()
  const promotedCountByTurn = new Map<string, number>()
  const seenCardKeys = new Set<string>()
  const completedTurns: CompletedTurnCards[] = []
  let currentTurnId: string | undefined

  for await (const rows of scanPages(read, {
    fromSeq: 1,
    toSeq,
    lane,
    type: PROJECTION_ROWS,
    order: 'asc',
  })) {
    for (const row of rows) {
      if (row.type === TURN_NAVIGATION_CARD_EVENT) {
        if (currentTurnId === undefined) continue
        const entry = turnNavigationCardOf(row)
        if (!entry) continue
        let bucket = pendingByTurn.get(currentTurnId)
        if (!bucket) {
          bucket = []
          pendingByTurn.set(currentTurnId, bucket)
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
          currentTurnId = undefined
          continue
        }
        const continuedTurn =
          data?.trigger === 'approval-resume' && data.continues && typeof data.continues === 'object'
            ? data.continues.turn
            : undefined
        const continuedId = typeof continuedTurn === 'number' ? physicalTurns.get(continuedTurn) : undefined
        if (continuedId !== undefined) {
          physicalTurns.set(turnNumber, continuedId)
          currentTurnId = continuedId
        } else {
          const turnId = `turn:${turnNumber}`
          physicalTurns.set(turnNumber, turnId)
          currentTurnId = turnId
          if (!pendingByTurn.has(turnId)) pendingByTurn.set(turnId, [])
        }
        continue
      }

      if (row.type === 'turn/end') {
        if (currentTurnId === undefined) continue
        const event = normalize(row)
        const turnId = currentTurnId
        currentTurnId = undefined
        const reason = (event.data as { reason?: unknown } | null)?.reason
        // Approval pauses end the physical turn with `parked` while the logical turn stays resumable.
        if (reason === 'parked') continue
        const candidates = pendingByTurn.get(turnId)
        pendingByTurn.delete(turnId)
        if (reason !== 'completed' || !candidates?.length) continue

        let count = promotedCountByTurn.get(turnId) ?? 0
        const promoted: SessionNavigationCard[] = []
        for (const { seq, entry } of candidates) {
          if (count >= NAVIGATION_CARD_LIMITS.maxCardsPerTurn) break
          const cardKey = `${entry.packageId}\0${entry.card.surface.id}`
          if (seenCardKeys.has(cardKey)) continue
          seenCardKeys.add(cardKey)
          count += 1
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
        promotedCountByTurn.set(turnId, count)
        if (promoted.length > 0) completedTurns.push({ completedSeq: event.seq, cards: promoted })
      }
    }
  }

  const eligible = completedTurns.filter((turn) => turn.completedSeq > cursor)
  if (!page) return eligible.flatMap((turn) => turn.cards)

  const limit = Math.max(0, Math.floor(page.limit))
  const items: SessionNavigationCard[] = []
  let upto: Seq = cursor
  let truncated = false
  for (const turn of eligible) {
    if (items.length + turn.cards.length > limit) {
      truncated = true
      break
    }
    const nextItems = [...items, ...turn.cards]
    if (!page.fits(nextItems)) {
      truncated = true
      break
    }
    items.push(...turn.cards)
    upto = turn.completedSeq
  }
  return truncated ? { upto, items } : { upto: toSeq, items }
}
