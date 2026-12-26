import { formatShortRef, type ShortRef } from '@agnes/core-common/context-pipeline'
import { canonicalJson } from '@agnes/core-common/request/hash'
import type { readContextPrefix } from '@agnes/core-ledger'
import type { ArtifactRef, ContentBlock } from '@agnes/protocol'
import type { ContextRefBatchData } from '@agnes/protocol/gen/context-pipeline'
import type { PhysicalRow } from './context-history.js'
import { isToolImageLink } from './tool-image-policy.js'

const refIdentity = (r: ArtifactRef) => JSON.stringify([r.sha256, r.size, r.mime])

type Prefix = Awaited<ReturnType<typeof readContextPrefix>>
type Receipt = { content: ContentBlock[]; artifactRefs?: ArtifactRef[] }

export function historyArtifacts(
  rows: ReadonlyMap<number, PhysicalRow>,
  prefix: Prefix | undefined,
  recall: boolean,
  now: number,
) {
  const registered = new Set<string>()
  const issued = new Map<string, ShortRef>()
  for (const { event, origin } of rows.values()) {
    if (event.origin !== 'system' || event.trust !== 'trusted') continue
    if (event.type === 'x/core/artifact.registered') {
      const { artifact } = event.data as { artifact?: ArtifactRef }
      if (artifact) registered.add(refIdentity(artifact))
    }
    if (!recall || !prefix || event.type !== 'x/core/context-ref-batch') continue
    const batch = event.data as ContextRefBatchData
    const source = rows.get(event.seq + batch.sourceOffset)
    if (!source?.structured || source.event.type !== 'tool/result' || source.event.id !== batch.sourceEventId)
      continue
    const refs = (source.event.data as Receipt).artifactRefs
    if (!refs?.length) continue
    for (const [slot, item] of batch.entries.entries()) {
      if (item.block !== 0 || item.byteBounds[0] !== 0) continue
      const ref = formatShortRef(batch.batch, slot + 1)
      const entry = prefix.ref(origin.lane, ref)
      if (
        !entry ||
        entry.ref !== ref ||
        entry.viewIncarnation !== prefix.identity.incarnation ||
        entry.viewLane !== origin.lane ||
        entry.issuance.seq > prefix.throughSeq ||
        canonicalJson(entry.issuance) !== canonicalJson(origin) ||
        canonicalJson(entry.origin) !== canonicalJson(source.origin) ||
        entry.objectKind !== 'artifact' ||
        entry.codec !== 'utf8' ||
        entry.block !== item.block ||
        !/^text\//i.test(entry.mime.trim()) ||
        entry.objectDigest !== item.spanSha ||
        entry.spanSha !== item.spanSha ||
        entry.objectSize !== item.byteBounds[1] ||
        entry.byteBounds[0] !== 0 ||
        entry.byteBounds[1] !== entry.objectSize ||
        (entry.expiresAt !== null && !(Date.parse(entry.expiresAt) > now))
      )
        continue
      const artifact = refs.find(
        (r) => r.sha256 === entry.objectDigest && r.size === entry.objectSize && r.mime === entry.mime,
      )
      if (artifact) issued.set(`${source.event.seq}:${refIdentity(artifact)}`, entry.ref)
    }
  }

  return (source: PhysicalRow, blocks: Record<string, unknown>[]) => {
    const { content, artifactRefs } = source.event.data as Receipt
    return blocks.map((block, index) => {
      if (
        block.type !== 'resource_link' ||
        block.name !== 'artifact' ||
        block.attachment ||
        isToolImageLink(block) ||
        /^(audio|video)\//i.test(String(block.mimeType).trim()) ||
        !/^artifact:\/\/[a-f0-9]{64}$/.test(String(block.uri))
      )
        return block
      const original = content[index]
      const artifact = artifactRefs?.find(
        (r) => `artifact://${r.sha256}` === block.uri && r.mime === block.mimeType,
      )
      if (
        artifact &&
        original?.type === 'resource_link' &&
        original.name === block.name &&
        original.uri === block.uri &&
        original.mimeType === block.mimeType
      ) {
        const key = refIdentity(artifact)
        const ref = issued.get(`${source.event.seq}:${key}`)
        if (ref) return { type: 'text', text: `\n[session_ref_read ref=${ref} mode=snapshot]` }
        if (registered.has(key)) return block
      }
      return { type: 'text', text: '' }
    })
  }
}
