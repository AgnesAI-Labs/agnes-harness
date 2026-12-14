import { type ContextPipelinePins, isContextPipelinePins } from '@agnes/core-common/context-pipeline'
import { CoreError, type Event, type PreparedEvent } from '@agnes/core-common/types'
import { jcs, validateAgainst } from '@agnes/protocol'
import { ContextMetadataV2 } from '@agnes/protocol/gen/context-pipeline'
import { verifyIntegrityRows } from './integrity.js'
import type { IntegrityRow } from './storage.js'

export type ContextIdentity = { incarnation: string; metadata: ContextMetadataV2 }
export type ContextParent = NonNullable<ContextMetadataV2['parentAnchor']>
export type ContextMember = { id: string; index: number; count: number }
export type ContextPrivate = {
  creation?: ContextMetadataV2
  member?: ContextMember
  approval?: ContextApproval
}
export type ContextApproval = {
  effectId: string
  evidence: readonly ApprovedSelection[]
}
export type ApprovedSelection = {
  block: number
  byteBounds: readonly [number, number]
  spanSha: string
  deps: readonly import('@agnes/core-common/context-pipeline').AuthDep[]
  artifact?: { objectSha: string; objectSize: number; codec: 'utf8' | 'content-json-v1'; mime: string }
}
export type ContextStorage = {
  /** Checks physical creation and every parent edge in one storage snapshot. */
  inspect(key: string): Promise<ContextIdentity | undefined>
  boundary(
    key: string,
    seq: number,
  ): Promise<{
    identity: ContextIdentity
    digest: string
    origin?: import('@agnes/core-common/context-pipeline').Coord
  }>
}
export type ContextClaim = {
  writerRunId: string
  ttlMs: number
  contextPipeline?: ContextPipelinePins
  initializeContext?: boolean
}
export type ContextChild = {
  contextPipeline?: ContextPipelinePins
  delegationKind?: 'fork' | 'spawn'
  expectedParentIncarnation?: string
  expectedBoundaryEventId?: string
}

export function privateFields(event: PreparedEvent): ContextPrivate | undefined {
  return (event as PreparedEvent & { ledgerContext?: ContextPrivate }).ledgerContext
}

export function optedIn(pins?: ContextPipelinePins): boolean {
  if (pins === undefined) return false
  if (!isContextPipelinePins(pins)) throw new CoreError('E_FORMAT', 'invalid context pipeline pins')
  return Object.values(pins).some((value) => value !== 'legacy')
}

export const SUPPORTED_LEDGER_FORMAT_VERSIONS = Object.freeze([1, 2] as const)

export function assertContextFormat(
  version: unknown,
  key: string,
  location?: string,
): asserts version is 1 | 2 {
  if (version === 1 || version === 2) return
  const code =
    typeof version === 'number' && Number.isInteger(version) && version >= 0
      ? version > 2
        ? 'E_FORMAT_NEWER'
        : 'E_FORMAT_OLDER'
      : 'E_FORMAT_CORRUPT'
  throw new CoreError(
    code,
    `session ${key} has unsupported ledger format ${String(version)} (supported: 1, 2)${location ? ' at ' + location : ''}`,
    { sessionKey: key, formatVersion: version, supported: SUPPORTED_LEDGER_FORMAT_VERSIONS, location },
  )
}

export function contextFailure(message: string): never {
  throw new CoreError('E_LEDGER_INTEGRITY', message)
}

export function checkPhysicalRow(row: IntegrityRow) {
  const { event, integrity } = row
  if (!integrity) contextFailure('missing protected context row')
  verifyIntegrityRows([row], {
    lastSeq: event.seq - 1,
    legacyThroughSeq: integrity.mode === 'anchor' ? event.seq - 1 : 0,
    headDigest: integrity.previousDigest,
  })
}

export function assertLegalContextCut(event: Event) {
  const m = privateFields(event)?.member
  if (!m) return
  if (
    !Number.isSafeInteger(m.index) ||
    !Number.isSafeInteger(m.count) ||
    m.index < 0 ||
    m.index >= m.count ||
    !m.id
  )
    contextFailure('invalid protocol batch member')
  if (m.index + 1 < m.count) {
    const previousLegalCut = event.seq - m.index - 1
    throw new CoreError('E_SURFACE_RANGE', 'cut splits a context protocol batch', {
      previousLegalCut,
      nextLegalCut: previousLegalCut + m.count,
    })
  }
}

export function checkCreation(
  key: string,
  seq: number,
  row: IntegrityRow,
  metadata: ContextMetadataV2,
): ContextIdentity {
  const e = row.event
  const d = e.data as {
    key?: string
    contextPipeline?: ContextPipelinePins
    parent?: { key: string; boundarySeq: number }
    delegation?: { kind: string }
  }
  const anchor = metadata.parentAnchor
  if (
    !validateAgainst(ContextMetadataV2, metadata).ok ||
    row.sessionKey !== key ||
    e.seq !== seq ||
    e.type !== 'session/start' ||
    !e.id ||
    d?.key !== key ||
    !d.contextPipeline ||
    jcs(d.contextPipeline) !== jcs(metadata.contextPipeline) ||
    jcs(privateFields(e)?.creation ?? null) !== jcs(metadata) ||
    (anchor && anchor.delegationKind !== 'fresh'
      ? d.parent?.key !== anchor.parentKey || d.parent.boundarySeq !== anchor.boundarySeq
      : !!d.parent) ||
    ((anchor?.delegationKind === 'spawn' || anchor?.delegationKind === 'fresh') && !d.delegation) ||
    (d.delegation && anchor?.delegationKind !== 'fresh' && d.delegation.kind !== anchor?.delegationKind)
  )
    contextFailure('context creation differs from the physical session start')
  checkPhysicalRow(row)
  return { incarnation: e.id, metadata }
}
