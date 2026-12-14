import {
  isBytes,
  isShortRef,
  type SourceBlock,
  type StructuredSummaryV1,
} from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { AssistantMessage, UserMessage } from '@agnes/protocol'
import type { StructuredSummaryV1 as Stored } from '@agnes/protocol/gen/context-pipeline'
import { classifySource, sourceParts } from '../execution/turn/summary-origin.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'
import { currentHistoryReader } from './history-tools.js'
import { terms } from './rank-entries.js'
import { type matchingReferences, sourceIdentifiers } from './reference-selection.js'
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

// Index a quoted excerpt only when there is more to read in the same
// approved material. Never widen a body selection to include its preface.
export function abridgedMaterials(
  summary:
    | Pick<StructuredSummaryV1, 'coreQuotes' | 'sourceBlocks'>
    | Pick<Stored, 'coreQuotes' | 'sourceBlocks'>,
) {
  const sizes = new Map<number, number>()
  for (const q of summary.coreQuotes) {
    if (q.reason !== 'protected-evidence' || !isBytes(q.bytes)) continue
    sizes.set(q.source, (sizes.get(q.source) ?? 0) + q.bytes[1] - q.bytes[0])
  }
  const ids = new Set<number>()
  for (const b of summary.sourceBlocks) {
    const size = sizes.get(b.id)
    if (
      size &&
      b.role === 'user' &&
      b.purpose === 'material' &&
      isBytes(b.bytes) &&
      size < b.bytes[1] - b.bytes[0]
    )
      ids.add(b.id)
  }
  return ids
}

export function materialText(history: ContextHistory, source: SourceBlock) {
  if (source.trust !== 'trusted' || !snapshotPageBytes(history, source)) return
  const row = history.rows.get(source.origin.seq)
  if (
    !row ||
    row.event.actor.role !== 'owner' ||
    canonicalJson(row.origin) !== canonicalJson(source.origin) ||
    classifySource(row.event, source.block) === 'material' ||
    row.event.type !== 'user/message'
  )
    return
  const block = (row.event.data as UserMessage).content[source.block]
  if (block?.type !== 'text') return
  let offset = 0
  for (const { text, purpose } of sourceParts(row.event, source.block, block.text)) {
    const start = offset
    offset += Buffer.byteLength(text)
    if (
      purpose === 'material' &&
      start === source.bytes[0] &&
      offset === source.bytes[1] &&
      sha256Hex(text) === source.spanSha &&
      sanitize(text) === text
    )
      return text
  }
}

/** Search only bound originals from earlier summaries. A tie or stronger
 * visible source wins over guessing which earlier passage the owner meant. */
export async function originalLocation(
  s: SessionImpl,
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  trigger: number,
  reader: string,
  query: string,
  { wanted, strongest, visible, groups }: NonNullable<ReturnType<typeof matchingReferences>>,
) {
  const minimum = Math.max(3, strongest)
  const ids = [...sourceIdentifiers(query)].filter((id) => /\d/u.test(id))
  // A short verification question may contain just a record ID. Allow
  // one omitted document to match exactly when no visible citation fits.
  const named = !visible && !groups.length && ids.length === 1
  if (wanted.size <= minimum && !named) return
  const current = () => currentHistoryReader(s, s.turn?.snapshot.byName.get('session_ref_read')) === reader
  return history.searchLocations(current, () => {
    let best: { ref: string; large: boolean; material: boolean } | undefined
    let score = 0
    let remaining = 1024 * 1024
    const seen = new Set<string>()
    for (const node of surface) {
      if (node.kind !== 'summary' || node.seq >= trigger) continue
      const summary = history.summaries.get(node.seq)?.summary
      if (!summary) continue
      const refs = new Map(summary.refTable.map((m) => [m.source, m.ref]))
      const materials = abridgedMaterials(summary)
      for (const b of summary.sourceBlocks) {
        const ref = refs.get(b.id)
        const material = materials.has(b.id)
        if (
          (!material && b.role !== 'assistant') ||
          !isShortRef(ref) ||
          seen.has(ref) ||
          b.origin.seq >= node.seq ||
          !isBytes(b.bytes)
        )
          continue
        seen.add(ref)
        remaining -= b.bytes[1]
        if (remaining < 0) return
        const source = { ...b, bytes: b.bytes }
        const text = material ? materialText(history, source) : replyText(history, source)
        if (!text) continue
        if (ids.length) {
          const found = sourceIdentifiers(text)
          if (!ids.every((id) => found.has(id))) continue
        }
        const common = [...terms(text)].filter((w) => w.length > 1 && /\p{L}/u.test(w) && wanted.has(w))
        const byId = named && material && !summary.modelBlock.markers.includes(b.id)
        const strength = common.length > minimum ? common.length : byId ? 1 : 0
        if (!strength || strength < score) continue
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
        best = strength === score ? undefined : { ref, large: b.bytes[1] - b.bytes[0] > 1024, material }
        score = strength
      }
    }
    return best
  })
}
