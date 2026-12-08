import { formatShortRef, isBytes, parseTicketId } from '@agnes/core-common/context-pipeline'
import { CoreError, type EventInput, type PreparedEvent } from '@agnes/core-common/types'
import { validateAgainst } from '@agnes/protocol'
import {
  type ContextPipelinePins,
  ContextRefBatchData,
  ContextSummaryData,
} from '@agnes/protocol/gen/context-pipeline'
import { checkRetention, RETENTION } from './context-retention.js'
import { type ContextApproval, privateFields } from './context-storage.js'
import type { SessionLogImpl } from './session-log.js'

export const SUMMARY = 'x/core/context-summary'
export const REFS = 'x/core/context-ref-batch'
export function relation(message: string): never {
  throw new CoreError('E_RELATION', message)
}

const claims = new WeakMap<object, { log: SessionLogImpl; approvals: ReadonlyMap<string, ContextApproval> }>()

/** Core holds this capability for one writer. Approval evidence is copied at issuance. */
export function createContextAppendAuthority(
  log: SessionLogImpl,
  approvals: ReadonlyMap<string, ContextApproval> = new Map(),
) {
  const token = Object.freeze({})
  claims.set(token, { log, approvals: structuredClone(approvals) })
  return token
}
export function contextClaim(log: SessionLogImpl, authority?: object) {
  const claim = authority && claims.get(authority)
  if (authority && claim?.log !== log) relation('invalid context writer capability')
  return claim
}

export function splitContextRefBatch(data: ContextRefBatchData): ContextRefBatchData[] {
  if (!data.entries.length) relation('empty context ref publication')
  const chunks: ContextRefBatchData[] = []
  for (let at = 0; at < data.entries.length; at += 256) {
    const batch = data.batch + chunks.length
    formatShortRef(batch, 1)
    chunks.push({
      ...data,
      batch,
      sourceOffset: data.sourceOffset - chunks.length,
      entries: data.entries.slice(at, at + 256),
    })
  }
  return chunks
}

/** Materialize a writer's source-id draft from the summary's physical SourceBlocks before append. */
export function bindSummaryRefSelections(rows: EventInput[]) {
  const companion = rows.find((e) => e.type === SUMMARY)?.data as ContextSummaryData | undefined
  if (!companion) return
  const sources = new Map(companion.summary.sourceBlocks.map((s) => [s.id, s]))
  for (const row of rows) {
    if (row.type !== REFS) continue
    const data = row.data as ContextRefBatchData
    row.data = {
      ...data,
      entries: data.entries.map(({ source }) => {
        const block = sources.get(source)
        if (!block) relation('unknown physical source for summary reference')
        return { source, block: block.block, byteBounds: [...block.bytes], spanSha: block.spanSha }
      }),
    }
  }
}

function legacyAttestation(e: PreparedEvent) {
  if (e.type === 'verifier/signal') return (e.data as { scope?: unknown })?.scope === 'turn'
  if (e.type === 'x/core/permission-auto-allowed' || e.type === 'x/approval/review') return true
  const d = e.data as { invalidation?: unknown; consumption?: unknown; result?: { reason?: string } } | null
  return (
    e.register === 'decision/state' &&
    !d?.invalidation &&
    (d?.result?.reason === 'answered' || !!d?.consumption)
  )
}

