import type { HostSession } from '@agnes/host'
import { readDeliverablesPage } from './deliverables.js'
import { readNavigationCardsPage } from './navigation-cards.js'
import { readToolDetailPage } from './tool-detail.js'

/** Bounded ledger record read commands answered inside the worker that holds the ledger. */
export const RECORD_READ_COMMANDS = {
  readToolDetail: true,
  readDeliverables: true,
  readNavigationCardsPage: true,
} as const

export function recordReadCommand(
  session: HostSession,
  cmd: { method: string; params: Record<string, unknown> },
): Promise<unknown> {
  const p = cmd.params
  if (cmd.method === 'readToolDetail')
    return readToolDetailPage(session, {
      callSeq: Number(p.callSeq),
      ...(p.resultSeq === undefined ? {} : { resultSeq: Number(p.resultSeq) }),
      offset: Number(p.offset),
      maxBytes: Number(p.maxBytes),
    })
  if (cmd.method === 'readDeliverables')
    return readDeliverablesPage(session, { afterSeq: Number(p.afterSeq), limit: Number(p.limit) })
  return readNavigationCardsPage(session, { afterSeq: Number(p.afterSeq), limit: Number(p.limit) })
}
