import { createHash } from 'node:crypto'
import { validateIngestManifest } from './ingest-contract.js'
import type {
  RebuildCursor,
  RebuildPage,
  RebuildPrepared,
  TrajectoryHead,
} from './trajectory-spool-contract.js'
import { admission, closed, hex, integer, same, snapshot, valueDigest } from './trajectory-spool-values.js'
import { usageFailure } from './usage-journal.js'

export function reconstructionUnknown(): never {
  throw usageFailure('replayWindowUnknown')
}
/** RFC4122 name-based DERIVATIVE local identity; never replaces original wire/source identity. */
export function reconstructionIntent(catalogId: string, batchId: string): string {
  const bytes = createHash('sha1')
    .update(Buffer.from(catalogId.replaceAll('-', ''), 'hex'))
    .update(`trajectory-reconstruction/${batchId}`)
    .digest()
    .subarray(0, 16)
  bytes[6] = ((bytes[6] ?? 0) & 15) | 0x50
  bytes[8] = ((bytes[8] ?? 0) & 63) | 0x80
  const text = bytes.toString('hex')
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
}
export function rebuildPrepared(value: unknown, head: TrajectoryHead): RebuildPrepared {
  const item = snapshot<RebuildPrepared>(value, 16384)
  closed(item, 'frame0,grant,policyContextDigest,preparedSource,retentionReason,sessionId,target')
  const frame = validateIngestManifest(item.frame0),
    source = item.preparedSource
  if (frame.channel !== 'trajectory') reconstructionUnknown()
  closed(source, 'digest,prefixCut,prefixDigest,seq')
  admission({
    sessionId: item.sessionId,
    grant: item.grant,
    fromSeq: frame.fromSeq,
    target: item.target,
    policyContextDigest: item.policyContextDigest,
    retentionReason: item.retentionReason,
  })
  if (
    frame.frameIndex !== 0 ||
    frame.frameCount > 32 ||
    frame.toSeq - frame.fromSeq + 1 > 64 ||
    frame.destinationId !== item.grant.destinationId ||
    frame.streamId !== item.grant.streamId ||
    frame.epoch !== item.grant.epoch ||
    frame.rulesDigest !== item.grant.rulesDigest ||
    item.grant.continuityId !== head.continuityId ||
    !integer(source.seq, frame.toSeq + 1) ||
    source.prefixCut !== source.seq - 1 ||
    !hex(source.digest) ||
    !hex(source.prefixDigest) ||
    item.target.seq < frame.toSeq ||
    item.target.fixedSourceCut > source.prefixCut ||
    (item.target.fixedSourceCut === source.prefixCut &&
      item.target.fixedSourceDigest !== source.prefixDigest) ||
    (item.target.seq === frame.toSeq && item.target.integrityDigest !== frame.sourceDigest) ||
    Date.parse(frame.firstPreparedAt) > head.maxObservedAt
  )
    reconstructionUnknown()
  return item
}
export function rebuildPage(value: unknown, head: TrajectoryHead, previous?: RebuildCursor): RebuildPage {
  const page = snapshot<RebuildPage>(value, 20480)
  closed(page, Object.hasOwn(page, 'cursor') ? 'complete,cursor,items,version' : 'complete,items,version')
  if (
    page.version !== 1 ||
    typeof page.complete !== 'boolean' ||
    !Array.isArray(page.items) ||
    page.items.length > 1 ||
    (!page.complete && page.items.length !== 1)
  )
    reconstructionUnknown()
  if (!page.items.length) {
    if (page.cursor !== undefined) reconstructionUnknown()
    return page
  }
  const item = rebuildPrepared(page.items[0], head),
    cursor = snapshot<RebuildCursor>(page.cursor, 1024)
  closed(cursor, 'after,catalogId,continuityId,enrollmentId,namespace,version')
  closed(cursor.after, 'batchId,grantDigest,preparedSeq,sessionKey')
  const at = cursor.after,
    last = previous?.after
  if (
    cursor.version !== 1 ||
    cursor.namespace !== head.namespace ||
    cursor.enrollmentId !== head.enrollmentId ||
    cursor.continuityId !== head.continuityId ||
    cursor.catalogId !== head.catalog.id ||
    !hex(at.sessionKey) ||
    !integer(at.preparedSeq, 1) ||
    at.preparedSeq !== item.preparedSource.seq ||
    at.batchId !== item.frame0.batchId ||
    at.grantDigest !== valueDigest(item.grant) ||
    (last &&
      (at.sessionKey < last.sessionKey ||
        (at.sessionKey === last.sessionKey && at.preparedSeq <= last.preparedSeq)))
  )
    reconstructionUnknown()
  if (!same(page.items[0], item)) reconstructionUnknown()
  return page
}
