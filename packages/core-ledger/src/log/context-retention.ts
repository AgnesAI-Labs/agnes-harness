import {
  type Coord,
  isBytes,
  isKeepDecision,
  type KeepDecision,
  type ResultStamp,
} from '@agnes/core-common/context-pipeline'
import type { PreparedEvent } from '@agnes/core-common/types'
import { jcs, validateAgainst } from '@agnes/protocol'
import { AuthDep, ResultPolicy } from '@agnes/protocol/gen/context-pipeline'
import { relation } from './context-batch.js'
import { checkPhysicalRow, contextFailure, privateFields } from './context-storage.js'
import type { IntegrityRow } from './storage.js'

export const RETENTION = 'x/core/tool-retention'
export type ToolRetentionData = {
  sourceEventId: string
  sourceOffset: number
  decision: KeepDecision
  stamp: ResultStamp
  archiveState: 'verified' | 'failed' | 'absent'
  archiveEvidenceIndex: number | null
  captureComplete: boolean
  viewComplete: boolean
  spanComplete: boolean
}
export type ContextToolRetention = ToolRetentionData & { origin: Coord }

/** The source offset addresses a preceding physical receipt even when event IDs recur in history. */
export function checkRetention(row: PreparedEvent, receipt: PreparedEvent, offset: number) {
  const d = row.data as ToolRetentionData | null
  const stamp = d?.stamp
  const evidence = privateFields(receipt)?.approval?.evidence
  if (
    !d ||
    !stamp ||
    !Array.isArray(evidence) ||
    d.sourceEventId !== receipt.id ||
    d.sourceOffset !== offset ||
    offset >= 0 ||
    !isKeepDecision(d.decision) ||
    !validateAgainst(ResultPolicy, stamp.policy).ok ||
    typeof stamp.observedAt !== 'string' ||
    !Number.isFinite(Date.parse(stamp.observedAt)) ||
    ![stamp.sourceVersion, stamp.sourceKey, stamp.archive].every(
      (v) => v === null || typeof v === 'string',
    ) ||
    !(
      stamp.refresh === null ||
      (stamp.refresh &&
        [
          stamp.refresh.toolId,
          stamp.refresh.definitionVersion,
          stamp.refresh.policyVersion,
          stamp.refresh.resourceKey,
          stamp.refresh.selector,
        ].every((v) => typeof v === 'string') &&
        stamp.refresh.normalizedReadArgs &&
        typeof stamp.refresh.normalizedReadArgs === 'object' &&
        !Array.isArray(stamp.refresh.normalizedReadArgs))
    ) ||
    ![d.captureComplete, d.spanComplete, d.viewComplete].every((v) => typeof v === 'boolean') ||
    !['verified', 'failed', 'absent'].includes(d.archiveState) ||
    !Array.isArray(stamp.deps) ||
    stamp.deps.some((dep) => !validateAgainst(AuthDep, dep).ok) ||
    !Array.isArray(stamp.evidence)
  )
    relation('invalid tool retention evidence')
  // A stamp claims membership. Identical approved spans can share a key, but every
  // approval (including duplicates and artifacts) still contributes its dependencies below.
  const approved = new Set<string>()
  for (const e of evidence)
    if (!e?.artifact && isBytes(e?.byteBounds))
      approved.add(JSON.stringify([e.block, e.byteBounds, e.spanSha]))
  for (const span of stamp.evidence)
    if (
      !span ||
      !isBytes(span.bytes) ||
      !approved.has(JSON.stringify([span.block, span.bytes, span.spanSha]))
    )
      relation('invalid tool retention evidence')
  if (
    d.archiveState === 'verified'
      ? !Number.isSafeInteger(d.archiveEvidenceIndex) || !evidence[d.archiveEvidenceIndex!]?.artifact
      : d.archiveEvidenceIndex !== null || stamp.archive !== null
  )
    relation('unmatched retention archive')
  const required = new Map(stamp.deps.map((dep) => [jcs(dep.origin), dep.requiredSeq]))
  for (const e of evidence)
    for (const dep of e.deps)
      if ((required.get(jcs(dep.origin)) ?? -1) < dep.requiredSeq)
        relation('retention omits an approved receipt dependency')
  return d
}

/** A cut ending on retention must still resolve to a protected receipt inside its physical batch. */
export function checkRetentionCut(
  row: IntegrityRow,
  read: (key: string, seq: number) => IntegrityRow | undefined,
) {
  if (row.event.type !== RETENTION) return
  const member = privateFields(row.event)?.member
  const data = row.event.data as Pick<ToolRetentionData, 'sourceOffset' | 'sourceEventId'> | undefined
  const offset = data?.sourceOffset
  if (
    !member ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset >= 0 ||
    member.index + offset < 0
  )
    contextFailure('retention boundary lacks a preceding batch member')
  const receipt = read(row.sessionKey, row.event.seq + offset)
  const source = receipt && privateFields(receipt.event)?.member
  if (
    !receipt ||
    receipt.sessionKey !== row.sessionKey ||
    receipt.event.seq !== row.event.seq + offset ||
    receipt.event.type !== 'tool/result' ||
    receipt.event.id !== data?.sourceEventId ||
    (receipt.event.lane ?? 'main') !== (row.event.lane ?? 'main') ||
    !privateFields(receipt.event)?.approval ||
    source?.id !== member.id ||
    source.index !== member.index + offset ||
    source.count !== member.count
  )
    contextFailure('retention boundary does not match its approved receipt')
  checkPhysicalRow(receipt)
}
