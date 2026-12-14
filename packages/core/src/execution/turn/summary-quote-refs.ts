import { formatShortRef, type SourceBlock } from '@agnes/core-common/context-pipeline'
import { canonicalJson } from '@agnes/core-common/request/hash'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ContextRefBatchData } from '@agnes/protocol/gen/context-pipeline'
import { isRebuiltContextNote } from '../../request/derive.js'
import { sanitize } from '../../request/envelope.js'
import { abridgedMaterials, materialText, replyText } from '../../request/reply-location.js'
import { verifiedQuotes } from '../../request/structured-history.js'
import type { Issued } from './structured-compaction.js'

export function fallbackCitationId(issued: Issued, prior?: Issued) {
  const notes = new Set(issued.p.surface.filter(isRebuiltContextNote).map((node: SurfaceNode) => node.seq))
  const citable = [...issued.citable].filter((n) => {
    const block = issued.blocks[n - 1]
    return !!block && block.role !== 'tool' && !notes.has(block.origin.seq)
  })
  return (prior ? citable.find((n) => prior.citable.has(n)) : undefined) ?? citable[0]
}

import type { summaryFacts } from './summary-fidelity.js'

/** The model may leave a retained instruction out of its prose. Make the exact
 * quoted selection addressable, without putting an extra label on every line.
 * Never widen a range, renumber a model citation or allocate another batch. */
export function indexPassages(
  issued: Issued,
  summary: ReturnType<typeof summaryFacts> & {
    refTable: { source: number; provisionalId: number; ref: string }[]
  },
  high: number,
  entries: ContextRefBatchData['entries'],
  room: number,
) {
  const { p } = issued
  const ids = new Set(summary.refTable.map((m) => m.source))
  const blocks = new Map<number, SourceBlock>(summary.sourceBlocks.map((b) => [b.id, b]))
  function add(source: SourceBlock) {
    if (entries.length >= 256 || ids.has(source.id)) return
    if (issued.recoverySources && !issued.recoverySources.has(source.id)) return
    const prior = issued.archived.get(source.id)
    if (!prior && !entries.length) return
    const mapping = {
      source: source.id,
      provisionalId: summary.refTable.length + 1,
      ref: prior ?? formatShortRef(high + 1, entries.length + 1),
    }
    // Both lists already have elements. Charge each comma and the actual bound selection.
    const extra = !blocks.has(source.id)
    const size =
      1 +
      Buffer.byteLength(canonicalJson(mapping)) +
      (extra ? 1 + Buffer.byteLength(canonicalJson(source)) : 0)
    if (size > room) return
    room -= size
    if (extra) summary.sourceBlocks.push(source)
    summary.refTable.push(mapping)
    ids.add(source.id)
    if (!prior)
      entries.push({
        source: source.id,
        block: source.block,
        byteBounds: [...source.bytes],
        spanSha: source.spanSha,
      })
  }
  const quotes = summary.coreQuotes.filter(
    (q) => q.reason !== 'protected-evidence' && !ids.has(q.source) && issued.citable.has(q.source),
  )
  for (const { source, exactOwner, text } of verifiedQuotes(p.history, p.stamps.baseUpto, quotes, blocks)) {
    if (exactOwner && sanitize(text) === text) add(blocks.get(source.id)!)
  }
  if (summary.effects.length || summary.rendererVersion !== '1') return
  for (const id of abridgedMaterials(summary)) {
    const source = blocks.get(id)!
    if (issued.citable.has(id) && !ids.has(id) && materialText(p.history, source)) add(source)
  }
  // Old replies can contain the only copy of a requested detail. Store their
  // locators after the owner's quotes, without changing text or coverage.
  for (const source of issued.blocks) {
    if (room <= 0 || entries.length >= 256) break
    if (issued.citable.has(source.id) && !ids.has(source.id) && replyText(p.history, source)) add(source)
  }
  summary.sourceBlocks.sort((a, b) => a.id - b.id)
}
