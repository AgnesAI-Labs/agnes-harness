import type { ObserverGrant } from '@agnes/protocol'
import { jcs } from '@agnes/protocol'
import type {
  TrajectoryFindCursor,
  TrajectoryHead,
  TrajectorySeekPosition,
  TrajectorySpoolOwnerSeek,
  TrajectorySpoolPage,
} from './trajectory-spool-contract.js'
import { closed, grant, integer, qPrefix, snapshot, uuid, valueDigest } from './trajectory-spool-values.js'
import { usageFailure } from './usage-journal.js'

export type TrajectorySeekSnapshot = Readonly<{ head: TrajectoryHead; revision: number }>
/** Trusted source verification is deliberately outside both short storage-tail callbacks. */
export async function trajectorySeekPage(input: {
  grant: Readonly<ObserverGrant>
  cursor: string | undefined
  limit: number
  signal: AbortSignal
  owner: TrajectorySpoolOwnerSeek
  capture(): Promise<TrajectorySeekSnapshot>
  lookup(
    at: TrajectorySeekSnapshot,
    position: TrajectorySeekPosition,
    limit: number,
  ): Promise<TrajectorySpoolPage | undefined>
}): Promise<TrajectorySpoolPage> {
  if (!integer(input.limit, 1) || input.limit > 64) throw usageFailure('trajectoryPageInvalid')
  const chosen = grant(input.grant),
    digest = valueDigest(chosen),
    prefix = qPrefix(digest)
  const key = (value: unknown): value is string => {
    if (typeof value !== 'string' || !value.startsWith(prefix)) return false
    const suffix = value.slice(prefix.length),
      seq = suffix.slice(0, 16)
    return (
      /^[0-9]{16}\|/.test(suffix) &&
      integer(Number(seq), 1) &&
      Number(seq) > chosen.grantCut &&
      uuid(suffix.slice(17))
    )
  }
  let cursor: TrajectoryFindCursor | undefined
  if (input.cursor !== undefined) {
    cursor = snapshot<TrajectoryFindCursor>(input.cursor, 1024)
    closed(cursor, 'after,catalogId,grantDigest,namespace,version')
    if (
      cursor.version !== 1 ||
      cursor.grantDigest !== digest ||
      !key(cursor.after) ||
      jcs(cursor) !== input.cursor
    )
      throw usageFailure('seekUnavailable')
  }
  for (;;) {
    input.signal.throwIfAborted()
    const at = await input.capture()
    if (
      chosen.continuityId !== at.head.continuityId ||
      (cursor && (cursor.namespace !== at.head.namespace || cursor.catalogId !== at.head.catalog.id))
    )
      throw usageFailure('seekUnavailable')
    const proof = snapshot<Awaited<ReturnType<TrajectorySpoolOwnerSeek['seekStart']>>>(
      await input.owner.seekStart(
        {
          namespace: at.head.namespace,
          catalog: at.head.catalog,
          grant: chosen,
          ...(cursor ? { cursor } : {}),
        },
        input.signal,
      ),
      2048,
    )
    input.signal.throwIfAborted()
    if (proof.state !== 'ready') throw usageFailure('seekUnavailable')
    closed(proof, 'position,state')
    const position = proof.position
    if (position.kind === 'before') {
      closed(position, 'fromSeq,kind')
      if (!integer(position.fromSeq, 1)) throw usageFailure('seekUnavailable')
    } else {
      closed(position, 'kind,qKey')
      if (position.kind !== 'after' || !key(position.qKey)) throw usageFailure('seekUnavailable')
    }
    const page = await input.lookup(at, position, input.limit)
    if (page) return page
  }
}
