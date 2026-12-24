import type { EventInput, Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { bridgedSummaries, SUMMARY_BRIDGE_TEXT } from '../../request/close-tool-results.js'
import type { SessionImpl } from '../../step/session.js'

const TYPE = 'x/core/summary-bridge'

/**
 * Rows stating the line a request puts after a summary, word for word. The line is minted with the
 * request and never becomes history, so without its row the ledger would not show that the model was
 * told it. One row per summary, written with the first request that carries the line.
 */
export async function summaryBridgeRows(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
): Promise<EventInput[]> {
  const bridged = bridgedSummaries(surface)
  if (bridged.length === 0) return []
  const fromSeq = Math.min(...bridged) as Seq
  const query = { type: TYPE, lane: s.lane, fromSeq, toSeq: s.lastSeq }
  const rows = await scanAll((q) => s.d.log.scan(q), query)
  const written = new Set(rows.map((row) => (row.data as { summarySeq?: unknown }).summarySeq))
  return bridged
    .filter((summarySeq) => !written.has(summarySeq))
    .map((summarySeq) => s.ev(TYPE, { summarySeq, text: SUMMARY_BRIDGE_TEXT }, { ignorable: true }))
}
