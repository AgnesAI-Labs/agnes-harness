import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RequestHeader } from '@agnes/protocol'
import { type LegacyCandidate, legacyImageSnapshot, pendingLegacyImages } from './legacy-image-surface.js'
import type { RequestMessage } from './mint.js'

export type InlineSelection = NonNullable<RequestHeader['inlineToolImages']>

/** Capture only the pixels that survived final request fitting, in delivery order. */
export function inlineToolImageSnapshot(
  messages: readonly RequestMessage[],
  session: string,
): InlineSelection {
  const images: InlineSelection = []
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const block of message.content) {
      if (block.type !== 'image') continue
      const proof = legacyImageSnapshot(block, session, message.seq)
      if (!proof) throw new CoreError('E_ENVELOPE', 'Missing inline tool image provenance')
      images.push(proof)
    }
  }
  return images
}

/** Resolve exact ledger positions. An empty selection must never cause a candidate scan. */
export function frozenInlineImages(surface: readonly SurfaceNode[], frozen: InlineSelection) {
  if (!frozen.length) return []
  const key = (entry: Pick<LegacyCandidate, 'nodeSeq' | 'blockIndex'>) =>
    `${entry.nodeSeq}:${entry.blockIndex}`
  const wanted = new Set(frozen.map(key))
  const found = new Map<string, LegacyCandidate>()
  for (const node of surface) {
    for (const candidate of pendingLegacyImages(node)) {
      const position = key(candidate)
      if (!wanted.has(position)) continue
      if (found.has(position)) throw new CoreError('E_ENVELOPE', 'Ambiguous inline tool image position')
      found.set(position, candidate)
    }
  }
  return frozen.map((entry) => {
    const position = key(entry)
    const ref = found.get(position)
    if (!ref || ref.declared !== entry.mime)
      throw new CoreError('E_ENVELOPE', 'Frozen inline tool image is missing or has changed')
    found.delete(position)
    return { ref, entry: { ...entry }, digest: entry.deliverySha256 }
  })
}

export function verifyInlineRetry(previous: RequestHeader, current: RequestHeader) {
  // Old ledgers lack evidence for the inline subset. Preserve their conservative check.
  if (previous.inlineToolImages === undefined) {
    if (
      (!previous.media || current.inlineToolImages !== undefined) &&
      current.derived_hash !== previous.derived_hash
    )
      throw new CoreError('E_ENVELOPE', 'The original retry request could not be reconstructed')
    return
  }
  if (canonicalJson(previous.inlineToolImages) !== canonicalJson(current.inlineToolImages ?? null))
    throw new CoreError('E_ENVELOPE', 'The frozen inline tool image selection changed')
}
