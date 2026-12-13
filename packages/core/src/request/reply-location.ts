import { isBytes, isShortRef, type SourceBlock } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { AssistantMessage } from '@agnes/protocol'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'
import { currentHistoryReader } from './history-tools.js'
import { terms } from './rank-entries.js'
import { snapshotPageBytes } from './structured-history.js'

/** Index only a whole, ordinary text answer which the reader can deliver in full. */
export function replyText(history: ContextHistory, source: SourceBlock) {
  if (
    source.role !== 'assistant' ||
    source.purpose !== 'derived' ||
    source.trust !== 'trusted' ||
    source.block !== 0 ||
    source.bytes[0] !== 0
  )
    return
  const row = history.rows.get(source.origin.seq)
  const event = row?.event
  if (
    !row ||
    event?.type !== 'assistant/message' ||
    event.origin !== 'model' ||
    event.trust !== source.trust ||
    typeof event.surfaceOp === 'object' ||
    canonicalJson(row.origin) !== canonicalJson(source.origin)
  )
    return
  const { content, stopReason } = event.data as AssistantMessage
  const block = content[0]
  if (stopReason !== 'end_turn' || content.length !== 1 || block?.type !== 'text') return
  const text = block.text
  if (
    Buffer.byteLength(text) === source.bytes[1] &&
    snapshotPageBytes(history, source) &&
    sha256Hex(text) === source.spanSha &&
    sanitize(text) === text
  )
    return text
}

/** Search only the bound passages of earlier summaries. A tie or a stronger
 * visible source wins over guessing which old answer the owner meant. */
export async function replyLocation(
  s: SessionImpl,
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  trigger: number,
  reader: string,
  wanted: Set<string>,
  strongest: number,
) {
  const minimum = Math.max(3, strongest)
  if (wanted.size <= minimum) return
  const current = () => currentHistoryReader(s, s.turn?.snapshot.byName.get('session_ref_read')) === reader
  return history.searchLocations(current, () => {
    let best: { ref: string; large: boolean } | undefined
    let score = minimum
    let remaining = 1024 * 1024
    const seen = new Set<string>()
    for (const node of surface) {
      if (node.kind !== 'summary' || node.seq >= trigger) continue
      const summary = history.summaries.get(node.seq)?.summary
      if (!summary) continue
      const refs = new Map(summary.refTable.map((m) => [m.source, m.ref]))
      for (const b of summary.sourceBlocks) {
        const ref = refs.get(b.id)
        if (
          b.role !== 'assistant' ||
          !isShortRef(ref) ||
          seen.has(ref) ||
          b.origin.seq >= node.seq ||
          !isBytes(b.bytes)
        )
          continue
        seen.add(ref)
        remaining -= b.bytes[1] - b.bytes[0]
        if (remaining < 0) return
        const text = replyText(history, { ...b, bytes: b.bytes })
        if (!text) continue
        const common = [...terms(text)].filter((w) => w.length > 1 && /\p{L}/u.test(w) && wanted.has(w))
        if (common.length < score) continue
        const entry = s.d.log.contextRef(s.lane, ref)
        if (
          entry?.objectKind !== 'ledger-block' ||
          entry.objectDigest !== b.objectDigest ||
          entry.block !== b.block ||
          entry.byteBounds[0] !== b.bytes[0] ||
          entry.byteBounds[1] !== b.bytes[1] ||
          entry.spanSha !== b.spanSha ||
          canonicalJson(entry.origin) !== canonicalJson(b.origin)
        )
          continue
        best = common.length === score ? undefined : { ref, large: b.bytes[1] > 1024 }
        score = common.length
      }
    }
    return best
  })
}