export function classifyContextBatch(
  events: readonly PreparedEvent[],
  pins: ContextPipelinePins | undefined,
  privileged: boolean,
) {
  let history = false
  let summary = -1,
    replace = -1,
    begin = -1,
    end = -1,
    tool = -1,
    retention = -1
  const refs: number[] = []
  const ids = new Set<string>()
  let duplicateId = false
  for (const [i, e] of events.entries()) {
    history ||= legacyAttestation(e)
    if (ids.has(e.id)) duplicateId = true
    ids.add(e.id)
    if (e.type === 'x/core/fact-revision' || e.type === 'x/core/context-fact-revision')
      relation('fact revision is reserved')
    if (e.type === REFS) refs.push(i)
    if (e.type === RETENTION) {
      if (retention >= 0) relation('duplicate tool retention')
      retention = i
    }
    if (e.type === SUMMARY) {
      if (summary >= 0) relation('duplicate context summary')
      summary = i
    }
    if (e.type === 'assistant/message' && typeof e.surfaceOp === 'object') replace = replace === -1 ? i : -2
    if (e.type === 'x/core/compaction-begin') begin = begin === -1 ? i : -2
    if (e.type === 'x/core/compaction-end') end = end === -1 ? i : -2
    if (privateFields(e)?.approval) {
      if (tool >= 0 || e.type !== 'tool/result') relation('ambiguous approved receipt')
      tool = i
    }
  }
  if (pins?.summary && pins.summary !== 'legacy' && replace >= 0 && summary < 0)
    relation('structured replacement requires its summary')
  const protocol = summary >= 0 || refs.length > 0 || tool >= 0 || retention >= 0
  if (!protocol) return { history, protocol }
  if (!privileged || !pins || duplicateId)
    relation('context protocol requires a private v2 batch with unique event IDs')
  const source = events[summary >= 0 ? summary : tool]
  if (!source || events.some((e) => (e.lane ?? 'main') !== (source.lane ?? 'main')))
    relation('missing or cross-lane context source')
  if (retention >= 0) {
    const row = events[retention]!
    if (
      summary >= 0 ||
      tool < 0 ||
      pins.results !== 'typed' ||
      row.origin !== 'system' ||
      row.trust !== 'trusted' ||
      row.register !== undefined ||
      begin !== -1 ||
      end !== -1
    )
      relation('retention requires a private approved receipt')
    checkRetention(row, source, tool - retention)
  }
  if (summary >= 0) {
    const d = source.data as ContextSummaryData
    if (
      pins.summary === 'legacy' ||
      tool >= 0 ||
      events.some((e) => e.type === 'tool/result') ||
      begin < 0 ||
      begin >= replace ||
      replace < 0 ||
      replace >= summary ||
      end <= summary ||
      !validateAgainst(ContextSummaryData, d).ok ||
      !parseTicketId(d.ticketId) ||
      d.replaceEventId !== events[replace]!.id
    )
      relation('unmatched context summary, replace or bracket')
    for (const e of [events[begin]!, events[end]!]) {
      const ticket = (e.data as { ticketId?: string })?.ticketId
      if (ticket !== undefined && ticket !== d.ticketId)
        relation('context summary ticket differs from bracket')
    }
    history = true
  } else if (replace >= 0 || events.filter((e) => e.type === 'tool/result').length !== 1)
    relation('ambiguous context receipt batch')
  for (const [chunk, i] of refs.entries()) {
    const e = events[i]!,
      d = e.data as ContextRefBatchData
    if (
      pins.refs !== 'scoped-v1' ||
      !validateAgainst(ContextRefBatchData, d).ok ||
      i + d.sourceOffset !== (summary >= 0 ? summary : tool) ||
      d.sourceEventId !== source.id ||
      (summary >= 0 && i >= end) ||
      d.entries.some((entry) => !isBytes(entry.byteBounds))
    )
      relation('invalid context reference source or selection')
    if (chunk > 0) {
      const priorIndex = refs[chunk - 1]!,
        prior = events[priorIndex]!.data as ContextRefBatchData
      if (i !== priorIndex + 1 || prior.entries.length !== 256 || d.batch !== prior.batch + 1)
        relation('duplicate or discontinuous context ref companion')
    }
  }
  for (const e of events)
    if (
      (e.type === SUMMARY || e.type === REFS) &&
      (e.origin !== 'system' || e.trust !== 'trusted' || e.register !== undefined || e.ignorable)
    )
      relation('context companion requires trusted must-understand envelope')
  return { history, protocol }
}

export function historyPending(error: unknown) {
  return (
    error instanceof CoreError &&
    error.code === 'E_LANE_BUSY' &&
    error.detail?.cause === 'HISTORY_VERIFICATION_PENDING'
  )
}
