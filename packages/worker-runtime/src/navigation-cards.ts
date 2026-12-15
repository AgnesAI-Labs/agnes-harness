import { projectNavigationCards, type ScanRead } from '@agnes/host'
import type { EventEnvelope, SessionNavigationCard } from '@agnes/protocol'
import { TOOL_DETAIL_PAGE_BYTES } from './tool-detail.js'

export const NAVIGATION_CARDS_DEFAULT_LIMIT = 100

export type NavigationCardsRead = { afterSeq: number; limit: number }
export type NavigationCardsPage = { upto: number; items: SessionNavigationCard[]; nextAfterSeq?: number }
export type NavigationCardsReadResult =
  | { ok: true; page: NavigationCardsPage }
  | { ok: false; reason: 'after-seq-out-of-range' | 'navigation-card-too-large' }

type LedgerReader = {
  readonly key: string
  readonly lane: string
  readonly lastSeq: number
  scan: ScanRead<EventEnvelope>
}

const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

/**
 * One page of completed-turn navigation cards whose turn completed after `afterSeq`, read at the
 * head inside the process that holds the ledger. A page holds at most `limit` items and one
 * tool-detail page of JSON; a cut page never splits a completed turn and ends at its last turn's
 * `completedSeq`, which is where the next page starts.
 */
export async function readNavigationCardsPage(
  session: LedgerReader,
  input: NavigationCardsRead,
): Promise<NavigationCardsReadResult> {
  const head = session.lastSeq
  if (input.afterSeq > head) return { ok: false, reason: 'after-seq-out-of-range' }
  // Reserve the envelope at the head, whose seq fields are at least as wide as any page cut.
  const envelope = encodedBytes({ sessionId: session.key, upto: head, items: [], nextAfterSeq: head })
  const { upto, items } = await projectNavigationCards(
    (q) => session.scan(q),
    { lane: session.lane, afterSeq: input.afterSeq, toSeq: head },
    {
      limit: input.limit,
      fits: (items) => envelope + encodedBytes(items) - 2 <= TOOL_DETAIL_PAGE_BYTES,
    },
  )
  if (upto === head) return { ok: true, page: { upto, items } }
  if (items.length === 0) return { ok: false, reason: 'navigation-card-too-large' }
  return { ok: true, page: { upto, items, nextAfterSeq: upto } }
}
