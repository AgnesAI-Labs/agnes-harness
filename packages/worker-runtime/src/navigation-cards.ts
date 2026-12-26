import { projectNavigationCards, type ScanRead } from '@agnes/host'
import type { EventEnvelope, SessionNavigationCard } from '@agnes/protocol'

export const NAVIGATION_CARDS_DEFAULT_LIMIT = 100
export const NAVIGATION_CARDS_PAGE_BYTES = 512 * 1024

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

export async function readNavigationCardsPage(
  session: LedgerReader,
  input: NavigationCardsRead,
): Promise<NavigationCardsReadResult> {
  const head = session.lastSeq
  if (input.afterSeq > head) return { ok: false, reason: 'after-seq-out-of-range' }
  const envelope = encodedBytes({ sessionId: session.key, upto: head, items: [], nextAfterSeq: head })
  const { upto, items } = await projectNavigationCards(
    (q) => session.scan(q),
    { lane: session.lane, afterSeq: input.afterSeq, toSeq: head },
    {
      checkpointOwner: session,
      limit: input.limit,
      fits: (items) => envelope + encodedBytes(items) - 2 <= NAVIGATION_CARDS_PAGE_BYTES,
    },
  )
  if (upto === head) return { ok: true, page: { upto, items } }
  if (items.length === 0) return { ok: false, reason: 'navigation-card-too-large' }
  return { ok: true, page: { upto, items, nextAfterSeq: upto } }
}
